import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { getDataDir, getPluginRootDir } from "../bridge.js";

const MAX_FRAME_BYTES = 4 * 1024 * 1024;

interface PendingRequest {
  resolve: (value: Buffer) => void;
  reject: (error: Error) => void;
}

function resolveOnnxRuntimeBinDir(): string {
  const require = createRequire(import.meta.url);
  const packageJson = require.resolve("onnxruntime-node/package.json");
  const packageDir = path.dirname(packageJson);
  const platformDir = process.platform === "win32" ? "win32" : process.platform;
  const archDir = process.arch === "x64" ? "x64" : process.arch;
  return path.join(packageDir, "bin", "napi-v6", platformDir, archDir);
}

function setPathCaseInsensitive(env: NodeJS.ProcessEnv, value: string): void {
  const existingKey = Object.keys(env).find((key) => key.toLowerCase() === "path");
  env[existingKey || "PATH"] = value;
}

function ensureLinuxOnnxRuntimeLink(runtimeLinksDir: string, ortBinDir: string): void {
  const source = path.join(ortBinDir, "libonnxruntime.so.1");
  if (!fs.existsSync(source)) {
    throw new Error(`未找到 onnxruntime-node Linux 运行库：${source}。请重新安装依赖 (npm ci)。`);
  }
  fs.mkdirSync(runtimeLinksDir, { recursive: true });
  const target = path.join(runtimeLinksDir, "libonnxruntime.so");
  try {
    if (fs.existsSync(target)) {
      const sourceStat = fs.statSync(source);
      const targetStat = fs.statSync(target);
      if (sourceStat.ino === targetStat.ino && sourceStat.dev === targetStat.dev) return;
      fs.rmSync(target, { force: true });
    }
    try {
      fs.linkSync(source, target);
    } catch {
      fs.copyFileSync(source, target);
      try {
        fs.chmodSync(target, 0o644);
      } catch {
        // ignore
      }
    }
  } catch (error) {
    try {
      fs.copyFileSync(source, target);
      fs.chmodSync(target, 0o644);
    } catch {
      throw error;
    }
  }
}

export class EdgeTokenizer {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending: PendingRequest[] = [];
  private buffer: Buffer = Buffer.alloc(0);
  private error: Error | null = null;
  private closed = false;

  get fatalError(): Error | null {
    return this.error;
  }

  constructor(modelDir: string, runtimeLibPath: string) {
    const root = getPluginRootDir();
    const binaryName = process.platform === "win32" ? "tokenizer-win32-x64.exe" : "tokenizer-linux-x64";
    const binaryPath = path.join(root, "bin", binaryName);
    if (!fs.existsSync(binaryPath)) {
      throw new Error(`未找到分词器可执行文件：${binaryPath}。请先运行 npm run build。`);
    }

    const ortBinDir = resolveOnnxRuntimeBinDir();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ORT_DISABLE_TELEMETRY: "1",
    };

    const spawnArgs = [modelDir, runtimeLibPath];
    if (process.platform === "win32") {
      const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") || "PATH";
      const currentPath = env[pathKey] || "";
      const merged = [path.dirname(runtimeLibPath), ortBinDir, currentPath].filter(Boolean).join(";");
      setPathCaseInsensitive(env, merged);
      const ortDllCandidate = [path.join(ortBinDir, "onnxruntime.dll"), path.join(root, "bin", "onnxruntime.dll")].find(
        (candidate) => fs.existsSync(candidate),
      );
      if (ortDllCandidate) spawnArgs.push(ortDllCandidate);
    } else {
      const runtimeLinksDir = path.join(getDataDir(), "runtime-links");
      ensureLinuxOnnxRuntimeLink(runtimeLinksDir, ortBinDir);
      const currentLd = env.LD_LIBRARY_PATH || "";
      env.LD_LIBRARY_PATH = [path.dirname(runtimeLibPath), runtimeLinksDir, currentLd].filter(Boolean).join(":");
    }

    this.child = spawn(binaryPath, spawnArgs, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let diagnostic = "";
    this.child.stderr.on("data", (bytes: Buffer) => {
      diagnostic = (diagnostic + bytes.toString("utf8")).slice(-2000);
    });

    const fail = (error: Error): void => {
      if (this.error) return;
      this.error = error;
      for (const request of this.pending.splice(0)) request.reject(error);
    };

    let stdinError: Error | undefined;
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    const clearExitTimer = (): void => {
      if (exitTimer) {
        clearTimeout(exitTimer);
        exitTimer = undefined;
      }
    };
    const failWithExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      clearExitTimer();
      const baseMsg = `翻译分词进程已退出 (code=${code ?? "null"}, signal=${signal ?? "null"})`;
      const detail = diagnostic.trim();
      fail(new Error(detail || (stdinError ? `${baseMsg}: ${stdinError.message}` : baseMsg)));
    };

    this.child.on("error", (err) => {
      clearExitTimer();
      fail(err instanceof Error ? err : new Error(String(err)));
    });
    this.child.on("exit", (code, signal) => {
      if (this.error || exitTimer) return;
      exitTimer = setTimeout(() => failWithExit(code, signal), 50);
      exitTimer.unref?.();
    });
    this.child.on("close", (code, signal) => failWithExit(code, signal));
    this.child.stdin.on("error", (err) => {
      const normalized = err instanceof Error ? err : new Error(String(err));
      if (this.error) return;
      stdinError = normalized;
      if (!exitTimer) {
        exitTimer = setTimeout(() => {
          if (this.error) return;
          if (this.child.exitCode !== null || this.child.signalCode !== null) {
            failWithExit(this.child.exitCode, this.child.signalCode);
            return;
          }
          fail(new Error(diagnostic.trim() || normalized.message));
        }, 100);
        exitTimer.unref?.();
      }
    });
    this.child.stdout.on("data", (bytes: Buffer) => {
      this.buffer = this.buffer.length > 0 ? Buffer.concat([this.buffer, bytes]) : bytes;
      while (this.buffer.length >= 4) {
        const length = this.buffer.readUInt32LE(0);
        if (length > MAX_FRAME_BYTES) {
          fail(new Error("分词响应过长"));
          this.child.kill();
          return;
        }
        if (this.buffer.length < length + 4) return;
        const result = this.buffer.subarray(4, length + 4);
        this.buffer = this.buffer.subarray(length + 4);
        this.pending.shift()?.resolve(result);
      }
    });
  }

  private request(operation: "E" | "D", input: Buffer): Promise<Buffer> {
    if (this.error) return Promise.reject(this.error);
    const header = Buffer.alloc(5);
    header.write(operation, 0, 1, "utf8");
    header.writeUInt32LE(input.length, 1);
    return new Promise<Buffer>((resolve, reject) => {
      this.pending.push({ resolve, reject });
      try {
        this.child.stdin.write(Buffer.concat([header, input]));
      } catch (err) {
        const normalized = err instanceof Error ? err : new Error(String(err));
        this.child.stdin.emit("error", normalized);
      }
    });
  }

  async encode(text: string): Promise<number[]> {
    const bytes = await this.request("E", Buffer.from(text, "utf8"));
    return Array.from({ length: Math.floor(bytes.length / 4) }, (_, index) => bytes.readInt32LE(index * 4));
  }

  async decode(tokens: number[]): Promise<string> {
    const bytes = Buffer.alloc(tokens.length * 4);
    tokens.forEach((token, index) => bytes.writeInt32LE(token, index * 4));
    return (await this.request("D", bytes)).toString("utf8");
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.child.exitCode !== null || this.child.signalCode) return;
    const exited = once(this.child, "exit");
    const timer = setTimeout(() => {
      try {
        this.child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 2000);
    timer.unref?.();
    try {
      this.child.stdin.end();
    } catch {
      // ignore
    }
    await exited;
    clearTimeout(timer);
  }
}
