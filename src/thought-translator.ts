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
import type {
  ThoughtEntry,
  ThoughtSection,
  ThoughtSnapshot,
  ThoughtTurn,
  TrajectoryFocusGroup,
  TrajectoryItem,
  TrajectoryThinkingItem,
  TrajectoryToolItem,
} from "./types.js";

interface CacheEntry {
  translated: string;
  updatedAt: string;
}

interface CacheDiskData {
  version?: number;
  entries?: Record<string, CacheEntry | string>;
}

interface RawToolCall {
  id?: string;
  name?: string;
  args?: Record<string, unknown> | string;
}

interface RawTranscriptRow {
  type?: string;
  step_index?: number;
  created_at?: string;
  model?: string;
  status?: string;
  error?: string | null;
  content?: string | null;
  thinking?: string | null;
  truncated_fields?: string[];
  tool_calls?: RawToolCall[];
}

interface TurnPromptContext {
  turnId: string;
  turnIndex: number;
  userStepIndex?: number;
  userPrompt: string;
  userCreatedAt?: string;
}

interface ParsedGenericOutput {
  createdAtMs?: number;
  completedAtMs?: number;
  durationSec?: number;
  exitCode?: number;
  failed: boolean;
  taskId?: string;
  taskCompleted?: boolean;
  outputBody: string;
}

interface ParsedToolCall {
  name: string;
  args: Record<string, unknown>;
  output?: ParsedGenericOutput;
}

interface ParsedPlannerRow {
  stepIndex: number;
  createdAt?: string;
  createdAtMs?: number;
  model?: string;
  thinking: string;
  toolNames: string[];
  toolCalls: ParsedToolCall[];
  thinkingDurationSec?: number;
  activeFocusBeforeStep?: string;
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
  minStepIndex?: number;
  latestTurnOnly?: boolean;
  summaryOnly?: boolean;
  skipFinalTurn?: boolean;
  transcriptPathOverride?: string;
  artifactDirectoryPathOverride?: string;
}

class MissingCacheError extends Error {
  constructor() {
    super("缺少缓存的译文");
  }
}

const DEFAULT_MAX_CACHE = 5000;
const DEFAULT_MAX_STEPS = 200;

function safePrefix(prefix: string, text: string): string {
  const hash = crypto.createHash("sha256").update(text, "utf8").digest("hex");
  return `${prefix}:${hash}`;
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : undefined;
}

function decodeScalarOrJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  const first = trimmed[0];
  if (
    first === '"' ||
    first === "{" ||
    first === "[" ||
    trimmed === "true" ||
    trimmed === "false" ||
    trimmed === "null" ||
    /^-?\d+(?:\.\d+)?$/.test(trimmed)
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

export function decodeToolArgs(rawArgs: unknown): Record<string, unknown> {
  let obj: unknown = rawArgs;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      return {};
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const decoded: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj as Record<string, unknown>)) {
    decoded[key] = decodeScalarOrJson(val);
  }
  return decoded;
}

function normalizeArgKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, "");
}

function getArg(args: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (key in args && args[key] !== undefined && args[key] !== null) {
      return args[key];
    }
  }
  const normalizedTargets = keys.map(normalizeArgKey);
  for (const [argKey, argVal] of Object.entries(args)) {
    if (argVal === undefined || argVal === null) continue;
    const norm = normalizeArgKey(argKey);
    if (normalizedTargets.includes(norm)) return argVal;
  }
  return undefined;
}

function getArgString(args: Record<string, unknown>, ...keys: string[]): string {
  const val = getArg(args, ...keys);
  if (typeof val === "string") return val.trim();
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  return "";
}

function getArgNumber(args: Record<string, unknown>, ...keys: string[]): number | undefined {
  const val = getArg(args, ...keys);
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && /^-?\d+(?:\.\d+)?$/.test(val.trim())) {
    const num = Number(val.trim());
    return Number.isFinite(num) ? num : undefined;
  }
  return undefined;
}

function extractBasename(filePath: string): string {
  const cleaned = filePath.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

function formatLineRange(start?: number, end?: number): string | undefined {
  if (start !== undefined && start > 0 && end !== undefined && end >= start) {
    return end === start ? `#L${start}` : `#L${start}-${end}`;
  }
  if (start !== undefined && start > 0) {
    return `#L${start}`;
  }
  return undefined;
}

function cleanTrajectoryLabel(raw: string): string {
  let value = String(raw ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!value) return "";
  const pairs: Array<[string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ["“", "”"],
    ["「", "」"],
  ];
  for (const [open, close] of pairs) {
    if (value.length > 2 && value.startsWith(open) && value.endsWith(close)) {
      value = value.slice(open.length, value.length - close.length).trim();
    }
  }
  value = value.replace(/[\s。．.]+$/u, "").trim();
  return value;
}

export function extractSummarySnippet(body: string, maxChars = 220): string {
  const withoutCode = String(body ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/```[\s\S]*?```/g, " ")
    .trim();
  if (!withoutCode) return "";

  const paragraphs = withoutCode
    .split(/\n{2,}/)
    .map((p) =>
      p
        .split("\n")
        .map((line) => line.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+|>\s*|#{1,6}\s+)/, "").trim())
        .filter(Boolean)
        .join(" ")
        .replace(/\s{2,}/g, " ")
        .trim(),
    )
    .filter(Boolean);

  const firstPara = paragraphs[0] || "";
  if (!firstPara) return "";
  if (firstPara.length <= maxChars) return firstPara;

  const sentenceMatch = firstPara.match(/^(.{30,}?[.!?。！？])(?:\s|$)/);
  if (sentenceMatch && sentenceMatch[1].length <= maxChars) {
    return sentenceMatch[1].trim();
  }

  const sliced = firstPara.slice(0, maxChars - 1);
  const lastSpace = sliced.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxChars * 0.6) ? sliced.slice(0, lastSpace) : sliced;
  return `${cut.replace(/[\s,;:，；：]+$/u, "").trimEnd()}…`;
}

function hasTruncatedToolArgs(toolCalls?: RawToolCall[]): boolean {
  if (!Array.isArray(toolCalls)) return false;
  return toolCalls.some((call) => {
    if (!call?.args) return false;
    if (typeof call.args === "string") return call.args.includes("<truncated ");
    return Object.values(call.args).some(
      (v) => typeof v === "string" && v.includes("<truncated "),
    );
  });
}

function parseGenericToolOutput(row: RawTranscriptRow): ParsedGenericOutput {
  const content = typeof row.content === "string" ? row.content : "";
  const normalized = content.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  let createdAtMs: number | undefined;
  let completedAtMs: number | undefined;
  let bodyStart = 0;

  for (let i = 0; i < Math.min(lines.length, 8); i += 1) {
    const line = lines[i];
    const createdMatch = line.match(/^Created At:\s*(.+)$/i);
    if (createdMatch) {
      createdAtMs = parseTimestampMs(createdMatch[1]);
      bodyStart = i + 1;
      continue;
    }
    const completedMatch = line.match(/^Completed At:\s*(.+)$/i);
    if (completedMatch) {
      completedAtMs = parseTimestampMs(completedMatch[1]);
      bodyStart = i + 1;
      continue;
    }
    if (line.trim() === "" && bodyStart === i) {
      bodyStart = i + 1;
      continue;
    }
    if (bodyStart > 0) break;
  }

  if (createdAtMs === undefined) {
    createdAtMs = parseTimestampMs(row.created_at);
  }
  let durationSec: number | undefined;
  if (createdAtMs !== undefined && completedAtMs !== undefined && completedAtMs >= createdAtMs) {
    durationSec = Math.round(((completedAtMs - createdAtMs) / 1000) * 100) / 100;
  }

  const outputBody = lines.slice(bodyStart).join("\n").trim();
  const exitMatch = normalized.match(/(?:Command\s+)?[Ee]xited with code (-?\d+)/);
  const exitCode = exitMatch ? Number(exitMatch[1]) : undefined;
  const rowFailed =
    row.status === "ERROR" ||
    (typeof row.error === "string" && row.error.trim().length > 0) ||
    (exitCode !== undefined && exitCode !== 0);

  const taskIdMatch = normalized.match(/(?:task\s*id|Task ID)\s*:\s*([^\s,)\]]+)/i);
  const taskId = taskIdMatch ? taskIdMatch[1].trim() : undefined;
  const taskCompleted =
    /(?:finished|completed|exited with code)/i.test(outputBody) &&
    !/still running|in progress/i.test(outputBody);

  return {
    createdAtMs,
    completedAtMs,
    durationSec,
    exitCode,
    failed: rowFailed,
    taskId,
    taskCompleted,
    outputBody,
  };
}

function classifyToolCall(
  call: ParsedToolCall,
  stepIndex: number,
  callIndex: number,
  createdAt: string | undefined,
  taskSummaryById: Map<string, string>,
):
  | { kind: "focus"; focusTitle: string }
  | { kind: "skip" }
  | { kind: "tool"; item: TrajectoryToolItem } {
  const toolName = call.name.trim();
  const lower = toolName.toLowerCase();
  const args = call.args;
  const output = call.output;
  const baseId = `step-${stepIndex}-tool-${callIndex}`;

  const makeTool = (
    fields: Omit<TrajectoryToolItem, "kind" | "id" | "stepIndex" | "callIndex" | "toolName" | "state" | "createdAt">,
  ): { kind: "tool"; item: TrajectoryToolItem } => ({
    kind: "tool",
    item: {
      kind: "tool",
      id: baseId,
      stepIndex,
      callIndex,
      toolName,
      createdAt,
      exitCode: output?.exitCode,
      failed: output?.failed || undefined,
      durationSec: output?.durationSec,
      state: "original",
      ...fields,
    },
  });

  if (lower === "update_focus") {
    const focusTitle = getArgString(args, "focus", "title", "summary");
    if (!focusTitle) return { kind: "skip" };
    return { kind: "focus", focusTitle };
  }

  if (lower === "update_steps") {
    const rawSteps = getArg(args, "steps");
    let title = "";
    if (Array.isArray(rawSteps)) {
      const inProgress = rawSteps.find(
        (s) => s && typeof s === "object" && (s as { status?: unknown }).status === "in_progress",
      ) as { title?: unknown } | undefined;
      const done = [...rawSteps]
        .reverse()
        .find((s) => s && typeof s === "object" && (s as { status?: unknown }).status === "done") as
        | { title?: unknown }
        | undefined;
      const candidate = inProgress?.title ?? done?.title;
      if (typeof candidate === "string") title = candidate.trim();
    }
    if (!title) title = getArgString(args, "toolSummary", "toolAction");
    if (!title) return { kind: "skip" };
    return makeTool({
      category: "task",
      verb: "已更新计划",
      originalSummary: title,
      translatedSummary: needsTranslation(title) ? undefined : title,
      needsTranslation: needsTranslation(title),
    });
  }

  if (lower === "run_command" || lower === "run_shell_command") {
    const summary = getArgString(args, "toolSummary", "toolAction", "Description");
    const cmdLine = getArgString(args, "CommandLine", "command").replace(/\s+/g, " ").trim();
    const cmdPreview = cmdLine.length > 100 ? `${cmdLine.slice(0, 99)}…` : cmdLine;
    if (output?.taskId && (summary || cmdPreview)) {
      taskSummaryById.set(output.taskId, summary || cmdPreview);
    }
    if (summary) {
      const translate = needsTranslation(summary);
      return makeTool({
        category: "command",
        verb: "已运行",
        originalSummary: summary,
        translatedSummary: translate ? undefined : summary,
        needsTranslation: translate,
      });
    }
    return makeTool({
      category: "command",
      verb: "已运行",
      targetLabel: cmdPreview || toolName,
      needsTranslation: false,
    });
  }

  if (
    lower === "read_file" ||
    lower === "view_file" ||
    lower === "view_file_outline" ||
    lower === "view_code_item"
  ) {
    const rawPath = getArgString(args, "Path", "AbsolutePath", "File", "targetFile");
    const targetLabel = rawPath ? extractBasename(rawPath) : toolName;
    const start = getArgNumber(args, "StartLine", "start_line");
    const end = getArgNumber(args, "EndLine", "end_line");
    return makeTool({
      category: "read",
      verb: "已阅读",
      targetLabel,
      lineRange: formatLineRange(start, end),
      needsTranslation: false,
    });
  }

  if (
    lower === "edit_file" ||
    lower === "replace_file_content" ||
    lower === "multi_replace_file_content"
  ) {
    const rawPath = getArgString(args, "Path", "TargetFile", "AbsolutePath");
    const targetLabel = rawPath ? extractBasename(rawPath) : toolName;
    const summary = getArgString(args, "toolSummary", "toolAction", "Description", "Instruction");
    const translate = Boolean(summary) && needsTranslation(summary);
    return makeTool({
      category: "edit",
      verb: "已编辑",
      targetLabel,
      originalSummary: summary || undefined,
      translatedSummary: summary && !translate ? summary : undefined,
      needsTranslation: translate,
    });
  }

  if (lower === "write_file" || lower === "write_to_file") {
    const rawPath = getArgString(args, "Path", "TargetFile", "AbsolutePath");
    const targetLabel = rawPath ? extractBasename(rawPath) : toolName;
    const summary = getArgString(args, "toolSummary", "toolAction", "Description");
    const translate = Boolean(summary) && needsTranslation(summary);
    return makeTool({
      category: "write",
      verb: "已写入",
      targetLabel,
      originalSummary: summary || undefined,
      translatedSummary: summary && !translate ? summary : undefined,
      needsTranslation: translate,
    });
  }

  if (lower === "list_dir") {
    const dir = getArgString(args, "DirectoryPath", "Path");
    return makeTool({
      category: "search",
      verb: "已列出",
      targetLabel: (dir ? extractBasename(dir) || dir : "") || toolName,
      needsTranslation: false,
    });
  }

  if (lower === "find_by_name") {
    const pattern = getArgString(args, "Pattern", "query");
    const dir = getArgString(args, "SearchDirectory", "Path");
    return makeTool({
      category: "search",
      verb: "已查找",
      targetLabel: pattern || (dir ? extractBasename(dir) || dir : "") || toolName,
      needsTranslation: false,
    });
  }

  if (lower === "grep_search") {
    const query = getArgString(args, "Query", "Pattern");
    return makeTool({
      category: "search",
      verb: "已搜索",
      targetLabel: query || toolName,
      needsTranslation: false,
    });
  }

  if (lower === "manage_task" || lower === "command_status" || lower === "send_command_input") {
    const action = getArgString(args, "Action").toLowerCase();
    const taskId = getArgString(args, "TaskId", "CommandId");
    let verb = "已检查任务";
    if (action === "kill") verb = "已终止任务";
    else if (action === "send_input" || lower === "send_command_input") verb = "已发送任务输入";
    else if (action === "list") verb = "已列出任务";
    else if (output?.taskCompleted) verb = "已完成任务";

    const linkedSummary = action !== "list" && taskId ? taskSummaryById.get(taskId) : undefined;
    const rawSummary = linkedSummary || getArgString(args, "toolSummary", "toolAction");
    if (rawSummary) {
      const translate = needsTranslation(rawSummary);
      return makeTool({
        category: "task",
        verb,
        originalSummary: rawSummary,
        translatedSummary: translate ? undefined : rawSummary,
        needsTranslation: translate,
      });
    }
    return makeTool({
      category: "task",
      verb,
      targetLabel: taskId || undefined,
      needsTranslation: false,
    });
  }

  if (lower === "search_web" || lower === "google_search") {
    const queriesVal = getArg(args, "queries");
    const firstQuery =
      Array.isArray(queriesVal) && typeof queriesVal[0] === "string" ? queriesVal[0].trim() : "";
    const summary = getArgString(args, "toolSummary", "toolAction", "query") || firstQuery;
    const translate = Boolean(summary) && needsTranslation(summary);
    return makeTool({
      category: "web",
      verb: "已搜索网页",
      originalSummary: summary || undefined,
      translatedSummary: summary && !translate ? summary : undefined,
      targetLabel: !summary ? toolName : undefined,
      needsTranslation: translate,
    });
  }

  if (lower === "browse" || lower === "read_url_content") {
    const summary = getArgString(args, "toolSummary", "toolAction");
    const urlsVal = getArg(args, "urls");
    const firstUrl =
      getArgString(args, "Url", "url") ||
      (Array.isArray(urlsVal) && typeof urlsVal[0] === "string" ? urlsVal[0].trim() : "");
    const translate = Boolean(summary) && needsTranslation(summary);
    return makeTool({
      category: "web",
      verb: "已浏览网页",
      originalSummary: summary || undefined,
      translatedSummary: summary && !translate ? summary : undefined,
      targetLabel: !summary ? firstUrl || toolName : undefined,
      needsTranslation: translate,
    });
  }

  if (lower === "invoke_subagent" || lower === "send_message" || lower === "manage_subagents") {
    const verb =
      lower === "invoke_subagent"
        ? "已启动子代理"
        : lower === "send_message"
          ? "已发送消息"
          : "已管理子代理";
    let summary = getArgString(args, "toolSummary", "toolAction");
    if (!summary && lower === "invoke_subagent") {
      const subs = getArg(args, "Subagents");
      if (Array.isArray(subs)) {
        const roles = subs
          .map((s) => (s && typeof s === "object" ? String((s as { Role?: unknown }).Role ?? "").trim() : ""))
          .filter(Boolean);
        if (roles.length > 0) summary = roles.join(", ");
      }
    }
    const translate = Boolean(summary) && needsTranslation(summary);
    return makeTool({
      category: "subagent",
      verb,
      originalSummary: summary || undefined,
      translatedSummary: summary && !translate ? summary : undefined,
      targetLabel: !summary ? toolName : undefined,
      needsTranslation: translate,
    });
  }

  if (lower === "call_mcp_tool" || lower.startsWith("mcp_")) {
    const serverName = getArgString(args, "ServerName");
    const mcpToolName = getArgString(args, "ToolName");
    const targetLabel =
      serverName && mcpToolName
        ? `${serverName}/${mcpToolName}`
        : mcpToolName || toolName;
    const summary = getArgString(args, "toolSummary", "toolAction");
    const translate = Boolean(summary) && needsTranslation(summary);
    return makeTool({
      category: "mcp",
      verb: "已调用",
      targetLabel,
      originalSummary: summary || undefined,
      translatedSummary: summary && !translate ? summary : undefined,
      needsTranslation: translate,
    });
  }

  const summary = getArgString(args, "toolSummary", "toolAction", "Description");
  if (summary) {
    const translate = needsTranslation(summary);
    return makeTool({
      category: "other",
      verb: "已执行",
      originalSummary: summary,
      translatedSummary: translate ? undefined : summary,
      needsTranslation: translate,
    });
  }

  return makeTool({
    category: "other",
    verb: "已执行",
    targetLabel: toolName,
    needsTranslation: false,
  });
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

  resolveTranscriptPaths(
    conversationId: string,
    overrides?: { transcriptPath?: string; artifactDirectoryPath?: string },
  ): {
    transcriptPath?: string;
    fullTranscriptPath?: string;
  } {
    if (overrides?.transcriptPath && fs.existsSync(overrides.transcriptPath)) {
      const fullCandidate = path.join(path.dirname(overrides.transcriptPath), "transcript_full.jsonl");
      return {
        transcriptPath: overrides.transcriptPath,
        fullTranscriptPath: fs.existsSync(fullCandidate) ? fullCandidate : undefined,
      };
    }

    if (this.transcriptPathOverride && fs.existsSync(this.transcriptPathOverride)) {
      const fullCandidate = path.join(path.dirname(this.transcriptPathOverride), "transcript_full.jsonl");
      return {
        transcriptPath: this.transcriptPathOverride,
        fullTranscriptPath: fs.existsSync(fullCandidate) ? fullCandidate : undefined,
      };
    }

    const cid = conversationId.trim();
    const candidates: string[] = [];
    if (overrides?.artifactDirectoryPath) {
      candidates.push(path.join(overrides.artifactDirectoryPath, ".system_generated", "logs", "transcript.jsonl"));
      candidates.push(path.join(overrides.artifactDirectoryPath, "logs", "transcript.jsonl"));
    }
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
    let activeFocusForTurn: string | undefined;
    let activePlanner: ParsedPlannerRow | undefined;
    let pendingToolCallCursor = 0;

    for (const row of rows) {
      if (row.type === "USER_INPUT") {
        activePlanner = undefined;
        pendingToolCallCursor = 0;
        activeFocusForTurn = undefined;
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

      if (row.type === "GENERIC") {
        if (activePlanner && pendingToolCallCursor < activePlanner.toolCalls.length) {
          let genericRow = row;
          const truncatedFields = Array.isArray(row.truncated_fields) ? row.truncated_fields : [];
          if (
            (truncatedFields.includes("content") || !row.content) &&
            typeof row.step_index === "number" &&
            Number.isSafeInteger(row.step_index)
          ) {
            loadFull();
            const fullGeneric = fullByStep?.get(row.step_index);
            if (fullGeneric) genericRow = fullGeneric;
          }
          const parsedOutput = parseGenericToolOutput(genericRow);
          activePlanner.toolCalls[pendingToolCallCursor].output = parsedOutput;
          if (
            pendingToolCallCursor === 0 &&
            activePlanner.thinking &&
            activePlanner.createdAtMs !== undefined &&
            parsedOutput.createdAtMs !== undefined
          ) {
            const diffMs = parsedOutput.createdAtMs - activePlanner.createdAtMs;
            if (diffMs >= 1000 && diffMs < 3600_000) {
              activePlanner.thinkingDurationSec = Math.round(diffMs / 1000);
            }
          }
          pendingToolCallCursor += 1;
        }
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
      let rawToolCalls = Array.isArray(row.tool_calls) ? row.tool_calls : [];

      const needFullThinking = truncatedFields.includes("thinking") || !thinking.trim();
      const needFullToolCalls =
        truncatedFields.includes("tool_calls") || hasTruncatedToolArgs(rawToolCalls);
      if (needFullThinking || needFullToolCalls) {
        loadFull();
        const fullRow =
          fullByStep?.get(stepIndex) ?? fullPlannerRows?.[fallbackStepIndex] ?? undefined;
        if (fullRow) {
          if (needFullThinking && typeof fullRow.thinking === "string" && fullRow.thinking.trim()) {
            thinking = fullRow.thinking;
          }
          if (needFullToolCalls && Array.isArray(fullRow.tool_calls) && fullRow.tool_calls.length > 0) {
            rawToolCalls = fullRow.tool_calls;
          }
        }
      }

      const parsedToolCalls: ParsedToolCall[] = rawToolCalls
        .filter((call) => typeof call?.name === "string" && call.name.trim())
        .map((call) => ({
          name: call.name!.trim(),
          args: decodeToolArgs(call.args),
        }));

      if (!thinking.trim() && parsedToolCalls.length === 0) {
        activePlanner = undefined;
        pendingToolCallCursor = 0;
        continue;
      }

      const createdAt = typeof row.created_at === "string" ? row.created_at : undefined;
      const parsedRow: ParsedPlannerRow = {
        stepIndex,
        createdAt,
        createdAtMs: parseTimestampMs(createdAt),
        model: typeof row.model === "string" ? row.model : undefined,
        thinking,
        toolNames: parsedToolCalls.map((call) => call.name),
        toolCalls: parsedToolCalls,
        activeFocusBeforeStep: activeFocusForTurn,
        turn: currentTurn,
      };

      for (const call of parsedToolCalls) {
        if (call.name.toLowerCase() === "update_focus") {
          const focus = getArgString(call.args, "focus", "title", "summary");
          if (focus) activeFocusForTurn = focus;
        }
      }

      result.push(parsedRow);
      activePlanner = parsedRow;
      pendingToolCallCursor = 0;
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
      minStepIndex: options.minStepIndex,
      latestTurnOnly: options.latestTurnOnly,
      summaryOnly: options.summaryOnly,
      skipFinalTurn: options.skipFinalTurn,
      transcriptPathOverride: options.transcriptPathOverride,
      artifactDirectoryPathOverride: options.artifactDirectoryPathOverride,
      bypassCache: false,
    });
  }

  async retranslate(conversationId: string, options: SnapshotOptions = {}): Promise<ThoughtSnapshot> {
    return this.buildSnapshot(conversationId, {
      translate: true,
      maxSteps: options.maxSteps,
      minStepIndex: options.minStepIndex,
      latestTurnOnly: options.latestTurnOnly,
      summaryOnly: options.summaryOnly,
      skipFinalTurn: options.skipFinalTurn,
      transcriptPathOverride: options.transcriptPathOverride,
      artifactDirectoryPathOverride: options.artifactDirectoryPathOverride,
      bypassCache: true,
    });
  }

  private async buildSnapshot(
    conversationId: string,
    options: {
      translate: boolean;
      maxSteps?: number;
      minStepIndex?: number;
      latestTurnOnly?: boolean;
      summaryOnly?: boolean;
      skipFinalTurn?: boolean;
      transcriptPathOverride?: string;
      artifactDirectoryPathOverride?: string;
      bypassCache: boolean;
    },
  ): Promise<ThoughtSnapshot> {
    const cid = conversationId.trim();
    const { transcriptPath, fullTranscriptPath } = this.resolveTranscriptPaths(cid, {
      transcriptPath: options.transcriptPathOverride,
      artifactDirectoryPath: options.artifactDirectoryPathOverride,
    });
    if (!transcriptPath) {
      return {
        conversationId: cid,
        status: "empty",
        totalSteps: 0,
        totalTrajectoryItems: 0,
        entries: [],
        turns: [],
        error: cid ? "未找到该对话的 transcript.jsonl" : "缺少 conversationId",
      };
    }

    const allPlannerRows = this.parsePlannerRows(transcriptPath, fullTranscriptPath);
    if (allPlannerRows.length === 0) {
      return {
        conversationId: cid,
        status: "empty",
        totalSteps: 0,
        totalTrajectoryItems: 0,
        entries: [],
        turns: [],
        transcriptPath,
      };
    }

    // Build task summary lookup across the full conversation before slicing.
    const taskSummaryById = new Map<string, string>();
    for (const row of allPlannerRows) {
      for (const call of row.toolCalls) {
        const lower = call.name.toLowerCase();
        if ((lower === "run_command" || lower === "run_shell_command") && call.output?.taskId) {
          const summary = getArgString(call.args, "toolSummary", "toolAction", "Description");
          const cmd = getArgString(call.args, "CommandLine", "command").replace(/\s+/g, " ").trim();
          const cmdPreview = cmd.length > 100 ? `${cmd.slice(0, 99)}…` : cmd;
          if (summary || cmdPreview) {
            taskSummaryById.set(call.output.taskId, summary || cmdPreview);
          }
        }
      }
    }

    let scopedRows = allPlannerRows;
    if (options.latestTurnOnly && scopedRows.length > 0) {
      const latestTurnId = scopedRows[scopedRows.length - 1].turn.turnId;
      scopedRows = scopedRows.filter((row) => row.turn.turnId === latestTurnId);
    }
    if (typeof options.minStepIndex === "number" && Number.isFinite(options.minStepIndex)) {
      scopedRows = scopedRows.filter((row) => row.stepIndex >= options.minStepIndex!);
    }
    if (scopedRows.length === 0) {
      return {
        conversationId: cid,
        status: "empty",
        totalSteps: 0,
        totalTrajectoryItems: 0,
        entries: [],
        turns: [],
        transcriptPath,
      };
    }

    if (options.skipFinalTurn && scopedRows.length > 0) {
      const latestRow = scopedRows[scopedRows.length - 1];
      if (latestRow.toolCalls.length === 0) {
        return {
          conversationId: cid,
          status: "empty",
          totalSteps: 0,
          totalTrajectoryItems: 0,
          entries: [],
          turns: [],
          transcriptPath,
          skippedFinalTurn: true,
          latestStepIndex: latestRow.stepIndex,
        };
      }
      scopedRows = scopedRows.filter((row) => row.toolCalls.length > 0);
    }

    const totalThinkingSteps = scopedRows.filter((row) => row.thinking.trim().length > 0).length;
    const maxSteps =
      options.maxSteps && options.maxSteps > 0 ? Math.trunc(options.maxSteps) : DEFAULT_MAX_STEPS;
    const retainedRows =
      scopedRows.length > maxSteps ? scopedRows.slice(-maxSteps) : scopedRows;

    const entries: ThoughtEntry[] = [];
    const turns: ThoughtTurn[] = [];
    const turnMap = new Map<
      string,
      {
        turn: ThoughtTurn;
        groups: Array<{
          group: TrajectoryFocusGroup;
          minTs?: number;
          maxTs?: number;
        }>;
      }
    >();

    const allSections: ThoughtSection[] = [];
    const allFocusGroups: TrajectoryFocusGroup[] = [];
    const allToolItems: TrajectoryToolItem[] = [];
    let totalRetainedItems = 0;

    for (const row of retainedRows) {
      let turnRecord = turnMap.get(row.turn.turnId);
      if (!turnRecord) {
        const turn: ThoughtTurn = {
          turnId: row.turn.turnId,
          turnIndex: row.turn.turnIndex,
          userStepIndex: row.turn.userStepIndex,
          userPrompt: row.turn.userPrompt,
          userCreatedAt: row.turn.userCreatedAt,
          entries: [],
          focusGroups: [],
        };
        turnRecord = { turn, groups: [] };
        turnMap.set(row.turn.turnId, turnRecord);
        turns.push(turn);
      }

      const ensureGroup = (focusTitle?: string, stepIndex?: number, createdAt?: string) => {
        const current = turnRecord!.groups[turnRecord!.groups.length - 1];
        if (!focusTitle) {
          if (current) return current;
          const seededTitle = row.activeFocusBeforeStep;
          const created: TrajectoryFocusGroup = {
            id: `${turnRecord!.turn.turnId}-focus-${turnRecord!.groups.length}`,
            stepIndex: stepIndex ?? row.stepIndex,
            originalTitle: seededTitle,
            translatedTitle:
              seededTitle && !needsTranslation(seededTitle)
                ? cleanTrajectoryLabel(seededTitle) || seededTitle
                : undefined,
            createdAt: createdAt ?? row.createdAt,
            items: [],
            state: seededTitle ? "original" : undefined,
          };
          const holder = { group: created, minTs: row.createdAtMs, maxTs: row.createdAtMs };
          turnRecord!.groups.push(holder);
          return holder;
        }

        if (current && current.group.items.length === 0 && !current.group.originalTitle) {
          current.group.originalTitle = focusTitle;
          current.group.translatedTitle = !needsTranslation(focusTitle)
            ? cleanTrajectoryLabel(focusTitle) || focusTitle
            : undefined;
          current.group.stepIndex = stepIndex ?? row.stepIndex;
          current.group.createdAt = createdAt ?? row.createdAt;
          current.group.state = "original";
          return current;
        }

        if (current && current.group.originalTitle === focusTitle) {
          return current;
        }

        const nextGroup: TrajectoryFocusGroup = {
          id: `${turnRecord!.turn.turnId}-focus-${turnRecord!.groups.length}`,
          stepIndex: stepIndex ?? row.stepIndex,
          originalTitle: focusTitle,
          translatedTitle: !needsTranslation(focusTitle)
            ? cleanTrajectoryLabel(focusTitle) || focusTitle
            : undefined,
          createdAt: createdAt ?? row.createdAt,
          items: [],
          state: "original",
        };
        const holder = { group: nextGroup, minTs: row.createdAtMs, maxTs: row.createdAtMs };
        turnRecord!.groups.push(holder);
        return holder;
      };

      const recordTs = (holder: { minTs?: number; maxTs?: number }, ts?: number) => {
        if (ts === undefined) return;
        if (holder.minTs === undefined || ts < holder.minTs) holder.minTs = ts;
        if (holder.maxTs === undefined || ts > holder.maxTs) holder.maxTs = ts;
      };

      const firstFocusCall = row.toolCalls.find((call) => call.name.toLowerCase() === "update_focus");
      if (firstFocusCall) {
        const focusTitle = getArgString(firstFocusCall.args, "focus", "title", "summary");
        if (focusTitle) {
          const holder = ensureGroup(focusTitle, row.stepIndex, row.createdAt);
          recordTs(holder, row.createdAtMs);
          recordTs(holder, firstFocusCall.output?.completedAtMs ?? firstFocusCall.output?.createdAtMs);
        }
      }

      if (row.thinking.trim()) {
        const sections: ThoughtSection[] = extractThoughtSections(row.thinking).map((section) => {
          const sec: ThoughtSection = {
            originalHeading: section.heading,
            translatedHeading: section.heading && !needsTranslation(section.heading) ? section.heading : "",
            originalBody: section.body,
            translatedBody: section.body && !needsTranslation(section.body) ? section.body : "",
            state: "original",
          };
          allSections.push(sec);
          return sec;
        });

        const entry: ThoughtEntry = {
          stepIndex: row.stepIndex,
          createdAt: row.createdAt,
          model: row.model,
          toolNames: row.toolNames,
          sections,
        };
        entries.push(entry);
        turnRecord.turn.entries.push(entry);

        const thinkingItem: TrajectoryThinkingItem = {
          kind: "thinking",
          id: `step-${row.stepIndex}-thinking`,
          stepIndex: row.stepIndex,
          createdAt: row.createdAt,
          model: row.model,
          durationSec: row.thinkingDurationSec,
          toolNames: row.toolNames,
          sections,
        };
        const holder = ensureGroup(undefined, row.stepIndex, row.createdAt);
        holder.group.items.push(thinkingItem);
        recordTs(holder, row.createdAtMs);
        totalRetainedItems += 1;
      }

      for (let callIndex = 0; callIndex < row.toolCalls.length; callIndex += 1) {
        const call = row.toolCalls[callIndex];
        const classified = classifyToolCall(
          call,
          row.stepIndex,
          callIndex,
          row.createdAt,
          taskSummaryById,
        );
        if (classified.kind === "skip") continue;
        if (classified.kind === "focus") {
          const holder = ensureGroup(classified.focusTitle, row.stepIndex, row.createdAt);
          recordTs(holder, row.createdAtMs);
          recordTs(holder, call.output?.completedAtMs ?? call.output?.createdAtMs);
          continue;
        }
        const holder = ensureGroup(undefined, row.stepIndex, row.createdAt);
        holder.group.items.push(classified.item);
        allToolItems.push(classified.item);
        recordTs(holder, row.createdAtMs);
        recordTs(holder, call.output?.createdAtMs);
        recordTs(holder, call.output?.completedAtMs);
        totalRetainedItems += 1;
      }
    }

    for (const record of turnMap.values()) {
      const nonEmptyGroups: TrajectoryFocusGroup[] = [];
      for (const holder of record.groups) {
        if (holder.group.items.length === 0) continue;
        if (holder.minTs !== undefined && holder.maxTs !== undefined && holder.maxTs > holder.minTs) {
          const diffMs = holder.maxTs - holder.minTs;
          if (diffMs >= 1000 && diffMs < 86_400_000) {
            holder.group.durationSec = Math.round(diffMs / 1000);
          }
        }
        nonEmptyGroups.push(holder.group);
        allFocusGroups.push(holder.group);
      }
      record.turn.focusGroups = nonEmptyGroups;
    }

    if (totalRetainedItems === 0 && totalThinkingSteps === 0) {
      return {
        conversationId: cid,
        status: "empty",
        totalSteps: 0,
        totalTrajectoryItems: 0,
        entries: [],
        turns: [],
        transcriptPath,
      };
    }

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

    // Stage A: translate headings, focus titles, and tool summaries together with high priority.
    const pendingHigh = new Map<string, Array<(translated: string) => void>>();
    const enqueueHigh = (original: string, apply: (translated: string) => void): boolean => {
      const cached = options.bypassCache ? undefined : this.getCached(modelVersion, original);
      if (cached) {
        apply(cached);
        return true;
      }
      const list = pendingHigh.get(original) ?? [];
      list.push(apply);
      pendingHigh.set(original, list);
      return false;
    };

    const flatSections: Array<{
      section: ThoughtSection;
      headingNeeded: boolean;
      bodyNeeded: boolean;
      summarySnippetNeeded: boolean;
    }> = [];
    for (const section of allSections) {
      const headingNeeded = Boolean(section.originalHeading) && needsTranslation(section.originalHeading);
      const rawBodyNeeded = Boolean(section.originalBody) && needsTranslation(section.originalBody);
      let bodyNeeded = rawBodyNeeded;
      let summarySnippetNeeded = false;

      if (!headingNeeded) section.translatedHeading = section.originalHeading;
      if (options.summaryOnly) {
        bodyNeeded = false;
        if (!section.originalHeading && section.originalBody) {
          const snippet = extractSummarySnippet(section.originalBody);
          if (snippet) {
            if (needsTranslation(snippet)) {
              summarySnippetNeeded = true;
              enqueueHigh(snippet, (translated) => {
                section.translatedBody = translated.trim();
              });
            } else {
              section.translatedBody = snippet;
            }
          }
        }
      } else if (!bodyNeeded) {
        section.translatedBody = section.originalBody;
      }

      flatSections.push({ section, headingNeeded, bodyNeeded, summarySnippetNeeded });
      if (headingNeeded) {
        enqueueHigh(section.originalHeading, (translated) => {
          section.translatedHeading = translated.trim();
        });
      }
    }

    for (const group of allFocusGroups) {
      const title = group.originalTitle;
      if (!title) continue;
      if (!needsTranslation(title)) {
        group.translatedTitle = cleanTrajectoryLabel(title) || title;
        group.state = "original";
        continue;
      }
      const hit = enqueueHigh(title, (translated) => {
        group.translatedTitle = cleanTrajectoryLabel(translated) || translated.trim();
        group.state = "translated";
      });
      if (!hit && !options.translate) {
        group.state = "original";
      }
    }

    for (const toolItem of allToolItems) {
      const summary = toolItem.originalSummary;
      if (!toolItem.needsTranslation || !summary) {
        toolItem.state = "original";
        continue;
      }
      const hit = enqueueHigh(summary, (translated) => {
        toolItem.translatedSummary = cleanTrajectoryLabel(translated) || translated.trim();
        toolItem.state = "translated";
      });
      if (!hit && !options.translate) {
        toolItem.state = "original";
      }
    }

    let highFailure: string | undefined;
    if (pendingHigh.size > 0) {
      const highTexts = [...pendingHigh.keys()];
      if (canTranslate) {
        try {
          const translations = await this.engine.translate(highTexts, { priority: "high" });
          if (!Array.isArray(translations) || translations.length !== highTexts.length) {
            throw new Error("摘要译文数量不匹配");
          }
          highTexts.forEach((original, index) => {
            const raw = translations[index];
            const translated = typeof raw === "string" ? raw.trim() : "";
            if (!translated) throw new Error("摘要译文为空");
            if (this.setCached(modelVersion, original, translated)) dirty = true;
            for (const apply of pendingHigh.get(original) ?? []) {
              apply(translated);
            }
          });
        } catch (error) {
          highFailure = error instanceof Error ? error.message : String(error);
        }
      } else if (options.translate && engineError) {
        highFailure = engineError;
      }
    }

    for (const group of allFocusGroups) {
      if (group.originalTitle && needsTranslation(group.originalTitle) && !group.translatedTitle) {
        if (options.translate && (highFailure || engineError)) {
          group.state = "error";
          group.error = highFailure || engineError;
        }
      }
    }

    for (const toolItem of allToolItems) {
      if (toolItem.needsTranslation && toolItem.originalSummary && !toolItem.translatedSummary) {
        if (options.translate && (highFailure || engineError)) {
          toolItem.state = "error";
          toolItem.error = highFailure || engineError;
        }
      }
    }

    // Stage B: translate markdown thinking bodies with normal priority.
    for (const item of flatSections) {
      const { section, bodyNeeded, headingNeeded, summarySnippetNeeded } = item;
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

      const needsSummaryBody = bodyNeeded || summarySnippetNeeded;
      const failure =
        bodyFailure ||
        ((headingNeeded && !section.translatedHeading) ||
        (summarySnippetNeeded && !section.translatedBody)
          ? highFailure
          : undefined);
      if (failure) {
        section.state = "error";
        section.error = failure;
      } else if (!headingNeeded && !needsSummaryBody) {
        section.state = "original";
      } else {
        const headingDone = !headingNeeded || Boolean(section.translatedHeading);
        const bodyDone = !needsSummaryBody || Boolean(section.translatedBody);
        if (headingDone && bodyDone) {
          section.state = "translated";
        } else {
          section.state = "translating";
        }
      }
    }

    if (dirty) this.persistCache();

    let status: ThoughtSnapshot["status"] = "ready";
    const hasError =
      allSections.some((s) => s.state === "error") ||
      allFocusGroups.some((g) => g.state === "error") ||
      allToolItems.some((t) => t.state === "error");
    if (hasError) {
      status = "error";
    } else {
      const hasTranslating =
        allSections.some((s) => s.state === "translating") ||
        allFocusGroups.some((g) => g.state === "translating") ||
        allToolItems.some((t) => t.state === "translating");
      if (hasTranslating) status = "translating";
    }

    return {
      conversationId: cid,
      status,
      totalSteps: totalThinkingSteps,
      totalTrajectoryItems: totalRetainedItems,
      entries,
      turns,
      transcriptPath,
      error: status === "error" ? highFailure || engineError || "部分轨迹翻译失败" : undefined,
    };
  }
}
