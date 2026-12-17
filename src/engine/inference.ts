import { readFile } from "node:fs/promises";
import path from "node:path";
import * as ort from "onnxruntime-node";
import { EdgeTokenizer } from "./tokenizer.js";

export interface TranslateSegmentResult {
  text: string;
  sourceTokens: number;
  outputTokens: number;
  ended: boolean;
}

export interface TranslateResult {
  text: string;
  segments: TranslateSegmentResult[];
}

interface ModelConfig {
  d_model: number;
  decoder_layers: number;
  encoder_layers: number;
  vocab_size: number;
  bos_id: number;
  eos_id: number;
  pad_id: number;
  input_prefix: string;
}

interface GenAiConfig {
  model: {
    type: string;
    context_length: number;
    bos_token_id: number;
    eos_token_id: number;
    pad_token_id: number;
    vocab_size: number;
    encoder: {
      filename: string;
      inputs?: { input_ids?: string; attention_mask?: string };
      outputs?: { encoder_outputs?: string };
    };
    decoder: {
      filename: string;
      inputs?: {
        input_ids?: string;
        encoder_hidden_states?: string;
        encoder_attention_mask?: string;
        rnn_states_prev?: string;
        past_key_values_length?: string;
      };
      outputs?: { logits?: string; rnn_states?: string };
    };
  };
  search: { max_length: number };
}

const SEGMENT_CHAR_LIMIT = 512;

export class EdgeTranslation {
  private ort!: typeof ort;
  private config!: ModelConfig;
  private generation!: GenAiConfig;
  private tokenizer!: EdgeTokenizer;
  private encoder!: ort.InferenceSession;
  private decoder!: ort.InferenceSession;

  isHealthy(): boolean {
    return Boolean(this.tokenizer && !this.tokenizer.fatalError && this.encoder && this.decoder);
  }

  async load(modelDir: string, runtimeLibPath: string): Promise<void> {
    this.ort = ort;
    this.config = JSON.parse(await readFile(path.join(modelDir, "config.json"), "utf8")) as ModelConfig;
    this.generation = JSON.parse(
      await readFile(path.join(modelDir, "genai_config.json"), "utf8"),
    ) as GenAiConfig;
    if (this.generation.model.type !== "marian-ssru") {
      throw new Error(`不支持当前翻译模型结构：${this.generation.model.type}`);
    }
    this.tokenizer = new EdgeTokenizer(modelDir, runtimeLibPath);
    const options: ort.InferenceSession.SessionOptions = {
      executionProviders: ["cpu"],
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
    };
    try {
      this.encoder = await this.ort.InferenceSession.create(
        path.join(modelDir, this.generation.model.encoder.filename || "encoder.onnx"),
        options,
      );
      this.decoder = await this.ort.InferenceSession.create(
        path.join(modelDir, this.generation.model.decoder.filename || "decoder.onnx"),
        options,
      );
      await this.encode("ok");
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async encode(text: string): Promise<number[]> {
    const prefix = this.config.input_prefix.replace("{tgt_upper}", "CHS");
    return [...(await this.tokenizer.encode(`${prefix}${text}`)), this.config.eos_id];
  }

  async translateSegment(text: string, precomputedIds?: number[]): Promise<TranslateSegmentResult> {
    const ids = precomputedIds ?? (await this.encode(text));
    const contextLength = this.generation.model.context_length;
    if (ids.length > contextLength) {
      throw new Error(`SOURCE_EXCEEDS_CONTEXT:${ids.length}>${contextLength}`);
    }

    const encoderInputIdsName = this.generation.model.encoder.inputs?.input_ids || "input_ids";
    const encoderMaskName = this.generation.model.encoder.inputs?.attention_mask || "attention_mask";
    const encoderOutputName = this.generation.model.encoder.outputs?.encoder_outputs || "encoder_outputs";
    const decoderInputIdsName = this.generation.model.decoder.inputs?.input_ids || "input_ids";
    const decoderHiddenName =
      this.generation.model.decoder.inputs?.encoder_hidden_states || "encoder_hidden_states";
    const decoderMaskName =
      this.generation.model.decoder.inputs?.encoder_attention_mask || "encoder_attention_mask";
    const decoderStateName = this.generation.model.decoder.inputs?.rnn_states_prev || "rnn_states_prev";
    const decoderPositionName =
      this.generation.model.decoder.inputs?.past_key_values_length || "past_key_values_length";
    const decoderLogitsName = this.generation.model.decoder.outputs?.logits || "logits";
    const decoderRnnStateName = this.generation.model.decoder.outputs?.rnn_states || "rnn_states";

    const input = new this.ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]);
    const mask = new this.ort.Tensor("int32", new Int32Array(ids.length).fill(1), [1, ids.length]);
    let encoded: Record<string, ort.Tensor> | undefined;
    let state: ort.Tensor | undefined;

    try {
      encoded = (await this.encoder.run({
        [encoderInputIdsName]: input,
        [encoderMaskName]: mask,
      })) as Record<string, ort.Tensor>;

      const hidden = encoded[encoderOutputName];
      if (!hidden) throw new Error(`编码器输出缺少 ${encoderOutputName}`);
      const projections: Record<string, ort.Tensor> = {};
      for (const [key, value] of Object.entries(encoded)) {
        if (key !== encoderOutputName) projections[key] = value;
      }

      state = new this.ort.Tensor(
        "float32",
        new Float32Array(this.config.decoder_layers * this.config.d_model),
        [this.config.decoder_layers, 1, this.config.d_model],
      );

      const tokens: number[] = [];
      let previous = this.config.bos_id;
      let ended = false;
      const maxLength = this.generation.search.max_length;

      for (let position = 0; position < maxLength; position++) {
        const token = new this.ort.Tensor("int64", BigInt64Array.of(BigInt(previous)), [1]);
        const length = new this.ort.Tensor("int64", BigInt64Array.of(BigInt(position)), []);
        let output: Record<string, ort.Tensor> | undefined;
        try {
          output = (await this.decoder.run({
            [decoderInputIdsName]: token,
            [decoderHiddenName]: hidden,
            [decoderMaskName]: mask,
            [decoderStateName]: state,
            [decoderPositionName]: length,
            ...projections,
          })) as Record<string, ort.Tensor>;
        } finally {
          token.dispose();
          length.dispose();
        }

        const logitsTensor = output[decoderLogitsName];
        const nextState = output[decoderRnnStateName];
        if (!logitsTensor || !nextState) {
          for (const value of Object.values(output)) value.dispose?.();
          throw new Error("解码器输出缺少 logits 或 rnn_states");
        }

        let selected = 0;
        const logits = logitsTensor.data as Float32Array;
        for (let id = 1; id < logits.length; id++) {
          if (logits[id] > logits[selected]) selected = id;
        }

        for (const [key, value] of Object.entries(output)) {
          if (key === decoderRnnStateName) continue;
          value.dispose?.();
        }

        if (state && state !== nextState) state.dispose();
        state = nextState;

        if (selected === this.config.eos_id) {
          ended = true;
          break;
        }
        tokens.push(selected);
        previous = selected;
      }

      if (!ended) {
        throw new Error("DECODER_LIMIT_REACHED");
      }

      const decoded = (await this.tokenizer.decode(tokens)).trim();
      return {
        text: decoded,
        sourceTokens: ids.length,
        outputTokens: tokens.length,
        ended,
      };
    } finally {
      state?.dispose();
      input.dispose();
      mask.dispose();
      if (encoded) {
        for (const value of Object.values(encoded)) value.dispose?.();
      }
    }
  }

  async translate(text: string, signal?: AbortSignal): Promise<TranslateResult> {
    signal?.throwIfAborted();
    const match = text.match(/^(\s*)([\s\S]*?)(\s*)$/);
    if (!match) return { text, segments: [] };
    const [, before, content, after] = match;
    if (!content) return { text, segments: [] };
    if (!content.trim()) return { text, segments: [] };

    const inner = await this.translateContent(content, signal);
    return {
      text: before + inner.text + after,
      segments: inner.segments,
    };
  }

  private async translateContent(
    content: string,
    signal?: AbortSignal,
  ): Promise<{ text: string; segments: TranslateSegmentResult[] }> {
    signal?.throwIfAborted();

    let lastLimitReason: string | undefined;
    if (content.length <= SEGMENT_CHAR_LIMIT) {
      const ids = await this.encode(content);
      if (ids.length <= this.generation.model.context_length) {
        try {
          const result = await this.translateSegment(content, ids);
          return { text: result.text, segments: [result] };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!message.startsWith("SOURCE_EXCEEDS_CONTEXT") && message !== "DECODER_LIMIT_REACHED") {
            throw error;
          }
          lastLimitReason = message;
        }
      } else {
        lastLimitReason = `SOURCE_EXCEEDS_CONTEXT:${ids.length}>${this.generation.model.context_length}`;
      }
    }

    const parts = this.splitForTranslation(content);
    if (parts.length <= 1) {
      const chars = Array.from(content);
      if (chars.length <= 1) {
        throw new Error(
          lastLimitReason ? `无法进一步拆分超长翻译片段 (${lastLimitReason})` : "无法进一步拆分超长翻译片段",
        );
      }
      const midpoint = Math.max(1, Math.floor(chars.length / 2));
      const pieces = [chars.slice(0, midpoint).join(""), chars.slice(midpoint).join("")];
      const segments: TranslateSegmentResult[] = [];
      let combined = "";
      for (const piece of pieces) {
        if (!piece) continue;
        const result = await this.translate(piece, signal);
        combined += result.text;
        segments.push(...result.segments);
      }
      return { text: combined, segments };
    }

    const segments: TranslateSegmentResult[] = [];
    let combined = "";
    for (const part of parts) {
      const result = await this.translate(part, signal);
      combined += result.text;
      segments.push(...result.segments);
    }
    return { text: combined, segments };
  }

  private splitForTranslation(content: string): string[] {
    const segmenter = new Intl.Segmenter("en", { granularity: "sentence" });
    const sentences = [...segmenter.segment(content)].map((part) => part.segment);
    if (sentences.length > 1) return sentences;

    const characters = Array.from(content);
    if (characters.length <= 1) return [content];
    let boundaryChars = Math.max(1, Math.floor(characters.length / 2));
    let boundary = characters.slice(0, boundaryChars).join("").length;
    const space = content.lastIndexOf(" ", boundary);
    if (space > boundary / 2) {
      boundary = space + 1;
    }
    if (boundary <= 0 || boundary >= content.length) {
      boundary = characters.slice(0, boundaryChars).join("").length;
    }
    const left = content.slice(0, boundary);
    const right = content.slice(boundary);
    if (!left || !right) return [content];
    return [left, right];
  }

  async close(): Promise<void> {
    await Promise.allSettled([
      this.encoder?.release?.(),
      this.decoder?.release?.(),
      this.tokenizer?.close?.(),
    ]);
  }
}
