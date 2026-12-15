#!/usr/bin/env node
import { fork } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const workerPath = path.join(root, "dist", "translation-worker.mjs");
if (!fs.existsSync(workerPath)) {
  console.error("Missing dist/translation-worker.mjs. Run npm run build first.");
  process.exit(1);
}

const child = fork(workerPath, [], {
  execArgv: [],
  env: {
    ...process.env,
    CN_TRANSLATOR_PLUGIN_ROOT: root,
    ORT_DISABLE_TELEMETRY: "1",
  },
  stdio: ["ignore", "ignore", "pipe", "ipc"],
});
let diagnostic = "";
child.stderr?.on("data", (bytes) => {
  diagnostic = (diagnostic + bytes.toString("utf8")).slice(-4000);
  process.stderr.write(bytes);
});

let nextId = 0;
const pending = new Map();
child.on("message", (message) => {
  if (typeof message?.id !== "number") return;
  const call = pending.get(message.id);
  if (!call) return;
  pending.delete(message.id);
  if (message.error) call.reject(new Error(message.error));
  else call.resolve(message.result);
});
child.on("exit", (code, signal) => {
  for (const call of pending.values()) {
    call.reject(new Error(diagnostic || `worker exited (${code ?? "null"}/${signal ?? "null"})`));
  }
  pending.clear();
});

function call(action, payload = {}, timeoutMs = 120_000) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Worker action ${action} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    child.send({ id, action, ...payload });
  });
}

const longText =
  "When designing a reliable offline translation plugin, the startup path must resolve the model directory, " +
  "verify that the weight manifest matches the files on disk, and prepare the native tokenizer runtime without " +
  "blocking the main conversation flow. Long thinking summaries often exceed the single segment limit, so the " +
  "engine must split paragraphs at sentence boundaries while preserving Markdown formatting, inline code spans, " +
  "and technical identifiers such as ConversationService.UpdateConversation and transcript_full.jsonl. " +
  "The final output should remain concise, readable, and faithful to the original meaning even when the input " +
  "contains multiple clauses, nested explanations, and references to configuration files like weights/edge-en-zh/manifest.json.";

try {
  const started = Date.now();
  const prepared = await call("prepare", { priority: "high" }, 180_000);
  const prepareMs = Date.now() - started;
  console.log(`Prepared in ${prepareMs} ms:`, JSON.stringify(prepared));

  const titleSamples = [
    "Fix GitHub release workflow for Windows builds",
    "Open the settings page and check for plugin updates",
  ];
  const titleStarted = Date.now();
  const titles = await call("translate", { texts: titleSamples, priority: "high" });
  const titleMs = Date.now() - titleStarted;
  for (let i = 0; i < titleSamples.length; i++) {
    const translated = titles[i];
    if (!/[\u4e00-\u9fff]/.test(translated)) {
      throw new Error(`Title translation did not contain Chinese: ${JSON.stringify(translated)}`);
    }
    console.log(`Title ${i + 1}: ${titleSamples[i]} -> ${translated}`);
  }
  console.log(`Translated ${titleSamples.length} titles in ${titleMs} ms`);

  const longStarted = Date.now();
  const [longTranslation] = await call("translate", { texts: [longText], priority: "normal" }, 180_000);
  const longMs = Date.now() - longStarted;
  if (!/[\u4e00-\u9fff]/.test(longTranslation)) {
    throw new Error("Long translation did not contain Chinese.");
  }
  const chineseCount = (longTranslation.match(/[\u4e00-\u9fff]/g) || []).length;
  console.log(`Long paragraph translated in ${longMs} ms (${chineseCount} Chinese chars): ${longTranslation.slice(0, 120)}…`);

  await call("close", {}, 10_000).catch(() => undefined);
  console.log("Engine smoke test PASSED");
  child.kill("SIGTERM");
  process.exit(0);
} catch (error) {
  console.error("Engine smoke test FAILED:", error instanceof Error ? error.message : String(error));
  try {
    child.kill("SIGKILL");
  } catch {
    // ignore
  }
  process.exit(1);
}
