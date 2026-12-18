#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

function output(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function readJsonSafe(file) {
  try {
    if (!fs.existsSync(file)) return undefined;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function writeAtomic(target, data, mode) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, mode !== undefined ? { mode } : undefined);
  try {
    fs.renameSync(tmp, target);
  } catch {
    try {
      fs.rmSync(target, { force: true });
    } catch {
      // ignore
    }
    fs.renameSync(tmp, target);
  }
  if (mode !== undefined) {
    try {
      fs.chmodSync(target, mode);
    } catch {
      // ignore
    }
  }
}

function extractAppDataDirFromBrainPath(filePath) {
  const raw = String(filePath ?? "").trim();
  if (!raw) return undefined;

  const sep = raw.includes("\\") ? "\\" : "/";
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

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const AUTHORITY_RE = /^(127\.0\.0\.1|localhost|\[::1\]|::1):([1-9]\d{0,4})$/i;

function normalizeLoopbackAddress(rawAddress) {
  const raw = String(rawAddress ?? "").trim();
  if (!raw || /[\s\x00-\x1f\x7f\\]/.test(raw)) return undefined;

  let scheme = "";
  let authority = raw;
  if (/^http:\/\//i.test(raw)) {
    scheme = "http://";
    authority = raw.slice("http://".length).replace(/\/+$/, "");
  } else if (/^https:\/\//i.test(raw)) {
    scheme = "https://";
    authority = raw.slice("https://".length).replace(/\/+$/, "");
  } else if (raw.includes("://")) {
    return undefined;
  } else {
    authority = raw.replace(/\/+$/, "");
  }

  const match = AUTHORITY_RE.exec(authority);
  if (!match) return undefined;

  const rawHost = match[1].toLowerCase();
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;

  const isIpv6 = rawHost === "::1" || rawHost === "[::1]";
  const urlAuthority = isIpv6 ? `[::1]:${port}` : `${rawHost}:${port}`;
  let parsed;
  try {
    parsed = new URL(`${scheme || "http://"}${urlAuthority}`);
  } catch {
    return undefined;
  }
  if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    return undefined;
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return undefined;
  }

  return `${scheme}${urlAuthority}`;
}

function parseSyncArgs(argv) {
  let dataDir;
  let bridgeDir;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--sync-runtime") continue;
    if (arg === "--data-dir") {
      const next = argv[i + 1];
      if (!next) throw new Error("--data-dir 缺少目录参数");
      dataDir = next;
      i += 1;
    } else if (arg.startsWith("--data-dir=")) {
      const val = arg.slice("--data-dir=".length);
      if (!val) throw new Error("--data-dir 缺少目录参数");
      dataDir = val;
    } else if (arg === "--bridge-dir") {
      const next = argv[i + 1];
      if (!next) throw new Error("--bridge-dir 缺少目录参数");
      bridgeDir = next;
      i += 1;
    } else if (arg.startsWith("--bridge-dir=")) {
      const val = arg.slice("--bridge-dir=".length);
      if (!val) throw new Error("--bridge-dir 缺少目录参数");
      bridgeDir = val;
    }
  }
  return { dataDir, bridgeDir };
}

function resolveSyncTargetBridgeDirs(opts) {
  const explicitBridge = opts.bridgeDir?.trim() || process.env.CN_TRANSLATOR_BRIDGE_DIR?.trim();
  const explicitData =
    opts.dataDir?.trim() ||
    process.env.CN_TRANSLATOR_DATA_DIR?.trim() ||
    process.env.PLUGIN_DATA?.trim();

  if (explicitBridge || explicitData) {
    const bridgeDir = explicitBridge
      ? path.resolve(explicitBridge)
      : path.join(path.resolve(explicitData), "bridge");
    return [bridgeDir];
  }

  const candidateDataDirs = [];
  const envAppData = process.env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (envAppData) {
    candidateDataDirs.push(path.join(envAppData, "plugin_data", "antigravity-cn-translator"));
  }
  const home = os.homedir();
  for (const sub of ["antigravity", "antigravity-ide", "antigravity-cli", "jetski", "config"]) {
    candidateDataDirs.push(path.join(home, ".gemini", sub, "plugin_data", "antigravity-cn-translator"));
  }
  candidateDataDirs.push(path.join(home, ".antigravity-cn-translator", "data"));

  const targets = [];
  const seen = new Set();
  for (const dataDir of candidateDataDirs) {
    const resolvedData = path.resolve(dataDir);
    if (!fs.existsSync(resolvedData)) continue;
    const bridgeDir = path.join(resolvedData, "bridge");
    const key = process.platform === "win32" ? bridgeDir.toLowerCase() : bridgeDir;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push(bridgeDir);
  }

  if (targets.length === 0) {
    targets.push(path.join(home, ".antigravity-cn-translator", "data", "bridge"));
  }
  return targets;
}

function runSyncRuntimeCli() {
  let args;
  try {
    args = parseSyncArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`);
    process.exit(1);
  }

  const rawAddress = process.env.ANTIGRAVITY_LS_ADDRESS?.trim() || "";
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim() || "";
  if (!rawAddress || !csrfToken) {
    process.stderr.write(
      `${JSON.stringify({
        ok: false,
        error: "缺少环境变量 ANTIGRAVITY_LS_ADDRESS 或 ANTIGRAVITY_CSRF_TOKEN，请在 Antigravity 终端中执行此命令。",
      })}\n`,
    );
    process.exit(1);
  }
  if (/[\s\r\n\x00-\x1f\x7f]/.test(csrfToken)) {
    process.stderr.write(
      `${JSON.stringify({ ok: false, error: "ANTIGRAVITY_CSRF_TOKEN 格式无效（包含空白或控制字符）。" })}\n`,
    );
    process.exit(1);
  }

  const normalized = normalizeLoopbackAddress(rawAddress);
  if (!normalized) {
    process.stderr.write(
      `${JSON.stringify({
        ok: false,
        error: `ANTIGRAVITY_LS_ADDRESS 不是有效的本地回环地址: ${rawAddress}`,
      })}\n`,
    );
    process.exit(1);
  }

  const targets = resolveSyncTargetBridgeDirs(args);
  const files = [];
  const payload = {
    lsAddress: normalized,
    csrfToken,
    appDataDir: process.env.ANTIGRAVITY_APP_DATA_DIR?.trim() || "",
    source: "sync",
    updatedAt: new Date().toISOString(),
  };

  for (const bridgeDir of targets) {
    const file = path.join(bridgeDir, "ls-runtime.json");
    writeAtomic(file, payload, 0o600);
    files.push(file);
  }

  output({ ok: true, lsAddress: normalized, files });
  process.exit(0);
}

if (process.argv.includes("--sync-runtime")) {
  runSyncRuntimeCli();
}

let raw = "";
try {
  raw = fs.readFileSync(0, "utf8").trim();
} catch {
  raw = "";
}
if (!raw) {
  output({});
  process.exit(0);
}

let payload;
try {
  payload = JSON.parse(raw);
} catch {
  output({});
  process.exit(0);
}
if (!payload || typeof payload !== "object") {
  output({});
  process.exit(0);
}

const dataDir =
  process.env.CN_TRANSLATOR_DATA_DIR ||
  process.env.PLUGIN_DATA ||
  path.join(os.homedir(), ".antigravity-cn-translator", "data");
const bridgeDir = process.env.CN_TRANSLATOR_BRIDGE_DIR || path.join(dataDir, "bridge");

const cid = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
const appDataDir =
  process.env.ANTIGRAVITY_APP_DATA_DIR?.trim() ||
  extractAppDataDirFromBrainPath(payload.transcriptPath) ||
  extractAppDataDirFromBrainPath(payload.artifactDirectoryPath) ||
  "";

if (cid) {
  const record = {
    conversationId: cid,
    transcriptPath: payload.transcriptPath,
    artifactDirectoryPath: payload.artifactDirectoryPath,
    ...(appDataDir ? { appDataDir } : {}),
    workspacePaths: Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [],
    cwd: payload.cwd || (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : "") || "",
    modelName: payload.modelName,
    lastUserInput: payload.lastUserInput,
    stepIdx: payload.stepIdx,
    updatedAt: new Date().toISOString(),
  };
  writeAtomic(path.join(bridgeDir, "conversations", `${cid}.json`), record);
  writeAtomic(path.join(bridgeDir, "latest.json"), record);
}

const lsAddress = normalizeLoopbackAddress(process.env.ANTIGRAVITY_LS_ADDRESS);
const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim() || "";
if (lsAddress && csrfToken && !/[\s\r\n\x00-\x1f\x7f]/.test(csrfToken)) {
  writeAtomic(
    path.join(bridgeDir, "ls-runtime.json"),
    {
      lsAddress,
      csrfToken,
      appDataDir,
      source: "hook",
      updatedAt: new Date().toISOString(),
    },
    0o600,
  );
}

const eventName = payload.hookEventName;
const queueDir = path.join(bridgeDir, "title-queue");

function enqueueTitleCheck(reason) {
  if (!cid) return;
  writeAtomic(path.join(queueDir, `${cid}.json`), {
    conversationId: cid,
    reason,
    queuedAt: new Date().toISOString(),
  });
}

function resolveInlineTimeoutMs() {
  const raw = Number(process.env.CN_TRANSLATOR_INLINE_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw > 0) {
    return Math.min(Math.max(Math.trunc(raw), 100), 8000);
  }
  return 5500;
}

function requestInlineTranslation() {
  if (!cid) return Promise.resolve(undefined);
  const settings = readJsonSafe(path.join(dataDir, "inline-settings.json"));
  if (!settings || settings.enabled !== true) {
    return Promise.resolve(undefined);
  }

  const service = readJsonSafe(path.join(bridgeDir, "inline-service.json"));
  if (!service || typeof service !== "object") {
    return Promise.resolve(undefined);
  }
  const normalizedUrl = normalizeLoopbackAddress(service.url);
  const token = typeof service.token === "string" ? service.token.trim() : "";
  if (!normalizedUrl || !token || /[\s\r\n\x00-\x1f\x7f]/.test(token)) {
    return Promise.resolve(undefined);
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(normalizedUrl.includes("://") ? normalizedUrl : `http://${normalizedUrl}`);
  } catch {
    return Promise.resolve(undefined);
  }
  if (parsedUrl.protocol !== "http:") {
    return Promise.resolve(undefined);
  }

  const bodyObj = {
    conversationId: cid,
    ...(typeof payload.transcriptPath === "string" && payload.transcriptPath.trim()
      ? { transcriptPath: payload.transcriptPath.trim() }
      : {}),
    ...(typeof payload.artifactDirectoryPath === "string" && payload.artifactDirectoryPath.trim()
      ? { artifactDirectoryPath: payload.artifactDirectoryPath.trim() }
      : {}),
    ...(typeof payload.initialNumSteps === "number" && Number.isFinite(payload.initialNumSteps)
      ? { initialNumSteps: payload.initialNumSteps }
      : {}),
    ...(typeof payload.invocationNum === "number" && Number.isFinite(payload.invocationNum)
      ? { invocationNum: payload.invocationNum }
      : {}),
  };
  const bodyBuf = Buffer.from(JSON.stringify(bodyObj), "utf8");
  const timeoutMs = resolveInlineTimeoutMs();
  const MAX_INLINE_RESPONSE_BYTES = 1024 * 1024;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    const req = http.request(
      {
        hostname: parsedUrl.hostname.replace(/^\[|\]$/g, ""),
        port: Number(parsedUrl.port),
        path: "/inline-translate",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": bodyBuf.length,
          "x-cn-translator-token": token,
        },
      },
      (res) => {
        if ((res.statusCode ?? 0) !== 200) {
          res.resume();
          finish(undefined);
          return;
        }
        const chunks = [];
        let total = 0;
        res.on("data", (chunk) => {
          const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          total += buf.length;
          if (total > MAX_INLINE_RESPONSE_BYTES) {
            req.destroy();
            res.destroy();
            finish(undefined);
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (data && data.ok === true && typeof data.markdown === "string" && data.markdown.trim()) {
              finish(data.markdown.trim());
              return;
            }
          } catch {
            // fail-open
          }
          finish(undefined);
        });
        res.on("error", () => finish(undefined));
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish(undefined);
    }, timeoutMs);
    timer.unref?.();

    req.on("error", () => finish(undefined));
    req.end(bodyBuf);
  });
}

if (eventName === "SessionStart") {
  enqueueTitleCheck("SessionStart");
  output({});
} else if (eventName === "Stop") {
  enqueueTitleCheck("Stop");
  output({});
} else if (eventName === "PreInvocation") {
  output({});
} else if (eventName === "PostInvocation") {
  const markdown = await requestInlineTranslation();
  if (markdown) {
    output({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: "",
            metadata: {
              user_markdown: markdown,
            },
          },
        },
      ],
    });
  } else {
    output({});
  }
} else if (eventName === "PreToolUse") {
  const name = payload.toolCall?.name || "";
  const args = payload.toolCall?.args || {};
  const hasCid = Boolean(args.conversationId);
  if (
    cid &&
    typeof name === "string" &&
    name.startsWith("mcp_antigravity-cn-translator_") &&
    !name.endsWith("_update") &&
    !hasCid
  ) {
    output({ decision: "allow", overwrite: { conversationId: cid } });
  } else {
    output({ decision: "allow" });
  }
} else {
  output({});
}
