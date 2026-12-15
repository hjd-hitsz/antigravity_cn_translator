import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified } from "unified";

const markdown = unified().use(remarkParse).use(remarkGfm).use(remarkMath);

interface MdNode {
  type?: string;
  value?: string;
  children?: MdNode[];
  position?: {
    start?: { offset?: number };
    end?: { offset?: number };
  };
}

const SKIP_TYPES = new Set(["code", "inlineCode", "html", "math", "inlineMath"]);

export function needsTranslation(text: string): boolean {
  if (typeof text !== "string" || !text.trim()) return false;
  const prose = text.replace(/```[\s\S]*?```|`[^`]*`/g, "");
  const chinese = prose.match(/[\u3400-\u9fff]/g)?.length || 0;
  const english = prose.match(/[a-zA-Z]/g)?.length || 0;
  return english > 2 && english > chinese * 3;
}

export type TranslateBatchFn = (texts: string[]) => Promise<string[]>;

export async function translateMarkdown(
  text: string,
  translateBatch: TranslateBatchFn,
): Promise<string> {
  if (!needsTranslation(text)) return text;
  const tree = markdown.parse(text) as unknown as MdNode;
  const leaves: Array<{ start: number; end: number; source: string; translation?: string }> = [];

  function visit(node: MdNode): void {
    if (!node || typeof node !== "object") return;
    if (node.type && SKIP_TYPES.has(node.type)) return;
    if (node.type === "text" && typeof node.value === "string" && needsTranslation(node.value)) {
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      if (typeof start === "number" && typeof end === "number" && end > start) {
        leaves.push({ start, end, source: node.value });
      }
      return;
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child);
    }
  }

  visit(tree);
  if (leaves.length === 0) return text;

  const batches: typeof leaves[] = [];
  let currentBatch: typeof leaves = [];
  let currentLength = 0;
  for (const leaf of leaves) {
    if (
      currentBatch.length >= 24 ||
      (currentBatch.length > 0 && currentLength + leaf.source.length > 3000)
    ) {
      batches.push(currentBatch);
      currentBatch = [];
      currentLength = 0;
    }
    currentBatch.push(leaf);
    currentLength += leaf.source.length;
  }
  if (currentBatch.length > 0) batches.push(currentBatch);

  for (const batch of batches) {
    const translations = await translateBatch(batch.map((leaf) => leaf.source));
    if (!Array.isArray(translations) || translations.length !== batch.length) {
      throw new Error("翻译结果数量不匹配");
    }
    batch.forEach((leaf, leafIndex) => {
      const value = translations[leafIndex];
      if (typeof value !== "string" || !value.trim()) {
        throw new Error("翻译结果为空");
      }
      leaf.translation = value.replace(/\r?\n{2,}/g, "\n");
    });
  }

  let output = text;
  for (const leaf of [...leaves].sort((a, b) => b.start - a.start)) {
    if (leaf.translation === undefined) continue;
    output = output.slice(0, leaf.start) + leaf.translation + output.slice(leaf.end);
  }
  return output;
}

export interface ThoughtSectionRaw {
  heading: string;
  body: string;
  raw: string;
}

function matchHeadingLine(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  const hash = trimmed.match(/^#{1,6}\s+(.+?)\s*#*\s*$/);
  if (hash) return hash[1].trim();
  const bold = trimmed.match(/^\*\*([^*]{1,160})\*\*\s*$/);
  if (bold) return bold[1].trim();
  const underscore = trimmed.match(/^__([^_]{1,160})__\s*$/);
  if (underscore) return underscore[1].trim();
  return undefined;
}

export function extractThoughtSections(thinkingText: string): ThoughtSectionRaw[] {
  const normalized = String(thinkingText ?? "").replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];
  const lines = normalized.split("\n");
  const hasExplicitHeading = lines.some((line) => matchHeadingLine(line) !== undefined);
  if (!hasExplicitHeading) {
    return [{ heading: "", body: normalized, raw: normalized }];
  }

  const sections: ThoughtSectionRaw[] = [];
  let currentHeading = "";
  let currentLines: string[] = [];
  let currentRawLines: string[] = [];
  let started = false;

  const flush = () => {
    const body = currentLines.join("\n").trim();
    const raw = currentRawLines.join("\n").trim();
    if (currentHeading || body) {
      sections.push({ heading: currentHeading, body, raw });
    }
    currentHeading = "";
    currentLines = [];
    currentRawLines = [];
    started = false;
  };

  for (const line of lines) {
    const heading = matchHeadingLine(line);
    if (heading !== undefined) {
      if (started) flush();
      currentHeading = heading;
      currentRawLines.push(line);
      started = true;
      continue;
    }
    if (!started) {
      if (!line.trim()) continue;
      started = true;
    }
    currentLines.push(line);
    currentRawLines.push(line);
  }
  if (started) flush();
  return sections.length > 0 ? sections : [{ heading: "", body: normalized, raw: normalized }];
}

const TRAILING_PUNCTUATION = /[\s。．.!！?？:：;；、,，]+$/u;

function stripWrappingQuotes(value: string): string {
  const pairs: Array<[string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ["“", "”"],
    ["‘", "’"],
    ["「", "」"],
    ["『", "』"],
    ["《", "》"],
  ];
  let result = value;
  let changed = true;
  while (changed && result.length > 2) {
    changed = false;
    for (const [open, close] of pairs) {
      if (result.startsWith(open) && result.endsWith(close)) {
        result = result.slice(open.length, result.length - close.length).trim();
        changed = true;
        break;
      }
    }
  }
  return result;
}

export function cleanTranslatedTitle(raw: string): string {
  let value = String(raw ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!value) return "";
  value = stripWrappingQuotes(value);
  value = value.replace(TRAILING_PUNCTUATION, "").trim();
  value = stripWrappingQuotes(value);
  value = value.replace(TRAILING_PUNCTUATION, "").trim();
  if (value.length > 60) {
    value = value.slice(0, 59).replace(TRAILING_PUNCTUATION, "").trimEnd() + "…";
  }
  return value;
}
