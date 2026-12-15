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
const CACHE_TTL_MS = 5 * 60 * 1000;
export const FETCH_TIMEOUT_MS = 30_000;
export const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
export const DOWNLOAD_IDLE_TIMEOUT_MS = 45_000;
export const TAR_LIST_TIMEOUT_MS = 60_000;
export const TAR_EXTRACT_TIMEOUT_MS = 120_000;
export const AGY_INSTALL_TIMEOUT_MS = 120_000;
const MAX_RELEASE_JSON_BYTES = 5 * 1024 * 1024;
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

export function hasAgyCli(): boolean {
  if (process.env.CN_TRANSLATOR_DISABLE_AGY_CLI === "1") return false;
  try {
    execFileSync(getAgyBin(), ["--version"], { stdio: "ignore", timeout: 5000 });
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

  const normalized = path.resolve(pluginRoot).replace(/\\/g, "/");
  const inStandardPluginsDir =
    normalized.includes("/.gemini/config/plugins/") ||
    normalized.includes("/.agents/plugins/") ||
    normalized.includes("/.agent/plugins/") ||
    normalized.includes("/_agents/plugins/") ||
    normalized.includes("/_agent/plugins/");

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

function getAllowedCustomApiOrigin(): string | undefined {
  const customApiBase = process.env.CN_TRANSLATOR_UPDATE_API_BASE?.trim();
  if (!customApiBase) return undefined;
  return new URL(customApiBase).origin;
}

export function assertAllowedDownloadUrl(rawUrl: string, repo: string, stage: "initial" | "redirect" = "initial"): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid download URL: ${rawUrl}`);
  }

  const customOrigin = getAllowedCustomApiOrigin();
  if (customOrigin) {
    if (parsed.origin === customOrigin) return parsed;
    throw new Error(`Refusing download from untrusted origin: ${parsed.origin}`);
  }

  if (parsed.protocol !== "https:") {
    throw new Error(`Refusing non-HTTPS download URL: ${parsed.toString()}`);
  }

  if (stage === "initial") {
    if (parsed.hostname !== "github.com" || !parsed.pathname.startsWith(`/${repo}/releases/download/`)) {
      throw new Error(`Refusing untrusted release asset URL: ${parsed.toString()}`);
    }
    return parsed;
  }

  const allowedRedirectHosts = new Set([
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
  ]);
  if (!allowedRedirectHosts.has(parsed.hostname)) {
    throw new Error(`Refusing redirected download from untrusted host: ${parsed.hostname}`);
  }
  return parsed;
}

export function parseSha256Sums(content: string, assetName: string): string | undefined {
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^([0-9a-fA-F]{64})\s+[* ]?(.+)$/);
    if (!match) continue;
    const digest = match[1].toLowerCase();
    const target = match[2].trim().replace(/\\/g, "/");
    if (path.posix.basename(target) === assetName) return digest;
  }
  return undefined;
}

export function selectReleaseAssets(
  assets: GitHubReleaseAsset[] = [],
  target: string = getTargetPlatform(),
): {
  archive?: GitHubReleaseAsset;
  sha256?: GitHubReleaseAsset;
} {
  const targetLower = target.toLowerCase();
  const exact = assets.find((asset) => {
    const name = asset.name.toLowerCase();
    return (
      name.startsWith("antigravity-cn-translator-") &&
      name.endsWith(`-${targetLower}.tar.gz`)
    );
  });
  const loose = assets.find((asset) => {
    const name = asset.name.toLowerCase();
    return name.includes("antigravity-cn-translator") && name.endsWith(`-${targetLower}.tar.gz`);
  });
  const sha256 = assets.find((asset) => asset.name.toLowerCase() === "sha256sums.txt");
  return { archive: exact ?? loose, sha256 };
}

function getApiBase(): string {
  return (process.env.CN_TRANSLATOR_UPDATE_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, "");
}

async function fetchReleaseJsonWithRedirects(endpoint: string, userAgent: string, signal?: AbortSignal) {
  const customApiBase = process.env.CN_TRANSLATOR_UPDATE_API_BASE?.trim();
  const allowedOrigin = customApiBase ? new URL(customApiBase).origin : "https://api.github.com";
  let currentUrl = new URL(endpoint);
  if (currentUrl.origin !== allowedOrigin || (!customApiBase && currentUrl.protocol !== "https:")) {
    throw new Error(`Refusing API check against untrusted origin: ${currentUrl.origin}`);
  }

  const deadline = Date.now() + FETCH_TIMEOUT_MS;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    signal?.throwIfAborted();
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw new Error(`Request timed out after ${FETCH_TIMEOUT_MS}ms`);
    const res = await httpGet(currentUrl, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": userAgent,
      },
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
  },
): Promise<Buffer> {
  let currentUrl = assertAllowedDownloadUrl(initialUrl, repo, "initial").toString();
  const totalTimeoutMs = opts?.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
  const idleTimeoutMs = opts?.idleTimeoutMs ?? DOWNLOAD_IDLE_TIMEOUT_MS;
  const deadline = Date.now() + totalTimeoutMs;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    opts?.signal?.throwIfAborted();
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw new Error(`Download timed out after ${totalTimeoutMs}ms`);
    const res = await httpGet(currentUrl, {
      headers: { "User-Agent": userAgent },
      timeoutMs: remainingMs,
      idleTimeoutMs: Math.min(idleTimeoutMs, remainingMs),
      maxBytes,
      signal: opts?.signal,
      onProgress: opts?.onProgress,
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers["location"];
      if (!location) throw new Error(`Redirect response (${res.status}) missing Location header.`);
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = assertAllowedDownloadUrl(nextUrl, repo, "redirect").toString();
      continue;
    }

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Download failed with HTTP ${res.status} (${res.statusText || "error"})`);
    }

    assertAllowedDownloadUrl(currentUrl, repo, hop === 0 ? "initial" : "redirect");
    return res.body;
  }

  throw new Error(`Exceeded maximum redirects (${MAX_REDIRECTS}) while downloading release asset.`);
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
  const eligibility = detectInstallEligibility(pluginRoot);
  const targetPlatform = getTargetPlatform();
  const cacheKey = `${pluginRoot}|${repo}|${apiBase}|${targetPlatform}`;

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
    };
  }

  const checkedAt = new Date().toISOString();
  const endpoint = `${apiBase}/repos/${repo}/releases/latest`;

  try {
    const res = await fetchReleaseJsonWithRedirects(endpoint, `antigravity-cn-translator/${runningVersion}`, opts?.signal);

    if (res.status === 404) {
      cachedEntry = { key: cacheKey, expiresAt: Date.now() + CACHE_TTL_MS, data: { checkedAt } };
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
      };
    }

    if (res.status < 200 || res.status >= 300) {
      const rateHint =
        res.status === 403 && res.headers["x-ratelimit-remaining"] === "0"
          ? "GitHub API rate limit exceeded. Try again later."
          : `GitHub API returned HTTP ${res.status}.`;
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
        error: rateHint,
      };
    }

    const payload = JSON.parse(res.body.toString("utf8")) as GitHubReleasePayload;
    const releaseTag = typeof payload.tag_name === "string" ? payload.tag_name.trim() : undefined;
    const latestVersion = releaseTag ? releaseTag.replace(/^v/i, "") : undefined;
    const { archive, sha256 } = selectReleaseAssets(payload.assets, targetPlatform);
    const hasUpdate = Boolean(latestVersion && compareSemver(latestVersion, effectiveCurrent) > 0);
    const releaseNotes = typeof payload.body === "string" && payload.body.trim() ? payload.body.trim() : undefined;

    cachedEntry = {
      key: cacheKey,
      expiresAt: Date.now() + CACHE_TTL_MS,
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
    };
  } catch (err) {
    if (opts?.signal?.aborted) throw err;
    const msg = err instanceof Error ? err.message : String(err);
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
      error: `Update check failed: ${msg}`,
    };
  }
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

export function requiredPluginFiles(platform: string = getTargetPlatform()): string[] {
  const isWindows = platform.startsWith("win32");
  const tokenizer = isWindows ? "bin/tokenizer-win32-x64.exe" : "bin/tokenizer-linux-x64";
  const runtime = isWindows
    ? "weights/edge-en-zh/runtime/win32-x64/onnxruntime-genai.dll"
    : "weights/edge-en-zh/runtime/linux-x64/libonnxruntime-genai.so";
  return [
    "plugin.json",
    "mcp_config.json",
    "hooks.json",
    "dist/mcp-server.mjs",
    "dist/translation-worker.mjs",
    "dist/ui/dashboard.html",
    "scripts/hook-bridge.mjs",
    tokenizer,
    "weights/edge-en-zh/manifest.json",
    "weights/edge-en-zh/model/config.json",
    "weights/edge-en-zh/model/genai_config.json",
    "weights/edge-en-zh/model/tokenizer.json",
    "weights/edge-en-zh/model/encoder.onnx",
    "weights/edge-en-zh/model/decoder.onnx",
    runtime,
  ];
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

function validateExtractedBundle(pluginDir: string): PluginManifest {
  assertNoUnsafeFiles(pluginDir);
  const manifest = readPluginManifest(pluginDir);
  if (manifest.name !== PLUGIN_NAME || !manifest.version || manifest.version === "0.0.0") {
    throw new Error(`Invalid extracted plugin.json manifest (name=${manifest.name}, version=${manifest.version}).`);
  }
  for (const rel of requiredPluginFiles()) {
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

async function assertSafeTarListing(
  archiveDir: string,
  archiveName: string,
  signal?: AbortSignal,
): Promise<void> {
  const { stdout: listing } = await execFileAsync("tar", ["-tzf", archiveName], {
    cwd: archiveDir,
    encoding: "utf8",
    timeout: TAR_LIST_TIMEOUT_MS,
    maxBuffer: 50 * 1024 * 1024,
    signal,
  });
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

export async function installUpdate(opts?: {
  force?: boolean;
  runningVersion?: string;
  hasActiveRuns?: () => boolean;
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
    const stagingDir = path.join(
      getDataDir(),
      "updates",
      "staging",
      `${Date.now()}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`,
    );
    fs.mkdirSync(stagingDir, { recursive: true });

    try {
      reportProgress(10, "Downloading SHA256SUMS.txt...");
      const sumsBuf = await fetchWithAllowedRedirects(check.sha256Url, check.repo, userAgent, MAX_SHA256_BYTES, {
        timeoutMs: FETCH_TIMEOUT_MS,
        idleTimeoutMs: FETCH_TIMEOUT_MS,
        signal: opts?.signal,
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
      await execFileAsync("tar", ["-xzf", archiveName, "-C", "extracted"], {
        cwd: stagingDir,
        timeout: TAR_EXTRACT_TIMEOUT_MS,
        maxBuffer: 20 * 1024 * 1024,
        signal: opts?.signal,
      });

      const extractDir = path.join(stagingDir, "extracted");
      const extractedPluginDir = resolveExtractedPluginDir(extractDir);
      const installedManifest = validateExtractedBundle(extractedPluginDir);

      opts?.signal?.throwIfAborted();
      reportProgress(92, `Installing CN Translator v${installedManifest.version}...`);

      let method: UpdateInstallResult["method"];
      if (hasAgyCli()) {
        await execFileAsync(getAgyBin(), ["plugin", "install", extractedPluginDir], {
          encoding: "utf8",
          timeout: AGY_INSTALL_TIMEOUT_MS,
          maxBuffer: 20 * 1024 * 1024,
        });
        method = "agy-cli";
      } else if (check.installKind === "installed-plugin") {
        if (fs.existsSync(path.join(check.pluginRoot, ".git"))) {
          throw new Error("Refusing direct-swap upgrade on a Git repository checkout.");
        }
        const parentDir = path.dirname(check.pluginRoot);
        fs.mkdirSync(parentDir, { recursive: true });
        const suffix = `${Date.now()}-${process.pid}-${crypto.randomUUID().slice(0, 6)}`;
        const siblingNew = path.join(parentDir, `.antigravity-cn-translator-new-${suffix}`);
        const siblingBackup = path.join(parentDir, `.antigravity-cn-translator-backup-${suffix}`);

        fs.cpSync(extractedPluginDir, siblingNew, { recursive: true, preserveTimestamps: true });
        if (process.platform !== "win32") {
          fs.chmodSync(path.join(siblingNew, "dist", "mcp-server.mjs"), 0o755);
          fs.chmodSync(path.join(siblingNew, "scripts", "hook-bridge.mjs"), 0o755);
          const tokenizer = path.join(siblingNew, "bin", "tokenizer-linux-x64");
          if (fs.existsSync(tokenizer)) fs.chmodSync(tokenizer, 0o755);
        }

        const hadExisting = fs.existsSync(check.pluginRoot);
        try {
          if (hadExisting) fs.renameSync(check.pluginRoot, siblingBackup);
          try {
            fs.renameSync(siblingNew, check.pluginRoot);
          } catch (swapErr) {
            if (hadExisting && fs.existsSync(siblingBackup) && !fs.existsSync(check.pluginRoot)) {
              try {
                fs.renameSync(siblingBackup, check.pluginRoot);
              } catch {
                // best-effort rollback
              }
            }
            throw swapErr;
          }
        } catch (err) {
          fs.rmSync(siblingNew, { recursive: true, force: true });
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === "EBUSY" || code === "EPERM") {
            throw new Error(
              `Failed to replace ${check.pluginRoot} because files are locked (${code}). Close Antigravity or stop running MCP processes and retry, or install agy CLI.`,
            );
          }
          throw err;
        }
        if (hadExisting) fs.rmSync(siblingBackup, { recursive: true, force: true });
        method = "direct-swap";
      } else {
        throw new Error(
          "Cannot install update automatically: agy CLI is unavailable and plugin is not in an Antigravity plugins directory.",
        );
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
