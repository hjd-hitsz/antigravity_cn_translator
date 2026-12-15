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

export function readLsRuntime(): LsRuntimeInfo | undefined {
  return readJsonFile<LsRuntimeInfo>(getLsRuntimePath());
}

export function getActiveConversationId(explicit?: string): string | undefined {
  return (
    explicit?.trim() ||
    process.env.ANTIGRAVITY_CONVERSATION_ID?.trim() ||
    readBridgeContext()?.conversationId?.trim() ||
    undefined
  );
}
