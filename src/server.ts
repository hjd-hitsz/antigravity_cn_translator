import fs from "node:fs";
import path from "node:path";
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { getActiveConversationId, listBridgeContexts } from "./bridge.js";
import { engineClient } from "./engine/client.js";
import { getTargetPlatform } from "./engine/weights.js";
import { InlineBridgeServer, InlineTranslator } from "./inline-translator.js";
import { ThoughtTranslator } from "./thought-translator.js";
import { TitleTranslator } from "./title-translator.js";
import type { ThoughtSnapshot, UpdateCheckResult } from "./types.js";
import { checkForUpdate, cleanupStalePluginTempDirs, getRunningVersion, installUpdate } from "./updater.js";

try {
  cleanupStalePluginTempDirs();
} catch {
  // best-effort startup cleanup
}

const uiDir = path.resolve(import.meta.dirname, "ui");
const engine = engineClient;
const titles = new TitleTranslator({ engine });
const thoughts = new ThoughtTranslator({ engine });
const inlineTranslator = new InlineTranslator({ thoughts });
const inlineBridge = new InlineBridgeServer({ translator: inlineTranslator });

const server = new McpServer(
  {
    name: "antigravity-cn-translator",
    version: getRunningVersion(),
  },
  {
    instructions: [
      "CN Translator provides offline English→Chinese translation for Antigravity conversation titles and full execution/reasoning trajectories (PLANNER_RESPONSE.thinking, update_focus, and tool call summaries).",
      "- Call `panel` to open or refresh the right-hand Side Panel (aux_pane) or full-page dashboard (`轨迹`, `标题`, `设置`).",
      "- Use `thoughts` to fetch translated trajectory steps (`get`), bypass cache (`retranslate`), clear cache (`clear_cache`), or configure hook-based inline chat translation (`get_inline_settings`, `set_inline_settings`).",
      "- Use `titles` to list conversations with translation status, preview (`dryRun: true`) or batch-translate English titles, translate/restore a single title, set a custom title, toggle per-conversation lock, or toggle automatic translation for new conversations.",
      "- Use `engine` (`status | prepare | restart | test_translate`) to manage the local ONNX translation worker.",
      "- Use `update` (`check | install`) to check GitHub Releases and perform SHA-256 verified self-upgrade.",
    ].join("\n"),
  },
);

function registerHtmlUi(name: string, uri: string, file: string) {
  registerAppResource(server, name, uri, { mimeType: RESOURCE_MIME_TYPE }, async () => ({
    contents: [
      {
        uri,
        mimeType: RESOURCE_MIME_TYPE,
        text: fs.readFileSync(path.join(uiDir, file), "utf8"),
      },
    ],
  }));
}

registerHtmlUi("CN Translator Dashboard", "ui://cn-translator/dashboard.html", "dashboard.html");

function formatUpdateCheckText(res: UpdateCheckResult): string {
  const lines = [
    `CN Translator v${res.currentVersion}（磁盘版本 v${res.onDiskVersion}）`,
    `目标平台：${res.targetPlatform ?? getTargetPlatform()}`,
  ];
  if (res.pendingRestartVersion) lines.push(`已安装 v${res.pendingRestartVersion}，等待重启 MCP 服务生效。`);
  if (res.error) lines.push(`检查更新失败：${res.error}`);
  else if (res.hasUpdate) {
    lines.push(`发现新版本：v${res.latestVersion}`);
    if (res.assetName) lines.push(`发行包：${res.assetName}`);
    if (!res.assetUrl || !res.sha256Url) {
      lines.push("注意：当前平台的发行包或 SHA256SUMS.txt 暂未就绪（可能正在构建发布中，请稍后重新检查）。");
    }
    lines.push(`自动安装：${res.canAutoInstall ? "可用" : res.cannotInstallReason || "不可用"}`);
  } else if (res.latestVersion) {
    lines.push(`已是最新版本（v${res.latestVersion}）。`);
  } else {
    lines.push("尚未发现可用的 Release 版本。");
  }
  return lines.join("\n");
}

server.registerTool(
  "panel",
  {
    title: "CN Translator Panel",
    description:
      "Open or refresh the CN Translator Side Panel (aux_pane) / full-page dashboard with Chinese full-trajectory translation, conversation title management, and engine/update settings.",
    inputSchema: {
      tab: z.enum(["thoughts", "titles", "settings"]).optional().describe("Initial tab to activate"),
      conversationId: z.string().optional().describe("Conversation UUID to inspect"),
    },
    _meta: {
      ui: { resourceUri: "ui://cn-translator/dashboard.html" },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "中文翻译" },
          { type: "global", title: "中文翻译" },
        ],
      },
    },
  },
  async ({ tab, conversationId }) => {
    const activeCid = getActiveConversationId(conversationId) ?? "";
    const status = await engine.status();
    const bridgeConversations = listBridgeContexts()
      .slice(0, 40)
      .map((ctx) => {
        const record = titles.getRecord(ctx.conversationId);
        const title = record?.translatedTitle?.trim() || record?.originalTitle?.trim() || undefined;
        return {
          conversationId: ctx.conversationId,
          modelName: ctx.modelName,
          updatedAt: ctx.updatedAt,
          ...(title ? { title } : {}),
          lastUserInput: typeof ctx.lastUserInput === "string" ? ctx.lastUserInput.slice(0, 160) : undefined,
          hasTranscript: Boolean(ctx.transcriptPath),
        };
      });
    const structured = {
      version: getRunningVersion(),
      platform: getTargetPlatform(),
      tab: tab ?? "thoughts",
      conversationId: activeCid,
      engine: status,
      titleSettings: titles.getSettings(),
      inlineSettings: inlineTranslator.getSettings(),
      inlineBridgeActive: Boolean(inlineBridge.getInfo()),
      bridgeConversations,
      thoughtCacheEntries: thoughts.getCacheCount(),
      serverTime: new Date().toISOString(),
    };
    const text = `CN Translator v${structured.version}（${structured.platform}）已就绪：当前对话 ${activeCid || "未识别"}，本地引擎${status.ready ? "已加载" : "待预热"}。`;
    return {
      content: [{ type: "text", text }],
      structuredContent: structured,
    };
  },
);

server.registerTool(
  "thoughts",
  {
    title: "Translate Conversation Trajectory",
    description:
      "Fetch pure-Chinese translations of the active or specified conversation's full trajectory (PLANNER_RESPONSE.thinking, update_focus, and tool call summaries), bypass the cache to retranslate, clear the cache, or configure hook-based inline chat translation.",
    inputSchema: {
      action: z.enum(["get", "retranslate", "clear_cache", "get_inline_settings", "set_inline_settings"]),
      conversationId: z.string().optional().describe("Conversation UUID (defaults to active conversation)"),
      translate: z.boolean().optional().describe("Whether to translate missing texts (default true)"),
      maxSteps: z.number().int().min(1).max(500).optional().describe("Maximum recent planner steps to return"),
      enabled: z.boolean().optional().describe("Enable/disable hook-based inline chat translation"),
      mode: z.enum(["summary", "full"]).optional().describe("Inline thinking display mode: summary or full"),
      includeTools: z.boolean().optional().describe("Include translated tool call steps in inline chat output"),
    },
  },
  async ({ action, conversationId, translate, maxSteps, enabled, mode, includeTools }) => {
    if (action === "get_inline_settings") {
      const settings = inlineTranslator.getSettings();
      const structured = { ...settings, bridgeActive: Boolean(inlineBridge.getInfo()) };
      const modeLabel = settings.mode === "full" ? "完整模式" : "摘要模式";
      return {
        content: [
          {
            type: "text",
            text: `对话流内联翻译当前${settings.enabled ? "已开启" : "已关闭"}（${modeLabel}，${settings.includeTools ? "包含" : "不含"}工具步骤）。`,
          },
        ],
        structuredContent: structured as Record<string, unknown>,
      };
    }
    if (action === "set_inline_settings") {
      const updated = inlineTranslator.updateSettings({
        ...(typeof enabled === "boolean" ? { enabled } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(typeof includeTools === "boolean" ? { includeTools } : {}),
      });
      if (updated.enabled) {
        void engine.prepare().catch(() => undefined);
      }
      const structured = { ...updated, bridgeActive: Boolean(inlineBridge.getInfo()) };
      const modeLabel = updated.mode === "full" ? "完整模式" : "摘要模式";
      return {
        content: [
          {
            type: "text",
            text: `对话流内联翻译已${updated.enabled ? "开启" : "关闭"}（${modeLabel}，${updated.includeTools ? "包含" : "不含"}工具步骤）。`,
          },
        ],
        structuredContent: structured as Record<string, unknown>,
      };
    }
    if (action === "clear_cache") {
      const cleared = thoughts.clearCache();
      return {
        content: [{ type: "text", text: `已清空轨迹翻译缓存（剩余 ${cleared.cacheCount} 条）。` }],
        structuredContent: { ...cleared } as Record<string, unknown>,
      };
    }
    const cid = getActiveConversationId(conversationId) ?? "";
    if (!cid) {
      const empty: ThoughtSnapshot = {
        conversationId: "",
        status: "empty",
        totalSteps: 0,
        totalTrajectoryItems: 0,
        entries: [],
        turns: [],
        error: "缺少 conversationId：请打开一个对话或手动指定对话 ID。",
      };
      return {
        content: [{ type: "text", text: empty.error! }],
        structuredContent: empty as unknown as Record<string, unknown>,
      };
    }
    const snapshot =
      action === "retranslate"
        ? await thoughts.retranslate(cid, { maxSteps })
        : await thoughts.getSnapshot(cid, { translate: translate !== false, maxSteps });
    const translatedSections = snapshot.entries.reduce(
      (count, entry) => count + entry.sections.filter((section) => section.state === "translated").length,
      0,
    );
    const totalItems = snapshot.totalTrajectoryItems ?? snapshot.totalSteps;
    const text =
      totalItems === 0
        ? `对话 ${cid} 暂无轨迹记录${snapshot.error ? `（${snapshot.error}）` : ""}。`
        : `对话 ${cid} 共 ${totalItems} 项轨迹（${snapshot.totalSteps} 步思考、${translatedSections} 段已翻译，状态：${snapshot.status}）。`;
    return {
      content: [{ type: "text", text }],
      structuredContent: snapshot as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  "titles",
  {
    title: "Manage Conversation Title Translation",
    description:
      "List conversations with title translation status, translate one or batch-translate English titles into Chinese, restore/lock original titles, set a custom title, lock/unlock a conversation, or toggle automatic title translation.",
    inputSchema: {
      action: z.enum([
        "list",
        "translate",
        "batch_translate",
        "restore",
        "set_custom",
        "toggle_lock",
        "set_auto",
      ]),
      conversationId: z.string().optional(),
      title: z.string().optional(),
      dryRun: z.boolean().optional(),
      force: z.boolean().optional(),
      locked: z.boolean().optional(),
      enabled: z.boolean().optional(),
      includeArchived: z.boolean().optional(),
      pageSize: z.number().int().min(1).max(100).optional(),
    },
  },
  async ({
    action,
    conversationId,
    title,
    dryRun,
    force,
    locked,
    enabled,
    includeArchived,
    pageSize,
  }) => {
    if (action === "list") {
      const res = await titles.listConversations({
        pageSize,
        includeArchived: Boolean(includeArchived),
      });
      const pending = res.conversations.filter((c) => c.status === "pending").length;
      return {
        content: [
          {
            type: "text",
            text: `共 ${res.conversations.length} 个对话，其中 ${pending} 个英文标题待翻译（自动翻译：${res.settings.autoTranslateTitles ? "开启" : "关闭"}）。`,
          },
        ],
        structuredContent: res as unknown as Record<string, unknown>,
      };
    }
    if (action === "translate") {
      const cid = getActiveConversationId(conversationId);
      if (!cid) throw new Error("conversationId is required for titles action='translate'.");
      const res = await titles.translateTitle(cid, { force, mode: "manual" });
      return {
        content: [{ type: "text", text: formatTitleResult(res) }],
        structuredContent: res as unknown as Record<string, unknown>,
      };
    }
    if (action === "batch_translate") {
      const res = await titles.batchTranslate({
        dryRun: Boolean(dryRun),
        includeArchived: Boolean(includeArchived),
        pageSize: pageSize ?? 100,
      });
      const text = res.dryRun
        ? `预览：发现 ${res.total} 个待翻译英文标题。`
        : `批量翻译完成：共 ${res.total} 个候选，成功 ${res.translated} 个，失败 ${res.failed} 个。`;
      return {
        content: [{ type: "text", text }],
        structuredContent: res as unknown as Record<string, unknown>,
      };
    }
    if (action === "restore") {
      const cid = getActiveConversationId(conversationId);
      if (!cid) throw new Error("conversationId is required for titles action='restore'.");
      const res = await titles.restoreOriginalTitle(cid, { lock: locked !== false });
      return {
        content: [{ type: "text", text: formatTitleResult(res) }],
        structuredContent: res as unknown as Record<string, unknown>,
      };
    }
    if (action === "set_custom") {
      const cid = getActiveConversationId(conversationId);
      if (!cid) throw new Error("conversationId is required for titles action='set_custom'.");
      if (typeof title !== "string") throw new Error("title is required for titles action='set_custom'.");
      const res = await titles.setCustomTitle(cid, title, { lock: locked !== false });
      return {
        content: [{ type: "text", text: formatTitleResult(res) }],
        structuredContent: res as unknown as Record<string, unknown>,
      };
    }
    if (action === "toggle_lock") {
      const cid = getActiveConversationId(conversationId);
      if (!cid) throw new Error("conversationId is required for titles action='toggle_lock'.");
      const res = await titles.setLocked(cid, locked ?? true);
      return {
        content: [
          { type: "text", text: `对话 ${cid} 已${res.locked ? "锁定（不再自动翻译）" : "解锁"}。` },
        ],
        structuredContent: res as unknown as Record<string, unknown>,
      };
    }
    if (typeof enabled !== "boolean") {
      throw new Error("enabled (boolean) is required for titles action='set_auto'.");
    }
    const settings = titles.setAutoTranslate(enabled);
    return {
      content: [
        { type: "text", text: `新对话自动中文标题已${settings.autoTranslateTitles ? "开启" : "关闭"}。` },
      ],
      structuredContent: settings as unknown as Record<string, unknown>,
    };
  },
);

function formatTitleResult(res: {
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  conversationId: string;
  originalTitle?: string;
  translatedTitle?: string;
  error?: string;
}): string {
  if (!res.ok) return `标题操作失败：${res.error || "未知错误"}`;
  if (res.skipped) {
    const map: Record<string, string> = {
      locked: "已锁定，跳过自动翻译",
      "empty-title": "标题尚未生成，跳过",
      "not-needed": "已是中文或无需翻译",
      "already-translated": "已经翻译过",
      unchanged: "翻译结果与原文相同",
    };
    return `对话 ${res.conversationId}：${map[res.reason || ""] || res.reason || "已跳过"}。`;
  }
  if (res.translatedTitle) {
    return `对话 ${res.conversationId} 标题已更新：${res.originalTitle ? `"${res.originalTitle}" → ` : ""}"${res.translatedTitle}"`;
  }
  return `对话 ${res.conversationId} 操作完成。`;
}

server.registerTool(
  "engine",
  {
    title: "Manage Local Translation Engine",
    description: "Inspect local ONNX translation engine status, warm up/prepare the model, restart the worker process, or run a test translation.",
    inputSchema: {
      action: z.enum(["status", "prepare", "restart", "test_translate"]),
      text: z.string().optional().describe("English text to translate for action='test_translate'"),
    },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  async ({ action, text }) => {
    if (action === "status") {
      const status = await engine.status();
      return {
        content: [{ type: "text", text: JSON.stringify(status) }],
        structuredContent: status as unknown as Record<string, unknown>,
      };
    }
    if (action === "prepare") {
      const res = await engine.prepare();
      return {
        content: [{ type: "text", text: `翻译模型已就绪（${res.modelVersion}/${res.tokenizerVersion}）。` }],
        structuredContent: res as unknown as Record<string, unknown>,
      };
    }
    if (action === "restart") {
      const status = await engine.restart();
      return {
        content: [{ type: "text", text: "翻译引擎已重启。" }],
        structuredContent: status as unknown as Record<string, unknown>,
      };
    }
    const source = typeof text === "string" ? text : "";
    if (!source.trim()) throw new Error("text is required for engine action='test_translate'.");
    const startedAt = Date.now();
    const translations = await engine.translate([source], { priority: "high" });
    const durationMs = Date.now() - startedAt;
    const res = {
      original: source,
      translated: translations[0] ?? "",
      durationMs,
      engine: await engine.status(),
    };
    return {
      content: [{ type: "text", text: `${res.original} → ${res.translated}（${durationMs} ms）` }],
      structuredContent: res as Record<string, unknown>,
    };
  },
);

server.registerTool(
  "update",
  {
    title: "Check or Install CN Translator Updates",
    description: "Check GitHub Releases for a newer CN Translator version or download, verify, and install a platform-matched upgrade.",
    inputSchema: {
      action: z.enum(["check", "install"]),
      force: z.boolean().optional().describe("Bypass cache on check or force reinstall of the latest release"),
    },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  async ({ action, force }, extra) => {
    if (action === "check") {
      const res = await checkForUpdate({ force, signal: extra.signal });
      return {
        content: [{ type: "text", text: formatUpdateCheckText(res) }],
        structuredContent: res as unknown as Record<string, unknown>,
      };
    }
    const progressToken = extra._meta?.progressToken;
    const onProgress =
      progressToken !== undefined
        ? ({ progress, total, message }: { progress: number; total: number; message: string }) => {
            void extra
              .sendNotification({
                method: "notifications/progress",
                params: {
                  progressToken,
                  progress,
                  total,
                  message,
                },
              })
              .catch(() => undefined);
          }
        : undefined;
    const res = await installUpdate({
      force,
      beforeInstall: () => engine.stop(),
      signal: extra.signal,
      onProgress,
    });
    return {
      content: [
        {
          type: "text",
          text: `已从 v${res.previousVersion} 升级到 v${res.installedVersion}（方式：${res.method}）。${res.restartHint}`,
        },
      ],
      structuredContent: res as unknown as Record<string, unknown>,
    };
  },
);

titles.startWatcher();
try {
  await inlineBridge.start();
} catch {
  // Best-effort local bridge startup; MCP server remains usable even if bind fails.
}
if (inlineTranslator.getSettings().enabled) {
  void engine.prepare().catch(() => undefined);
}

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  titles.dispose();
  try {
    await inlineBridge.close();
  } catch {
    // ignore
  }
  try {
    await engine.close();
  } catch {
    // ignore
  }
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

const transport = new StdioServerTransport();
await server.connect(transport);
