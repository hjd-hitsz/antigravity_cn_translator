import fs from "node:fs";
import path from "node:path";
import {
  getBridgeDir,
  getDataDir,
  getTitleQueueDir,
  readJsonFile,
  writeAtomicJson,
} from "./bridge.js";
import { conversationApi, type ConversationApi } from "./conversation-api.js";
import { engineClient, type TranslationEngine } from "./engine/client.js";
import { cleanTranslatedTitle, needsTranslation } from "./markdown-translator.js";
import type {
  Conversation,
  TitleRecord,
  TitleRecordMode,
  TitleStoreData,
  TitleTranslatorSettings,
} from "./types.js";

export interface TitleConversationView {
  id: string;
  currentTitle: string;
  originalTitle?: string;
  translatedTitle?: string;
  locked: boolean;
  mode?: TitleRecordMode;
  status: "translated" | "locked" | "pending" | "chinese" | "empty";
  needsTranslation: boolean;
  archived: boolean;
  updatedAt?: string;
  createTime?: string;
  runState?: string;
}

export interface TitleTranslateResult {
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  conversationId: string;
  originalTitle?: string;
  translatedTitle?: string;
  record?: TitleRecord;
  error?: string;
}

export interface BatchTranslateResult {
  dryRun: boolean;
  total: number;
  translated: number;
  failed: number;
  candidates: Array<{ id: string; title: string }>;
  results: TitleTranslateResult[];
}

export interface TitleTranslatorOptions {
  dataDir?: string;
  engine?: TranslationEngine;
  api?: ConversationApi;
  now?: () => Date;
  debounceMs?: number;
  retryDelayMs?: number;
  queuePollMs?: number;
}

function defaultStore(): TitleStoreData {
  return {
    settings: { autoTranslateTitles: true },
    records: {},
  };
}

export function extractConversationTitle(conversation: Conversation): string {
  const explicit = conversation.annotations?.title;
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
  const summary = conversation.state?.summary;
  if (typeof summary === "string" && summary.trim()) return summary.trim();
  return "";
}

function isTitleRecord(value: unknown): value is TitleRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.originalTitle === "string" &&
    typeof record.translatedTitle === "string" &&
    typeof record.locked === "boolean" &&
    (record.mode === "auto" || record.mode === "manual" || record.mode === "batch") &&
    typeof record.updatedAt === "string"
  );
}

export class TitleTranslator {
  readonly dataDir: string;
  private readonly storePath: string;
  private readonly engine: TranslationEngine;
  private readonly api: ConversationApi;
  private readonly now: () => Date;
  private readonly debounceMs: number;
  private readonly retryDelayMs: number;
  private readonly queuePollMs: number;
  private store: TitleStoreData;
  private pollTimer?: NodeJS.Timeout;
  private readonly autoTimers = new Map<string, NodeJS.Timeout>();
  private started = false;

  constructor(options: TitleTranslatorOptions = {}) {
    this.dataDir = options.dataDir || getDataDir();
    this.storePath = path.join(this.dataDir, "title-translations.json");
    this.engine = options.engine || engineClient;
    this.api = options.api || conversationApi;
    this.now = options.now || (() => new Date());
    this.debounceMs = options.debounceMs ?? 2000;
    this.retryDelayMs = options.retryDelayMs ?? 4000;
    this.queuePollMs = options.queuePollMs ?? 1000;
    this.store = this.loadStore();
  }

  private loadStore(): TitleStoreData {
    const parsed = readJsonFile<Partial<TitleStoreData>>(this.storePath);
    const base = defaultStore();
    if (!parsed || typeof parsed !== "object") return base;
    if (parsed.settings && typeof parsed.settings.autoTranslateTitles === "boolean") {
      base.settings.autoTranslateTitles = parsed.settings.autoTranslateTitles;
    }
    if (parsed.records && typeof parsed.records === "object") {
      for (const [cid, record] of Object.entries(parsed.records)) {
        if (isTitleRecord(record)) base.records[cid] = record;
      }
    }
    return base;
  }

  private persist(): void {
    writeAtomicJson(this.storePath, this.store, 0o600);
  }

  getSettings(): TitleTranslatorSettings {
    return { ...this.store.settings };
  }

  setAutoTranslate(enabled: boolean): TitleTranslatorSettings {
    this.store.settings.autoTranslateTitles = Boolean(enabled);
    this.persist();
    return this.getSettings();
  }

  getRecord(conversationId: string): TitleRecord | undefined {
    const record = this.store.records[conversationId];
    return record ? { ...record } : undefined;
  }

  getViewsForConversations(conversations: Conversation[]): TitleConversationView[] {
    return conversations.map((conversation) => this.buildView(conversation));
  }

  private buildView(conversation: Conversation): TitleConversationView {
    const id = conversation.id;
    const currentTitle = extractConversationTitle(conversation);
    const record = this.store.records[id];
    const shouldTranslate = needsTranslation(currentTitle);
    let status: TitleConversationView["status"];
    if (!currentTitle) status = "empty";
    else if (record?.locked) status = "locked";
    else if (record?.translatedTitle && currentTitle === record.translatedTitle) status = "translated";
    else if (!shouldTranslate) status = "chinese";
    else status = "pending";

    return {
      id,
      currentTitle,
      originalTitle: record?.originalTitle,
      translatedTitle: record?.translatedTitle || undefined,
      locked: Boolean(record?.locked),
      mode: record?.mode,
      status,
      needsTranslation: shouldTranslate,
      archived: Boolean(conversation.annotations?.archived),
      updatedAt: conversation.state?.updateTime,
      createTime: conversation.metadata?.createTime,
      runState: conversation.state?.runState,
    };
  }

  async listConversations(options: {
    pageSize?: number;
    includeArchived?: boolean;
  } = {}): Promise<{
    settings: TitleTranslatorSettings;
    conversations: TitleConversationView[];
  }> {
    const pageSize = Math.min(Math.max(Math.trunc(options.pageSize ?? 50), 1), 100);
    const response = await this.api.listConversations({
      pageSize,
      includeArchived: Boolean(options.includeArchived),
    });
    const conversations = Array.isArray(response.conversations) ? response.conversations : [];
    return {
      settings: this.getSettings(),
      conversations: this.getViewsForConversations(conversations),
    };
  }

  async translateTitle(
    conversationId: string,
    options: { force?: boolean; mode?: TitleRecordMode } = {},
  ): Promise<TitleTranslateResult> {
    const cid = conversationId.trim();
    const mode = options.mode ?? "manual";
    const force = Boolean(options.force);
    if (!cid) return { ok: false, conversationId: cid, error: "缺少 conversationId" };

    let conversation: Conversation;
    try {
      conversation = await this.api.getConversation(cid);
    } catch (error) {
      return {
        ok: false,
        conversationId: cid,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    const currentTitle = extractConversationTitle(conversation);
    const existing = this.store.records[cid];

    if (existing?.locked && !force) {
      return {
        ok: true,
        skipped: true,
        reason: "locked",
        conversationId: cid,
        originalTitle: existing.originalTitle,
        translatedTitle: existing.translatedTitle,
        record: { ...existing },
      };
    }
    if (!currentTitle) {
      return { ok: true, skipped: true, reason: "empty-title", conversationId: cid };
    }
    if (!force && !needsTranslation(currentTitle)) {
      return {
        ok: true,
        skipped: true,
        reason: "not-needed",
        conversationId: cid,
        originalTitle: currentTitle,
        record: existing ? { ...existing } : undefined,
      };
    }
    if (!force && existing && currentTitle === existing.translatedTitle) {
      return {
        ok: true,
        skipped: true,
        reason: "already-translated",
        conversationId: cid,
        originalTitle: existing.originalTitle,
        translatedTitle: existing.translatedTitle,
        record: { ...existing },
      };
    }

    try {
      const translations = await this.engine.translate([currentTitle], { priority: "high" });
      const raw = Array.isArray(translations) ? translations[0] : "";
      const cleaned = cleanTranslatedTitle(typeof raw === "string" ? raw : "");
      if (!cleaned || cleaned === currentTitle) {
        return {
          ok: true,
          skipped: true,
          reason: "unchanged",
          conversationId: cid,
          originalTitle: currentTitle,
        };
      }

      await this.api.updateConversation(cid, { title: cleaned });
      const record: TitleRecord = {
        originalTitle: currentTitle,
        translatedTitle: cleaned,
        locked: false,
        mode,
        updatedAt: this.now().toISOString(),
      };
      this.store.records[cid] = record;
      this.persist();
      return {
        ok: true,
        conversationId: cid,
        originalTitle: currentTitle,
        translatedTitle: cleaned,
        record: { ...record },
      };
    } catch (error) {
      return {
        ok: false,
        conversationId: cid,
        originalTitle: currentTitle,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async batchTranslate(options: {
    dryRun?: boolean;
    includeArchived?: boolean;
    pageSize?: number;
  } = {}): Promise<BatchTranslateResult> {
    const dryRun = Boolean(options.dryRun);
    const listed = await this.listConversations({
      pageSize: options.pageSize ?? 100,
      includeArchived: options.includeArchived ?? false,
    });
    const candidates = listed.conversations.filter(
      (view) =>
        view.currentTitle.trim() &&
        !view.locked &&
        view.needsTranslation &&
        view.status !== "translated",
    );
    const summaryCandidates = candidates.map((view) => ({ id: view.id, title: view.currentTitle }));
    if (dryRun) {
      return {
        dryRun: true,
        total: candidates.length,
        translated: 0,
        failed: 0,
        candidates: summaryCandidates,
        results: [],
      };
    }

    const results: TitleTranslateResult[] = [];
    let translated = 0;
    let failed = 0;
    for (const view of candidates) {
      const result = await this.translateTitle(view.id, { mode: "batch" });
      results.push(result);
      if (result.ok && !result.skipped) translated += 1;
      else if (!result.ok) failed += 1;
    }
    return {
      dryRun: false,
      total: candidates.length,
      translated,
      failed,
      candidates: summaryCandidates,
      results,
    };
  }

  async restoreOriginalTitle(
    conversationId: string,
    options: { lock?: boolean } = {},
  ): Promise<TitleTranslateResult> {
    const cid = conversationId.trim();
    const lock = options.lock !== false;
    const record = this.store.records[cid];
    if (!record?.originalTitle) {
      return { ok: false, conversationId: cid, error: "没有可还原的原始标题记录" };
    }
    try {
      await this.api.updateConversation(cid, { title: record.originalTitle });
      const updated: TitleRecord = {
        ...record,
        translatedTitle: "",
        locked: lock,
        updatedAt: this.now().toISOString(),
      };
      this.store.records[cid] = updated;
      this.persist();
      return {
        ok: true,
        conversationId: cid,
        originalTitle: updated.originalTitle,
        record: { ...updated },
      };
    } catch (error) {
      return {
        ok: false,
        conversationId: cid,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async setCustomTitle(
    conversationId: string,
    title: string,
    options: { lock?: boolean } = {},
  ): Promise<TitleTranslateResult> {
    const cid = conversationId.trim();
    const cleaned = String(title ?? "").replace(/\s+/g, " ").trim();
    if (!cid || !cleaned) {
      return { ok: false, conversationId: cid, error: "标题不能为空" };
    }
    const lock = options.lock !== false;
    const existing = this.store.records[cid];
    let originalTitle = existing?.originalTitle || "";
    if (!originalTitle) {
      try {
        const conversation = await this.api.getConversation(cid);
        const current = extractConversationTitle(conversation);
        if (current && current !== cleaned) originalTitle = current;
      } catch {
        // best-effort capture
      }
    }
    try {
      await this.api.updateConversation(cid, { title: cleaned });
      const record: TitleRecord = {
        originalTitle: originalTitle || cleaned,
        translatedTitle: cleaned,
        locked: lock,
        mode: "manual",
        updatedAt: this.now().toISOString(),
      };
      this.store.records[cid] = record;
      this.persist();
      return {
        ok: true,
        conversationId: cid,
        originalTitle: record.originalTitle,
        translatedTitle: cleaned,
        record: { ...record },
      };
    } catch (error) {
      return {
        ok: false,
        conversationId: cid,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async setLocked(
    conversationId: string,
    locked: boolean,
  ): Promise<{ ok: boolean; conversationId: string; locked: boolean; error?: string }> {
    const cid = conversationId.trim();
    if (!cid) return { ok: false, conversationId: cid, locked: Boolean(locked), error: "缺少 conversationId" };
    let record = this.store.records[cid];
    if (!record) {
      let currentTitle = "";
      try {
        currentTitle = extractConversationTitle(await this.api.getConversation(cid));
      } catch {
        // allow locking even if lookup fails
      }
      record = {
        originalTitle: currentTitle,
        translatedTitle: "",
        locked: Boolean(locked),
        mode: "manual",
        updatedAt: this.now().toISOString(),
      };
    } else {
      record = { ...record, locked: Boolean(locked), updatedAt: this.now().toISOString() };
    }
    this.store.records[cid] = record;
    this.persist();
    return { ok: true, conversationId: cid, locked: record.locked };
  }

  // ---- Automatic watcher ----

  startWatcher(): void {
    if (this.started) return;
    this.started = true;
    try {
      fs.mkdirSync(getTitleQueueDir(), { recursive: true });
    } catch {
      // ignore
    }
    this.drainTitleQueue();
    this.pollTimer = setInterval(() => this.drainTitleQueue(), this.queuePollMs);
    this.pollTimer.unref?.();
  }

  stopWatcher(): void {
    this.started = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    for (const timer of this.autoTimers.values()) clearTimeout(timer);
    this.autoTimers.clear();
  }

  drainTitleQueue(): string[] {
    const queueDir = getTitleQueueDir();
    if (!fs.existsSync(queueDir)) return [];
    const scheduled: string[] = [];
    let entries: string[];
    try {
      entries = fs.readdirSync(queueDir).filter((name) => name.endsWith(".json"));
    } catch {
      return [];
    }
    for (const name of entries) {
      const full = path.join(queueDir, name);
      const fallbackCid = name.slice(0, -".json".length);
      let cid = fallbackCid;
      try {
        const raw = JSON.parse(fs.readFileSync(full, "utf8")) as { conversationId?: string };
        if (typeof raw?.conversationId === "string" && raw.conversationId.trim()) {
          cid = raw.conversationId.trim();
        }
      } catch {
        // ignore malformed queue file content, still use filename
      }
      try {
        fs.rmSync(full, { force: true });
      } catch {
        // ignore
      }
      if (cid) {
        this.scheduleAutoCheck(cid);
        scheduled.push(cid);
      }
    }
    return scheduled;
  }

  private scheduleAutoCheck(conversationId: string): void {
    if (this.autoTimers.has(conversationId)) return;
    this.scheduleAutoAttempt(conversationId, this.debounceMs, 0);
  }

  private scheduleAutoAttempt(conversationId: string, delayMs: number, attempt: number): void {
    const timer = setTimeout(() => {
      this.autoTimers.delete(conversationId);
      void this.handleAutoCheck(conversationId, attempt).catch(() => undefined);
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.autoTimers.set(conversationId, timer);
  }

  async handleAutoCheck(conversationId: string, attempt = 0): Promise<TitleTranslateResult> {
    if (!this.store.settings.autoTranslateTitles) {
      return {
        ok: true,
        skipped: true,
        reason: "auto-disabled",
        conversationId,
      };
    }
    const result = await this.translateTitle(conversationId, { mode: "auto" });
    if (result.ok && result.skipped && result.reason === "empty-title" && attempt === 0) {
      this.scheduleAutoAttempt(conversationId, this.retryDelayMs, attempt + 1);
    }
    return result;
  }

  dispose(): void {
    this.stopWatcher();
  }
}

export function getTitleQueuePaths(): { bridgeDir: string; queueDir: string } {
  return { bridgeDir: getBridgeDir(), queueDir: getTitleQueueDir() };
}
