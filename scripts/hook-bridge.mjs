#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function output(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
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

const cid = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";

if (cid) {
  const record = {
    conversationId: cid,
    transcriptPath: payload.transcriptPath,
    artifactDirectoryPath: payload.artifactDirectoryPath,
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

const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
if (lsAddress && csrfToken) {
  writeAtomic(
    path.join(bridgeDir, "ls-runtime.json"),
    {
      lsAddress,
      csrfToken,
      appDataDir: process.env.ANTIGRAVITY_APP_DATA_DIR || "",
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

if (eventName === "SessionStart") {
  enqueueTitleCheck("SessionStart");
  output({});
} else if (eventName === "Stop") {
  enqueueTitleCheck("Stop");
  output({});
} else if (eventName === "PreInvocation" || eventName === "PostInvocation") {
  output({});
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
