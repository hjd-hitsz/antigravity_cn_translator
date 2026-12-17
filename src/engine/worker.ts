import { EdgeTranslation } from "./inference.js";
import { getTargetPlatform, resolveWeights, type WeightsInfo } from "./weights.js";

process.env.ORT_DISABLE_TELEMETRY = "1";

type Priority = "high" | "normal";

interface WorkerRequest {
  id?: number;
  action: "prepare" | "translate" | "status" | "close";
  texts?: string[];
  priority?: Priority;
}

interface QueueItem {
  message: WorkerRequest;
}

let weights: WeightsInfo | undefined;
let engine: EdgeTranslation | undefined;
let engineLoading: Promise<void> | undefined;
let closing = false;
const queue: QueueItem[] = [];
let draining = false;

function send(message: unknown): void {
  if (process.connected && typeof process.send === "function") {
    process.send(message);
  }
}

function enqueue(message: WorkerRequest): void {
  if (message.action === "close") {
    closing = true;
    queue.length = 0;
    void drain();
    return;
  }
  if (message.action === "prepare") message.priority = "high";
  const item = { message };
  if (message.priority === "high") {
    const index = queue.findIndex((entry) => entry.message.priority !== "high");
    if (index === -1) queue.push(item);
    else queue.splice(index, 0, item);
  } else {
    queue.push(item);
  }
  void drain();
}

function getWeights(): WeightsInfo {
  if (!weights) weights = resolveWeights();
  return weights;
}

function getStatus(): Record<string, unknown> {
  const platform = getTargetPlatform();
  try {
    const info = getWeights();
    return {
      ready: Boolean(engine),
      platform,
      weightsDir: info.weightsDir,
      modelVersion: info.modelVersion,
      tokenizerVersion: info.tokenizerVersion,
      modelId: "edge-en-zh",
    };
  } catch (error) {
    return {
      ready: false,
      platform,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function ensureEngine(): Promise<WeightsInfo> {
  if (engine) return getWeights();
  if (engineLoading) {
    await engineLoading;
    return getWeights();
  }
  const info = getWeights();
  engineLoading = (async () => {
    const instance = new EdgeTranslation();
    try {
      await instance.load(info.modelDir, info.runtimeLibPath);
      engine = instance;
    } catch (error) {
      await instance.close();
      throw error;
    }
  })();
  try {
    await engineLoading;
  } finally {
    engineLoading = undefined;
  }
  return info;
}

async function handle(message: WorkerRequest): Promise<unknown> {
  if (message.action === "status") return getStatus();
  if (message.action === "prepare") {
    const info = await ensureEngine();
    return {
      id: "edge-en-zh",
      ready: true,
      platform: info.platform,
      weightsDir: info.weightsDir,
      modelDir: info.modelDir,
      runtimeLibPath: info.runtimeLibPath,
      modelVersion: info.modelVersion,
      tokenizerVersion: info.tokenizerVersion,
    };
  }
  if (message.action === "translate") {
    await ensureEngine();
    const texts = Array.isArray(message.texts) ? message.texts : [];
    const results: string[] = [];
    for (const text of texts) {
      if (typeof text !== "string" || !text.trim()) {
        results.push(typeof text === "string" ? text : "");
        continue;
      }
      const instance = engine;
      if (!instance) throw new Error("翻译模型尚未就绪");
      try {
        const translated = await instance.translate(text);
        results.push(translated.text);
      } catch (error) {
        if (!instance.isHealthy()) {
          engine = undefined;
          await instance.close().catch(() => undefined);
        }
        throw error;
      }
    }
    return results;
  }
  if (message.action === "close") return { closed: true };
  throw new Error(`未知操作：${String(message.action)}`);
}

async function drain(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    while (queue.length > 0 || closing) {
      const item = queue.shift();
      if (!item) {
        if (closing) {
          await engine?.close();
          engine = undefined;
          if (process.connected && typeof process.disconnect === "function") {
            process.disconnect();
          }
          return;
        }
        continue;
      }
      const { message } = item;
      try {
        const result = await handle(message);
        if (message.id !== undefined) send({ id: message.id, result });
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        if (message.id !== undefined) send({ id: message.id, error: text });
      }
      if (closing && queue.length === 0) {
        await engine?.close();
        engine = undefined;
        if (process.connected && typeof process.disconnect === "function") process.disconnect();
        return;
      }
    }
  } finally {
    draining = false;
  }
}

process.on("message", (message: WorkerRequest) => {
  if (!message || typeof message !== "object") return;
  enqueue(message);
});

process.on("disconnect", () => {
  closing = true;
  void drain();
});

process.on("SIGTERM", () => {
  closing = true;
  void drain();
});
