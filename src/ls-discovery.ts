import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  extractAppDataDirFromBrainPath,
  listBridgeContexts,
  readBridgeContext,
  readLsRuntime,
} from "./bridge.js";
import type { BridgeContext, LsRuntimeInfo } from "./types.js";

export interface ConversationServiceConfig {
  baseUrl: string;
  csrfToken: string;
  protocol: "http" | "https";
  hostname: string;
  port: number;
  explicitProtocol?: boolean;
  source?: "env" | "runtime-file" | "daemon-file";
  pid?: number;
  appDataDir?: string;
}

export interface NormalizeConfigMeta {
  source?: "env" | "runtime-file" | "daemon-file";
  pid?: number;
  appDataDir?: string;
}

export interface DaemonDiscoveryRecord {
  filePath: string;
  appDataDir: string;
  pid: number;
  httpPort?: number;
  httpsPort?: number;
  fallbackPort?: number;
  address?: string;
  csrfToken: string;
  lsVersion?: string;
  mtimeMs: number;
  dirPriority?: number;
}

export interface CandidateDaemonDir {
  daemonDir: string;
  appDataDir: string;
  priority: number;
}

export interface ScanDaemonResult {
  records: DaemonDiscoveryRecord[];
  scannedDirs: string[];
  totalFiles: number;
  skippedDeadPids: number;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const AUTHORITY_RE = /^(127\.0\.0\.1|localhost|\[::1\]|::1):([1-9]\d{0,4})$/i;
const DAEMON_FILE_RE = /^(?:hub|ls)_[A-Za-z0-9._-]+\.json$/i;

function validPort(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 65535
    ? value
    : undefined;
}

export function normalizeConversationServiceConfig(
  lsAddress: string | undefined,
  csrfToken: string | undefined,
  meta?: NormalizeConfigMeta,
): ConversationServiceConfig | undefined {
  const rawAddress = String(lsAddress ?? "").trim();
  const token = String(csrfToken ?? "").trim();
  if (!rawAddress || !token) return undefined;
  if (/[\s\x00-\x1f\x7f\\]/.test(rawAddress)) return undefined;
  if (/[\s\r\n\x00-\x1f\x7f]/.test(token)) return undefined;

  let protocol: "http" | "https" = "http";
  let explicitProtocol = false;
  let authority = rawAddress;

  if (/^http:\/\//i.test(rawAddress)) {
    protocol = "http";
    explicitProtocol = true;
    authority = rawAddress.slice("http://".length).replace(/\/+$/, "");
  } else if (/^https:\/\//i.test(rawAddress)) {
    protocol = "https";
    explicitProtocol = true;
    authority = rawAddress.slice("https://".length).replace(/\/+$/, "");
  } else if (rawAddress.includes("://")) {
    return undefined;
  } else {
    authority = rawAddress.replace(/\/+$/, "");
  }

  const match = AUTHORITY_RE.exec(authority);
  if (!match) return undefined;

  const rawHost = match[1].toLowerCase();
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;

  const urlAuthority = rawHost === "::1" ? `[::1]:${port}` : `${rawHost}:${port}`;
  let parsed: URL;
  try {
    parsed = new URL(`${protocol}://${urlAuthority}`);
  } catch {
    return undefined;
  }

  if (parsed.protocol !== `${protocol}:` || parsed.username || parsed.password) return undefined;
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) return undefined;
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return undefined;

  const isIpv6 = rawHost === "::1" || rawHost === "[::1]";
  const urlHost = isIpv6 ? "[::1]" : rawHost;
  const hostname = isIpv6 ? "::1" : rawHost;

  return {
    baseUrl: `${protocol}://${urlHost}:${port}`,
    csrfToken: token,
    protocol,
    hostname,
    port,
    explicitProtocol,
    ...(meta?.source ? { source: meta.source } : {}),
    ...(meta?.pid !== undefined ? { pid: meta.pid } : {}),
    ...(meta?.appDataDir ? { appDataDir: meta.appDataDir } : {}),
  };
}

export function parseDaemonDiscoveryJson(
  raw: string,
  filePath = "",
  appDataDir = "",
  mtimeMs = 0,
): DaemonDiscoveryRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;

  const rawToken = obj.csrfToken ?? obj.csrf_token;
  const csrfToken = typeof rawToken === "string" ? rawToken.trim() : "";
  if (!csrfToken || /[\s\r\n\x00-\x1f\x7f]/.test(csrfToken)) return undefined;

  const httpPort = validPort(obj.httpPort ?? obj.http_port);
  const httpsPort = validPort(obj.httpsPort ?? obj.https_port);
  const fallbackPort = validPort(obj.port);

  const rawAddress = obj.lsAddress ?? obj.address;
  let address: string | undefined;
  if (typeof rawAddress === "string" && rawAddress.trim()) {
    const normalized = normalizeConversationServiceConfig(rawAddress.trim(), csrfToken);
    if (normalized) address = rawAddress.trim();
  }

  if (httpPort === undefined && httpsPort === undefined && fallbackPort === undefined && !address) {
    return undefined;
  }

  const pid =
    typeof obj.pid === "number" && Number.isSafeInteger(obj.pid) && obj.pid > 0 && obj.pid <= 0xffffffff
      ? obj.pid
      : 0;
  const lsVersion =
    typeof obj.lsVersion === "string" && obj.lsVersion.trim() ? obj.lsVersion.trim() : undefined;

  return {
    filePath,
    appDataDir,
    pid,
    ...(httpPort !== undefined ? { httpPort } : {}),
    ...(httpsPort !== undefined ? { httpsPort } : {}),
    ...(fallbackPort !== undefined ? { fallbackPort } : {}),
    ...(address ? { address } : {}),
    csrfToken,
    ...(lsVersion ? { lsVersion } : {}),
    mtimeMs,
  };
}

export interface CandidateDaemonDirsOptions {
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  bridgeContexts?: BridgeContext[];
  runtime?: LsRuntimeInfo;
}

export function getCandidateDaemonDirs(opts?: CandidateDaemonDirsOptions): CandidateDaemonDir[] {
  const env = opts?.env ?? process.env;
  const home = opts?.homedir ?? os.homedir();

  if (env.CN_TRANSLATOR_DAEMON_DIRS !== undefined) {
    const raw = String(env.CN_TRANSLATOR_DAEMON_DIRS).trim();
    if (!raw || raw.toLowerCase() === "none") return [];
    const result: CandidateDaemonDir[] = [];
    const seen = new Set<string>();
    for (const entry of raw.split(path.delimiter)) {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const resolved = path.resolve(trimmed);
      const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({
        daemonDir: resolved,
        appDataDir: path.dirname(resolved),
        priority: 0,
      });
    }
    return result;
  }

  const byKey = new Map<string, CandidateDaemonDir>();
  const addAppDataDir = (dir: string | undefined, priority: number) => {
    const trimmed = typeof dir === "string" ? dir.trim() : "";
    if (!trimmed) return;
    const appDataDir = path.resolve(trimmed);
    const daemonDir = path.join(appDataDir, "daemon");
    const key = process.platform === "win32" ? daemonDir.toLowerCase() : daemonDir;
    const existing = byKey.get(key);
    if (!existing || priority < existing.priority) {
      byKey.set(key, { daemonDir, appDataDir, priority });
    }
  };

  addAppDataDir(env.ANTIGRAVITY_APP_DATA_DIR, 0);
  const runtime = opts?.runtime ?? readLsRuntime();
  addAppDataDir(runtime?.appDataDir, 0);

  const contexts =
    opts?.bridgeContexts ??
    (() => {
      const list: BridgeContext[] = [];
      const latest = readBridgeContext();
      if (latest) list.push(latest);
      for (const ctx of listBridgeContexts().slice(0, 10)) {
        list.push(ctx);
      }
      return list;
    })();

  for (const ctx of contexts) {
    addAppDataDir(ctx.appDataDir, 0);
    addAppDataDir(extractAppDataDirFromBrainPath(ctx.transcriptPath), 0);
    addAppDataDir(extractAppDataDirFromBrainPath(ctx.artifactDirectoryPath), 0);
  }

  for (const sub of ["antigravity", "antigravity-ide", "antigravity-cli", "jetski"]) {
    addAppDataDir(path.join(home, ".gemini", sub), 1);
  }

  return [...byKey.values()].sort((a, b) => a.priority - b.priority);
}

export function getAncestorPids(): Set<number> {
  const pids = new Set<number>();
  if (Number.isSafeInteger(process.ppid) && process.ppid > 1) {
    pids.add(process.ppid);
  }
  if (process.platform !== "linux") return pids;

  let current = process.ppid;
  for (let hop = 0; hop < 8 && Number.isSafeInteger(current) && current > 1; hop += 1) {
    try {
      const stat = fs.readFileSync(`/proc/${current}/stat`, "utf8");
      const rparen = stat.lastIndexOf(")");
      if (rparen < 0) break;
      const after = stat.slice(rparen + 1).trim();
      const parts = after.split(/\s+/);
      const ppid = Number(parts[1]);
      if (!Number.isSafeInteger(ppid) || ppid <= 1 || pids.has(ppid)) break;
      pids.add(ppid);
      current = ppid;
    } catch {
      break;
    }
  }
  return pids;
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export interface ScanDaemonOptions extends CandidateDaemonDirsOptions {
  dirs?: CandidateDaemonDir[];
  isPidAlive?: (pid: number) => boolean;
  ancestorPids?: Set<number>;
}

export function scanDaemonDiscoveryRecords(opts?: ScanDaemonOptions): ScanDaemonResult {
  const dirs = opts?.dirs ?? getCandidateDaemonDirs(opts);
  const isPidAlive = opts?.isPidAlive ?? defaultIsPidAlive;
  const ancestorPids = opts?.ancestorPids ?? getAncestorPids();

  const records: DaemonDiscoveryRecord[] = [];
  const scannedDirs: string[] = [];
  const seenKeys = new Set<string>();
  let totalFiles = 0;
  let skippedDeadPids = 0;

  for (const dirEntry of dirs) {
    scannedDirs.push(dirEntry.daemonDir);
    let entries: string[];
    try {
      entries = fs.readdirSync(dirEntry.daemonDir);
    } catch {
      continue;
    }
    const matching = entries.filter((name) => DAEMON_FILE_RE.test(name));
    for (const name of matching) {
      totalFiles += 1;
      const filePath = path.join(dirEntry.daemonDir, name);
      let raw: string;
      try {
        raw = fs.readFileSync(filePath, "utf8");
      } catch {
        continue;
      }
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(filePath).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
      const record = parseDaemonDiscoveryJson(raw, filePath, dirEntry.appDataDir, mtimeMs);
      if (!record) continue;
      if (record.pid > 0 && !isPidAlive(record.pid)) {
        skippedDeadPids += 1;
        continue;
      }
      const key = `${record.pid}:${record.httpPort ?? ""}:${record.httpsPort ?? ""}:${record.fallbackPort ?? ""}:${record.address ?? ""}:${record.csrfToken}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      record.dirPriority = dirEntry.priority;
      records.push(record);
    }
  }

  records.sort((a, b) => {
    const aAnc = a.pid > 0 && ancestorPids.has(a.pid) ? 0 : 1;
    const bAnc = b.pid > 0 && ancestorPids.has(b.pid) ? 0 : 1;
    if (aAnc !== bAnc) return aAnc - bAnc;
    const aPri = a.dirPriority ?? 99;
    const bPri = b.dirPriority ?? 99;
    if (aPri !== bPri) return aPri - bPri;
    return b.mtimeMs - a.mtimeMs;
  });

  return {
    records,
    scannedDirs,
    totalFiles,
    skippedDeadPids,
  };
}

export function buildEndpointCandidatesForRecord(record: DaemonDiscoveryRecord): ConversationServiceConfig[] {
  const candidates: ConversationServiceConfig[] = [];
  const seenBaseUrls = new Set<string>();
  const meta: NormalizeConfigMeta = {
    source: "daemon-file",
    ...(record.pid > 0 ? { pid: record.pid } : {}),
    ...(record.appDataDir ? { appDataDir: record.appDataDir } : {}),
  };

  const add = (address: string) => {
    const normalized = normalizeConversationServiceConfig(address, record.csrfToken, meta);
    if (!normalized) return;
    if (seenBaseUrls.has(normalized.baseUrl)) return;
    seenBaseUrls.add(normalized.baseUrl);
    candidates.push(normalized);
  };

  if (record.address) {
    add(record.address);
  }
  if (record.httpPort !== undefined) {
    add(`http://127.0.0.1:${record.httpPort}`);
    add(`http://[::1]:${record.httpPort}`);
  }
  if (record.httpsPort !== undefined) {
    add(`https://127.0.0.1:${record.httpsPort}`);
    add(`https://[::1]:${record.httpsPort}`);
  }
  if (record.httpPort === undefined && record.httpsPort === undefined && record.fallbackPort !== undefined) {
    add(`http://127.0.0.1:${record.fallbackPort}`);
    add(`https://127.0.0.1:${record.fallbackPort}`);
  }

  return candidates;
}
