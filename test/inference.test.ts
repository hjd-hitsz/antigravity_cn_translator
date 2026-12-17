import { describe, expect, it, vi } from "vitest";
import { EdgeTranslation } from "../src/engine/inference.js";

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
