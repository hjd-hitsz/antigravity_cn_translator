import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getPluginRootDir } from "../bridge.js";
import type { TranslationPriority } from "../types.js";
import { getTargetPlatform } from "./weights.js";

export interface EngineStatus {
  ready: boolean;
  platform: string;
  weightsDir?: string;
  modelVersion?: string;
  tokenizerVersion?: string;
  modelId?: string;
  error?: string;
}

export interface EnginePrepareResult extends EngineStatus {
  ready: true;
  modelDir?: string;
  runtimeLibPath?: string;
}

export interface TranslateOptions {
  priority?: TranslationPriority;
  signal?: AbortSignal;
}

export interface TranslationEngine {
  status(): Promise<EngineStatus>;
  prepare(): Promise<EnginePrepareResult>;
  translate(texts: string[], opts?: TranslateOptions): Promise<string[]>;
  restart(): Promise<EngineStatus>;
  stop?(): Promise<void>;
  close(): Promise<void>;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanup?: () => void;
}

export interface TranslationEngineClientOptions {
  workerPath?: string;
  adapter?: TranslationEngine;
}

export class TranslationEngineClient implements TranslationEngine {
  private readonly workerPathOverride?: string;
  private readonly adapter?: TranslationEngine;
  private worker?: ChildProcess;
  private nextId = 0;
  private readonly pending = new Map<number, PendingCall>();
  private diagnostic = "";
  private closing = false;

  constructor(options: TranslationEngineClientOptions = {}) {
    this.workerPathOverride = options.workerPath;
    this.adapter = options.adapter;
  }

  private workerPath(): string {
    if (this.workerPathOverride) return this.workerPathOverride;
    if (process.env.CN_TRANSLATOR_WORKER_PATH?.trim()) return process.env.CN_TRANSLATOR_WORKER_PATH.trim();
    return path.join(getPluginRootDir(), "dist", "translation-worker.mjs");
  }

  private failAll(error: Error): void {
    for (const [id, call] of this.pending) {
      this.pending.delete(id);
      call.cleanup?.();
      call.reject(error);
    }
  }

  private ensureWorker(): ChildProcess {
    if (this.worker) return this.worker;
    const workerPath = this.workerPath();
    if (!fs.existsSync(workerPath)) {
      throw new Error(`未找到翻译工作进程：${workerPath}。请先运行 npm run build。`);
    }
    this.diagnostic = "";
    const child = fork(workerPath, [], {
      execArgv: [],
      env: { ...process.env, ORT_DISABLE_TELEMETRY: "1" },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      windowsHide: true,
    });
    this.worker = child;
    child.stderr?.on("data", (bytes: Buffer) => {
      this.diagnostic = (this.diagnostic + bytes.toString("utf8")).slice(-2000);
    });
    child.on("message", (message: { id?: number; result?: unknown; error?: string }) => {
      if (typeof message?.id !== "number") return;
      const call = this.pending.get(message.id);
      if (!call) return;
      this.pending.delete(message.id);
      call.cleanup?.();
      if (message.error) call.reject(new Error(message.error));
      else call.resolve(message.result);
    });
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.worker !== child) return;
      this.worker = undefined;
      const detail = this.diagnostic.trim() || `翻译工作进程已退出 (code=${code ?? "null"}, signal=${signal ?? "null"})`;
      this.failAll(new Error(detail));
    };
    child.on("error", (err) => {
      if (this.worker !== child) return;
      this.worker = undefined;
      this.failAll(err instanceof Error ? err : new Error(String(err)));
    });
    child.on("exit", onExit);
    return child;
  }

  private callWorker<T>(
    action: "prepare" | "translate" | "status" | "close",
    payload: { texts?: string[]; priority?: TranslationPriority } = {},
    opts: TranslateOptions = {},
  ): Promise<T> {
    if (this.adapter) {
      return this.callAdapter(action, payload, opts) as Promise<T>;
    }
    const signal = opts.signal;
    if (signal?.aborted) return Promise.reject(abortError(signal));
    let child: ChildProcess;
    try {
      child = this.ensureWorker();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        const call = this.pending.get(id);
        if (!call) return;
        this.pending.delete(id);
        call.cleanup?.();
        reject(signal ? abortError(signal) : new Error("翻译请求已取消"));
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        cleanup: () => signal?.removeEventListener("abort", onAbort),
      });
      try {
        child.send({
          id,
          action,
          texts: payload.texts,
          priority: payload.priority,
        });
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private async callAdapter(
    action: "prepare" | "translate" | "status" | "close",
    payload: { texts?: string[]; priority?: TranslationPriority },
    opts: TranslateOptions,
  ): Promise<unknown> {
    const adapter = this.adapter!;
    if (action === "status") return adapter.status();
    if (action === "prepare") return adapter.prepare();
    if (action === "translate") return adapter.translate(payload.texts ?? [], opts);
    await adapter.close();
    return { closed: true };
  }

  async status(): Promise<EngineStatus> {
    if (this.adapter) return this.adapter.status();
    try {
      return await this.callWorker<EngineStatus>("status");
    } catch (error) {
      return {
        ready: false,
        platform: getTargetPlatform(),
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async prepare(): Promise<EnginePrepareResult> {
    if (this.adapter) return this.adapter.prepare();
    return this.callWorker<EnginePrepareResult>("prepare", { priority: "high" });
  }

  async translate(texts: string[], opts: TranslateOptions = {}): Promise<string[]> {
    if (this.adapter) return this.adapter.translate(texts, opts);
    if (!Array.isArray(texts) || texts.length === 0) return [];
    return this.callWorker<string[]>(
      "translate",
      { texts, priority: opts.priority ?? "normal" },
      opts,
    );
  }

  async restart(): Promise<EngineStatus> {
    if (this.adapter) return this.adapter.restart();
    await this.killWorker();
    return this.status();
  }

  async stop(): Promise<void> {
    if (this.adapter) {
      await this.adapter.stop?.();
      return;
    }
    const child = this.worker;
    if (!child) return;
    this.worker = undefined;
    this.failAll(new Error("翻译引擎已暂停以执行更新"));
    if (child.exitCode !== null || child.signalCode) return;
    try {
      if (child.connected) child.send({ action: "close" });
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      let termTimer: ReturnType<typeof setTimeout> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (termTimer) clearTimeout(termTimer);
        if (killTimer) clearTimeout(killTimer);
      };
      const onExit = () => {
        cleanup();
        resolve();
      };
      child.once("exit", onExit);
      if (child.exitCode !== null || child.signalCode) {
        child.removeListener("exit", onExit);
        cleanup();
        resolve();
        return;
      }
      termTimer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }, 600);
      termTimer.unref?.();
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        cleanup();
        resolve();
      }, 1500);
      killTimer.unref?.();
    });
  }

  private async killWorker(): Promise<void> {
    const child = this.worker;
    if (!child) return;
    this.worker = undefined;
    this.failAll(new Error("翻译引擎正在重启"));
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 1500);
      timer.unref?.();
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    if (this.adapter) {
      await this.adapter.close();
      return;
    }
    const child = this.worker;
    if (!child) return;
    try {
      await this.callWorker("close").catch(() => undefined);
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 1500);
      timer.unref?.();
      if (child.exitCode !== null || child.signalCode) {
        clearTimeout(timer);
        resolve();
        return;
      }
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.worker = undefined;
  }
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  if (typeof reason === "string" && reason) return new Error(reason);
  return new Error("翻译请求已取消");
}

export const engineClient = new TranslationEngineClient();
