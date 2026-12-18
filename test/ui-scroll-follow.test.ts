import { describe, expect, it } from "vitest";
import {
  createThoughtsScrollState,
  DEFAULT_BOTTOM_THRESHOLD_PX,
  getDistanceFromBottom,
  hasVerticalOverflow,
  isNearBottom,
  onJumpToBottom,
  onThoughtsContentUpdated,
  onUserScroll,
  shouldShowScrollBottomButton,
  syncScrollStateAfterLayout,
} from "../ui/scroll-follow.js";

describe("ui/scroll-follow", () => {
  it("computes bottom distance and near-bottom threshold accurately", () => {
    expect(DEFAULT_BOTTOM_THRESHOLD_PX).toBe(56);

    expect(
      getDistanceFromBottom({ scrollTop: 500, clientHeight: 400, scrollHeight: 900 }),
    ).toBe(0);
    expect(
      isNearBottom({ scrollTop: 500, clientHeight: 400, scrollHeight: 900 }),
    ).toBe(true);

    expect(
      isNearBottom({ scrollTop: 444, clientHeight: 400, scrollHeight: 900 }),
    ).toBe(true);
    expect(
      isNearBottom({ scrollTop: 443, clientHeight: 400, scrollHeight: 900 }),
    ).toBe(false);

    // DPI subpixel rounding near bottom
    expect(
      getDistanceFromBottom({ scrollTop: 499.4, clientHeight: 400, scrollHeight: 900 }),
    ).toBeCloseTo(0.6);
    expect(
      isNearBottom({ scrollTop: 499.4, clientHeight: 400, scrollHeight: 900 }),
    ).toBe(true);

    // No vertical overflow
    expect(
      getDistanceFromBottom({ scrollTop: 0, clientHeight: 600, scrollHeight: 450 }),
    ).toBe(0);
    expect(
      isNearBottom({ scrollTop: 0, clientHeight: 600, scrollHeight: 450 }),
    ).toBe(true);
    expect(
      hasVerticalOverflow({ scrollTop: 0, clientHeight: 600, scrollHeight: 450 }),
    ).toBe(false);

    // Non-finite inputs sanitize safely
    expect(
      getDistanceFromBottom({ scrollTop: Number.NaN, clientHeight: -10, scrollHeight: 100 }),
    ).toBe(100);
  });

  it("detaches when user scrolls up and re-pins with unread cleared when scrolling back down", () => {
    const initial = createThoughtsScrollState();
    expect(initial).toEqual({
      pinnedToBottom: true,
      hasUnreadBelow: false,
      savedScrollTop: 0,
    });

    const scrolledUp = onUserScroll(initial, {
      scrollTop: 200,
      clientHeight: 400,
      scrollHeight: 1200,
    });
    expect(scrolledUp).toEqual({
      pinnedToBottom: false,
      hasUnreadBelow: false,
      savedScrollTop: 200,
    });

    const stillUpWithUnread = onUserScroll(
      { ...scrolledUp, hasUnreadBelow: true },
      { scrollTop: 260, clientHeight: 400, scrollHeight: 1200 },
    );
    expect(stillUpWithUnread).toEqual({
      pinnedToBottom: false,
      hasUnreadBelow: true,
      savedScrollTop: 260,
    });

    const backAtBottom = onUserScroll(stillUpWithUnread, {
      scrollTop: 760,
      clientHeight: 400,
      scrollHeight: 1200,
    });
    expect(backAtBottom).toEqual({
      pinnedToBottom: true,
      hasUnreadBelow: false,
      savedScrollTop: 760,
    });
  });

  it("handles content updates according to pinned state, tab visibility, and snapshot history", () => {
    const pinned = createThoughtsScrollState();

    // Pinned and visible -> auto-scroll
    const visibleUpdate = onThoughtsContentUpdated(pinned, {
      hadPreviousSnapshot: true,
      isThoughtsTabVisible: true,
    });
    expect(visibleUpdate.shouldScrollToBottom).toBe(true);
    expect(visibleUpdate.next.pinnedToBottom).toBe(true);
    expect(visibleUpdate.next.hasUnreadBelow).toBe(false);

    // Pinned but hidden tab/modal -> do not scroll right now, remain pinned
    const hiddenUpdate = onThoughtsContentUpdated(pinned, {
      hadPreviousSnapshot: true,
      isThoughtsTabVisible: false,
    });
    expect(hiddenUpdate.shouldScrollToBottom).toBe(false);
    expect(hiddenUpdate.next.pinnedToBottom).toBe(true);
    expect(hiddenUpdate.next.hasUnreadBelow).toBe(false);

    // Unpinned with previous snapshot -> do not scroll, mark unread below
    const unpinned = {
      pinnedToBottom: false,
      hasUnreadBelow: false,
      savedScrollTop: 180,
    };
    const unreadUpdate = onThoughtsContentUpdated(unpinned, {
      hadPreviousSnapshot: true,
      isThoughtsTabVisible: true,
    });
    expect(unreadUpdate.shouldScrollToBottom).toBe(false);
    expect(unreadUpdate.next.pinnedToBottom).toBe(false);
    expect(unreadUpdate.next.hasUnreadBelow).toBe(true);

    // Unpinned without previous snapshot (initial load) -> do not mark unread
    const initialLoadUpdate = onThoughtsContentUpdated(unpinned, {
      hadPreviousSnapshot: false,
      isThoughtsTabVisible: true,
    });
    expect(initialLoadUpdate.shouldScrollToBottom).toBe(false);
    expect(initialLoadUpdate.next.hasUnreadBelow).toBe(false);
  });

  it("re-pins and clears unread state on jump to bottom", () => {
    const jumped = onJumpToBottom({
      pinnedToBottom: false,
      hasUnreadBelow: true,
      savedScrollTop: 120,
    });
    expect(jumped).toEqual({
      pinnedToBottom: true,
      hasUnreadBelow: false,
      savedScrollTop: 120,
    });
  });

  it("re-pins after layout only when vertical overflow disappears", () => {
    const unpinned = {
      pinnedToBottom: false,
      hasUnreadBelow: true,
      savedScrollTop: 150,
    };

    const withOverflow = syncScrollStateAfterLayout(unpinned, {
      scrollTop: 150,
      clientHeight: 400,
      scrollHeight: 800,
    });
    expect(withOverflow).toEqual(unpinned);

    const withoutOverflow = syncScrollStateAfterLayout(unpinned, {
      scrollTop: 0,
      clientHeight: 400,
      scrollHeight: 404,
    });
    expect(withoutOverflow).toEqual({
      pinnedToBottom: true,
      hasUnreadBelow: false,
      savedScrollTop: 0,
    });
  });

  it("controls floating button visibility across tab, content, modal, pin, and overflow states", () => {
    const unpinned = {
      pinnedToBottom: false,
      hasUnreadBelow: true,
      savedScrollTop: 100,
    };
    const overflowMetrics = { scrollTop: 100, clientHeight: 400, scrollHeight: 900 };
    const noOverflowMetrics = { scrollTop: 0, clientHeight: 400, scrollHeight: 400 };

    expect(
      shouldShowScrollBottomButton(unpinned, overflowMetrics, {
        isThoughtsTabActive: true,
        hasContent: true,
        modalOpen: false,
      }),
    ).toBe(true);

    expect(
      shouldShowScrollBottomButton(unpinned, overflowMetrics, {
        isThoughtsTabActive: false,
        hasContent: true,
        modalOpen: false,
      }),
    ).toBe(false);

    expect(
      shouldShowScrollBottomButton(unpinned, overflowMetrics, {
        isThoughtsTabActive: true,
        hasContent: false,
        modalOpen: false,
      }),
    ).toBe(false);

    expect(
      shouldShowScrollBottomButton(unpinned, overflowMetrics, {
        isThoughtsTabActive: true,
        hasContent: true,
        modalOpen: true,
      }),
    ).toBe(false);

    expect(
      shouldShowScrollBottomButton(createThoughtsScrollState(), overflowMetrics, {
        isThoughtsTabActive: true,
        hasContent: true,
        modalOpen: false,
      }),
    ).toBe(false);

    expect(
      shouldShowScrollBottomButton(unpinned, noOverflowMetrics, {
        isThoughtsTabActive: true,
        hasContent: true,
        modalOpen: false,
      }),
    ).toBe(false);
  });
});
