import { describe, expect, it } from "vitest";
import { formatConversationOption } from "../ui/conversation-label.js";

describe("ui/conversation-label", () => {
  it("prefers live title from ConversationService over cached title and user prompt", () => {
    const titleById = new Map([
      ["conv-1", { id: "conv-1", currentTitle: "修复配色对比度问题" }],
    ]);
    const res = formatConversationOption(
      {
        conversationId: "conv-1",
        title: "旧标题",
        lastUserInput: "你这颜色重新搞一下，我色弱分不清",
      },
      titleById,
    );
    expect(res.label).toBe("修复配色对比度问题");
    expect(res.tooltip).toBe("修复配色对比度问题 (conv-1)");
  });

  it("falls back to cached bridge title when live title is unavailable", () => {
    const res = formatConversationOption(
      {
        conversationId: "conv-2-abcdef",
        title: "检查自学习落盘与新版本",
        lastUserInput: "看看我现在运行的是不是新版了",
      },
      new Map(),
    );
    expect(res.label).toBe("检查自学习落盘与新版本");
    expect(res.tooltip).toBe("检查自学习落盘与新版本 (conv-2-a)");
  });

  it("falls back to lastUserInput when neither live nor cached title exists", () => {
    const res = formatConversationOption(
      {
        conversationId: "conv-3-abcdef",
        lastUserInput: "  看看我现在运行的是不是新版了\n换行内容  ",
      },
      new Map([["conv-3-abcdef", { id: "conv-3-abcdef", currentTitle: "   " }]]),
    );
    expect(res.label).toBe("看看我现在运行的是不是新版了 换行内容");
    expect(res.tooltip).toBe("看看我现在运行的是不是新版了 换行内容 (conv-3-a)");
  });

  it("truncates long titles and falls back to short conversationId when empty", () => {
    const longTitle = "这是一个非常非常长而且超过四十六个字符限制的对话标题，用来测试超过四十六个字符之后的截断表现是否正常工作";
    const truncated = formatConversationOption(
      { conversationId: "12345678-9999", title: longTitle },
      new Map(),
    );
    expect(truncated.label.endsWith("…")).toBe(true);
    expect(truncated.label.length).toBe(47);
    expect(truncated.tooltip).toBe(`${longTitle} (12345678)`);

    const empty = formatConversationOption(
      { conversationId: "12345678-9999" },
      new Map(),
    );
    expect(empty.label).toBe("12345678");
    expect(empty.tooltip).toBe("12345678-9999");
  });
});
