import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  getBridgeDir,
  getDataDir,
  getInlineServicePath,
  getInlineSettingsPath,
  getInlineStateDir,
  readJsonFile,
  writeAtomicJson,
} from "./bridge.js";
import type { ThoughtTranslator } from "./thought-translator.js";
import type {
  InlineServiceInfo,
  InlineTranslationMode,
  InlineTranslationSettings,
  ThoughtSnapshot,
  TrajectoryFocusGroup,
  TrajectoryThinkingItem,
  TrajectoryToolItem,
} from "./types.js";

export const DEFAULT_INLINE_SETTINGS: InlineTranslationSettings = {
  enabled: false,
  mode: "summary",
  includeTools: true,
};

export interface InlineTranslatorOptions {
  dataDir?: string;
  bridgeDir?: string;
  thoughts: ThoughtTranslator;
  now?: () => Date;
}

export interface InlineTranslateRequest {
  conversationId: string;
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  initialNumSteps?: number;
  invocationNum?: number;
}

export interface InlineTranslateResponse {
  ok: boolean;
  skipped?: "disabled" | "missing-cid" | "no-new-steps" | "empty-output";
  markdown?: string;
  stepIndices?: number[];
  error?: string;
}

interface InlineConvState {
  conversationId: string;
  lastInjectedStepIndex: number;
  updatedAt: string;
}

const MAX_INLINE_REQUEST_BYTES = 64 * 1024;

function normalizeMode(value: unknown, fallback: InlineTranslationMode): InlineTranslationMode {
  return value === "full" || value === "summary" ? value : fallback;
}

function safeStateFilename(conversationId: string): string {
  const cleaned = conversationId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  if (cleaned === conversationId && cleaned && !cleaned.includes("..")) {
    return `${cleaned}.json`;
  }
  const hash = crypto.createHash("sha256").update(conversationId, "utf8").digest("hex").slice(0, 16);
  return `${cleaned || "conv"}-${hash}.json`;
}

function escapeInlineCode(text: string): string {
  const value = text.replace(/[\r\n]+/g, " ").trim();
  if (!value) return "";
  if (!value.includes("`")) return `\`${value}\``;
  return `\`\` ${value} \`\``;
}

function flattenSingleLine(text: string): string {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function formatInlineToolItem(item: TrajectoryToolItem): string {
  const summary = (item.translatedSummary || (!item.needsTranslation ? item.originalSummary : "") || "").trim();
  const target = (item.targetLabel || "").trim();
  const lineRange = (item.lineRange || "").trim();
  const targetWithRange = target ? `${target}${lineRange}` : "";

  const parts: string[] = [item.verb];
  if (targetWithRange && summary) {
    parts.push(`${escapeInlineCode(targetWithRange)}（${flattenSingleLine(summary)}）`);
  } else if (targetWithRange) {
    parts.push(escapeInlineCode(targetWithRange));
  } else if (summary) {
    parts.push(flattenSingleLine(summary));
  } else {
    parts.push(escapeInlineCode(item.toolName));
  }

  let label = parts.join(" ");
  if (item.exitCode !== undefined && item.exitCode !== 0) {
    label += `（退出码 ${item.exitCode}）`;
  } else if (item.failed) {
    label += "（失败）";
  }
  return label;
}

function prefixBlockquoteLines(markdown: string): string[] {
  const normalized = markdown.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];
  return normalized.split("\n").map((line) => (line.trim() ? `> ${line}` : ">"));
}

export function formatInlineTrajectoryMarkdown(
  snapshot: ThoughtSnapshot,
  settings: InlineTranslationSettings,
): string {
  const latestTurn = snapshot.turns[snapshot.turns.length - 1];
  if (!latestTurn) return "";

  const groups: TrajectoryFocusGroup[] = latestTurn.focusGroups ?? [];
  const focusTitles: string[] = [];
  const thinkingItems: TrajectoryThinkingItem[] = [];
  const toolItems: TrajectoryToolItem[] = [];

  for (const group of groups) {
    const title = (group.translatedTitle || group.originalTitle || "").trim();
    if (title && !focusTitles.includes(title)) {
      focusTitles.push(title);
    }
    for (const item of group.items) {
      if (item.kind === "thinking") thinkingItems.push(item);
      else if (item.kind === "tool") toolItems.push(item);
    }
  }

  const lines: string[] = [];
  const headerTitle = focusTitles.length > 0 ? `> **中文轨迹** · ${flattenSingleLine(focusTitles[focusTitles.length - 1])}` : "> **中文轨迹**";

  const bodyLines: string[] = [];

  if (settings.mode === "summary") {
    const headingChips: string[] = [];
    const snippetLines: string[] = [];
    for (const item of thinkingItems) {
      for (const sec of item.sections) {
        const heading = flattenSingleLine(sec.translatedHeading || sec.originalHeading || "");
        if (heading) {
          headingChips.push(`**${heading}**`);
        } else {
          const body = flattenSingleLine(sec.translatedBody || "");
          if (body) snippetLines.push(body);
        }
      }
    }
    if (headingChips.length > 0) {
      bodyLines.push(`> - 思考：${headingChips.join(" · ")}`);
    }
    for (const snippet of snippetLines) {
      bodyLines.push(`> - 思考：${snippet}`);
    }
  } else {
    for (const item of thinkingItems) {
      for (const sec of item.sections) {
        const heading = flattenSingleLine(sec.translatedHeading || sec.originalHeading || "");
        const body = (sec.translatedBody || sec.originalBody || "").trim();
        if (heading) {
          if (bodyLines.length > 0) bodyLines.push(">");
          bodyLines.push(`> **${heading}**`);
        }
        if (body) {
          if (bodyLines.length > 0 && !heading) bodyLines.push(">");
          bodyLines.push(...prefixBlockquoteLines(body));
        }
      }
    }
  }

  if (settings.includeTools && toolItems.length > 0) {
    const formattedTools = toolItems.map(formatInlineToolItem).filter(Boolean);
    if (formattedTools.length > 0) {
      if (settings.mode === "full" && bodyLines.length > 0) bodyLines.push(">");
      bodyLines.push(`> - 步骤：${formattedTools.join(" · ")}`);
    }
  }

  if (bodyLines.length === 0) return "";
  lines.push(headerTitle, ...bodyLines);
  return lines.join("\n");
}

function collectStepIndices(snapshot: ThoughtSnapshot): number[] {
  const seen = new Set<number>();
  const latestTurn = snapshot.turns[snapshot.turns.length - 1];
  if (!latestTurn) return [];
  for (const group of latestTurn.focusGroups ?? []) {
    for (const item of group.items) {
      if (typeof item.stepIndex === "number" && Number.isFinite(item.stepIndex)) {
        seen.add(item.stepIndex);
      }
    }
  }
  return [...seen].sort((a, b) => a - b);
}

export class InlineTranslator {
  readonly dataDir: string;
  readonly bridgeDir: string;
  private readonly settingsPath: string;
  private readonly stateDir: string;
  private readonly thoughts: ThoughtTranslator;
  private readonly now: () => Date;
  private settings: InlineTranslationSettings;
  private readonly lastStepByConv = new Map<string, number>();

  constructor(options: InlineTranslatorOptions) {
    this.dataDir = options.dataDir || getDataDir();
    this.bridgeDir = options.bridgeDir || path.join(this.dataDir, "bridge");
    this.settingsPath = getInlineSettingsPath(this.dataDir);
    this.stateDir = getInlineStateDir(this.bridgeDir);
    this.thoughts = options.thoughts;
    this.now = options.now || (() => new Date());
    this.settings = this.loadSettings();
  }

  private loadSettings(): InlineTranslationSettings {
    const parsed = readJsonFile<Partial<InlineTranslationSettings>>(this.settingsPath);
    if (!parsed || typeof parsed !== "object") {
      return { ...DEFAULT_INLINE_SETTINGS };
    }
    return {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULT_INLINE_SETTINGS.enabled,
      mode: normalizeMode(parsed.mode, DEFAULT_INLINE_SETTINGS.mode),
      includeTools:
        typeof parsed.includeTools === "boolean" ? parsed.includeTools : DEFAULT_INLINE_SETTINGS.includeTools,
    };
  }

  private persistSettings(): void {
    writeAtomicJson(this.settingsPath, this.settings, 0o600);
  }

  getSettings(): InlineTranslationSettings {
    return { ...this.settings };
  }

  updateSettings(patch: Partial<InlineTranslationSettings>): InlineTranslationSettings {
    if (typeof patch.enabled === "boolean") {
      this.settings.enabled = patch.enabled;
    }
    if (patch.mode !== undefined) {
      this.settings.mode = normalizeMode(patch.mode, this.settings.mode);
    }
    if (typeof patch.includeTools === "boolean") {
      this.settings.includeTools = patch.includeTools;
    }
    this.persistSettings();
    return this.getSettings();
  }

  private getLastInjectedStepIndex(conversationId: string): number | undefined {
    const cached = this.lastStepByConv.get(conversationId);
    if (cached !== undefined) return cached;
    const file = path.join(this.stateDir, safeStateFilename(conversationId));
    const parsed = readJsonFile<InlineConvState>(file);
    if (parsed && typeof parsed.lastInjectedStepIndex === "number" && Number.isFinite(parsed.lastInjectedStepIndex)) {
      this.lastStepByConv.set(conversationId, parsed.lastInjectedStepIndex);
      return parsed.lastInjectedStepIndex;
    }
    return undefined;
  }

  private setLastInjectedStepIndex(conversationId: string, stepIndex: number): void {
    const prev = this.lastStepByConv.get(conversationId);
    const next = prev !== undefined ? Math.max(prev, stepIndex) : stepIndex;
    this.lastStepByConv.set(conversationId, next);
    const file = path.join(this.stateDir, safeStateFilename(conversationId));
    writeAtomicJson(
      file,
      {
        conversationId,
        lastInjectedStepIndex: next,
        updatedAt: this.now().toISOString(),
      } satisfies InlineConvState,
      0o600,
    );
  }

  async translateForHook(req: InlineTranslateRequest): Promise<InlineTranslateResponse> {
    const settings = this.getSettings();
    if (!settings.enabled) {
      return { ok: true, skipped: "disabled" };
    }

    const cid = typeof req.conversationId === "string" ? req.conversationId.trim() : "";
    if (!cid) {
      return { ok: true, skipped: "missing-cid" };
    }

    const lastInjected = this.getLastInjectedStepIndex(cid);
    const hasInitialNumSteps =
      typeof req.initialNumSteps === "number" &&
      Number.isFinite(req.initialNumSteps) &&
      req.initialNumSteps >= 0;

    let minStepIndex: number | undefined;
    let maxSteps: number | undefined;

    if (hasInitialNumSteps) {
      const initial = Math.trunc(req.initialNumSteps!);
      minStepIndex = lastInjected !== undefined ? Math.max(initial, lastInjected + 1) : initial;
    } else if (lastInjected !== undefined) {
      minStepIndex = lastInjected + 1;
    } else {
      // Without initialNumSteps or prior state, only translate the latest single step.
      maxSteps = 1;
    }

    const snapshot = await this.thoughts.getSnapshot(cid, {
      translate: true,
      latestTurnOnly: true,
      minStepIndex,
      maxSteps,
      summaryOnly: settings.mode === "summary",
      transcriptPathOverride: req.transcriptPath,
      artifactDirectoryPathOverride: req.artifactDirectoryPath,
    });

    const stepIndices = collectStepIndices(snapshot);
    if (stepIndices.length === 0) {
      return { ok: true, skipped: "no-new-steps" };
    }

    const maxStep = stepIndices[stepIndices.length - 1];
    const markdown = formatInlineTrajectoryMarkdown(snapshot, settings);
    this.setLastInjectedStepIndex(cid, maxStep);

    if (!markdown) {
      return { ok: true, skipped: "empty-output", stepIndices };
    }

    return { ok: true, markdown, stepIndices };
  }
}

function timingSafeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export class InlineBridgeServer {
  private readonly translator: InlineTranslator;
  private readonly servicePath: string;
  private readonly token: string;
  private server?: http.Server;
  private serviceInfo?: InlineServiceInfo;

  constructor(options: { translator: InlineTranslator; bridgeDir?: string }) {
    this.translator = options.translator;
    this.servicePath = getInlineServicePath(options.bridgeDir || options.translator.bridgeDir || getBridgeDir());
    this.token = crypto.randomBytes(32).toString("hex");
  }

  getInfo(): InlineServiceInfo | undefined {
    return this.serviceInfo ? { ...this.serviceInfo } : undefined;
  }

  async start(): Promise<InlineServiceInfo> {
    if (this.serviceInfo) return this.getInfo()!;

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    server.unref();
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("InlineBridgeServer failed to bind ephemeral loopback port");
    }

    const info: InlineServiceInfo = {
      url: `http://127.0.0.1:${addr.port}`,
      token: this.token,
      pid: process.pid,
      updatedAt: new Date().toISOString(),
    };
    this.server = server;
    this.serviceInfo = info;
    writeAtomicJson(this.servicePath, info, 0o600);
    return this.getInfo()!;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.serviceInfo = undefined;

    try {
      const existing = readJsonFile<InlineServiceInfo>(this.servicePath);
      if (existing && existing.pid === process.pid) {
        fs.rmSync(this.servicePath, { force: true });
      }
    } catch {
      // best-effort cleanup
    }

    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": payload.length,
      "Cache-Control": "no-store",
    });
    res.end(payload);
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method !== "POST" || req.url !== "/inline-translate") {
      this.sendJson(res, 404, { ok: false, error: "not found" });
      return;
    }

    const rawToken = req.headers["x-cn-translator-token"];
    const providedToken = Array.isArray(rawToken) ? rawToken[0] || "" : String(rawToken || "");
    if (!providedToken || !timingSafeTokenEqual(providedToken, this.token)) {
      this.sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let aborted = false;

    await new Promise<void>((resolve) => {
      req.on("data", (chunk: Buffer | string) => {
        if (aborted) return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        totalBytes += buf.length;
        if (totalBytes > MAX_INLINE_REQUEST_BYTES) {
          aborted = true;
          this.sendJson(res, 413, { ok: false, error: "payload too large" });
          req.destroy();
          resolve();
          return;
        }
        chunks.push(buf);
      });
      req.on("end", () => resolve());
      req.on("error", () => {
        aborted = true;
        resolve();
      });
    });

    if (aborted || res.writableEnded) return;

    let body: InlineTranslateRequest;
    try {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      body = text ? (JSON.parse(text) as InlineTranslateRequest) : ({ conversationId: "" } as InlineTranslateRequest);
    } catch {
      this.sendJson(res, 400, { ok: false, error: "invalid json" });
      return;
    }

    try {
      const result = await this.translator.translateForHook(body);
      this.sendJson(res, 200, result);
    } catch (error) {
      this.sendJson(res, 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
