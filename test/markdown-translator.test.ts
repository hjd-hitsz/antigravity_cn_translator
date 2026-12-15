import { describe, expect, it } from "vitest";
import {
  cleanTranslatedTitle,
  extractThoughtSections,
  needsTranslation,
  translateMarkdown,
} from "../src/markdown-translator.js";

describe("needsTranslation", () => {
  it("detects English prose and ignores pure Chinese or code-only text", () => {
    expect(needsTranslation("Fix GitHub release workflow")).toBe(true);
    expect(needsTranslation("修复 GitHub 发布工作流的问题")).toBe(false);
    expect(needsTranslation("这是一段中文")).toBe(false);
    expect(needsTranslation("`OnlyCodeToken`")).toBe(false);
    expect(needsTranslation("```ts\nconst hello = 'world';\n```")).toBe(false);
    expect(needsTranslation("仅此 `English`")).toBe(false);
    expect(needsTranslation("")).toBe(false);
  });
});

describe("translateMarkdown", () => {
  it("translates text leaves while preserving code, math, HTML and inline formatting", async () => {
    const source = [
      "# Plan",
      "",
      "Read `config.json` and fix the **build pipeline**.",
      "",
      "```ts",
      'const value = "keep me";',
      "```",
      "",
      "Math $x = y$ and [link](https://example.com).",
      "",
      "<div>raw html</div>",
    ].join("\n");
    const batches: string[][] = [];
    const result = await translateMarkdown(source, async (texts) => {
      batches.push([...texts]);
      return texts.map((text) => `【译】${text}`);
    });

    expect(result).toContain("# 【译】Plan");
    expect(result).toContain("`config.json`");
    expect(result).toContain("**【译】build pipeline**");
    expect(result).toContain('```ts\nconst value = "keep me";\n```');
    expect(result).toContain("$x = y$");
    expect(result).toContain("[【译】link](https://example.com)");
    expect(result).toContain("<div>raw html</div>");
    expect(batches.flat().every((text) => !text.includes("const value"))).toBe(true);
  });

  it("splits leaves into batches of at most 24 items and 3000 characters", async () => {
    const paragraphs = Array.from({ length: 30 }, (_, i) => `Paragraph number ${i} explains the release process.`);
    const source = paragraphs.join("\n\n");
    const batchSizes: number[] = [];
    const batchChars: number[] = [];
    const result = await translateMarkdown(source, async (texts) => {
      batchSizes.push(texts.length);
      batchChars.push(texts.join("").length);
      return texts.map((text) => `译:${text}`);
    });
    expect(batchSizes.reduce((a, b) => a + b, 0)).toBe(30);
    expect(batchSizes.every((size) => size <= 24)).toBe(true);
    expect(result).toContain("译:Paragraph number 29");

    const longParagraphs = Array.from({ length: 8 }, (_, i) => `${"A".repeat(390)} ${i}`);
    const longSource = longParagraphs.join("\n\n");
    let longBatches = 0;
    await translateMarkdown(longSource, async (texts) => {
      longBatches += 1;
      if (texts.length > 1) {
        expect(texts.join("").length).toBeLessThanOrEqual(3000);
      }
      return texts.map((text) => `译:${text}`);
    });
    expect(longBatches).toBeGreaterThan(1);
  });
});

describe("extractThoughtSections", () => {
  it("returns a single body section when no explicit heading is present", () => {
    const sections = extractThoughtSections("First line of thought.\nSecond line of thought.");
    expect(sections).toHaveLength(1);
    expect(sections[0].heading).toBe("");
    expect(sections[0].body).toContain("First line of thought.");
  });

  it("splits markdown headings and bold summary headings into sections", () => {
    const raw = [
      "## Analysis",
      "We should inspect the build.",
      "",
      "**Risks**",
      "- Windows tar paths",
      "- LFS weight size",
    ].join("\n");
    const sections = extractThoughtSections(raw);
    expect(sections).toHaveLength(2);
    expect(sections[0].heading).toBe("Analysis");
    expect(sections[0].body).toBe("We should inspect the build.");
    expect(sections[1].heading).toBe("Risks");
    expect(sections[1].body).toBe("- Windows tar paths\n- LFS weight size");
  });

  it("keeps preamble text before the first heading as its own section", () => {
    const raw = "Intro sentence.\n\n## Next\nBody text.";
    const sections = extractThoughtSections(raw);
    expect(sections).toHaveLength(2);
    expect(sections[0].heading).toBe("");
    expect(sections[0].body).toBe("Intro sentence.");
    expect(sections[1].heading).toBe("Next");
    expect(sections[1].body).toBe("Body text.");
  });
});

describe("cleanTranslatedTitle", () => {
  it("strips wrapping quotes, trailing punctuation and collapses whitespace", () => {
    expect(cleanTranslatedTitle('  "修复 GitHub 发布工作流。"  ')).toBe("修复 GitHub 发布工作流");
    expect(cleanTranslatedTitle("“打开设置页面！”")).toBe("打开设置页面");
    expect(cleanTranslatedTitle("多行\n标题\t测试。")).toBe("多行 标题 测试");
  });

  it("limits excessively long titles to 60 characters", () => {
    const longTitle = "这是一个非常长的中文标题".repeat(8);
    const cleaned = cleanTranslatedTitle(longTitle);
    expect(cleaned.length).toBeLessThanOrEqual(60);
    expect(cleaned.endsWith("…")).toBe(true);
  });
});
