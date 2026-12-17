import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { getDataDir } from "./bridge.js";
import type { UpdateCheckResult, UpdateInstallResult } from "./types.js";
import { httpGet } from "./updater-http.js";

const execFileAsync = promisify(execFile);

const DEFAULT_REPO = "hjd-hitsz/antigravity_cn_translator";
const DEFAULT_API_BASE = "https://api.github.com";
const DEFAULT_WEB_BASE = "https://github.com";
const CACHE_TTL_MS = 60 * 1000;
const NO_RELEASE_CACHE_TTL_MS = 30 * 1000;
export const FETCH_TIMEOUT_MS = 30_000;
export const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
export const DOWNLOAD_IDLE_TIMEOUT_MS = 90_000;
export const TAR_LIST_TIMEOUT_MS = 60_000;
export const TAR_EXTRACT_TIMEOUT_MS = 120_000;
export const AGY_INSTALL_TIMEOUT_MS = 120_000;
const MAX_RELEASE_JSON_BYTES = 5 * 1024 * 1024;
const MAX_WEB_PAGE_BYTES = 1024 * 1024;
const MAX_ARCHIVE_BYTES = 350 * 1024 * 1024;
const MAX_SHA256_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 5;
const PLUGIN_NAME = "antigravity-cn-translator";

export type UpdateProgressCallback = (info: { progress: number; total: number; message: string }) => void;

interface PluginManifest {
  name: string;
  version: string;
  repository?: string;
}

interface GitHubReleaseAsset {
  name: string;
  browser_download_url: string;
  size?: number;
}

interface GitHubReleasePayload {
  tag_name?: string;
  name?: string;
  body?: string;
  html_url?: string;
  published_at?: string;
  assets?: GitHubReleaseAsset[];
}

interface CachedReleaseEntry {
  key: string;
  expiresAt: number;
  data: {
    latestVersion?: string;
    releaseTag?: string;
    releaseName?: string;
    releaseNotes?: string;
    releaseUrl?: string;
    publishedAt?: string;
    assetName?: string;
    assetUrl?: string;
    assetSize?: number;
    sha256Url?: string;
    source?: "github-api" | "github-web";
    checkedAt: string;
  };
}

let cachedEntry: CachedReleaseEntry | undefined;
let installInProgress = false;

export function getPluginRoot(): string {
  return path.resolve(
    process.env.CN_TRANSLATOR_PLUGIN_ROOT || process.env.PLUGIN_ROOT || path.resolve(import.meta.dirname, ".."),
  );
}

export function readPluginManifest(pluginRoot = getPluginRoot()): PluginManifest {
  const manifestPath = path.join(pluginRoot, "plugin.json");
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      name?: unknown;
      version?: unknown;
      repository?: unknown;
    };
    const repo =
      typeof raw.repository === "string"
        ? raw.repository
        : raw.repository && typeof raw.repository === "object" && "url" in raw.repository && typeof raw.repository.url === "string"
          ? raw.repository.url
          : undefined;
    return {
      name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : PLUGIN_NAME,
      version: typeof raw.version === "string" && raw.version.trim() ? raw.version.trim() : "0.0.0",
      repository: repo,
    };
  } catch {
    return { name: PLUGIN_NAME, version: "0.0.0" };
  }
}

const RUNNING_VERSION = readPluginManifest().version;

export function getRunningVersion(): string {
  return RUNNING_VERSION;
}

export function resetUpdaterStateForTest(): void {
  cachedEntry = undefined;
  installInProgress = false;
}

export function getTargetPlatform(): string {
  return `${process.platform}-${process.arch}`;
}

export function parseGitHubRepo(repository?: string): string {
  const override = process.env.CN_TRANSLATOR_UPDATE_REPO?.trim();
  if (override) {
    const normalized = override.replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(normalized)) return normalized;
  }
  if (repository) {
    const cleaned = repository.trim().replace(/^git\+/i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
    const urlMatch = cleaned.match(/^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/.*)?$/i);
    if (urlMatch) return urlMatch[1];
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleaned)) return cleaned;
  }
  return DEFAULT_REPO;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(raw: string): ParsedSemver {
  const cleaned = raw.trim().replace(/^v/i, "").split("+")[0] ?? "";
  const dashIdx = cleaned.indexOf("-");
  const coreStr = dashIdx === -1 ? cleaned : cleaned.slice(0, dashIdx);
  const preStr = dashIdx === -1 ? "" : cleaned.slice(dashIdx + 1);
  const parts = coreStr.split(".").map((p) => {
    const n = Number.parseInt(p, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  });
  return {
    major: parts[0] ?? 0,
    minor: parts[1] ?? 0,
    patch: parts[2] ?? 0,
    prerelease: preStr ? preStr.split(".") : [],
  };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (const key of ["major", "minor", "patch"] as const) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1;
  }
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;

    const numA = /^\d+$/.test(ia);
    const numB = /^\d+$/.test(ib);
    if (numA && numB) {
      const na = Number.parseInt(ia, 10);
      const nb = Number.parseInt(ib, 10);
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (numA !== numB) {
      return numA ? -1 : 1;
    } else {
      return ia > ib ? 1 : -1;
    }
  }
  return 0;
}

function getAgyBin(): string {
  return process.env.CN_TRANSLATOR_AGY_BIN || "agy";
}

function resolveAgyInvocation(): { file: string; viaCmd: boolean } {
  const bin = getAgyBin();
  if (process.platform !== "win32") return { file: bin, viaCmd: false };
  const lower = bin.toLowerCase();
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    return { file: bin, viaCmd: true };
  }
  if (lower.endsWith(".exe")) {
    return { file: bin, viaCmd: false };
  }
  if (!bin.includes("/") && !bin.includes("\\")) {
    const pathEnv = process.env.PATH || process.env.Path || "";
    for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
      for (const ext of [".exe", ".cmd", ".bat"]) {
        const candidate = path.join(dir, `${bin}${ext}`);
        if (fs.existsSync(candidate)) {
          return { file: candidate, viaCmd: ext !== ".exe" };
        }
      }
    }
  } else {
    for (const ext of [".exe", ".cmd", ".bat"]) {
      const candidate = `${bin}${ext}`;
      if (fs.existsSync(candidate)) {
        return { file: candidate, viaCmd: ext !== ".exe" };
      }
    }
  }
  return { file: bin, viaCmd: false };
}

async function execAgy(args: string[], timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const resolved = resolveAgyInvocation();
  if (resolved.viaCmd) {
    const comspec = process.env.ComSpec || "cmd.exe";
    await execFileAsync(comspec, ["/d", "/c", resolved.file, ...args], {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 20 * 1024 * 1024,
      windowsHide: true,
      signal,
    });
    return;
  }
  await execFileAsync(resolved.file, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 20 * 1024 * 1024,
    windowsHide: true,
    signal,
  });
}

export function hasAgyCli(): boolean {
  if (process.env.CN_TRANSLATOR_DISABLE_AGY_CLI === "1") return false;
  try {
    const resolved = resolveAgyInvocation();
    if (resolved.viaCmd) {
      const comspec = process.env.ComSpec || "cmd.exe";
      execFileSync(comspec, ["/d", "/c", resolved.file, "--version"], {
        stdio: "ignore",
        timeout: 5000,
        windowsHide: true,
      });
    } else {
      execFileSync(resolved.file, ["--version"], {
        stdio: "ignore",
        timeout: 5000,
        windowsHide: true,
      });
    }
    return true;
  } catch {
    return false;
  }
}

export function detectInstallEligibility(pluginRoot: string): {
  installKind: UpdateCheckResult["installKind"];
  canAutoInstall: boolean;
  cannotInstallReason?: string;
} {
  if (fs.existsSync(path.join(pluginRoot, ".git"))) {
    return {
      installKind: "dev-repo",
      canAutoInstall: false,
      cannotInstallReason:
        "Running from a Git repository checkout (.git detected). Update via git pull && npm run build && agy plugin install .",
    };
  }

  const normalized = path.resolve(pluginRoot).replace(/\\/g, "/").toLowerCase();
  const inStandardPluginsDir =
    normalized.includes("/.gemini/config/plugins/") ||
    normalized.includes("/.agents/plugins/") ||
    normalized.includes("/.agent/plugins/") ||
    normalized.includes("/_agents/plugins/") ||
    normalized.includes("/_agent/plugins/") ||
    (normalized.includes("/.gemini/") && normalized.includes("/plugins/"));

  if (Boolean(process.env.PLUGIN_ROOT || process.env.CN_TRANSLATOR_PLUGIN_ROOT) || inStandardPluginsDir) {
    return { installKind: "installed-plugin", canAutoInstall: true };
  }

  if (hasAgyCli()) {
    return { installKind: "unknown", canAutoInstall: true };
  }

  return {
    installKind: "unknown",
    canAutoInstall: false,
    cannotInstallReason: "Not running from an Antigravity plugins directory and agy CLI was not found on PATH.",
  };
}

function getAllowedCustomOrigins(): Set<string> {
  const origins = new Set<string>();
  for (const raw of [process.env.CN_TRANSLATOR_UPDATE_API_BASE, process.env.CN_TRANSLATOR_UPDATE_WEB_BASE]) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    origins.add(new URL(trimmed).origin);
  }
  return origins;
}

export function assertAllowedDownloadUrl(rawUrl: string, repo: string, stage: "initial" | "redirect" = "initial"): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid download URL: ${rawUrl}`);
  }

  const allowedRedirectHosts = new Set([
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "github-releases.githubusercontent.com",
    "objects-origin.githubusercontent.com",
  ]);

  const customOrigins = getAllowedCustomOrigins();
  if (customOrigins.size > 0) {
    if (customOrigins.has(parsed.origin)) return parsed;
    if (
      stage === "redirect" &&
      customOrigins.has("https://github.com") &&
      parsed.protocol === "https:" &&
      allowedRedirectHosts.has(parsed.hostname)
    ) {
      return parsed;
    }
    throw new Error(`Refusing download from untrusted origin: ${parsed.origin}`);
  }

  if (parsed.protocol !== "https:") {
    throw new Error(`Refusing non-HTTPS download URL: ${parsed.toString()}`);
  }

  if (stage === "initial") {
    if (
      parsed.hostname !== "github.com" ||
      !parsed.pathname.toLowerCase().startsWith(`/${repo.toLowerCase()}/releases/download/`)
    ) {
      throw new Error(`Refusing untrusted release asset URL: ${parsed.toString()}`);
    }
    return parsed;
  }

  if (!allowedRedirectHosts.has(parsed.hostname)) {
    throw new Error(`Refusing redirected download from untrusted host: ${parsed.hostname}`);
  }
  return parsed;
}

export function listSha256SumEntries(content: string): Array<{ name: string; digest: string }> {
  const entries: Array<{ name: string; digest: string }> = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^([0-9a-fA-F]{64})\s+[* ]?(.+)$/);
    if (!match) continue;
    const digest = match[1].toLowerCase();
    const target = match[2].trim().replace(/\\/g, "/");
    const name = path.posix.basename(target);
    if (name) entries.push({ name, digest });
  }
  return entries;
}

export function parseSha256Sums(content: string, assetName: string): string | undefined {
  return listSha256SumEntries(content).find((entry) => entry.name === assetName)?.digest;
}

export function isLiteArchiveName(assetName: string | undefined): boolean {
  return Boolean(assetName && /-lite\.tar\.gz$/i.test(assetName.trim()));
}

export function selectReleaseAssets(
  assets: GitHubReleaseAsset[] = [],
  target: string = getTargetPlatform(),
  opts?: { preferLite?: boolean },
): {
  archive?: GitHubReleaseAsset;
  sha256?: GitHubReleaseAsset;
} {
  const targetLower = target.toLowerCase();
  const fullExact = assets.find((asset) => {
    const name = asset.name.toLowerCase();
    return name.startsWith("antigravity-cn-translator-") && name.endsWith(`-${targetLower}.tar.gz`);
  });
  const liteExact = assets.find((asset) => {
    const name = asset.name.toLowerCase();
    return name.startsWith("antigravity-cn-translator-") && name.endsWith(`-${targetLower}-lite.tar.gz`);
  });
  const loose = assets.find((asset) => {
    const name = asset.name.toLowerCase();
    return name.includes("antigravity-cn-translator") && name.endsWith(`-${targetLower}.tar.gz`);
  });
  const sha256 = assets.find((asset) => asset.name.toLowerCase() === "sha256sums.txt");
  const archive = opts?.preferLite && liteExact ? liteExact : (fullExact ?? loose);
  return { archive, sha256 };
}

function getApiBase(): string {
  return (process.env.CN_TRANSLATOR_UPDATE_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, "");
}

function getWebBase(): string {
  return (process.env.CN_TRANSLATOR_UPDATE_WEB_BASE || DEFAULT_WEB_BASE).replace(/\/+$/, "");
}

async function fetchReleaseJsonWithRedirects(endpoint: string, userAgent: string, signal?: AbortSignal) {
  const customApiBase = process.env.CN_TRANSLATOR_UPDATE_API_BASE?.trim();
  const allowedOrigin = customApiBase ? new URL(customApiBase).origin : "https://api.github.com";
  const initialHost = new URL(endpoint).hostname;
  const allowTestLoopbackAuth = Boolean(process.env.VITEST) && (initialHost === "127.0.0.1" || initialHost === "localhost");
  const token =
    !customApiBase || allowTestLoopbackAuth
      ? process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim() || undefined
      : undefined;

  const attemptFetch = async (withAuth: boolean) => {
    let currentUrl = new URL(endpoint);
    if (currentUrl.origin !== allowedOrigin || (!customApiBase && currentUrl.protocol !== "https:")) {
      throw new Error(`Refusing API check against untrusted origin: ${currentUrl.origin}`);
    }

    const deadline = Date.now() + FETCH_TIMEOUT_MS;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      signal?.throwIfAborted();
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) throw new Error(`Request timed out after ${FETCH_TIMEOUT_MS}ms`);
      const headers: Record<string, string> = {
        Accept: "application/vnd.github+json",
        "User-Agent": userAgent,
      };
      if (
        withAuth &&
        token &&
        hop === 0 &&
        (currentUrl.origin === "https://api.github.com" || allowTestLoopbackAuth)
      ) {
        headers.Authorization = `Bearer ${token}`;
      }
      const res = await httpGet(currentUrl, {
        headers,
        timeoutMs: remainingMs,
        idleTimeoutMs: remainingMs,
        maxBytes: MAX_RELEASE_JSON_BYTES,
        signal,
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers["location"];
        if (!location) throw new Error(`Redirect response (${res.status}) missing Location header.`);
        const nextUrl = new URL(location, currentUrl);
        if (nextUrl.origin !== allowedOrigin || (!customApiBase && nextUrl.protocol !== "https:")) {
          throw new Error(`Refusing redirected API check to untrusted origin: ${nextUrl.origin}`);
        }
        currentUrl = nextUrl;
        continue;
      }
      return res;
    }
    throw new Error(`Exceeded maximum redirects (${MAX_REDIRECTS}) while checking for updates.`);
  };

  const first = await attemptFetch(Boolean(token));
  if (token && (first.status === 401 || first.status === 403 || first.status === 404)) {
    return attemptFetch(false);
  }
  return first;
}

class DownloadHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly statusText: string,
  ) {
    super(`Download failed with HTTP ${status} (${statusText || "error"})`);
    this.name = "DownloadHttpError";
  }
}

function isAbortFailure(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return err instanceof Error && (err.name === "AbortError" || err.message === "Request aborted");
}

function isRetryableDownloadFailure(err: unknown, canResetRange: boolean, signal?: AbortSignal): boolean {
  if (isAbortFailure(err, signal)) return false;
  if (!(err instanceof Error)) return false;
  if (err instanceof DownloadHttpError) {
    if (err.status >= 500 || err.status === 408 || err.status === 429) return true;
    if (err.status === 416 && canResetRange) return true;
    return false;
  }
  const msg = err.message;
  if (
    msg.startsWith("Refusing ") ||
    msg.startsWith("Invalid download URL:") ||
    msg.startsWith("Exceeded maximum redirects") ||
    msg.includes("exceeds maximum allowed size") ||
    msg.includes("exceeded maximum allowed size") ||
    msg.startsWith("Unsupported URL protocol:")
  ) {
    return false;
  }
  return true;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("Request aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchWithAllowedRedirects(
  initialUrl: string,
  repo: string,
  userAgent: string,
  maxBytes: number,
  opts?: {
    timeoutMs?: number;
    idleTimeoutMs?: number;
    signal?: AbortSignal;
    onProgress?: (info: { loaded: number; total?: number }) => void;
    retries?: number;
    allowRangeResume?: boolean;
    onRetry?: (attempt: number, maxAttempts: number, resumedBytes: number, error: Error) => void;
  },
): Promise<Buffer> {
  const totalTimeoutMs = opts?.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
  const idleTimeoutMs = opts?.idleTimeoutMs ?? DOWNLOAD_IDLE_TIMEOUT_MS;
  const deadline = Date.now() + totalTimeoutMs;
  const maxAttempts = 1 + Math.max(0, opts?.retries ?? 0);

  let accumulatedChunks: Buffer[] = [];
  let resumedBytes = 0;
  let lastError: Error | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    opts?.signal?.throwIfAborted();
    let currentUrl = assertAllowedDownloadUrl(initialUrl, repo, "initial").toString();
    let attemptPayloadChunks: Buffer[] = [];
    let attemptPayloadBytes = 0;
    let attemptAcceptedResume = false;
    let attemptResetToFull = false;
    let declaredTotalFromRange: number | undefined;

    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        opts?.signal?.throwIfAborted();
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) throw new Error(`Download timed out after ${totalTimeoutMs}ms`);

        attemptPayloadChunks = [];
        attemptPayloadBytes = 0;
        attemptAcceptedResume = false;
        attemptResetToFull = false;
        declaredTotalFromRange = undefined;

        const headers: Record<string, string> = { "User-Agent": userAgent };
        if (opts?.allowRangeResume && resumedBytes > 0) {
          headers.Range = `bytes=${resumedBytes}-`;
        }

        const res = await httpGet(currentUrl, {
          headers,
          timeoutMs: remainingMs,
          idleTimeoutMs: Math.min(idleTimeoutMs, remainingMs),
          maxBytes,
          signal: opts?.signal,
          onResponseStart: ({ status, headers: resHeaders }) => {
            if (opts?.allowRangeResume && resumedBytes > 0) {
              if (status === 206) {
                const cr = resHeaders["content-range"] || "";
                const crMatch = cr.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
                if (crMatch && Number.parseInt(crMatch[1]!, 10) === resumedBytes) {
                  attemptAcceptedResume = true;
                  if (crMatch[3] && crMatch[3] !== "*") {
                    const parsedTotal = Number.parseInt(crMatch[3], 10);
                    if (Number.isFinite(parsedTotal) && parsedTotal > 0) {
                      declaredTotalFromRange = parsedTotal;
                    }
                  }
                }
              } else if (status === 200) {
                attemptResetToFull = true;
                accumulatedChunks = [];
                resumedBytes = 0;
              }
            }
          },
          onData: (chunk) => {
            attemptPayloadChunks.push(chunk);
            attemptPayloadBytes += chunk.byteLength;
          },
          onProgress: ({ loaded, total }) => {
            if (attemptAcceptedResume) {
              const effectiveTotal =
                declaredTotalFromRange ?? (total !== undefined ? resumedBytes + total : undefined);
              opts?.onProgress?.({ loaded: resumedBytes + loaded, total: effectiveTotal });
            } else {
              opts?.onProgress?.({ loaded, total });
            }
          },
        });

        if (res.status >= 300 && res.status < 400) {
          const location = res.headers["location"];
          if (!location) throw new Error(`Redirect response (${res.status}) missing Location header.`);
          const nextUrl = new URL(location, currentUrl).toString();
          currentUrl = assertAllowedDownloadUrl(nextUrl, repo, "redirect").toString();
          continue;
        }

        if (res.status < 200 || res.status >= 300) {
          if (res.status === 416 && opts?.allowRangeResume && resumedBytes > 0) {
            accumulatedChunks = [];
            resumedBytes = 0;
          }
          throw new DownloadHttpError(res.status, res.statusText);
        }

        assertAllowedDownloadUrl(currentUrl, repo, hop === 0 ? "initial" : "redirect");

        if (opts?.allowRangeResume && resumedBytes > 0 && res.status === 206) {
          if (!attemptAcceptedResume) {
            accumulatedChunks = [];
            resumedBytes = 0;
            throw new Error("Server returned 206 Partial Content with invalid Content-Range.");
          }
          if (resumedBytes + res.body.byteLength > maxBytes) {
            throw new Error(
              `Download exceeded maximum allowed size (${resumedBytes + res.body.byteLength} > ${maxBytes} bytes).`,
            );
          }
          return Buffer.concat([...accumulatedChunks, res.body]);
        }

        return res.body;
      }

      throw new Error(`Exceeded maximum redirects (${MAX_REDIRECTS}) while downloading release asset.`);
    } catch (err) {
      const errorObj = err instanceof Error ? err : new Error(String(err));
      lastError = errorObj;

      if (
        opts?.allowRangeResume &&
        attemptPayloadBytes > 0 &&
        (attemptAcceptedResume || attemptResetToFull || resumedBytes === 0)
      ) {
        const nextTotal = resumedBytes + attemptPayloadBytes;
        if (nextTotal <= maxBytes) {
          accumulatedChunks.push(...attemptPayloadChunks);
          resumedBytes = nextTotal;
        } else {
          accumulatedChunks = [];
          resumedBytes = 0;
        }
      }

      const canRetry =
        attempt < maxAttempts &&
        deadline - Date.now() > 1_000 &&
        isRetryableDownloadFailure(errorObj, Boolean(opts?.allowRangeResume), opts?.signal);
      if (!canRetry) {
        throw errorObj;
      }

      opts?.onRetry?.(attempt, maxAttempts, resumedBytes, errorObj);
      const backoffMs = Math.min(500 * attempt, Math.max(0, deadline - Date.now() - 500));
      await sleepWithAbort(backoffMs, opts?.signal);
    }
  }

  throw lastError ?? new Error("Download failed.");
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&amp;/g, "&");
}

function htmlToPlainText(rawHtml: string): string {
  const decoded = decodeXmlEntities(rawHtml);
  return decoded
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|ul|ol|li|tr)>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function parseAtomEntryForTag(
  atomXml: string,
  releaseTag: string,
): { releaseName?: string; publishedAt?: string; releaseNotes?: string } | undefined {
  const encodedTag = encodeURIComponent(releaseTag).toLowerCase();
  const rawTagLower = releaseTag.toLowerCase();
  const entryRegex = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  let match: RegExpExecArray | null;
  while ((match = entryRegex.exec(atomXml)) !== null) {
    const block = match[1]!;
    const linkMatch = block.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*>/i);
    const titleMatch = block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    const titleText = titleMatch ? decodeXmlEntities(titleMatch[1]!).trim() : undefined;
    const hrefLower = linkMatch?.[1]?.toLowerCase() ?? "";
    const tagMatched =
      hrefLower.endsWith(`/releases/tag/${encodedTag}`) ||
      hrefLower.endsWith(`/releases/tag/${rawTagLower}`) ||
      (titleText !== undefined && titleText.toLowerCase() === rawTagLower);
    if (!tagMatched) continue;

    const updatedMatch = block.match(/<updated\b[^>]*>([\s\S]*?)<\/updated>/i);
    const contentMatch = block.match(/<content\b[^>]*>([\s\S]*?)<\/content>/i);
    const publishedAt = updatedMatch ? decodeXmlEntities(updatedMatch[1]!).trim() : undefined;
    const releaseNotes = contentMatch ? htmlToPlainText(contentMatch[1]!) : undefined;
    return {
      releaseName: titleText || undefined,
      publishedAt: publishedAt || undefined,
      releaseNotes: releaseNotes || undefined,
    };
  }
  return undefined;
}

interface WebReleaseLookupResult {
  noRelease: boolean;
  latestVersion?: string;
  releaseTag?: string;
  releaseName?: string;
  releaseNotes?: string;
  releaseUrl?: string;
  publishedAt?: string;
  assetName?: string;
  assetUrl?: string;
  assetSize?: number;
  sha256Url?: string;
}

async function fetchReleaseViaWeb(
  repo: string,
  targetPlatform: string,
  userAgent: string,
  signal?: AbortSignal,
  preferLite = false,
): Promise<WebReleaseLookupResult> {
  const customWebBase = process.env.CN_TRANSLATOR_UPDATE_WEB_BASE?.trim();
  const webBase = getWebBase();
  const webOrigin = new URL(webBase).origin;
  const latestUrl = new URL(`${webBase}/${repo}/releases/latest`);
  if (latestUrl.origin !== webOrigin || (!customWebBase && latestUrl.protocol !== "https:")) {
    throw new Error(`Refusing web release check against untrusted origin: ${latestUrl.origin}`);
  }

  const latestRes = await httpGet(latestUrl, {
    headers: {
      "User-Agent": userAgent,
      Accept: "text/html,application/xhtml+xml",
    },
    timeoutMs: FETCH_TIMEOUT_MS,
    idleTimeoutMs: FETCH_TIMEOUT_MS,
    maxBytes: MAX_WEB_PAGE_BYTES,
    signal,
  });

  if (latestRes.status === 404) {
    return { noRelease: true };
  }

  if (latestRes.status < 300 || latestRes.status >= 400) {
    throw new Error(`GitHub releases page returned HTTP ${latestRes.status}.`);
  }

  const location = latestRes.headers["location"];
  if (!location) {
    throw new Error(`Redirect response (${latestRes.status}) missing Location header.`);
  }
  const resolvedLocation = new URL(location, latestUrl);
  if (resolvedLocation.origin !== webOrigin || (!customWebBase && resolvedLocation.protocol !== "https:")) {
    throw new Error(`Refusing redirected web release check to untrusted origin: ${resolvedLocation.origin}`);
  }

  const escapedRepo = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tagMatch = resolvedLocation.pathname.match(new RegExp(`^/${escapedRepo}/releases/tag/([^/?#]+)$`, "i"));
  if (!tagMatch) {
    if (new RegExp(`^/${escapedRepo}/releases/?$`, "i").test(resolvedLocation.pathname)) {
      return { noRelease: true };
    }
    throw new Error(`Unexpected redirect target from releases/latest: ${resolvedLocation.pathname}`);
  }

  const releaseTag = decodeURIComponent(tagMatch[1]!);
  const latestVersion = releaseTag.replace(/^v/i, "");
  const releaseUrl = resolvedLocation.toString();

  const encodedTag = encodeURIComponent(releaseTag);
  const sha256CandidateUrl = `${webBase}/${repo}/releases/download/${encodedTag}/SHA256SUMS.txt`;
  let archive: GitHubReleaseAsset | undefined;
  let sha256: GitHubReleaseAsset | undefined;
  try {
    const sumsBuf = await fetchWithAllowedRedirects(sha256CandidateUrl, repo, userAgent, MAX_SHA256_BYTES, {
      timeoutMs: FETCH_TIMEOUT_MS,
      idleTimeoutMs: FETCH_TIMEOUT_MS,
      signal,
      retries: 1,
    });
    const entries = listSha256SumEntries(sumsBuf.toString("utf8"));
    const assets: GitHubReleaseAsset[] = entries.map((entry) => ({
      name: entry.name,
      browser_download_url: `${webBase}/${repo}/releases/download/${encodedTag}/${encodeURIComponent(entry.name)}`,
    }));
    assets.push({ name: "SHA256SUMS.txt", browser_download_url: sha256CandidateUrl });
    const selected = selectReleaseAssets(assets, targetPlatform, { preferLite });
    archive = selected.archive;
    sha256 = selected.sha256;
  } catch (err) {
    if (isAbortFailure(err, signal)) throw err;
    // Keep releaseTag / latestVersion / releaseUrl even if SHA256SUMS.txt isn't available yet.
  }

  let releaseName: string | undefined;
  let publishedAt: string | undefined;
  let releaseNotes: string | undefined;
  try {
    const atomUrl = new URL(`${webBase}/${repo}/releases.atom`);
    const atomRes = await httpGet(atomUrl, {
      headers: {
        "User-Agent": userAgent,
        Accept: "application/atom+xml,application/xml,text/xml",
      },
      timeoutMs: Math.min(5_000, FETCH_TIMEOUT_MS),
      idleTimeoutMs: Math.min(5_000, FETCH_TIMEOUT_MS),
      maxBytes: MAX_WEB_PAGE_BYTES,
      signal,
    });
    if (atomRes.status >= 200 && atomRes.status < 300) {
      const parsedAtom = parseAtomEntryForTag(atomRes.body.toString("utf8"), releaseTag);
      if (parsedAtom) {
        releaseName = parsedAtom.releaseName;
        publishedAt = parsedAtom.publishedAt;
        releaseNotes = parsedAtom.releaseNotes;
      }
    }
  } catch (err) {
    if (isAbortFailure(err, signal)) throw err;
    // Atom metadata is strictly best-effort.
  }

  return {
    noRelease: false,
    latestVersion,
    releaseTag,
    releaseName,
    releaseNotes,
    releaseUrl,
    publishedAt,
    assetName: archive?.name,
    assetUrl: archive?.browser_download_url,
    assetSize: archive?.size,
    sha256Url: sha256?.browser_download_url,
  };
}

export async function checkForUpdate(opts?: {
  force?: boolean;
  runningVersion?: string;
  signal?: AbortSignal;
}): Promise<UpdateCheckResult> {
  opts?.signal?.throwIfAborted();

  const pluginRoot = getPluginRoot();
  const manifest = readPluginManifest(pluginRoot);
  const runningVersion = opts?.runningVersion ?? RUNNING_VERSION;
  const onDiskVersion = manifest.version;
  const pendingRestartVersion = compareSemver(onDiskVersion, runningVersion) > 0 ? onDiskVersion : undefined;
  const effectiveCurrent = pendingRestartVersion ?? runningVersion;
  const repo = parseGitHubRepo(manifest.repository);
  const apiBase = getApiBase();
  const webBase = getWebBase();
  const eligibility = detectInstallEligibility(pluginRoot);
  const targetPlatform = getTargetPlatform();
  const preferLite = hasLocalWeights(pluginRoot, targetPlatform);
  const cacheKey = `${pluginRoot}|${repo}|${apiBase}|${webBase}|${targetPlatform}|${preferLite ? "lite" : "full"}`;

  if (!opts?.force && cachedEntry && cachedEntry.key === cacheKey && cachedEntry.expiresAt > Date.now()) {
    const d = cachedEntry.data;
    const hasUpdate = Boolean(d.latestVersion && compareSemver(d.latestVersion, effectiveCurrent) > 0);
    return {
      currentVersion: runningVersion,
      onDiskVersion,
      pendingRestartVersion,
      latestVersion: d.latestVersion,
      hasUpdate,
      repo,
      pluginRoot,
      ...eligibility,
      releaseTag: d.releaseTag,
      releaseName: d.releaseName,
      releaseNotes: d.releaseNotes,
      releaseUrl: d.releaseUrl,
      publishedAt: d.publishedAt,
      assetName: d.assetName,
      assetUrl: d.assetUrl,
      assetSize: d.assetSize,
      sha256Url: d.sha256Url,
      targetPlatform,
      checkedAt: d.checkedAt,
      cached: true,
      source: d.source,
    };
  }

  const checkedAt = new Date().toISOString();
  const endpoint = `${apiBase}/repos/${repo}/releases/latest`;
  const userAgent = `antigravity-cn-translator/${runningVersion}`;
  const canUseWebFallback =
    Boolean(process.env.CN_TRANSLATOR_UPDATE_WEB_BASE?.trim()) || !process.env.CN_TRANSLATOR_UPDATE_API_BASE?.trim();

  let apiFailureMsg: string | undefined;
  let shouldFallbackToWeb = false;

  try {
    const res = await fetchReleaseJsonWithRedirects(endpoint, userAgent, opts?.signal);

    if (res.status === 404) {
      cachedEntry = {
        key: cacheKey,
        expiresAt: Date.now() + NO_RELEASE_CACHE_TTL_MS,
        data: { checkedAt, source: "github-api" },
      };
      return {
        currentVersion: runningVersion,
        onDiskVersion,
        pendingRestartVersion,
        hasUpdate: false,
        repo,
        pluginRoot,
        ...eligibility,
        targetPlatform,
        checkedAt,
        cached: false,
        source: "github-api",
      };
    }

    if (res.status >= 200 && res.status < 300) {
      const payload = JSON.parse(res.body.toString("utf8")) as GitHubReleasePayload;
      const releaseTag = typeof payload.tag_name === "string" ? payload.tag_name.trim() : undefined;
      const latestVersion = releaseTag ? releaseTag.replace(/^v/i, "") : undefined;
      const { archive, sha256 } = selectReleaseAssets(payload.assets, targetPlatform, { preferLite });
      const hasUpdate = Boolean(latestVersion && compareSemver(latestVersion, effectiveCurrent) > 0);
      const releaseNotes = typeof payload.body === "string" && payload.body.trim() ? payload.body.trim() : undefined;

      cachedEntry = {
        key: cacheKey,
        expiresAt: Date.now() + (latestVersion ? CACHE_TTL_MS : NO_RELEASE_CACHE_TTL_MS),
        data: {
          latestVersion,
          releaseTag,
          releaseName: typeof payload.name === "string" ? payload.name : undefined,
          releaseNotes,
          releaseUrl: typeof payload.html_url === "string" ? payload.html_url : undefined,
          publishedAt: typeof payload.published_at === "string" ? payload.published_at : undefined,
          assetName: archive?.name,
          assetUrl: archive?.browser_download_url,
          assetSize: archive?.size,
          sha256Url: sha256?.browser_download_url,
          source: "github-api",
          checkedAt,
        },
      };

      return {
        currentVersion: runningVersion,
        onDiskVersion,
        pendingRestartVersion,
        latestVersion,
        hasUpdate,
        repo,
        pluginRoot,
        ...eligibility,
        releaseTag,
        releaseName: cachedEntry.data.releaseName,
        releaseNotes,
        releaseUrl: cachedEntry.data.releaseUrl,
        publishedAt: cachedEntry.data.publishedAt,
        assetName: archive?.name,
        assetUrl: archive?.browser_download_url,
        assetSize: archive?.size,
        sha256Url: sha256?.browser_download_url,
        targetPlatform,
        checkedAt,
        cached: false,
        source: "github-api",
      };
    }

    apiFailureMsg =
      res.status === 403 && res.headers["x-ratelimit-remaining"] === "0"
        ? "GitHub API rate limit exceeded. Try again later."
        : `GitHub API returned HTTP ${res.status}.`;
    if (res.status === 403 || res.status === 429 || res.status >= 500) {
      shouldFallbackToWeb = true;
    }
  } catch (err) {
    if (opts?.signal?.aborted) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    apiFailureMsg = `Update check failed: ${msg}`;
    shouldFallbackToWeb = true;
  }

  if (shouldFallbackToWeb && canUseWebFallback) {
    try {
      const webRes = await fetchReleaseViaWeb(repo, targetPlatform, userAgent, opts?.signal, preferLite);
      if (webRes.noRelease) {
        cachedEntry = {
          key: cacheKey,
          expiresAt: Date.now() + NO_RELEASE_CACHE_TTL_MS,
          data: { checkedAt, source: "github-web" },
        };
        return {
          currentVersion: runningVersion,
          onDiskVersion,
          pendingRestartVersion,
          hasUpdate: false,
          repo,
          pluginRoot,
          ...eligibility,
          targetPlatform,
          checkedAt,
          cached: false,
          source: "github-web",
        };
      }

      const hasUpdate = Boolean(webRes.latestVersion && compareSemver(webRes.latestVersion, effectiveCurrent) > 0);
      cachedEntry = {
        key: cacheKey,
        expiresAt: Date.now() + (webRes.latestVersion ? CACHE_TTL_MS : NO_RELEASE_CACHE_TTL_MS),
        data: {
          latestVersion: webRes.latestVersion,
          releaseTag: webRes.releaseTag,
          releaseName: webRes.releaseName,
          releaseNotes: webRes.releaseNotes,
          releaseUrl: webRes.releaseUrl,
          publishedAt: webRes.publishedAt,
          assetName: webRes.assetName,
          assetUrl: webRes.assetUrl,
          assetSize: webRes.assetSize,
          sha256Url: webRes.sha256Url,
          source: "github-web",
          checkedAt,
        },
      };

      return {
        currentVersion: runningVersion,
        onDiskVersion,
        pendingRestartVersion,
        latestVersion: webRes.latestVersion,
        hasUpdate,
        repo,
        pluginRoot,
        ...eligibility,
        releaseTag: webRes.releaseTag,
        releaseName: webRes.releaseName,
        releaseNotes: webRes.releaseNotes,
        releaseUrl: webRes.releaseUrl,
        publishedAt: webRes.publishedAt,
        assetName: webRes.assetName,
        assetUrl: webRes.assetUrl,
        assetSize: webRes.assetSize,
        sha256Url: webRes.sha256Url,
        targetPlatform,
        checkedAt,
        cached: false,
        source: "github-web",
      };
    } catch (webErr) {
      if (opts?.signal?.aborted) throw webErr;
      const webMsg = webErr instanceof Error ? webErr.message : String(webErr);
      apiFailureMsg = apiFailureMsg ? `${apiFailureMsg} (Web fallback failed: ${webMsg})` : `Update check failed: ${webMsg}`;
    }
  }

  return {
    currentVersion: runningVersion,
    onDiskVersion,
    pendingRestartVersion,
    hasUpdate: false,
    repo,
    pluginRoot,
    ...eligibility,
    targetPlatform,
    checkedAt,
    cached: false,
    error: apiFailureMsg || "Update check failed.",
  };
}

function assertNoUnsafeFiles(dir: string): void {
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of fs.readdirSync(current)) {
      const full = path.join(current, entry);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing archive containing symbolic link: ${path.relative(dir, full)}`);
      }
      if (stat.isFIFO() || stat.isCharacterDevice() || stat.isBlockDevice() || stat.isSocket()) {
        throw new Error(`Refusing archive containing special file: ${path.relative(dir, full)}`);
      }
      if (stat.isDirectory()) stack.push(full);
    }
  }
}

export function requiredPluginBaseFiles(platform: string = getTargetPlatform()): string[] {
  const isWindows = platform.startsWith("win32");
  const tokenizer = isWindows ? "bin/tokenizer-win32-x64.exe" : "bin/tokenizer-linux-x64";
  return [
    "plugin.json",
    "mcp_config.json",
    "hooks.json",
    "dist/mcp-server.mjs",
    "dist/translation-worker.mjs",
    "dist/ui/dashboard.html",
    "scripts/hook-bridge.mjs",
    tokenizer,
  ];
}

export function requiredWeightsFiles(platform: string = getTargetPlatform()): string[] {
  const isWindows = platform.startsWith("win32");
  const runtime = isWindows
    ? "weights/edge-en-zh/runtime/win32-x64/onnxruntime-genai.dll"
    : "weights/edge-en-zh/runtime/linux-x64/libonnxruntime-genai.so";
  return [
    "weights/edge-en-zh/manifest.json",
    "weights/edge-en-zh/model/config.json",
    "weights/edge-en-zh/model/genai_config.json",
    "weights/edge-en-zh/model/tokenizer.json",
    "weights/edge-en-zh/model/encoder.onnx",
    "weights/edge-en-zh/model/decoder.onnx",
    runtime,
  ];
}

export function requiredPluginFiles(platform: string = getTargetPlatform()): string[] {
  return [...requiredPluginBaseFiles(platform), ...requiredWeightsFiles(platform)];
}

export function hasLocalWeights(pluginDir: string, platform: string = getTargetPlatform()): boolean {
  for (const rel of requiredWeightsFiles(platform)) {
    const full = path.join(pluginDir, rel);
    try {
      if (!fs.lstatSync(full).isFile()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function resolveExtractedPluginDir(extractDir: string): string {
  if (fs.existsSync(path.join(extractDir, "plugin.json"))) return extractDir;
  const entries = fs.readdirSync(extractDir).filter((name) => !name.startsWith("._"));
  if (entries.length === 1) {
    const candidate = path.join(extractDir, entries[0]);
    if (fs.lstatSync(candidate).isDirectory() && fs.existsSync(path.join(candidate, "plugin.json"))) {
      return candidate;
    }
  }
  throw new Error("Invalid release archive: missing top-level plugin directory with plugin.json.");
}

function validateExtractedBundle(
  pluginDir: string,
  opts?: { allowWithoutWeights?: boolean },
): PluginManifest {
  assertNoUnsafeFiles(pluginDir);
  const manifest = readPluginManifest(pluginDir);
  if (manifest.name !== PLUGIN_NAME || !manifest.version || manifest.version === "0.0.0") {
    throw new Error(`Invalid extracted plugin.json manifest (name=${manifest.name}, version=${manifest.version}).`);
  }
  const required = opts?.allowWithoutWeights ? requiredPluginBaseFiles() : requiredPluginFiles();
  for (const rel of required) {
    const full = path.join(pluginDir, rel);
    if (!fs.existsSync(full) || !fs.lstatSync(full).isFile()) {
      throw new Error(`Invalid release archive: missing required file ${rel}`);
    }
  }
  if (process.platform !== "win32") {
    fs.chmodSync(path.join(pluginDir, "dist", "mcp-server.mjs"), 0o755);
    fs.chmodSync(path.join(pluginDir, "scripts", "hook-bridge.mjs"), 0o755);
    const tokenizer = path.join(pluginDir, "bin", "tokenizer-linux-x64");
    if (fs.existsSync(tokenizer)) fs.chmodSync(tokenizer, 0o755);
  }
  return manifest;
}

async function execTar(
  args: string[],
  cwd: string,
  timeoutMs: number,
  maxBuffer: number,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  try {
    return await execFileAsync("tar", args, {
      cwd,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer,
      windowsHide: true,
      signal,
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform === "win32" && code === "ENOENT") {
      const winTar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
      if (fs.existsSync(winTar)) {
        return await execFileAsync(winTar, args, {
          cwd,
          encoding: "utf8",
          timeout: timeoutMs,
          maxBuffer,
          windowsHide: true,
          signal,
        });
      }
    }
    throw err;
  }
}

async function assertSafeTarListing(
  archiveDir: string,
  archiveName: string,
  signal?: AbortSignal,
): Promise<void> {
  const { stdout: listing } = await execTar(
    ["-tzf", archiveName],
    archiveDir,
    TAR_LIST_TIMEOUT_MS,
    50 * 1024 * 1024,
    signal,
  );
  for (const line of listing.split(/\r?\n/)) {
    const entry = line.trim();
    if (!entry) continue;
    const norm = entry.replace(/\\/g, "/");
    if (norm.startsWith("/")) {
      throw new Error(`Refusing archive with absolute path entry: ${entry}`);
    }
    if (norm.split("/").includes("..")) {
      throw new Error(`Refusing archive with path traversal entry: ${entry}`);
    }
    if (/^[A-Za-z]:/.test(norm)) {
      throw new Error(`Refusing archive with drive-prefixed path entry: ${entry}`);
    }
  }
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(256 * 1024);
    let read = 0;
    while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function filesContentMatch(srcFile: string, destFile: string): boolean {
  let destStat: fs.Stats;
  try {
    destStat = fs.lstatSync(destFile);
  } catch {
    return false;
  }
  if (!destStat.isFile()) return false;
  const srcStat = fs.statSync(srcFile);
  if (srcStat.size !== destStat.size) return false;
  return sha256File(srcFile) === sha256File(destFile);
}

function isLockErrorCode(code: string | undefined): boolean {
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
}

function replaceFileInPlace(srcFile: string, destFile: string, targetRoot: string, relPosix: string): void {
  const srcStat = fs.statSync(srcFile);
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  try {
    if (fs.lstatSync(destFile).isDirectory()) {
      fs.rmSync(destFile, { recursive: true, force: true });
    }
  } catch {
    // destination doesn't exist
  }

  const tmpFile = `${destFile}.upd-${process.pid}-${crypto.randomUUID().slice(0, 6)}`;
  try {
    fs.copyFileSync(srcFile, tmpFile);
    if (process.platform !== "win32") {
      fs.chmodSync(tmpFile, srcStat.mode & 0o777);
    }
    try {
      fs.renameSync(tmpFile, destFile);
      return;
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException)?.code;
      if (!isLockErrorCode(code)) throw renameErr;
      try {
        fs.copyFileSync(srcFile, destFile);
        if (process.platform !== "win32") {
          fs.chmodSync(destFile, srcStat.mode & 0o777);
        }
        return;
      } catch (copyErr) {
        const copyCode = (copyErr as NodeJS.ErrnoException)?.code || code;
        if (isLockErrorCode(copyCode)) {
          throw new Error(
            `Failed to update ${relPosix} in ${targetRoot} because the file is locked (${copyCode}). Close Antigravity or stop processes using this file and retry.`,
          );
        }
        throw copyErr;
      }
    }
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

export function inPlaceSyncPluginDir(sourceDir: string, targetDir: string): void {
  if (fs.existsSync(path.join(targetDir, ".git"))) {
    throw new Error("Refusing in-place sync on a Git repository checkout.");
  }

  assertNoUnsafeFiles(sourceDir);
  const expectedManifest = readPluginManifest(sourceDir);
  fs.mkdirSync(targetDir, { recursive: true });

  const sourceFiles: string[] = [];
  const sourceDirs = new Set<string>();

  const collect = (relPrefix: string) => {
    const absDir = relPrefix ? path.join(sourceDir, relPrefix) : sourceDir;
    for (const entry of fs.readdirSync(absDir)) {
      const relPosix = relPrefix ? `${relPrefix}/${entry}` : entry;
      const absPath = path.join(sourceDir, relPosix);
      const stat = fs.lstatSync(absPath);
      if (stat.isDirectory()) {
        sourceDirs.add(relPosix);
        collect(relPosix);
      } else if (stat.isFile()) {
        sourceFiles.push(relPosix);
      }
    }
  };
  collect("");

  const sourceFileSet = new Set(sourceFiles);
  const nonManifestFiles = sourceFiles.filter((rel) => rel !== "plugin.json");

  for (const rel of nonManifestFiles) {
    const srcFile = path.join(sourceDir, rel);
    const destFile = path.join(targetDir, rel);
    if (!filesContentMatch(srcFile, destFile)) {
      replaceFileInPlace(srcFile, destFile, targetDir, rel);
    }
  }

  const pruneTarget = (relPrefix: string) => {
    const absDir = relPrefix ? path.join(targetDir, relPrefix) : targetDir;
    if (!fs.existsSync(absDir)) return;
    for (const entry of fs.readdirSync(absDir)) {
      if (entry === ".git") continue;
      const relPosix = relPrefix ? `${relPrefix}/${entry}` : entry;
      const absPath = path.join(targetDir, relPosix);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(absPath);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        pruneTarget(relPosix);
        if (!sourceDirs.has(relPosix)) {
          try {
            if (fs.readdirSync(absPath).length === 0) {
              fs.rmdirSync(absPath);
            }
          } catch {
            // best-effort cleanup of obsolete directories
          }
        }
      } else if (!sourceFileSet.has(relPosix)) {
        try {
          fs.unlinkSync(absPath);
        } catch {
          // best-effort cleanup of obsolete files
        }
      }
    }
  };
  pruneTarget("");

  if (sourceFileSet.has("plugin.json")) {
    const srcManifest = path.join(sourceDir, "plugin.json");
    const destManifest = path.join(targetDir, "plugin.json");
    if (!filesContentMatch(srcManifest, destManifest)) {
      replaceFileInPlace(srcManifest, destManifest, targetDir, "plugin.json");
    }
  }

  const actualManifest = readPluginManifest(targetDir);
  if (actualManifest.version !== expectedManifest.version) {
    throw new Error(
      `In-place sync finished but ${targetDir}/plugin.json version is v${actualManifest.version} (expected v${expectedManifest.version}).`,
    );
  }
}

function isPathEqualOrInside(candidatePath: string, rootPath: string): boolean {
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedRoot = path.resolve(rootPath);
  const normCandidate = process.platform === "win32" ? resolvedCandidate.toLowerCase() : resolvedCandidate;
  const normRoot = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
  if (normCandidate === normRoot) return true;
  const rel = path.relative(normRoot, normCandidate);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function cleanupStalePluginTempDirs(pluginRoot = getPluginRoot()): void {
  const resolvedRoot = path.resolve(pluginRoot);
  if (path.basename(resolvedRoot) !== PLUGIN_NAME) return;
  const parentDir = path.dirname(resolvedRoot);
  if (!fs.existsSync(parentDir)) return;

  const rootExists = fs.existsSync(resolvedRoot);
  let entries: string[];
  try {
    entries = fs.readdirSync(parentDir);
  } catch {
    return;
  }

  for (const entry of entries) {
    const isNewTemp = entry.startsWith(".antigravity-cn-translator-new-");
    const isBackupTemp = entry.startsWith(".antigravity-cn-translator-backup-");
    if (!isNewTemp && !(isBackupTemp && rootExists)) continue;
    const target = path.join(parentDir, entry);
    try {
      if (fs.lstatSync(target).isDirectory()) {
        fs.rmSync(target, { recursive: true, force: true });
      }
    } catch {
      // best-effort cleanup
    }
  }
}

export async function installUpdate(opts?: {
  force?: boolean;
  runningVersion?: string;
  hasActiveRuns?: () => boolean;
  beforeInstall?: () => Promise<void> | void;
  signal?: AbortSignal;
  onProgress?: UpdateProgressCallback;
  downloadTimeoutMs?: number;
  downloadIdleTimeoutMs?: number;
}): Promise<UpdateInstallResult> {
  if (installInProgress) throw new Error("An upgrade is already in progress.");
  installInProgress = true;

  const reportProgress = (progress: number, message: string) => {
    opts?.onProgress?.({ progress, total: 100, message });
  };

  try {
    opts?.signal?.throwIfAborted();
    if (opts?.hasActiveRuns?.()) {
      throw new Error("Cannot upgrade while a task is running. Wait for it to finish first.");
    }

    reportProgress(5, "Checking latest release metadata...");
    const check = await checkForUpdate({
      force: true,
      runningVersion: opts?.runningVersion,
      signal: opts?.signal,
    });
    if (check.error) throw new Error(check.error);
    if (!check.canAutoInstall) {
      throw new Error(check.cannotInstallReason || "Automatic upgrade is not available for this installation.");
    }
    if (!check.hasUpdate && !opts?.force) {
      throw new Error(`CN Translator is already up to date (v${check.onDiskVersion}).`);
    }
    if (!check.assetUrl || !check.assetName) {
      throw new Error(
        `Latest release does not provide an archive asset for platform ${getTargetPlatform()}.`,
      );
    }
    if (!check.sha256Url) {
      throw new Error("Latest release is missing SHA256SUMS.txt; refusing unverified upgrade.");
    }

    opts?.signal?.throwIfAborted();

    const userAgent = `antigravity-cn-translator/${check.currentVersion}`;
    const stagingDir = path.join(getDataDir(), "updates", "s", crypto.randomUUID().slice(0, 8));
    fs.mkdirSync(stagingDir, { recursive: true });

    try {
      reportProgress(10, "Downloading SHA256SUMS.txt...");
      const sumsBuf = await fetchWithAllowedRedirects(check.sha256Url, check.repo, userAgent, MAX_SHA256_BYTES, {
        timeoutMs: FETCH_TIMEOUT_MS,
        idleTimeoutMs: FETCH_TIMEOUT_MS,
        signal: opts?.signal,
        retries: 1,
      });
      const expectedSha256 = parseSha256Sums(sumsBuf.toString("utf8"), check.assetName);
      if (!expectedSha256) {
        throw new Error(`SHA256SUMS.txt does not contain an entry for ${check.assetName}.`);
      }

      reportProgress(15, `Downloading ${check.assetName}...`);
      let lastProgressAt = 0;
      let lastPct = -1;
      const archiveBuf = await fetchWithAllowedRedirects(check.assetUrl, check.repo, userAgent, MAX_ARCHIVE_BYTES, {
        timeoutMs: opts?.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS,
        idleTimeoutMs: opts?.downloadIdleTimeoutMs ?? DOWNLOAD_IDLE_TIMEOUT_MS,
        signal: opts?.signal,
        retries: 2,
        allowRangeResume: true,
        onRetry: (attempt, maxAttempts, resumedBytes) => {
          const resumedMb = (resumedBytes / (1024 * 1024)).toFixed(1);
          reportProgress(
            Math.max(15, lastPct),
            resumedBytes > 0
              ? `Download interrupted, resuming ${check.assetName} from ${resumedMb} MB (attempt ${attempt + 1}/${maxAttempts})...`
              : `Download interrupted, retrying ${check.assetName} (attempt ${attempt + 1}/${maxAttempts})...`,
          );
        },
        onProgress: ({ loaded, total }) => {
          const effectiveTotal =
            total && total > 0 ? total : check.assetSize && check.assetSize > 0 ? check.assetSize : undefined;
          const now = Date.now();
          const ratio = effectiveTotal ? Math.min(1, loaded / effectiveTotal) : 0;
          const pct = effectiveTotal ? Math.min(75, Math.max(15, Math.round(15 + ratio * 60))) : 20;
          if (now - lastProgressAt < 400 && pct === lastPct) return;
          lastProgressAt = now;
          lastPct = pct;
          const loadedMb = (loaded / (1024 * 1024)).toFixed(1);
          const msg = effectiveTotal
            ? `Downloading ${check.assetName} (${loadedMb} / ${(effectiveTotal / (1024 * 1024)).toFixed(1)} MB, ${Math.round(ratio * 100)}%)...`
            : `Downloading ${check.assetName} (${loadedMb} MB)...`;
          reportProgress(pct, msg);
        },
      });

      opts?.signal?.throwIfAborted();
      reportProgress(78, `Verifying SHA-256 checksum for ${check.assetName}...`);
      const actualSha256 = crypto.createHash("sha256").update(archiveBuf).digest("hex");
      if (!crypto.timingSafeEqual(Buffer.from(actualSha256, "hex"), Buffer.from(expectedSha256, "hex"))) {
        throw new Error(`SHA-256 checksum mismatch for ${check.assetName}.`);
      }

      opts?.signal?.throwIfAborted();
      reportProgress(84, "Validating and extracting release archive...");
      const archiveName = path.basename(check.assetName);
      const archivePath = path.join(stagingDir, archiveName);
      fs.writeFileSync(archivePath, archiveBuf);
      await assertSafeTarListing(stagingDir, archiveName, opts?.signal);

      opts?.signal?.throwIfAborted();
      fs.mkdirSync(path.join(stagingDir, "extracted"), { recursive: true });
      await execTar(
        ["-xzf", archiveName, "-C", "extracted"],
        stagingDir,
        TAR_EXTRACT_TIMEOUT_MS,
        20 * 1024 * 1024,
        opts?.signal,
      );

      const extractDir = path.join(stagingDir, "extracted");
      const extractedPluginDir = resolveExtractedPluginDir(extractDir);
      const isLiteAsset = isLiteArchiveName(check.assetName);
      const installedManifest = validateExtractedBundle(extractedPluginDir, {
        allowWithoutWeights: isLiteAsset,
      });

      const targetPlatform = getTargetPlatform();
      if (isLiteAsset && !hasLocalWeights(extractedPluginDir, targetPlatform)) {
        if (!hasLocalWeights(check.pluginRoot, targetPlatform)) {
          throw new Error(
            "Downloaded lite release archive without translation weights, and local weights/edge-en-zh are missing or incomplete. Please install using the full release archive.",
          );
        }
        const srcWeights = path.join(check.pluginRoot, "weights", "edge-en-zh");
        const destWeights = path.join(extractedPluginDir, "weights", "edge-en-zh");
        fs.mkdirSync(path.dirname(destWeights), { recursive: true });
        fs.cpSync(srcWeights, destWeights, { recursive: true, dereference: true, preserveTimestamps: true });
      }

      opts?.signal?.throwIfAborted();
      if (opts?.beforeInstall) {
        reportProgress(89, "Stopping local translation worker before installation...");
        await opts.beforeInstall();
        if (process.platform === "win32") {
          await sleepWithAbort(150, opts?.signal);
        }
      }

      if (isPathEqualOrInside(process.cwd(), check.pluginRoot)) {
        try {
          fs.mkdirSync(getDataDir(), { recursive: true });
          process.chdir(getDataDir());
        } catch {
          // ignore
        }
      }

      opts?.signal?.throwIfAborted();
      reportProgress(92, `Installing CN Translator v${installedManifest.version}...`);

      let method: UpdateInstallResult["method"] | undefined;
      let agyError: string | undefined;

      if (hasAgyCli()) {
        try {
          await execAgy(["plugin", "install", extractedPluginDir], AGY_INSTALL_TIMEOUT_MS, opts?.signal);
          const afterManifest = readPluginManifest(check.pluginRoot);
          if (afterManifest.version === installedManifest.version) {
            method = "agy-cli";
          } else {
            agyError = `agy plugin install exited 0 but ${check.pluginRoot}/plugin.json version is still v${afterManifest.version} (expected v${installedManifest.version}).`;
          }
        } catch (err) {
          if (isAbortFailure(err, opts?.signal)) throw err;
          agyError = err instanceof Error ? err.message : String(err);
        }
      }

      if (!method) {
        if (check.installKind !== "installed-plugin") {
          throw new Error(
            agyError
              ? `agy plugin install failed (${agyError}) and plugin is not in an Antigravity plugins directory.`
              : "Cannot install update automatically: agy CLI is unavailable and plugin is not in an Antigravity plugins directory.",
          );
        }

        if (fs.existsSync(path.join(check.pluginRoot, ".git"))) {
          throw new Error("Refusing direct-swap upgrade on a Git repository checkout.");
        }

        cleanupStalePluginTempDirs(check.pluginRoot);

        const hadExisting = fs.existsSync(check.pluginRoot);
        if (process.platform === "win32" && hadExisting) {
          inPlaceSyncPluginDir(extractedPluginDir, check.pluginRoot);
          method = "in-place-sync";
        } else {
          const parentDir = path.dirname(check.pluginRoot);
          fs.mkdirSync(parentDir, { recursive: true });
          const suffix = `${Date.now()}-${process.pid}-${crypto.randomUUID().slice(0, 6)}`;
          const siblingNew = path.join(parentDir, `.antigravity-cn-translator-new-${suffix}`);
          const siblingBackup = path.join(parentDir, `.antigravity-cn-translator-backup-${suffix}`);
          const extractedManifestPath = path.resolve(extractedPluginDir, "plugin.json");

          try {
            fs.cpSync(extractedPluginDir, siblingNew, {
              recursive: true,
              preserveTimestamps: true,
              // Never expose a second plugin.json inside plugins/ while staging.
              filter: (src) => path.resolve(src) !== extractedManifestPath,
            });
            if (process.platform !== "win32") {
              fs.chmodSync(path.join(siblingNew, "dist", "mcp-server.mjs"), 0o755);
              fs.chmodSync(path.join(siblingNew, "scripts", "hook-bridge.mjs"), 0o755);
              const tokenizer = path.join(siblingNew, "bin", "tokenizer-linux-x64");
              if (fs.existsSync(tokenizer)) fs.chmodSync(tokenizer, 0o755);
            }

            let movedOldToBackup = false;
            let renameBackupErr: unknown;

            if (hadExisting) {
              for (let attempt = 1; attempt <= 3; attempt++) {
                try {
                  fs.renameSync(check.pluginRoot, siblingBackup);
                  movedOldToBackup = true;
                  break;
                } catch (err) {
                  renameBackupErr = err;
                  const code = (err as NodeJS.ErrnoException)?.code;
                  if (!isLockErrorCode(code) || attempt === 3) break;
                  await sleepWithAbort(200, opts?.signal);
                }
              }
            }

            if (hadExisting && !movedOldToBackup) {
              fs.rmSync(siblingNew, { recursive: true, force: true });
              const lockCode = (renameBackupErr as NodeJS.ErrnoException)?.code;
              if (isLockErrorCode(lockCode) && fs.existsSync(check.pluginRoot)) {
                inPlaceSyncPluginDir(extractedPluginDir, check.pluginRoot);
                method = "in-place-sync";
              } else {
                throw renameBackupErr instanceof Error ? renameBackupErr : new Error(String(renameBackupErr));
              }
            } else {
              try {
                fs.renameSync(siblingNew, check.pluginRoot);
                fs.copyFileSync(extractedManifestPath, path.join(check.pluginRoot, "plugin.json"));
                if (hadExisting) fs.rmSync(siblingBackup, { recursive: true, force: true });
                const afterManifest = readPluginManifest(check.pluginRoot);
                if (afterManifest.version !== installedManifest.version) {
                  throw new Error(
                    `Direct-swap upgrade completed but ${check.pluginRoot}/plugin.json version is v${afterManifest.version} (expected v${installedManifest.version}).`,
                  );
                }
                method = "direct-swap";
              } catch (swapErr) {
                if (hadExisting && fs.existsSync(siblingBackup) && !fs.existsSync(check.pluginRoot)) {
                  try {
                    fs.renameSync(siblingBackup, check.pluginRoot);
                  } catch {
                    // best-effort rollback
                  }
                }
                const code = (swapErr as NodeJS.ErrnoException)?.code;
                if (isLockErrorCode(code)) {
                  const agyPrefix = agyError ? `agy CLI failed (${agyError}); ` : "";
                  throw new Error(
                    `${agyPrefix}Failed to replace ${check.pluginRoot} because files are locked (${code}). Close Antigravity or stop running MCP processes and retry.`,
                  );
                }
                throw swapErr;
              }
            }
          } finally {
            fs.rmSync(siblingNew, { recursive: true, force: true });
            if (fs.existsSync(check.pluginRoot)) {
              fs.rmSync(siblingBackup, { recursive: true, force: true });
            }
          }
        }
      }

      cachedEntry = undefined;
      reportProgress(100, `Updated CN Translator to v${installedManifest.version}.`);
      return {
        upgraded: true,
        previousVersion: check.currentVersion,
        installedVersion: installedManifest.version,
        method,
        pluginRoot: check.pluginRoot,
        releaseTag: check.releaseTag ?? `v${installedManifest.version}`,
        releaseUrl: check.releaseUrl,
        restartRequired: true,
        restartHint:
          "Restart the MCP server via Customizations > Installed > CN Translator > MCP > ⋮ > Restart (or restart Antigravity App if skills, rules, or hooks changed).",
      };
    } finally {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  } finally {
    installInProgress = false;
  }
}
