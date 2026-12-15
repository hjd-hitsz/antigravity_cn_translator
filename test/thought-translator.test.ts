import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TranslationEngine } from "../src/engine/client.js";
import { ThoughtTranslator, extractUserPromptText } from "../src/thought-translator.js";

interface MockEngineController {
  engine: TranslationEngine;
  calls: Array<{ texts: string[]; priority?: string }>;
  failPrepare?: boolean;
  prefix: string;
}

function createMockEngine(prefix = "译文"): MockEngineController {
  const controller: MockEngineController = {
    prefix,
    calls: [],
    engine: {
      async status() {
        if (controller.failPrepare) {
          return { ready: false, platform: "linux-x64", modelVersion: "test-v1", error: "mock prepare failed" };
        }
        return { ready: true, platform: "linux-x64", modelVersion: "test-v1" };
      },
      async prepare() {
        if (controller.failPrepare) throw new Error("mock prepare failed");
        return { ready: true, platform: "linux-x64", modelVersion: "test-v1" };
      },
      async translate(texts, opts) {
        controller.calls.push({ texts: [...texts], priority: opts?.priority });
        return texts.map((text) => `${controller.prefix}(${text})`);
      },
      async restart() {
        return { ready: true, platform: "linux-x64", modelVersion: "test-v1" };
      },
      async close() {},
    },
  };
  return controller;
}

function writeJsonLines(file: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");
}

describe("ThoughtTranslator", () => {
  let tempDir: string;
  let transcriptPath: string;
  let fullTranscriptPath: string;
  let originalDataDir: string | undefined;
  let originalBridgeDir: string | undefined;
  let originalAppDataDir: string | undefined;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cn-translator-thoughts-"));
    originalDataDir = process.env.CN_TRANSLATOR_DATA_DIR;
    originalBridgeDir = process.env.CN_TRANSLATOR_BRIDGE_DIR;
    originalAppDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR;
    process.env.CN_TRANSLATOR_DATA_DIR = path.join(tempDir, "data");
    process.env.CN_TRANSLATOR_BRIDGE_DIR = path.join(tempDir, "data", "bridge");
    delete process.env.ANTIGRAVITY_APP_DATA_DIR;

    const logsDir = path.join(tempDir, "brain", "conv-1", ".system_generated", "logs");
    transcriptPath = path.join(logsDir, "transcript.jsonl");
    fullTranscriptPath = path.join(logsDir, "transcript_full.jsonl");

    const fullThinking = [
      "## Analysis",
      "We should update `hook-bridge.mjs` and keep the **build pipeline** green.",
      "",
      "```ts",
      "const value = 1;",
      "```",
    ].join("\n");

    writeJsonLines(transcriptPath, [
      { type: "USER_INPUT", step_index: 0, content: "Please fix the release workflow." },
      {
        type: "PLANNER_RESPONSE",
        step_index: 1,
        created_at: "2026-12-15T10:00:00Z",
        model: "gemini-test",
        thinking: "First short summary.",
        tool_calls: [{ name: "read_file" }, { name: "run_command" }],
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        created_at: "2026-12-15T10:00:05Z",
        model: "gemini-test",
        truncated_fields: ["thinking"],
        thinking: "TRUNCATED THINKING",
        tool_calls: [{ name: "edit_file" }],
      },
    ]);
    writeJsonLines(fullTranscriptPath, [
      {
        type: "PLANNER_RESPONSE",
        step_index: 1,
        created_at: "2026-12-15T10:00:00Z",
        model: "gemini-test",
        thinking: "First short summary.",
        tool_calls: [{ name: "read_file" }, { name: "run_command" }],
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        created_at: "2026-12-15T10:00:05Z",
        model: "gemini-test",
        thinking: fullThinking,
        tool_calls: [{ name: "edit_file" }],
      },
    ]);

    const bridgeDir = path.join(tempDir, "data", "bridge");
    fs.mkdirSync(path.join(bridgeDir, "conversations"), { recursive: true });
    fs.writeFileSync(
      path.join(bridgeDir, "conversations", "conv-1.json"),
      JSON.stringify({
        conversationId: "conv-1",
        transcriptPath,
        artifactDirectoryPath: path.join(tempDir, "brain", "conv-1"),
        updatedAt: new Date().toISOString(),
      }),
    );
  });

  afterEach(() => {
    if (originalDataDir === undefined) delete process.env.CN_TRANSLATOR_DATA_DIR;
    else process.env.CN_TRANSLATOR_DATA_DIR = originalDataDir;
    if (originalBridgeDir === undefined) delete process.env.CN_TRANSLATOR_BRIDGE_DIR;
    else process.env.CN_TRANSLATOR_BRIDGE_DIR = originalBridgeDir;
    if (originalAppDataDir === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = originalAppDataDir;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("resolves truncated thinking from transcript_full.jsonl and translates markdown while preserving code", async () => {
    const mock = createMockEngine();
    const translator = new ThoughtTranslator({
      dataDir: process.env.CN_TRANSLATOR_DATA_DIR,
      engine: mock.engine,
      maxCacheEntries: 100,
    });

    const snapshot = await translator.getSnapshot("conv-1", { translate: true, maxSteps: 10 });
    expect(snapshot.status).toBe("ready");
    expect(snapshot.totalSteps).toBe(2);
    expect(snapshot.entries).toHaveLength(2);
    expect(snapshot.entries[0].stepIndex).toBe(1);
    expect(snapshot.entries[0].model).toBe("gemini-test");
    expect(snapshot.entries[0].toolNames).toEqual(["read_file", "run_command"]);
    expect(snapshot.entries[0].sections).toHaveLength(1);
    expect(snapshot.entries[0].sections[0].translatedBody).toBe("译文(First short summary.)");

    const second = snapshot.entries[1];
    expect(second.stepIndex).toBe(2);
    expect(second.toolNames).toEqual(["edit_file"]);
    expect(second.sections.length).toBeGreaterThanOrEqual(1);
    const analysisSection = second.sections[0];
    expect(analysisSection.originalHeading).toBe("Analysis");
    expect(analysisSection.translatedHeading).toBe("译文(Analysis)");
    expect(analysisSection.originalBody).not.toContain("TRUNCATED");
    expect(analysisSection.originalBody).toContain("hook-bridge.mjs");
    expect(analysisSection.translatedBody).toContain("```ts\nconst value = 1;\n```");
    expect(analysisSection.translatedBody).toContain("`hook-bridge.mjs`");
    expect(analysisSection.translatedBody).not.toContain("译文(hook-bridge.mjs)");
    expect(analysisSection.state).toBe("translated");

    const highPriorityCall = mock.calls.find((call) => call.priority === "high");
    expect(highPriorityCall?.texts).toContain("Analysis");
    expect(mock.calls.some((call) => call.priority === "normal")).toBe(true);
  });

  it("serves cache-only snapshots without an engine and updates cache on retranslate / clears cache", async () => {
    const dataDir = process.env.CN_TRANSLATOR_DATA_DIR!;
    const first = createMockEngine("初译");
    const translator = new ThoughtTranslator({ dataDir, engine: first.engine });
    const initial = await translator.getSnapshot("conv-1");
    const cachedBody = initial.entries[1].sections[0].translatedBody;
    const cachedHeading = initial.entries[1].sections[0].translatedHeading;
    expect(translator.getCacheCount()).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(dataDir, "thought-cache.json"))).toBe(true);

    const offlineEngine = createMockEngine("离线");
    const cachedTranslator = new ThoughtTranslator({ dataDir, engine: offlineEngine.engine });
    const cacheOnly = await cachedTranslator.getSnapshot("conv-1", { translate: false });
    expect(offlineEngine.calls).toHaveLength(0);
    expect(cacheOnly.status).toBe("ready");
    expect(cacheOnly.entries[1].sections[0].translatedBody).toBe(cachedBody);
    expect(cacheOnly.entries[1].sections[0].translatedHeading).toBe(cachedHeading);

    const retranslateEngine = createMockEngine("新译");
    const retranslator = new ThoughtTranslator({ dataDir, engine: retranslateEngine.engine });
    const fresh = await retranslator.retranslate("conv-1");
    expect(retranslateEngine.calls.length).toBeGreaterThan(0);
    expect(fresh.entries[1].sections[0].translatedHeading).toBe("新译(Analysis)");
    expect(fresh.entries[1].sections[0].translatedBody).toContain("新译(We should update");
    expect(retranslator.clearCache().cacheCount).toBe(0);
    expect(fs.existsSync(path.join(dataDir, "thought-cache.json"))).toBe(false);
  });

  it("falls back to cache when prepare fails and reports errors when nothing is cached", async () => {
    const dataDir = process.env.CN_TRANSLATOR_DATA_DIR!;
    const failing = createMockEngine();
    failing.failPrepare = true;
    const translator = new ThoughtTranslator({ dataDir, engine: failing.engine });
    const snapshot = await translator.getSnapshot("conv-1");
    expect(snapshot.status).toBe("error");
    expect(snapshot.error).toContain("mock prepare failed");
    expect(snapshot.entries[1].sections[0].state).toBe("error");

    const working = createMockEngine("缓存");
    const populated = new ThoughtTranslator({ dataDir, engine: working.engine });
    const initial = await populated.getSnapshot("conv-1");
    expect(initial.status).toBe("ready");

    const failingAgain = createMockEngine();
    failingAgain.failPrepare = true;
    const cachedFallback = new ThoughtTranslator({ dataDir, engine: failingAgain.engine });
    const cached = await cachedFallback.getSnapshot("conv-1");
    expect(cached.status).toBe("ready");
    expect(cached.entries[1].sections[0].state).toBe("translated");
    expect(cached.entries[1].sections[0].translatedHeading).toBe("缓存(Analysis)");
  });

  it("supports maxSteps slicing, LRU cache limits, and missing transcript handling", async () => {
    const mock = createMockEngine();
    const translator = new ThoughtTranslator({
      dataDir: process.env.CN_TRANSLATOR_DATA_DIR,
      engine: mock.engine,
      maxCacheEntries: 3,
    });
    const sliced = await translator.getSnapshot("conv-1", { maxSteps: 1 });
    expect(sliced.totalSteps).toBe(2);
    expect(sliced.entries).toHaveLength(1);
    expect(sliced.entries[0].stepIndex).toBe(2);
    expect(translator.getCacheCount()).toBeLessThanOrEqual(3);

    const missing = await new ThoughtTranslator({
      dataDir: process.env.CN_TRANSLATOR_DATA_DIR,
      engine: mock.engine,
      transcriptPathOverride: path.join(tempDir, "none.jsonl"),
    }).getSnapshot("conv-missing");
    expect(missing.status).toBe("empty");
    expect(missing.totalSteps).toBe(0);
  });

  it("falls back to ANTIGRAVITY_APP_DATA_DIR transcript path when no bridge context exists", async () => {
    const appData = path.join(tempDir, "app-data");
    const logsDir = path.join(appData, "brain", "conv-fallback", ".system_generated", "logs");
    writeJsonLines(path.join(logsDir, "transcript.jsonl"), [
      {
        type: "PLANNER_RESPONSE",
        step_index: 1,
        thinking: "Fallback transcript thinking.",
      },
    ]);
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;
    const mock = createMockEngine("回退");
    const translator = new ThoughtTranslator({
      dataDir: process.env.CN_TRANSLATOR_DATA_DIR,
      engine: mock.engine,
    });
    const snapshot = await translator.getSnapshot("conv-fallback");
    expect(snapshot.status).toBe("ready");
    expect(snapshot.entries[0].sections[0].translatedBody).toBe("回退(Fallback transcript thinking.)");
  });

  it("extracts clean user prompts and groups thoughts by user turn including truncated USER_INPUT", async () => {
    expect(
      extractUserPromptText(
        "<USER_REQUEST>\nWhy is the title English?\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime: 123\n</ADDITIONAL_METADATA>",
      ),
    ).toBe("Why is the title English?");

    const logsDir = path.join(tempDir, "brain", "conv-turns", ".system_generated", "logs");
    const convTranscript = path.join(logsDir, "transcript.jsonl");
    const convFullTranscript = path.join(logsDir, "transcript_full.jsonl");

    writeJsonLines(convTranscript, [
      {
        type: "USER_INPUT",
        step_index: 0,
        created_at: "2026-12-15T10:00:00Z",
        content: "<USER_REQUEST>\nFirst question about title\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>",
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 1,
        thinking: "Thinking for first question.",
      },
      {
        type: "USER_INPUT",
        step_index: 10,
        created_at: "2026-12-15T10:05:00Z",
        truncated_fields: ["content"],
        content: "TRUNCATED USER INPUT",
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 11,
        thinking: "Thinking step A for second question.",
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 12,
        thinking: "Thinking step B for second question.",
      },
    ]);

    writeJsonLines(convFullTranscript, [
      {
        type: "USER_INPUT",
        step_index: 10,
        created_at: "2026-12-15T10:05:00Z",
        content: "<USER_REQUEST>\nSecond question from full transcript\n</USER_REQUEST>\n<ADDITIONAL_METADATA>y</ADDITIONAL_METADATA>",
      },
    ]);

    const mock = createMockEngine("译");
    const translator = new ThoughtTranslator({
      dataDir: process.env.CN_TRANSLATOR_DATA_DIR,
      engine: mock.engine,
      transcriptPathOverride: convTranscript,
    });

    const snapshot = await translator.getSnapshot("conv-turns");
    expect(snapshot.turns).toHaveLength(2);
    expect(snapshot.turns[0].turnIndex).toBe(1);
    expect(snapshot.turns[0].userPrompt).toBe("First question about title");
    expect(snapshot.turns[0].entries).toHaveLength(1);
    expect(snapshot.turns[0].entries[0].stepIndex).toBe(1);

    expect(snapshot.turns[1].turnIndex).toBe(2);
    expect(snapshot.turns[1].userPrompt).toBe("Second question from full transcript");
    expect(snapshot.turns[1].entries.map((e) => e.stepIndex)).toEqual([11, 12]);
  });
});
