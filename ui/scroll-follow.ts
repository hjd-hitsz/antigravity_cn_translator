export interface ScrollMetrics {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

export interface ThoughtsScrollState {
  pinnedToBottom: boolean;
  hasUnreadBelow: boolean;
  savedScrollTop: number;
}

export const DEFAULT_BOTTOM_THRESHOLD_PX = 56;

function toNonNegativeFinite(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function createThoughtsScrollState(): ThoughtsScrollState {
  return {
    pinnedToBottom: true,
    hasUnreadBelow: false,
    savedScrollTop: 0,
  };
}

export function getDistanceFromBottom(metrics: ScrollMetrics): number {
  const scrollTop = toNonNegativeFinite(metrics.scrollTop);
  const clientHeight = toNonNegativeFinite(metrics.clientHeight);
  const scrollHeight = toNonNegativeFinite(metrics.scrollHeight);
  return Math.max(0, scrollHeight - (scrollTop + clientHeight));
}

export function hasVerticalOverflow(metrics: ScrollMetrics, minOverflowPx = 8): boolean {
  const scrollHeight = toNonNegativeFinite(metrics.scrollHeight);
  const clientHeight = toNonNegativeFinite(metrics.clientHeight);
  const minOverflow = Number.isFinite(minOverflowPx) ? minOverflowPx : 8;
  return scrollHeight - clientHeight > minOverflow;
}

export function isNearBottom(
  metrics: ScrollMetrics,
  thresholdPx = DEFAULT_BOTTOM_THRESHOLD_PX,
): boolean {
  const threshold = Number.isFinite(thresholdPx)
    ? Math.max(0, thresholdPx)
    : DEFAULT_BOTTOM_THRESHOLD_PX;
  return getDistanceFromBottom(metrics) <= threshold;
}

export function onUserScroll(
  prev: ThoughtsScrollState,
  metrics: ScrollMetrics,
  thresholdPx = DEFAULT_BOTTOM_THRESHOLD_PX,
): ThoughtsScrollState {
  const nearBottom = isNearBottom(metrics, thresholdPx);
  return {
    pinnedToBottom: nearBottom,
    hasUnreadBelow: nearBottom ? false : prev.hasUnreadBelow,
    savedScrollTop: toNonNegativeFinite(metrics.scrollTop),
  };
}

export function onThoughtsContentUpdated(
  prev: ThoughtsScrollState,
  options: { hadPreviousSnapshot: boolean; isThoughtsTabVisible: boolean },
): { next: ThoughtsScrollState; shouldScrollToBottom: boolean } {
  if (prev.pinnedToBottom) {
    return {
      next: { ...prev, hasUnreadBelow: false },
      shouldScrollToBottom: options.isThoughtsTabVisible,
    };
  }
  return {
    next: {
      ...prev,
      hasUnreadBelow: options.hadPreviousSnapshot ? true : prev.hasUnreadBelow,
    },
    shouldScrollToBottom: false,
  };
}

export function onJumpToBottom(prev: ThoughtsScrollState): ThoughtsScrollState {
  return {
    ...prev,
    pinnedToBottom: true,
    hasUnreadBelow: false,
  };
}

export function syncScrollStateAfterLayout(
  prev: ThoughtsScrollState,
  metrics: ScrollMetrics,
): ThoughtsScrollState {
  if (!prev.pinnedToBottom && !hasVerticalOverflow(metrics)) {
    return {
      pinnedToBottom: true,
      hasUnreadBelow: false,
      savedScrollTop: 0,
    };
  }
  return prev;
}

export function shouldShowScrollBottomButton(
  state: ThoughtsScrollState,
  metrics: ScrollMetrics,
  options: { isThoughtsTabActive: boolean; hasContent: boolean; modalOpen: boolean },
): boolean {
  return (
    options.isThoughtsTabActive &&
    options.hasContent &&
    !options.modalOpen &&
    !state.pinnedToBottom &&
    hasVerticalOverflow(metrics)
  );
}
