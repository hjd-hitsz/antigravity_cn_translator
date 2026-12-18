import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BridgeContext, LsRuntimeInfo } from "./types.js";

export function getDataDir(): string {
  return (
    process.env.CN_TRANSLATOR_DATA_DIR ||
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), ".antigravity-cn-translator", "data")
  );
}

export function getBridgeDir(): string {
  return process.env.CN_TRANSLATOR_BRIDGE_DIR || path.join(getDataDir(), "bridge");
}

export function getPluginRootDir(): string {
  return path.resolve(
    process.env.CN_TRANSLATOR_PLUGIN_ROOT || process.env.PLUGIN_ROOT || path.resolve(import.meta.dirname, ".."),
  );
}

export function getConversationsBridgeDir(): string {
  return path.join(getBridgeDir(), "conversations");
}

export function getTitleQueueDir(): string {
  return path.join(getBridgeDir(), "title-queue");
}

export function getLsRuntimePath(): string {
  return path.join(getBridgeDir(), "ls-runtime.json");
}

export function getInlineSettingsPath(dataDir?: string): string {
  return path.join(dataDir || getDataDir(), "inline-settings.json");
}

export function getInlineServicePath(bridgeDir?: string): string {
  return path.join(bridgeDir || getBridgeDir(), "inline-service.json");
}

export function getInlineStateDir(bridgeDir?: string): string {
  return path.join(bridgeDir || getBridgeDir(), "inline-state");
}

export function writeAtomicJson(target: string, data: unknown, mode?: number): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", mode !== undefined ? { mode } : undefined);
  try {
    fs.renameSync(tmp, target);
  } catch {
    fs.rmSync(target, { force: true });
    fs.renameSync(tmp, target);
  }
  if (mode !== undefined) {
    try {
      fs.chmodSync(target, mode);
    } catch {
      // Best-effort on platforms without POSIX permissions.
    }
  }
}

export function readJsonFile<T>(file: string): T | undefined {
  try {
    if (!fs.existsSync(file)) return undefined;
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export function readBridgeContext(conversationId?: string): BridgeContext | undefined {
  const dir = getBridgeDir();
  const file = conversationId
    ? path.join(dir, "conversations", `${conversationId}.json`)
    : path.join(dir, "latest.json");
  return readJsonFile<BridgeContext>(file);
}

export function listBridgeContexts(): BridgeContext[] {
  const convDir = getConversationsBridgeDir();
  if (!fs.existsSync(convDir)) return [];
  const contexts: BridgeContext[] = [];
  for (const name of fs.readdirSync(convDir)) {
    if (!name.endsWith(".json")) continue;
    const parsed = readJsonFile<BridgeContext>(path.join(convDir, name));
    if (parsed && typeof parsed.conversationId === "string") contexts.push(parsed);
  }
  return contexts.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
}

export function extractAppDataDirFromBrainPath(filePath?: string): string | undefined {
  const raw = String(filePath ?? "").trim();
  if (!raw) return undefined;

  const sep = raw.includes("\\") && !raw.includes("/") ? "\\" : raw.includes("\\") ? "\\" : "/";
  let prefix = "";
  let rest = raw;

  const uncMatch = raw.match(/^(?:\\\\|\/\/)([^\\/]+)[\\/]([^\\/]+)(?:[\\/](.*))?$/);
  if (uncMatch) {
    prefix = `${sep}${sep}${uncMatch[1]}${sep}${uncMatch[2]}${sep}`;
    rest = uncMatch[3] ?? "";
  } else {
    const driveMatch = raw.match(/^([A-Za-z]:)([\\/])(.*)$/);
    if (driveMatch) {
      prefix = `${driveMatch[1]}${sep}`;
      rest = driveMatch[3] ?? "";
    } else if (raw.startsWith("/") || raw.startsWith("\\")) {
      prefix = sep;
      rest = raw.replace(/^[\\/]+/, "");
    }
  }

  const segments = rest.split(/[\\/]+/).filter(Boolean);
  let brainIdx = -1;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (segments[i].toLowerCase() === "brain") {
      brainIdx = i;
      break;
    }
  }
  if (brainIdx < 1 || brainIdx >= segments.length - 1) return undefined;

  return `${prefix}${segments.slice(0, brainIdx).join(sep)}`;
}

export function readLsRuntime(): LsRuntimeInfo | undefined {
  return readJsonFile<LsRuntimeInfo>(getLsRuntimePath());
}

export function writeLsRuntime(info: LsRuntimeInfo): void {
  writeAtomicJson(getLsRuntimePath(), info, 0o600);
}

export function getActiveConversationId(explicit?: string): string | undefined {
  return (
    explicit?.trim() ||
    process.env.ANTIGRAVITY_CONVERSATION_ID?.trim() ||
    readBridgeContext()?.conversationId?.trim() ||
    undefined
  );
}
