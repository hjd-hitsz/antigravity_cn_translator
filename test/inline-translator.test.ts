import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TranslationEngine } from "../src/engine/client.js";
import {
  DEFAULT_INLINE_SETTINGS,
  formatInlineTrajectoryMarkdown,
  InlineBridgeServer,
  InlineTranslator,
} from "../src/inline-translator.js";
import { extractSummarySnippet, ThoughtTranslator } from "../src/thought-translator.js";
import type { ThoughtSnapshot } from "../src/types.js";

const hookScriptPath = path.resolve(import.meta.dirname, "..", "scripts", "hook-bridge.mjs");

function createStubEngine(dict: Record<string, string> = {}) {
  const calls: Array<{ texts: string[]; priority: string }> = [];
  const engine: TranslationEngine = {
    async status() {
      return { ready: true, platform: "linux-x64", modelVersion: "stub-v1", tokenizerVersion: "stub-tok" };
    },
    async prepare() {
      return { ready: true, platform: "linux-x64", modelVersion: "stub-v1", tokenizerVersion: "stub-tok" };
    },
    async translate(texts, opts) {
      calls.push({ texts: [...texts], priority: opts?.priority ?? "normal" });
      return texts.map((t) => dict[t] ?? `译:${t}`);
    },
    async restart() {
      return { ready: true, platform: "linux-x64", modelVersion: "stub-v1", tokenizerVersion: "stub-tok" };
    },
    async close() {},
  };
  return { engine, calls };
}

function writeJsonl(file: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");
}

function cleanHookEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase().startsWith("ANTIGRAVITY_")) continue;
    if (
      key === "CN_TRANSLATOR_BRIDGE_DIR" ||
      key === "CN_TRANSLATOR_DATA_DIR" ||
      key === "CN_TRANSLATOR_INLINE_TIMEOUT_MS" ||
      key === "PLUGIN_DATA"
    ) {
      continue;
    }
    env[key] = value;
  }
  return { ...env, ...extra };
}

function runHook(env: NodeJS.ProcessEnv, payload: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [hookScriptPath], { env, stdio: ["pipe", "pipe", "pipe"] });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`hook-bridge exited with ${code}: ${Buffer.concat(stderrChunks).toString("utf8")}`));
        return;
      }
      const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
      resolve(JSON.parse(stdout || "{}"));
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

describe("InlineTranslator and InlineBridgeServer", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cn-translator-inline-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("persists inline settings atomically and reloads across instances", () => {
    const { engine } = createStubEngine();
    const thoughts = new ThoughtTranslator({ dataDir: tempDir, engine });
    const inline1 = new InlineTranslator({ dataDir: tempDir, thoughts });

    expect(inline1.getSettings()).toEqual(DEFAULT_INLINE_SETTINGS);

    const updated = inline1.updateSettings({ enabled: true, mode: "full", includeTools: false });
    expect(updated).toEqual({ enabled: true, mode: "full", includeTools: false });

    const settingsPath = path.join(tempDir, "inline-settings.json");
    expect(fs.existsSync(settingsPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o600);
    }

    const inline2 = new InlineTranslator({ dataDir: tempDir, thoughts });
    expect(inline2.getSettings()).toEqual({ enabled: true, mode: "full", includeTools: false });
  });

  it("extracts concise snippets for headingless thinking blocks", () => {
    const body = [
      "```ts\nconst ignored = true;\n```",
      "",
      "Evaluating map query failure modes shows that coarse broad-phase checks against unallocated regions cause false rejections near thin walls. Refining trajectory state extraction eliminates counterintuitive behavior.",
      "",
      "Second paragraph should not appear.",
    ].join("\n");
    const snippet = extractSummarySnippet(body, 180);
    expect(snippet).toBe(
      "Evaluating map query failure modes shows that coarse broad-phase checks against unallocated regions cause false rejections near thin walls.",
    );
  });

  it("translates only new steps in summary mode (skipping full bodies) and deduplicates repeats", async () => {
    const transcriptPath = path.join(tempDir, "transcript.jsonl");
    writeJsonl(transcriptPath, [
      { type: "USER_INPUT", step_index: 0, content: "<USER_REQUEST>Old question</USER_REQUEST>" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 1,
        thinking: "**Old heading**\nOld body that should never be translated.",
        tool_calls: [{ name: "view_file", args: { AbsolutePath: "/repo/old.ts" } }],
      },
      { type: "USER_INPUT", step_index: 2, content: "<USER_REQUEST>New question</USER_REQUEST>" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 3,
        thinking: "**Checking auth flow**\nLong detailed paragraph explaining every single line of auth token refresh.",
        tool_calls: [
          { name: "update_focus", args: { focus: "Inspecting auth token refresh" } },
          { name: "view_file", args: { AbsolutePath: "/repo/auth.ts", StartLine: 10, EndLine: 40 } },
          { name: "run_command", args: { CommandLine: "npm test", toolSummary: "Run unit tests" } },
        ],
      },
      { type: "GENERIC", step_index: 4, content: "OK" },
      { type: "GENERIC", step_index: 5, content: "file content" },
      { type: "GENERIC", step_index: 6, content: "Command exited with code 0" },
    ]);

    const { engine, calls } = createStubEngine({
      "Checking auth flow": "检查认证流程",
      "Inspecting auth token refresh": "排查认证令牌刷新",
      "Run unit tests": "运行单元测试",
    });
    const thoughts = new ThoughtTranslator({ dataDir: tempDir, engine });
    const inline = new InlineTranslator({ dataDir: tempDir, thoughts });

    // Disabled by default
    expect(
      await inline.translateForHook({ conversationId: "conv-1", transcriptPath, initialNumSteps: 3 }),
    ).toEqual({ ok: true, skipped: "disabled" });
    expect(calls.length).toBe(0);

    // Enable summary mode
    inline.updateSettings({ enabled: true, mode: "summary", includeTools: true });
    const res1 = await inline.translateForHook({
      conversationId: "conv-1",
      transcriptPath,
      initialNumSteps: 3,
    });
    expect(res1.ok).toBe(true);
    expect(res1.stepIndices).toEqual([3]);
    expect(res1.markdown).toBe(
      [
        "> **排查认证令牌刷新**",
        ">",
        "> • **检查认证流程**  ",
        "> • 已阅读 `auth.ts#L10-40`  ",
        "> • 已运行 运行单元测试",
      ].join("\n"),
    );
    expect(res1.markdown).not.toContain("> - ");
    expect(res1.markdown).not.toContain("中文轨迹");
    expect(res1.markdown).not.toContain("·");
    expect(res1.markdown).not.toContain("步骤：");

    // Ensure old step and full body were NOT translated
    const allTranslatedInputs = calls.flatMap((c) => c.texts);
    expect(allTranslatedInputs).not.toContain("Old heading");
    expect(allTranslatedInputs.some((t) => t.includes("Long detailed paragraph"))).toBe(false);

    // Repeat call for same step is deduplicated
    const resDup = await inline.translateForHook({
      conversationId: "conv-1",
      transcriptPath,
      initialNumSteps: 3,
    });
    expect(resDup).toEqual({ ok: true, skipped: "no-new-steps" });

    // Append a new headingless step in full mode with includeTools=false
    inline.updateSettings({ mode: "full", includeTools: false });
    const existing = fs.readFileSync(transcriptPath, "utf8");
    fs.writeFileSync(
      transcriptPath,
      existing +
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 7,
          thinking: "First line of reasoning.\n\nSecond paragraph of reasoning.",
          tool_calls: [{ name: "view_file", args: { AbsolutePath: "/repo/next.ts" } }],
        }) +
        "\n",
      "utf8",
    );

    const res2 = await inline.translateForHook({
      conversationId: "conv-1",
      transcriptPath,
      initialNumSteps: 7,
    });
    expect(res2.ok).toBe(true);
    expect(res2.stepIndices).toEqual([7]);
    expect(res2.markdown).toBe(
      [
        "> **排查认证令牌刷新**",
        ">",
        "> • 译:First line of reasoning.  ",
        "> • 译:Second paragraph of reasoning.",
      ].join("\n"),
    );
    expect(res2.markdown).not.toContain("> - ");
    expect(res2.markdown).not.toContain("中文轨迹");
    expect(res2.markdown).not.toContain("步骤：");
    expect(res2.markdown).not.toContain("·");
  });

  it("skips Last Turn thinking inline without calling translate, while keeping Side Panel and next turn intact", async () => {
    const transcriptPath = path.join(tempDir, "transcript-final.jsonl");
    writeJsonl(transcriptPath, [
      { type: "USER_INPUT", step_index: 0, content: "<USER_REQUEST>Explain bug</USER_REQUEST>" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 1,
        thinking: "Reading source before replying.",
        tool_calls: [{ name: "view_file", args: { AbsolutePath: "/repo/app.ts" } }],
      },
      { type: "GENERIC", step_index: 2, content: "file body" },
    ]);

    const { engine, calls } = createStubEngine({
      "Reading source before replying.": "回复前正在阅读源码。",
      "Final reasoning before answering user.": "回答用户前的最终推理。",
      "Follow-up reasoning with tool call.": "带工具调用的后续推理。",
    });
    const thoughts = new ThoughtTranslator({ dataDir: tempDir, engine });
    const inline = new InlineTranslator({ dataDir: tempDir, thoughts });
    inline.updateSettings({ enabled: true, mode: "full", includeTools: true });

    // Intermediate step injects normally
    const midRes = await inline.translateForHook({
      conversationId: "conv-final",
      transcriptPath,
      initialNumSteps: 1,
    });
    expect(midRes.ok).toBe(true);
    expect(midRes.stepIndices).toEqual([1]);
    expect(midRes.markdown).toBe(
      ["> • 回复前正在阅读源码。  ", "> • 已阅读 `app.ts`"].join("\n"),
    );

    // Append Last Turn PLANNER_RESPONSE (thinking + content, empty tool_calls)
    const callsBeforeFinal = calls.length;
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 3,
        thinking: "Final reasoning before answering user.",
        content: "Here is the final answer to the user.",
        tool_calls: [],
      }) + "\n",
      "utf8",
    );

    // Hook skips final turn and does NOT invoke engine.translate
    const finalRes = await inline.translateForHook({
      conversationId: "conv-final",
      transcriptPath,
      initialNumSteps: 3,
    });
    expect(finalRes).toEqual({ ok: true, skipped: "final-turn" });
    expect(calls.length).toBe(callsBeforeFinal);

    // Re-running without initialNumSteps also stays skipped and won't fall back to step 1
    const finalResNoInitial = await inline.translateForHook({
      conversationId: "conv-final",
      transcriptPath,
    });
    expect(finalResNoInitial).toEqual({ ok: true, skipped: "no-new-steps" });
    expect(calls.length).toBe(callsBeforeFinal);

    // Next user turn with tool_calls resumes normal inline injection
    fs.appendFileSync(
      transcriptPath,
      [
        JSON.stringify({ type: "USER_INPUT", step_index: 4, content: "<USER_REQUEST>Next turn</USER_REQUEST>" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 5,
          thinking: "Follow-up reasoning with tool call.",
          tool_calls: [{ name: "run_command", args: { CommandLine: "npm test", toolSummary: "Run tests" } }],
        }),
        JSON.stringify({ type: "GENERIC", step_index: 6, content: "Command exited with code 0" }),
      ].join("\n") + "\n",
      "utf8",
    );

    const nextRes = await inline.translateForHook({
      conversationId: "conv-final",
      transcriptPath,
      initialNumSteps: 5,
    });
    expect(nextRes.ok).toBe(true);
    expect(nextRes.stepIndices).toEqual([5]);
    expect(nextRes.markdown).toBe(
      ["> • 带工具调用的后续推理。  ", "> • 已运行 译:Run tests"].join("\n"),
    );

    // Side Panel (without skipFinalTurn) still translates and returns the Last Turn thinking
    const fullSnapshot = await thoughts.getSnapshot("conv-final", {
      translate: true,
      transcriptPathOverride: transcriptPath,
    });
    const allThinkingBodies = fullSnapshot.entries.flatMap((e) =>
      e.sections.map((s) => s.translatedBody),
    );
    expect(allThinkingBodies).toContain("回答用户前的最终推理。");
  });

  it("formats focus-less inline trajectory without a blank header line", () => {
    const snap: ThoughtSnapshot = {
      conversationId: "conv-no-focus",
      status: "ready",
      totalSteps: 1,
      entries: [],
      turns: [
        {
          turnId: "turn-0",
          turnIndex: 0,
          userPrompt: "check",
          entries: [],
          focusGroups: [
            {
              id: "g-0",
              items: [
                {
                  kind: "thinking",
                  id: "t-1",
                  stepIndex: 1,
                  toolNames: ["view_file"],
                  sections: [
                    {
                      originalHeading: "",
                      translatedHeading: "",
                      originalBody: "A\n\nB",
                      translatedBody: "第一段推理\n\n第二段推理",
                      state: "translated",
                    },
                  ],
                },
                {
                  kind: "tool",
                  id: "tool-1",
                  stepIndex: 1,
                  callIndex: 0,
                  toolName: "view_file",
                  category: "read",
                  verb: "已阅读",
                  targetLabel: "main.ts",
                  needsTranslation: false,
                  state: "original",
                },
              ],
            },
          ],
        },
      ],
    };
    expect(formatInlineTrajectoryMarkdown(snap, { enabled: true, mode: "full", includeTools: true })).toBe(
      ["> • 第一段推理  ", "> • 第二段推理  ", "> • 已阅读 `main.ts`"].join("\n"),
    );
  });

  it("runs end-to-end through InlineBridgeServer and scripts/hook-bridge.mjs with auth and fail-open", async () => {
    const transcriptPath = path.join(tempDir, "transcript.jsonl");
    writeJsonl(transcriptPath, [
      { type: "USER_INPUT", step_index: 0, content: "<USER_REQUEST>Debug crash</USER_REQUEST>" },
      {
        type: "PLANNER_RESPONSE",
        step_index: 1,
        thinking: "Checking crash logs to pinpoint the null dereference in parser.",
        tool_calls: [
          { name: "update_focus", args: { focus: "Analyzing parser crash" } },
          { name: "grep_search", args: { Query: "parseHeader" } },
        ],
      },
      { type: "GENERIC", step_index: 2, content: "OK" },
      { type: "GENERIC", step_index: 3, content: "match" },
    ]);

    const { engine } = createStubEngine({
      "Analyzing parser crash": "分析解析器崩溃",
      "Checking crash logs to pinpoint the null dereference in parser.": "正在检查崩溃日志以定位解析器中的空指针解引用。",
    });
    const thoughts = new ThoughtTranslator({ dataDir: tempDir, engine });
    const inline = new InlineTranslator({ dataDir: tempDir, thoughts });
    const bridgeServer = new InlineBridgeServer({ translator: inline });

    const info = await bridgeServer.start();
    const servicePath = path.join(tempDir, "bridge", "inline-service.json");
    expect(fs.existsSync(servicePath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(servicePath).mode & 0o777).toBe(0o600);
    }

    // Verify unauthorized request is rejected (401)
    const unauthStatus = await new Promise<number>((resolve, reject) => {
      const parsed = new URL(info.url);
      const req = http.request(
        {
          hostname: parsed.hostname,
          port: Number(parsed.port),
          path: "/inline-translate",
          method: "POST",
          headers: { "Content-Type": "application/json", "x-cn-translator-token": "wrong" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ conversationId: "conv-e2e" }));
    });
    expect(unauthStatus).toBe(401);

    const env = cleanHookEnv({ CN_TRANSLATOR_DATA_DIR: tempDir });

    // Disabled -> fast empty object
    const outDisabled = await runHook(env, {
      hookEventName: "PostInvocation",
      conversationId: "conv-e2e",
      transcriptPath,
      initialNumSteps: 1,
      invocationNum: 0,
    });
    expect(outDisabled).toEqual({});

    // Enable -> PostInvocation injects user_markdown with empty systemMessage
    inline.updateSettings({ enabled: true, mode: "summary", includeTools: true });
    const outEnabled = (await runHook(env, {
      hookEventName: "PostInvocation",
      conversationId: "conv-e2e",
      transcriptPath,
      initialNumSteps: 1,
      invocationNum: 0,
    })) as {
      injectSteps?: Array<{
        systemMessage?: { systemMessage: string; metadata?: { user_markdown?: string } };
      }>;
    };

    expect(outEnabled.injectSteps).toHaveLength(1);
    expect(outEnabled.injectSteps?.[0]?.systemMessage?.systemMessage).toBe("");
    expect(outEnabled.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown).toBe(
      [
        "> **分析解析器崩溃**",
        ">",
        "> • 正在检查崩溃日志以定位解析器中的空指针解引用。  ",
        "> • 已搜索 `parseHeader`",
      ].join("\n"),
    );

    // Repeating same PostInvocation deduplicates cleanly
    const outRepeat = await runHook(env, {
      hookEventName: "PostInvocation",
      conversationId: "conv-e2e",
      transcriptPath,
      initialNumSteps: 1,
      invocationNum: 0,
    });
    expect(outRepeat).toEqual({});

    // Last Turn (tool_calls: []) outputs {} through hook-bridge.mjs
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 4,
        thinking: "Final answer reasoning.",
        content: "Done debugging the crash.",
        tool_calls: [],
      }) + "\n",
      "utf8",
    );
    const outFinalTurn = await runHook(env, {
      hookEventName: "PostInvocation",
      conversationId: "conv-e2e",
      transcriptPath,
      initialNumSteps: 4,
      invocationNum: 1,
    });
    expect(outFinalTurn).toEqual({});

    // Close bridge -> service file removed & hook fails open cleanly
    await bridgeServer.close();
    expect(fs.existsSync(servicePath)).toBe(false);

    const outAfterClose = await runHook(env, {
      hookEventName: "PostInvocation",
      conversationId: "conv-e2e",
      transcriptPath,
      initialNumSteps: 1,
      invocationNum: 2,
    });
    expect(outAfterClose).toEqual({});
  });
});
