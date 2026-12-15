import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getDataDir,
  readBridgeContext,
  readJsonFile,
  readLsRuntime,
  writeAtomicJson,
} from "./bridge.js";
import { engineClient, type TranslationEngine } from "./engine/client.js";
import {
  extractThoughtSections,
  needsTranslation,
  translateMarkdown,
} from "./markdown-translator.js";
import type { ThoughtEntry, ThoughtSection, ThoughtSnapshot, ThoughtTurn } from "./types.js";

interface CacheEntry {
  translated: string;
  updatedAt: string;
}

interface CacheDiskData {
  version?: number;
  entries?: Record<string, CacheEntry | string>;
}

interface RawTranscriptRow {
  type?: string;
  step_index?: number;
  created_at?: string;
  model?: string;
  content?: string | null;
  thinking?: string | null;
  truncated_fields?: string[];
  tool_calls?: Array<{ name?: string }>;
}

interface TurnPromptContext {
  turnId: string;
  turnIndex: number;
  userStepIndex?: number;
  userPrompt: string;
  userCreatedAt?: string;
}

interface ParsedPlannerRow {
  stepIndex: number;
  createdAt?: string;
  model?: string;
  thinking: string;
  toolNames: string[];
  turn: TurnPromptContext;
}

export function extractUserPromptText(rawContent: string): string {
  const source = String(rawContent ?? "").replace(/\r\n?/g, "\n").trim();
  if (!source) return "";
  const reqMatch = source.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch) {
    return reqMatch[1].trim();
  }
  return source
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
    .replace(/<\/?USER_REQUEST>/gi, "")
    .trim();
}

export interface ThoughtTranslatorOptions {
  dataDir?: string;
  engine?: TranslationEngine;
  now?: () => Date;
  maxCacheEntries?: number;
  transcriptPathOverride?: string;
}

export interface SnapshotOptions {
  translate?: boolean;
  maxSteps?: number;
}

class MissingCacheError extends Error {
  constructor() {
    super("缺少缓存的译文");
  }
}

const DEFAULT_MAX_CACHE = 5000;

function safePrefix(prefix: string, text: string): string {
  const hash = crypto.createHash("sha256").update(text, "utf8").digest("hex");
  return `${prefix}:${hash}`;
}

function cacheKey(text: string): string {
  const normalized = text.trim();
  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex");
}

export class ThoughtTranslator {
  readonly dataDir: string;
  private readonly cachePath: string;
  private readonly engine: TranslationEngine;
  private readonly now: () => Date;
  private readonly maxCacheEntries: number;
  private readonly transcriptPathOverride?: string;
  private cache = new Map<string, CacheEntry>();

  constructor(options: ThoughtTranslatorOptions = {}) {
    this.dataDir = options.dataDir || getDataDir();
    this.cachePath = path.join(this.dataDir, "thought-cache.json");
    this.engine = options.engine || engineClient;
    this.now = options.now || (() => new Date());
    this.maxCacheEntries = Math.max(1, options.maxCacheEntries ?? DEFAULT_MAX_CACHE);
    this.transcriptPathOverride = options.transcriptPathOverride;
    this.loadCache();
  }

  private loadCache(): void {
    const parsed = readJsonFile<CacheDiskData>(this.cachePath);
    if (!parsed || typeof parsed !== "object" || !parsed.entries) return;
    const entries = Object.entries(parsed.entries);
    for (const [key, value] of entries) {
      if (typeof value === "string" && value.trim()) {
        this.cache.set(key, { translated: value, updatedAt: this.now().toISOString() });
      } else if (
        value &&
        typeof value === "object" &&
        typeof (value as CacheEntry).translated === "string" &&
        (value as CacheEntry).translated.trim()
      ) {
        this.cache.set(key, {
          translated: (value as CacheEntry).translated,
          updatedAt: (value as CacheEntry).updatedAt || this.now().toISOString(),
        });
      }
    }
    while (this.cache.size > this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  private persistCache(): void {
    const entries: Record<string, CacheEntry> = {};
    for (const [key, value] of this.cache) entries[key] = value;
    writeAtomicJson(this.cachePath, { version: 1, entries }, 0o600);
  }

  private getCached(modelVersion: string, text: string): string | undefined {
    const key = safePrefix(modelVersion, text.trim());
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    // Refresh LRU ordering.
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.translated;
  }

  private setCached(modelVersion: string, text: string, translated: string): boolean {
    const key = safePrefix(modelVersion, text.trim());
    const existing = this.cache.get(key);
    if (existing && existing.translated === translated) {
      this.cache.delete(key);
      this.cache.set(key, existing);
      return false;
    }
    this.cache.delete(key);
    this.cache.set(key, { translated, updatedAt: this.now().toISOString() });
    while (this.cache.size > this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    return true;
  }

  getCacheCount(): number {
    return this.cache.size;
  }

  clearCache(): { cleared: boolean; cacheCount: number } {
    this.cache.clear();
    try {
      fs.rmSync(this.cachePath, { force: true });
    } catch {
      // ignore
    }
    return { cleared: true, cacheCount: 0 };
  }

  resolveTranscriptPaths(conversationId: string): {
    transcriptPath?: string;
    fullTranscriptPath?: string;
  } {
    if (this.transcriptPathOverride && fs.existsSync(this.transcriptPathOverride)) {
      const fullCandidate = path.join(path.dirname(this.transcriptPathOverride), "transcript_full.jsonl");
      return {
        transcriptPath: this.transcriptPathOverride,
        fullTranscriptPath: fs.existsSync(fullCandidate) ? fullCandidate : undefined,
      };
    }

    const cid = conversationId.trim();
    const candidates: string[] = [];
    const context = readBridgeContext(cid);
    if (context?.transcriptPath) candidates.push(context.transcriptPath);
    if (context?.artifactDirectoryPath) {
      candidates.push(path.join(context.artifactDirectoryPath, ".system_generated", "logs", "transcript.jsonl"));
      candidates.push(path.join(context.artifactDirectoryPath, "logs", "transcript.jsonl"));
    }

    const validCid = /^[A-Za-z0-9._-]+$/.test(cid) && !cid.includes("..");
    if (validCid) {
      const appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR?.trim() || readLsRuntime()?.appDataDir?.trim();
      if (appDataDir) {
        candidates.push(path.join(appDataDir, "brain", cid, ".system_generated", "logs", "transcript.jsonl"));
        candidates.push(
          path.join(appDataDir, "antigravity", "brain", cid, ".system_generated", "logs", "transcript.jsonl"),
        );
      }
      candidates.push(
        path.join(os.homedir(), ".gemini", "antigravity", "brain", cid, ".system_generated", "logs", "transcript.jsonl"),
      );
      candidates.push(
        path.join(
          os.homedir(),
          ".gemini",
          "antigravity-cli",
          "brain",
          cid,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        ),
      );
    }

    for (const candidate of candidates) {
      if (!candidate) continue;
      if (fs.existsSync(candidate)) {
        const fullCandidate = path.join(path.dirname(candidate), "transcript_full.jsonl");
        return {
          transcriptPath: candidate,
          fullTranscriptPath: fs.existsSync(fullCandidate) ? fullCandidate : undefined,
        };
      }
    }
    return {};
  }

  private readJsonLines(file: string): RawTranscriptRow[] {
    const rows: RawTranscriptRow[] = [];
    let content: string;
    try {
      content = fs.readFileSync(file, "utf8");
    } catch {
      return rows;
    }
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as RawTranscriptRow;
        if (parsed && typeof parsed === "object") rows.push(parsed);
      } catch {
        // Ignore partial/corrupted lines.
      }
    }
    return rows;
  }

  private parsePlannerRows(
    transcriptPath: string,
    fullTranscriptPath?: string,
  ): ParsedPlannerRow[] {
    const rows = this.readJsonLines(transcriptPath);
    let fullByStep: Map<number, RawTranscriptRow> | undefined;
    let fullPlannerRows: RawTranscriptRow[] | undefined;
    let fullUserRows: RawTranscriptRow[] | undefined;

    const loadFull = () => {
      if (!fullTranscriptPath) return;
      if (fullByStep) return;
      fullByStep = new Map();
      fullPlannerRows = [];
      fullUserRows = [];
      for (const row of this.readJsonLines(fullTranscriptPath)) {
        if (typeof row.step_index === "number" && Number.isSafeInteger(row.step_index)) {
          fullByStep.set(row.step_index, row);
        }
        if (row.type === "PLANNER_RESPONSE") {
          fullPlannerRows.push(row);
        } else if (row.type === "USER_INPUT") {
          fullUserRows.push(row);
        }
      }
    };

    const result: ParsedPlannerRow[] = [];
    let plannerIndex = 0;
    let userIndex = 0;
    let currentTurn: TurnPromptContext = {
      turnId: "turn-pre",
      turnIndex: 1,
      userPrompt: "",
    };

    for (const row of rows) {
      if (row.type === "USER_INPUT") {
        const fallbackUserIndex = userIndex;
        userIndex += 1;
        const userStepIndex =
          typeof row.step_index === "number" && Number.isSafeInteger(row.step_index)
            ? row.step_index
            : undefined;
        const truncatedFields = Array.isArray(row.truncated_fields) ? row.truncated_fields : [];
        let rawContent = typeof row.content === "string" ? row.content : "";
        if (truncatedFields.includes("content") || !rawContent.trim()) {
          loadFull();
          const fullRow =
            (userStepIndex !== undefined ? fullByStep?.get(userStepIndex) : undefined) ??
            fullUserRows?.[fallbackUserIndex];
          if (fullRow && typeof fullRow.content === "string" && fullRow.content.trim()) {
            rawContent = fullRow.content;
          }
        }
        currentTurn = {
          turnId: userStepIndex !== undefined ? `turn-${userStepIndex}` : `turn-user-${fallbackUserIndex}`,
          turnIndex: userIndex,
          userStepIndex,
          userPrompt: extractUserPromptText(rawContent),
          userCreatedAt: typeof row.created_at === "string" ? row.created_at : undefined,
        };
        continue;
      }

      if (row.type !== "PLANNER_RESPONSE") continue;
      const fallbackStepIndex = plannerIndex;
      plannerIndex += 1;
      const stepIndex =
        typeof row.step_index === "number" && Number.isSafeInteger(row.step_index)
          ? row.step_index
          : fallbackStepIndex;

      const truncatedFields = Array.isArray(row.truncated_fields) ? row.truncated_fields : [];
      let thinking = typeof row.thinking === "string" ? row.thinking : "";
      if (truncatedFields.includes("thinking") || !thinking.trim()) {
        loadFull();
        const fullRow =
          fullByStep?.get(stepIndex) ?? fullPlannerRows?.[fallbackStepIndex] ?? undefined;
        if (fullRow && typeof fullRow.thinking === "string" && fullRow.thinking.trim()) {
          thinking = fullRow.thinking;
        }
      }
      if (!thinking.trim()) continue;

      const toolNames = Array.isArray(row.tool_calls)
        ? row.tool_calls
            .map((call) => (typeof call?.name === "string" ? call.name.trim() : ""))
            .filter(Boolean)
        : [];
      result.push({
        stepIndex,
        createdAt: typeof row.created_at === "string" ? row.created_at : undefined,
        model: typeof row.model === "string" ? row.model : undefined,
        thinking,
        toolNames,
        turn: currentTurn,
      });
    }
    return result;
  }

  async getSnapshot(
    conversationId: string,
    options: SnapshotOptions = {},
  ): Promise<ThoughtSnapshot> {
    return this.buildSnapshot(conversationId, {
      translate: options.translate !== false,
      maxSteps: options.maxSteps,
      bypassCache: false,
    });
  }

  async retranslate(conversationId: string, options: SnapshotOptions = {}): Promise<ThoughtSnapshot> {
    return this.buildSnapshot(conversationId, {
      translate: true,
      maxSteps: options.maxSteps,
      bypassCache: true,
    });
  }

  private async buildSnapshot(
    conversationId: string,
    options: { translate: boolean; maxSteps?: number; bypassCache: boolean },
  ): Promise<ThoughtSnapshot> {
    const cid = conversationId.trim();
    const { transcriptPath, fullTranscriptPath } = this.resolveTranscriptPaths(cid);
    if (!transcriptPath) {
      return {
        conversationId: cid,
        status: "empty",
        totalSteps: 0,
        entries: [],
        turns: [],
        error: cid ? "未找到该对话的 transcript.jsonl" : "缺少 conversationId",
      };
    }

    const plannerRows = this.parsePlannerRows(transcriptPath, fullTranscriptPath);
    const allItems = plannerRows.map((row) => ({
      turn: row.turn,
      entry: {
        stepIndex: row.stepIndex,
        createdAt: row.createdAt,
        model: row.model,
        toolNames: row.toolNames,
        sections: extractThoughtSections(row.thinking).map((section) => ({
          originalHeading: section.heading,
          translatedHeading: section.heading && !needsTranslation(section.heading) ? section.heading : "",
          originalBody: section.body,
          translatedBody: section.body && !needsTranslation(section.body) ? section.body : "",
          state: "original" as ThoughtSection["state"],
        })),
      } satisfies ThoughtEntry,
    }));

    const totalSteps = allItems.length;
    if (totalSteps === 0) {
      return {
        conversationId: cid,
        status: "empty",
        totalSteps: 0,
        entries: [],
        turns: [],
        transcriptPath,
      };
    }
    const maxSteps = options.maxSteps && options.maxSteps > 0 ? Math.trunc(options.maxSteps) : 100;
    const retainedItems = totalSteps > maxSteps ? allItems.slice(-maxSteps) : allItems;
    const entries = retainedItems.map((item) => item.entry);

    let canTranslate = options.translate;
    let engineError: string | undefined;
    let modelVersion = "unknown";

    if (options.translate) {
      try {
        const prepared = await this.engine.prepare();
        modelVersion = prepared.modelVersion || "unknown";
        canTranslate = true;
      } catch (error) {
        canTranslate = false;
        engineError = error instanceof Error ? error.message : String(error);
        try {
          const status = await this.engine.status();
          modelVersion = status.modelVersion || "unknown";
        } catch {
          // ignore
        }
      }
    } else {
      try {
        const status = await this.engine.status();
        modelVersion = status.modelVersion || "unknown";
      } catch {
        // ignore
      }
    }

    let dirty = false;
    const flatSections: Array<{ section: ThoughtSection; headingNeeded: boolean; bodyNeeded: boolean }> = [];
    for (const entry of entries) {
      for (const section of entry.sections) {
        const headingNeeded = Boolean(section.originalHeading) && needsTranslation(section.originalHeading);
        const bodyNeeded = Boolean(section.originalBody) && needsTranslation(section.originalBody);
        if (!headingNeeded) section.translatedHeading = section.originalHeading;
        if (!bodyNeeded) section.translatedBody = section.originalBody;
        flatSections.push({ section, headingNeeded, bodyNeeded });
      }
    }

    // Stage A: translate headings first with high priority.
    const pendingHeadings = new Map<string, ThoughtSection[]>();
    for (const item of flatSections) {
      const { section, headingNeeded } = item;
      if (!headingNeeded) continue;
      const original = section.originalHeading;
      const cached = options.bypassCache ? undefined : this.getCached(modelVersion, original);
      if (cached) {
        section.translatedHeading = cached;
        continue;
      }
      const list = pendingHeadings.get(original) ?? [];
      list.push(section);
      pendingHeadings.set(original, list);
    }

    let headingFailure: string | undefined;
    if (pendingHeadings.size > 0) {
      const headingTexts = [...pendingHeadings.keys()];
      if (canTranslate) {
        try {
          const translations = await this.engine.translate(headingTexts, { priority: "high" });
          if (!Array.isArray(translations) || translations.length !== headingTexts.length) {
            throw new Error("标题译文数量不匹配");
          }
          headingTexts.forEach((original, index) => {
            const raw = translations[index];
            const translated = typeof raw === "string" ? raw.trim() : "";
            if (!translated) throw new Error("标题译文为空");
            if (this.setCached(modelVersion, original, translated)) dirty = true;
            for (const section of pendingHeadings.get(original) ?? []) {
              section.translatedHeading = translated;
            }
          });
        } catch (error) {
          headingFailure = error instanceof Error ? error.message : String(error);
        }
      } else if (options.translate && engineError) {
        headingFailure = engineError;
      }
    }

    // Stage B: translate markdown bodies with normal priority.
    for (const item of flatSections) {
      const { section, bodyNeeded, headingNeeded } = item;
      let bodyFailure: string | undefined;
      if (bodyNeeded) {
        try {
          const translatedBody = await translateMarkdown(section.originalBody, async (texts) => {
            const results: string[] = new Array(texts.length);
            const missing: Array<{ text: string; indices: number[] }> = [];
            const missingByText = new Map<string, { text: string; indices: number[] }>();
            texts.forEach((text, index) => {
              const cached = options.bypassCache ? undefined : this.getCached(modelVersion, text);
              if (cached !== undefined) {
                results[index] = cached;
                return;
              }
              if (!canTranslate) {
                throw new MissingCacheError();
              }
              let group = missingByText.get(text);
              if (!group) {
                group = { text, indices: [] };
                missingByText.set(text, group);
                missing.push(group);
              }
              group.indices.push(index);
            });
            if (missing.length > 0) {
              const translations = await this.engine.translate(
                missing.map((group) => group.text),
                { priority: "normal" },
              );
              if (!Array.isArray(translations) || translations.length !== missing.length) {
                throw new Error("正文译文数量不匹配");
              }
              missing.forEach((group, groupIndex) => {
                const raw = translations[groupIndex];
                const translated = typeof raw === "string" ? raw : "";
                if (!translated.trim()) throw new Error("正文译文为空");
                if (this.setCached(modelVersion, group.text, translated)) dirty = true;
                for (const index of group.indices) results[index] = translated;
              });
            }
            return results;
          });
          section.translatedBody = translatedBody;
        } catch (error) {
          if (error instanceof MissingCacheError) {
            bodyFailure = options.translate && engineError ? engineError : undefined;
          } else {
            bodyFailure = error instanceof Error ? error.message : String(error);
          }
        }
      }

      const failure = bodyFailure || headingFailure;
      if (failure) {
        section.state = "error";
        section.error = failure;
      } else if (!headingNeeded && !bodyNeeded) {
        section.state = "original";
      } else {
        const headingDone = !headingNeeded || Boolean(section.translatedHeading);
        const bodyDone = !bodyNeeded || Boolean(section.translatedBody);
        if (headingDone && bodyDone) {
          section.state = "translated";
        } else {
          section.state = "translating";
        }
      }
    }

    if (dirty) this.persistCache();

    let status: ThoughtSnapshot["status"] = "ready";
    for (const entry of entries) {
      for (const section of entry.sections) {
        if (section.state === "error") status = "error";
      }
    }
    if (status !== "error") {
      for (const entry of entries) {
        for (const section of entry.sections) {
          if (section.state === "translating") {
            status = "translating";
            break;
          }
        }
        if (status === "translating") break;
      }
    }

    const turns: ThoughtTurn[] = [];
    const turnMap = new Map<string, ThoughtTurn>();
    for (const item of retainedItems) {
      let group = turnMap.get(item.turn.turnId);
      if (!group) {
        group = {
          turnId: item.turn.turnId,
          turnIndex: item.turn.turnIndex,
          userStepIndex: item.turn.userStepIndex,
          userPrompt: item.turn.userPrompt,
          userCreatedAt: item.turn.userCreatedAt,
          entries: [],
        };
        turnMap.set(item.turn.turnId, group);
        turns.push(group);
      }
      group.entries.push(item.entry);
    }

    return {
      conversationId: cid,
      status,
      totalSteps,
      entries,
      turns,
      transcriptPath,
      error: status === "error" ? engineError || "部分思维链翻译失败" : undefined,
    };
  }
}
