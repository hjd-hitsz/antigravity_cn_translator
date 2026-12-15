import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getPluginRootDir } from "../bridge.js";

export interface WeightsManifest {
  id?: string;
  modelVersion?: string;
  linuxTokenizerVersion?: string;
  win32TokenizerVersion?: string;
  runtimeVersion?: string;
  platforms?: Record<string, { library?: string }>;
  files?: Record<string, { size?: number; sha256?: string }>;
}

export interface WeightsInfo {
  weightsDir: string;
  modelDir: string;
  runtimeLibPath: string;
  modelVersion: string;
  tokenizerVersion: string;
  platform: string;
}

export function getTargetPlatform(): string {
  return `${process.platform}-${process.arch}`;
}

export function assertSupportedPlatform(): "linux-x64" | "win32-x64" {
  const target = getTargetPlatform();
  if (target !== "linux-x64" && target !== "win32-x64") {
    throw new Error(`本地翻译引擎目前仅支持 linux-x64 与 win32-x64（当前：${target}）`);
  }
  return target;
}

function requiredModelFiles(): string[] {
  return [
    "config.json",
    "genai_config.json",
    "tokenizer.json",
    "encoder.onnx",
    "decoder.onnx",
  ];
}

function runtimeLibraryName(platform: string): string {
  return platform === "win32-x64" ? "onnxruntime-genai.dll" : "libonnxruntime-genai.so";
}

function validatePluginWeights(weightsDir: string, platform: string): WeightsInfo | undefined {
  const manifestPath = path.join(weightsDir, "manifest.json");
  const modelDir = path.join(weightsDir, "model");
  if (!fs.existsSync(manifestPath) || !fs.existsSync(modelDir)) return undefined;

  let manifest: WeightsManifest = {};
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as WeightsManifest;
  } catch {
    return undefined;
  }

  const runtimeEntry = manifest.platforms?.[platform];
  const runtimeRel = runtimeEntry?.library || `runtime/${platform}/${runtimeLibraryName(platform)}`;
  const runtimeLibPath = path.join(weightsDir, runtimeRel);
  if (!fs.existsSync(runtimeLibPath)) {
    throw new Error(
      `缺少当前平台 (${platform}) 的分词器运行库：${runtimeLibPath}。请确认已拉取 weights/edge-en-zh 子模块权重。`,
    );
  }

  const missing: string[] = [];
  for (const name of requiredModelFiles()) {
    const full = path.join(modelDir, name);
    if (!fs.existsSync(full)) missing.push(`model/${name}`);
  }
  if (missing.length > 0) {
    throw new Error(`翻译模型文件不完整，缺少：${missing.join(", ")}（目录：${weightsDir}）`);
  }

  // Fast size validation against manifest when available.
  if (manifest.files) {
    for (const [rel, meta] of Object.entries(manifest.files)) {
      if (typeof meta?.size !== "number") continue;
      if (rel.startsWith("runtime/") && !rel.startsWith(`runtime/${platform}/`) && rel !== runtimeRel) continue;
      const full = path.join(weightsDir, rel);
      if (!fs.existsSync(full)) {
        throw new Error(`权重清单中的文件缺失：${rel}`);
      }
      const stat = fs.statSync(full);
      if (stat.size !== meta.size) {
        throw new Error(`权重文件大小不匹配：${rel}（期望 ${meta.size}，实际 ${stat.size}）`);
      }
    }
  }

  const modelVersion =
    typeof manifest.modelVersion === "string" && manifest.modelVersion.trim()
      ? manifest.modelVersion.trim()
      : "unknown";
  const tokenizerVersion =
    platform === "win32-x64"
      ? manifest.win32TokenizerVersion || manifest.linuxTokenizerVersion || "unknown"
      : manifest.linuxTokenizerVersion || "unknown";

  return {
    weightsDir,
    modelDir,
    runtimeLibPath,
    modelVersion,
    tokenizerVersion,
    platform,
  };
}

function validateClaudexFallback(baseDir: string, platform: string): WeightsInfo | undefined {
  if (!fs.existsSync(baseDir)) return undefined;
  let versionDir: string | undefined;

  const installedPath = path.join(baseDir, "installed.json");
  try {
    const installed = JSON.parse(fs.readFileSync(installedPath, "utf8")) as { version?: string };
    if (typeof installed.version === "string" && installed.version.trim()) {
      const candidate = path.join(baseDir, installed.version.trim());
      if (fs.existsSync(candidate)) versionDir = candidate;
    }
  } catch {
    // Fall through to directory scan.
  }

  if (!versionDir) {
    const dirs = fs
      .readdirSync(baseDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse();
    for (const name of dirs) {
      const candidate = path.join(baseDir, name);
      if (fs.existsSync(path.join(candidate, "model", "config.json"))) {
        versionDir = candidate;
        break;
      }
    }
  }
  if (!versionDir) return undefined;

  const modelDir = path.join(versionDir, "model");
  const runtimeLibPath = path.join(versionDir, "runtime", runtimeLibraryName(platform));
  if (!fs.existsSync(runtimeLibPath)) return undefined;
  for (const name of requiredModelFiles()) {
    if (!fs.existsSync(path.join(modelDir, name))) return undefined;
  }

  let modelVersion = path.basename(versionDir);
  let tokenizerVersion = "unknown";
  try {
    const ready = JSON.parse(fs.readFileSync(path.join(versionDir, "ready.json"), "utf8")) as {
      components?: { model?: { version?: string }; tokenizer?: { version?: string } };
    };
    if (ready.components?.model?.version) modelVersion = ready.components.model.version;
    if (ready.components?.tokenizer?.version) tokenizerVersion = ready.components.tokenizer.version;
  } catch {
    const parts = path.basename(versionDir).split("-");
    if (parts[0]) modelVersion = parts[0];
    if (parts[1]) tokenizerVersion = parts[1];
  }

  return {
    weightsDir: versionDir,
    modelDir,
    runtimeLibPath,
    modelVersion,
    tokenizerVersion,
    platform,
  };
}

export function resolveWeights(): WeightsInfo {
  const platform = assertSupportedPlatform();
  const candidates: string[] = [];
  const envDir = process.env.CN_TRANSLATOR_WEIGHTS_DIR?.trim();
  if (envDir) candidates.push(path.resolve(envDir));
  candidates.push(path.join(getPluginRootDir(), "weights", "edge-en-zh"));

  const errors: string[] = [];
  for (const candidate of candidates) {
    try {
      const info = validatePluginWeights(candidate, platform);
      if (info) return info;
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  const claudexBase =
    process.env.CN_TRANSLATOR_CLAUDEX_MODELS_DIR?.trim() ||
    path.join(os.homedir(), ".local", "share", "claudex-web", "models", "edge-en-zh");
  const fallback = validateClaudexFallback(claudexBase, platform);
  if (fallback) return fallback;

  const details = errors.length > 0 ? `\n${errors.join("\n")}` : "";
  throw new Error(
    `未找到可用的 edge-en-zh 离线翻译权重。已检查：\n- ${candidates.join("\n- ")}\n- ${claudexBase}${details}\n请执行 git submodule update --init --recursive 并拉取 LFS 权重，或设置 CN_TRANSLATOR_WEIGHTS_DIR。`,
  );
}
