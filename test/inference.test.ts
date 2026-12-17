import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EdgeTranslation } from "../src/engine/inference.js";
import { EdgeTokenizer } from "../src/engine/tokenizer.js";

function createTestEngine(overrides: {
  contextLength?: number;
  encodeImpl: (text: string) => Promise<number[]>;
  translateSegmentImpl?: (text: string, ids?: number[]) => Promise<{
    text: string;
    sourceTokens: number;
    outputTokens: number;
    ended: boolean;
  }>;
}): EdgeTranslation {
  const engine = new EdgeTranslation();
  const mutable = engine as unknown as {
    config: { input_prefix: string; eos_id: number };
    generation: { model: { context_length: number } };
    tokenizer: { encode: (text: string) => Promise<number[]>; fatalError: Error | null };
    encoder: object;
    decoder: object;
    translateSegment: (
      text: string,
      precomputedIds?: number[],
    ) => Promise<{
      text: string;
      sourceTokens: number;
      outputTokens: number;
      ended: boolean;
    }>;
  };

  mutable.config = { input_prefix: "<target_language={tgt_upper}>", eos_id: 0 };
  mutable.generation = { model: { context_length: overrides.contextLength ?? 768 } };
  mutable.tokenizer = {
    encode: overrides.encodeImpl,
    fatalError: null,
  };
  mutable.encoder = {};
  mutable.decoder = {};
  if (overrides.translateSegmentImpl) {
    mutable.translateSegment = overrides.translateSegmentImpl;
  }
  return engine;
}

describe("EdgeTranslation", () => {
  it("propagates tokenizer errors instead of misreporting oversized segment error", async () => {
    const tokenizerErr = new Error("翻译分词进程已退出 (code=1, signal=null)");
    const encodeMock = vi.fn(async () => {
      throw tokenizerErr;
    });
    const engine = createTestEngine({ encodeImpl: encodeMock });

    await expect(engine.translate("SSH Remote Plugin Migration")).rejects.toThrow(
      "翻译分词进程已退出 (code=1, signal=null)",
    );
    expect(encodeMock).toHaveBeenCalledTimes(1);
  });

  it("splits text and translates segments when token count exceeds context_length", async () => {
    const engine = createTestEngine({
      contextLength: 4,
      encodeImpl: async (text) => {
        const stripped = text.replace(/^<target_language=CHS>/, "");
        return Array.from({ length: stripped.split(/\s+/).filter(Boolean).length + 1 }, (_, i) => i + 1);
      },
      translateSegmentImpl: async (text, precomputedIds) => {
        const ids = precomputedIds ?? (await engine.encode(text));
        if (ids.length > 4) throw new Error(`SOURCE_EXCEEDS_CONTEXT:${ids.length}>4`);
        return {
          text: `[${text}]`,
          sourceTokens: ids.length,
          outputTokens: 2,
          ended: true,
        };
      },
    });

    const result = await engine.translate("SSH Remote Plugin Migration");
    expect(result.text).toBe("[SSH Remote] [Plugin Migration]");
    expect(result.segments).toHaveLength(2);
  });

  it("does not split a single surrogate-pair code point into broken UTF-16 halves", async () => {
    const seen: string[] = [];
    const engine = createTestEngine({
      contextLength: 2,
      encodeImpl: async (text) => {
        seen.push(text);
        return [1, 2, 3];
      },
    });

    await expect(engine.translate("🚀")).rejects.toThrow(
      "无法进一步拆分超长翻译片段 (SOURCE_EXCEEDS_CONTEXT:4>2)",
    );
    expect(seen).toEqual(["<target_language=CHS>🚀"]);
  });
});

describe("EdgeTokenizer", () => {
  const prevRoot = process.env.CN_TRANSLATOR_PLUGIN_ROOT;
  const prevData = process.env.CN_TRANSLATOR_DATA_DIR;
  let tempDir: string | undefined;

  afterEach(() => {
    if (prevRoot === undefined) delete process.env.CN_TRANSLATOR_PLUGIN_ROOT;
    else process.env.CN_TRANSLATOR_PLUGIN_ROOT = prevRoot;
    if (prevData === undefined) delete process.env.CN_TRANSLATOR_DATA_DIR;
    else process.env.CN_TRANSLATOR_DATA_DIR = prevData;
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it("preserves stderr diagnostic instead of letting stdin EPIPE overwrite it on immediate exit", async () => {
    if (process.platform === "win32") return;

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cn-translator-tok-test-"));
    const binDir = path.join(tempDir, "bin");
    const dataDir = path.join(tempDir, "data");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const fakeTokenizer = path.join(binDir, "tokenizer-linux-x64");
    fs.writeFileSync(
      fakeTokenizer,
      [
        "#!/bin/sh",
        'echo "The requested API version [28] is not available" >&2',
        'echo "Failed to load onnxruntime-genai (error 1114)" >&2',
        "exit 1",
      ].join("\n"),
      "utf8",
    );
    fs.chmodSync(fakeTokenizer, 0o755);

    process.env.CN_TRANSLATOR_PLUGIN_ROOT = tempDir;
    process.env.CN_TRANSLATOR_DATA_DIR = dataDir;

    const tokenizer = new EdgeTokenizer(path.join(tempDir, "model"), path.join(tempDir, "libonnxruntime-genai.so"));
    await new Promise((resolve) => setTimeout(resolve, 40));
    await expect(tokenizer.encode("ok")).rejects.toThrow(/The requested API version \[28\] is not available/);
    await tokenizer.close();
  });

  it("preserves stderr diagnostic even when encode() writes immediately at 0ms and hits EPIPE", async () => {
    if (process.platform === "win32") return;

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cn-translator-tok-race-"));
    const binDir = path.join(tempDir, "bin");
    const dataDir = path.join(tempDir, "data");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const fakeTokenizer = path.join(binDir, "tokenizer-linux-x64");
    fs.writeFileSync(
      fakeTokenizer,
      [
        "#!/bin/sh",
        'echo "Failed to load onnxruntime-genai.dll (error 1114)" >&2',
        "exit 1",
      ].join("\n"),
      "utf8",
    );
    fs.chmodSync(fakeTokenizer, 0o755);

    process.env.CN_TRANSLATOR_PLUGIN_ROOT = tempDir;
    process.env.CN_TRANSLATOR_DATA_DIR = dataDir;

    const tokenizer = new EdgeTokenizer(path.join(tempDir, "model"), path.join(tempDir, "libonnxruntime-genai.so"));
    await expect(tokenizer.encode("x".repeat(65536))).rejects.toThrow(
      /Failed to load onnxruntime-genai\.dll \(error 1114\)/,
    );
    await tokenizer.close();
  });
});
