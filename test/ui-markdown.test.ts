import { describe, expect, it } from "vitest";
import { parseMarkdownBlocks, renderBilingualMarkdown, renderMarkdown } from "../ui/markdown.js";

describe("ui/markdown bilingual block pairing", () => {
  it("pairs multiple paragraphs sequentially in alternating zh/en order", () => {
    const zh = "第一段中文分析。\n\n第二段中文结论。";
    const en = "First paragraph in English.\n\nSecond paragraph in English.";

    const html = renderBilingualMarkdown(zh, en);
    const idxZh1 = html.indexOf("第一段中文分析。");
    const idxEn1 = html.indexOf("First paragraph in English.");
    const idxZh2 = html.indexOf("第二段中文结论。");
    const idxEn2 = html.indexOf("Second paragraph in English.");

    expect(idxZh1).toBeGreaterThan(-1);
    expect(idxEn1).toBeGreaterThan(idxZh1);
    expect(idxZh2).toBeGreaterThan(idxEn1);
    expect(idxEn2).toBeGreaterThan(idxZh2);
    expect(html.match(/class="bilingual-pair"/g)?.length).toBe(2);
  });

  it("renders identical code blocks once without duplicating", () => {
    const zh = "检查命令如下：\n\n```bash\nnpm test\n```\n\n全部通过。";
    const en = "Check commands below:\n\n```bash\nnpm test\n```\n\nAll passed.";

    const html = renderBilingualMarkdown(zh, en);
    expect(html.match(/npm test/g)?.length).toBe(1);
    expect(html).toContain('class="bilingual-shared md-prose"');
  });

  it("pairs list items item-by-item", () => {
    const zh = "- 支持标题翻译\n- 支持思维链对照";
    const en = "- Support title translation\n- Support bilingual thoughts";

    const html = renderBilingualMarkdown(zh, en);
    expect(html).toContain('class="bilingual-list"');
    const a = html.indexOf("支持标题翻译");
    const b = html.indexOf("Support title translation");
    const c = html.indexOf("支持思维链对照");
    const d = html.indexOf("Support bilingual thoughts");
    expect(b).toBeGreaterThan(a);
    expect(c).toBeGreaterThan(b);
    expect(d).toBeGreaterThan(c);
  });

  it("falls back cleanly when block counts differ", () => {
    const zh = "单段译文";
    const en = "First paragraph.\n\nSecond paragraph.";

    expect(parseMarkdownBlocks(zh)).toHaveLength(1);
    expect(parseMarkdownBlocks(en)).toHaveLength(2);
    const html = renderBilingualMarkdown(zh, en);
    expect(html).toContain("单段译文");
    expect(html).toContain("First paragraph.");
    expect(html).toContain("Second paragraph.");
    expect(renderMarkdown(zh)).toContain("单段译文");
  });
});
