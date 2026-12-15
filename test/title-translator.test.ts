import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConversationApi } from "../src/conversation-api.js";
import type { TranslationEngine } from "../src/engine/client.js";
import { TitleTranslator } from "../src/title-translator.js";
import type { Conversation, ConversationAnnotations, ConversationListResponse } from "../src/types.js";

class FakeConversationApi implements ConversationApi {
  conversations = new Map<string, Conversation>();
  updates: Array<{ conversationId: string; annotations: ConversationAnnotations }> = [];

  add(cid: string, title: string | undefined, options: { archived?: boolean; summary?: string } = {}): void {
    this.conversations.set(cid, {
      id: cid,
      annotations: { ...(title !== undefined ? { title } : {}), ...(options.archived ? { archived: true } : {}) },
      state: { summary: options.summary, updateTime: "2026-12-15T10:00:00Z", runState: "RUN_STATE_IDLE" },
      metadata: { createTime: "2026-12-15T09:00:00Z" },
    });
  }

  async listConversations(params?: { pageSize?: number; includeArchived?: boolean }): Promise<ConversationListResponse> {
    let list = [...this.conversations.values()];
    if (!params?.includeArchived) list = list.filter((c) => !c.annotations?.archived);
    return { conversations: structuredClone(list.slice(0, params?.pageSize ?? 50)) };
  }

  async getConversation(conversationId: string): Promise<Conversation> {
    const conversation = this.conversations.get(conversationId);
    if (!conversation) throw new Error(`conversation not found: ${conversationId}`);
    return structuredClone(conversation);
  }

  async updateConversation(conversationId: string, annotations: ConversationAnnotations): Promise<Conversation> {
    this.updates.push({ conversationId, annotations });
    const conversation = this.conversations.get(conversationId);
    if (!conversation) throw new Error(`conversation not found: ${conversationId}`);
    conversation.annotations = { ...conversation.annotations, ...annotations };
    return structuredClone(conversation);
  }
}

interface MockEngineController {
  engine: TranslationEngine;
  calls: Array<{ texts: string[]; priority?: string }>;
  failNext?: boolean;
}

function createMockEngine(prefix = "中文"): MockEngineController {
  const controller: MockEngineController = {
    calls: [],
    engine: {
      async status() {
        return { ready: true, platform: "linux-x64", modelVersion: "test-v1" };
      },
      async prepare() {
        return { ready: true, platform: "linux-x64", modelVersion: "test-v1" };
      },
      async translate(texts, opts) {
        controller.calls.push({ texts: [...texts], priority: opts?.priority });
        if (controller.failNext) {
          controller.failNext = false;
          throw new Error("mock translate failure");
        }
        return texts.map((text) => `${prefix}:${text}`);
      },
      async restart() {
        return { ready: true, platform: "linux-x64", modelVersion: "test-v1" };
      },
      async close() {},
    },
  };
  return controller;
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("waitFor timed out");
}

describe("TitleTranslator", () => {
  let tempDir: string;
  let originalDataDir: string | undefined;
  let originalBridgeDir: string | undefined;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cn-translator-title-"));
    originalDataDir = process.env.CN_TRANSLATOR_DATA_DIR;
    originalBridgeDir = process.env.CN_TRANSLATOR_BRIDGE_DIR;
    process.env.CN_TRANSLATOR_DATA_DIR = tempDir;
    process.env.CN_TRANSLATOR_BRIDGE_DIR = path.join(tempDir, "bridge");
  });

  afterEach(() => {
    if (originalDataDir === undefined) delete process.env.CN_TRANSLATOR_DATA_DIR;
    else process.env.CN_TRANSLATOR_DATA_DIR = originalDataDir;
    if (originalBridgeDir === undefined) delete process.env.CN_TRANSLATOR_BRIDGE_DIR;
    else process.env.CN_TRANSLATOR_BRIDGE_DIR = originalBridgeDir;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("auto-translates English annotations.title, persists records, and reloads settings", async () => {
    const api = new FakeConversationApi();
    api.add("conv-1", "Fix GitHub release workflow");
    const mock = createMockEngine();
    const translator = new TitleTranslator({ dataDir: tempDir, api, engine: mock.engine });
    const result = await translator.translateTitle("conv-1", { mode: "auto" });
    expect(result.ok).toBe(true);
    expect(result.translatedTitle).toBe("中文:Fix GitHub release workflow");
    expect(api.updates).toEqual([
      { conversationId: "conv-1", annotations: { title: "中文:Fix GitHub release workflow" } },
    ]);
    expect(mock.calls[0]).toEqual({ texts: ["Fix GitHub release workflow"], priority: "high" });

    const reloaded = new TitleTranslator({ dataDir: tempDir, api, engine: mock.engine });
    expect(reloaded.getRecord("conv-1")).toMatchObject({
      originalTitle: "Fix GitHub release workflow",
      translatedTitle: "中文:Fix GitHub release workflow",
      locked: false,
      mode: "auto",
    });
    expect(reloaded.getSettings().autoTranslateTitles).toBe(true);
    reloaded.setAutoTranslate(false);
    expect(new TitleTranslator({ dataDir: tempDir, api, engine: mock.engine }).getSettings().autoTranslateTitles).toBe(false);
  });

  it("falls back to state.summary and skips Chinese, locked, empty and already-translated titles", async () => {
    const api = new FakeConversationApi();
    api.add("conv-summary", undefined, { summary: "Open settings page" });
    api.add("conv-chinese", "修复发布流程");
    api.add("conv-empty", undefined);
    const mock = createMockEngine();
    const translator = new TitleTranslator({ dataDir: tempDir, api, engine: mock.engine });

    const summaryRes = await translator.translateTitle("conv-summary", { mode: "auto" });
    expect(summaryRes.ok).toBe(true);
    expect(summaryRes.translatedTitle).toBe("中文:Open settings page");

    const chineseRes = await translator.translateTitle("conv-chinese", { mode: "auto" });
    expect(chineseRes.skipped).toBe(true);
    expect(chineseRes.reason).toBe("not-needed");

    const emptyRes = await translator.translateTitle("conv-empty", { mode: "auto" });
    expect(emptyRes.skipped).toBe(true);
    expect(emptyRes.reason).toBe("empty-title");

    await translator.setLocked("conv-summary", true);
    const lockedRes = await translator.translateTitle("conv-summary", { mode: "auto" });
    expect(lockedRes.skipped).toBe(true);
    expect(lockedRes.reason).toBe("locked");

    // Force bypasses the lock and retranslates the current (mock-translated) title.
    const forced = await translator.translateTitle("conv-summary", { force: true, mode: "manual" });
    expect(forced.ok).toBe(true);
    expect(forced.translatedTitle).toBe("中文:中文:Open settings page");
    expect(translator.getRecord("conv-summary")?.locked).toBe(false);
  });

  it("restores original title with lock, sets custom title, and unlocks", async () => {
    const api = new FakeConversationApi();
    api.add("conv-1", "Outline release notes");
    const mock = createMockEngine();
    const translator = new TitleTranslator({ dataDir: tempDir, api, engine: mock.engine });
    await translator.translateTitle("conv-1", { mode: "auto" });

    const restored = await translator.restoreOriginalTitle("conv-1");
    expect(restored.ok).toBe(true);
    expect(api.conversations.get("conv-1")?.annotations?.title).toBe("Outline release notes");
    expect(translator.getRecord("conv-1")?.locked).toBe(true);

    const custom = await translator.setCustomTitle("conv-1", "新版本发布说明");
    expect(custom.ok).toBe(true);
    expect(api.conversations.get("conv-1")?.annotations?.title).toBe("新版本发布说明");
    expect(translator.getRecord("conv-1")).toMatchObject({
      originalTitle: "Outline release notes",
      translatedTitle: "新版本发布说明",
      locked: true,
      mode: "manual",
    });

    await translator.setLocked("conv-1", false);
    expect(translator.getRecord("conv-1")?.locked).toBe(false);

    const missing = await translator.restoreOriginalTitle("conv-missing");
    expect(missing.ok).toBe(false);
  });

  it("supports batch dry-run preview and batch translation with partial failure reporting", async () => {
    const api = new FakeConversationApi();
    api.add("conv-a", "Alpha release checklist");
    api.add("conv-b", "Beta regression triage");
    api.add("conv-c", "修复发布流程");
    api.add("conv-d", "Locked English Title");
    const mock = createMockEngine();
    const translator = new TitleTranslator({ dataDir: tempDir, api, engine: mock.engine });
    await translator.setLocked("conv-d", true);

    const preview = await translator.batchTranslate({ dryRun: true });
    expect(preview.dryRun).toBe(true);
    expect(preview.total).toBe(2);
    expect(preview.candidates.map((c) => c.id).sort()).toEqual(["conv-a", "conv-b"]);
    expect(api.updates).toHaveLength(0);

    mock.failNext = true;
    const applied = await translator.batchTranslate({ dryRun: false });
    expect(applied.total).toBe(2);
    expect(applied.translated).toBe(1);
    expect(applied.failed).toBe(1);

    const listed = await translator.listConversations({ includeArchived: false });
    const statuses = Object.fromEntries(listed.conversations.map((c) => [c.id, c.status]));
    expect(statuses["conv-a"] === "translated" || statuses["conv-b"] === "translated").toBe(true);
    expect(statuses["conv-c"]).toBe("chinese");
    expect(statuses["conv-d"]).toBe("locked");
  });

  it("watches title-queue files, debounces translation, and retries once when title is initially empty", async () => {
    const api = new FakeConversationApi();
    api.add("conv-watch", "Watch queue conversation");
    api.add("conv-empty-then-ready", "");
    const mock = createMockEngine();
    const translator = new TitleTranslator({
      dataDir: tempDir,
      api,
      engine: mock.engine,
      debounceMs: 15,
      retryDelayMs: 140,
      queuePollMs: 5000,
    });

    const queueDir = path.join(tempDir, "bridge", "title-queue");
    fs.mkdirSync(queueDir, { recursive: true });
    fs.writeFileSync(
      path.join(queueDir, "conv-watch.json"),
      JSON.stringify({ conversationId: "conv-watch" }),
    );
    fs.writeFileSync(
      path.join(queueDir, "conv-empty-then-ready.json"),
      JSON.stringify({ conversationId: "conv-empty-then-ready" }),
    );

    translator.startWatcher();
    await waitFor(() => api.conversations.get("conv-watch")?.annotations?.title?.startsWith("中文:") === true);

    // Title was empty at the first check; populate it before the retry fires.
    api.conversations.get("conv-empty-then-ready")!.annotations = { title: "Now Ready For Translation" };
    await waitFor(
      () =>
        api.conversations.get("conv-empty-then-ready")?.annotations?.title === "中文:Now Ready For Translation",
      2000,
    );

    translator.stopWatcher();
  });

  it("skips automatic checks when autoTranslateTitles is disabled", async () => {
    const api = new FakeConversationApi();
    api.add("conv-off", "English Title While Disabled");
    const mock = createMockEngine();
    const translator = new TitleTranslator({ dataDir: tempDir, api, engine: mock.engine });
    translator.setAutoTranslate(false);
    const result = await translator.handleAutoCheck("conv-off");
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe("auto-disabled");
    expect(api.updates).toHaveLength(0);
  });
});
