export interface ConversationLabelInput {
  conversationId: string;
  title?: string;
  lastUserInput?: string;
}

export interface TitleLookupItem {
  id: string;
  currentTitle?: string;
}

export function formatConversationOption(
  conv: ConversationLabelInput,
  titleById: ReadonlyMap<string, TitleLookupItem>,
  maxLength = 46,
): { label: string; tooltip: string } {
  const liveTitle = titleById.get(conv.conversationId)?.currentTitle?.trim() || "";
  const cachedTitle = conv.title?.trim() || "";
  const resolvedTitle = liveTitle || cachedTitle;
  const fallbackPrompt = conv.lastUserInput?.trim() || "";
  const raw = resolvedTitle || fallbackPrompt || conv.conversationId.slice(0, 8);
  const normalized = raw.replace(/\s+/g, " ").trim();
  const label = normalized.length > maxLength ? `${normalized.slice(0, maxLength)}…` : normalized;
  const shortId = conv.conversationId.slice(0, 8);
  const tooltip = resolvedTitle
    ? `${resolvedTitle} (${shortId})`
    : fallbackPrompt
      ? `${fallbackPrompt.replace(/\s+/g, " ").trim()} (${shortId})`
      : conv.conversationId;
  return { label, tooltip };
}
