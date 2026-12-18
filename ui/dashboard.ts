import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import type {
  InlineTranslationMode,
  InlineTranslationSettings,
  ThoughtSection,
  ThoughtSnapshot,
  ThoughtTurn,
  TrajectoryFocusGroup,
  TrajectoryThinkingItem,
  TrajectoryToolItem,
  UpdateCheckResult,
  UpdateInstallResult,
} from "../src/types.js";
import { formatConversationOption } from "./conversation-label.js";
import { renderMarkdown } from "./markdown.js";
import {
  createThoughtsScrollState,
  onJumpToBottom,
  onThoughtsContentUpdated,
  onUserScroll,
  shouldShowScrollBottomButton,
  syncScrollStateAfterLayout,
  type ScrollMetrics,
} from "./scroll-follow.js";

declare const __CN_TRANSLATOR_VERSION__: string;

type Tab = "thoughts" | "titles" | "settings";

interface BridgeConversation {
  conversationId: string;
  modelName?: string;
  updatedAt?: string;
  title?: string;
  lastUserInput?: string;
  hasTranscript?: boolean;
}

interface EngineStatusView {
  ready: boolean;
  platform?: string;
  weightsDir?: string;
  modelVersion?: string;
  tokenizerVersion?: string;
  modelId?: string;
  error?: string;
  modelDir?: string;
  runtimeLibPath?: string;
}

interface TitleView {
  id: string;
  currentTitle: string;
  originalTitle?: string;
  translatedTitle?: string;
  locked: boolean;
  mode?: string;
  status: "translated" | "locked" | "pending" | "chinese" | "empty";
  needsTranslation: boolean;
  archived: boolean;
  updatedAt?: string;
  createTime?: string;
  runState?: string;
}

interface TitleListResult {
  settings: { autoTranslateTitles: boolean };
  conversations: TitleView[];
}

interface BatchResult {
  dryRun: boolean;
  total: number;
  translated: number;
  failed: number;
  candidates: Array<{ id: string; title: string }>;
  results: Array<{ ok: boolean; skipped?: boolean; conversationId: string; error?: string }>;
}

interface TitleResult {
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  conversationId: string;
  originalTitle?: string;
  translatedTitle?: string;
  error?: string;
}

interface TestResult {
  original: string;
  translated: string;
  durationMs: number;
}

interface ToastState {
  kind: "ok" | "err";
  message: string;
}

interface DashboardState {
  version: string;
  tab: Tab;
  conversationId: string;
  bridgeConversations: BridgeConversation[];
  engine: EngineStatusView;
  cacheEntries: number;
  titleSettings: { autoTranslateTitles: boolean };
  inlineSettings: InlineTranslationSettings;
  inlineBridgeActive: boolean;
  inlineBusy: boolean;
  thoughtSnapshot?: ThoughtSnapshot;
  expandedTurns: Record<string, boolean>;
  expandedPrompts: Record<string, boolean>;
  collapsedFocus: Record<string, boolean>;
  lastKnownLatestTurnId?: string;
  thoughtsLoading: boolean;
  thoughtsRetranslating: boolean;
  thoughtsError?: string;
  titles: TitleView[];
  titlesLoading: boolean;
  titlesBusy: boolean;
  titlesError?: string;
  batchPreview?: BatchResult;
  titleMessage?: { kind: "ok" | "err"; text: string };
  editingTitleCid?: string;
  editingTitleValue: string;
  testInput: string;
  testResult?: TestResult;
  testing: boolean;
  engineBusy: boolean;
  updateInfo?: UpdateCheckResult;
  checkingUpdate: boolean;
  updateDrawerOpen: boolean;
  installingUpdate: boolean;
  installProgressPct: number;
  installProgressMessage: string;
  installResult?: UpdateInstallResult;
  installError?: string;
  toast?: ToastState;
}

const state: DashboardState = {
  version: __CN_TRANSLATOR_VERSION__,
  tab: "thoughts",
  conversationId: "",
  bridgeConversations: [],
  engine: { ready: false },
  cacheEntries: 0,
  titleSettings: { autoTranslateTitles: true },
  inlineSettings: { enabled: false, mode: "summary", includeTools: true },
  inlineBridgeActive: true,
  inlineBusy: false,
  expandedTurns: {},
  expandedPrompts: {},
  collapsedFocus: {},
  thoughtsLoading: false,
  thoughtsRetranslating: false,
  titles: [],
  titlesLoading: false,
  titlesBusy: false,
  editingTitleValue: "",
  testInput: "Open the settings page and check for plugin updates.",
  testing: false,
  engineBusy: false,
  checkingUpdate: false,
  updateDrawerOpen: false,
  installingUpdate: false,
  installProgressPct: 0,
  installProgressMessage: "",
};

const app = new App({ name: "antigravity-cn-translator-dashboard", version: state.version });

const esc = (value: unknown): string =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

function applyHostTheme(ctx?: ReturnType<App["getHostContext"]>): void {
  if (!ctx) return;
  if (!ctx.theme && !ctx.styles?.variables) return;
  const docEl = document.documentElement;
  docEl.classList.add("theme-switching");
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  void docEl.offsetHeight;
  window.requestAnimationFrame(() => docEl.classList.remove("theme-switching"));
}

let toastTimer: number | undefined;
function showToast(kind: "ok" | "err", message: string): void {
  state.toast = { kind, message };
  if (toastTimer !== undefined) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    state.toast = undefined;
    render();
  }, 2800);
  render();
}

function extractToolError(res: { isError?: boolean; content?: Array<{ type: string; text?: string }> }): string | null {
  if (!res.isError) return null;
  const text = res.content?.find((c) => c.type === "text" && c.text)?.text;
  return text || "工具调用失败";
}

async function callTool<T>(
  name: string,
  args: Record<string, unknown>,
  options?: Record<string, unknown>,
): Promise<T> {
  const res = await app.callServerTool({ name, arguments: args }, options);
  const error = extractToolError(res);
  if (error) throw new Error(error);
  if (res.structuredContent && typeof res.structuredContent === "object") {
    return res.structuredContent as unknown as T;
  }
  const textPart = res.content?.find((c) => c.type === "text") as { type: "text"; text?: string } | undefined;
  const text = textPart?.text;
  if (text) {
    try {
      return JSON.parse(text) as T;
    } catch {
      // fall through
    }
  }
  return {} as T;
}

function isTab(value: unknown): value is Tab {
  return value === "thoughts" || value === "titles" || value === "settings";
}

function applyPanelPayload(payload: Record<string, unknown>): void {
  if (typeof payload.version === "string" && payload.version) state.version = payload.version;
  if (isTab(payload.tab)) state.tab = payload.tab;
  if (typeof payload.conversationId === "string" && payload.conversationId) {
    state.conversationId = payload.conversationId;
  }
  if (payload.engine && typeof payload.engine === "object") {
    state.engine = payload.engine as EngineStatusView;
  }
  if (payload.titleSettings && typeof payload.titleSettings === "object") {
    const ts = payload.titleSettings as { autoTranslateTitles?: boolean };
    if (typeof ts.autoTranslateTitles === "boolean") {
      state.titleSettings = { autoTranslateTitles: ts.autoTranslateTitles };
    }
  }
  if (payload.inlineSettings && typeof payload.inlineSettings === "object") {
    const is = payload.inlineSettings as Partial<InlineTranslationSettings>;
    state.inlineSettings = {
      enabled: typeof is.enabled === "boolean" ? is.enabled : state.inlineSettings.enabled,
      mode: is.mode === "full" || is.mode === "summary" ? is.mode : state.inlineSettings.mode,
      includeTools:
        typeof is.includeTools === "boolean" ? is.includeTools : state.inlineSettings.includeTools,
    };
  }
  if (typeof payload.inlineBridgeActive === "boolean") {
    state.inlineBridgeActive = payload.inlineBridgeActive;
  }
  if (Array.isArray(payload.bridgeConversations)) {
    state.bridgeConversations = payload.bridgeConversations as BridgeConversation[];
  }
  if (typeof payload.thoughtCacheEntries === "number") state.cacheEntries = payload.thoughtCacheEntries;
  if (!state.conversationId && state.bridgeConversations.length > 0) {
    state.conversationId = state.bridgeConversations[0].conversationId;
  }
}

// ---- Refresh / Actions ----

let pollingThoughts = false;
let lastThoughtsSignature = "";
let thoughtsScroll = createThoughtsScrollState();
let suppressScrollTracking = false;
let pendingAutoScrollRaf: number | undefined;
let releaseSuppressRaf1: number | undefined;
let releaseSuppressRaf2: number | undefined;
let layoutSyncRaf: number | undefined;

function getScrollContainer(): HTMLElement {
  return (document.scrollingElement as HTMLElement | null) || document.documentElement;
}

function readScrollMetrics(): ScrollMetrics {
  const el = getScrollContainer();
  return {
    scrollTop: el.scrollTop,
    clientHeight: el.clientHeight || window.innerHeight,
    scrollHeight: el.scrollHeight,
  };
}

function hasRenderedThoughtsContent(): boolean {
  return Boolean(state.conversationId && resolveTurns(state.thoughtSnapshot).length > 0);
}

function cancelPendingAutoScroll(): void {
  if (pendingAutoScrollRaf !== undefined) {
    window.cancelAnimationFrame(pendingAutoScrollRaf);
    pendingAutoScrollRaf = undefined;
  }
}

function cancelLayoutSync(): void {
  if (layoutSyncRaf !== undefined) {
    window.cancelAnimationFrame(layoutSyncRaf);
    layoutSyncRaf = undefined;
  }
}

function clearProgrammaticScrollSuppression(): void {
  suppressScrollTracking = false;
  if (releaseSuppressRaf1 !== undefined) {
    window.cancelAnimationFrame(releaseSuppressRaf1);
    releaseSuppressRaf1 = undefined;
  }
  if (releaseSuppressRaf2 !== undefined) {
    window.cancelAnimationFrame(releaseSuppressRaf2);
    releaseSuppressRaf2 = undefined;
  }
}

function beginProgrammaticScroll(): void {
  suppressScrollTracking = true;
  if (releaseSuppressRaf1 !== undefined) {
    window.cancelAnimationFrame(releaseSuppressRaf1);
    releaseSuppressRaf1 = undefined;
  }
  if (releaseSuppressRaf2 !== undefined) {
    window.cancelAnimationFrame(releaseSuppressRaf2);
    releaseSuppressRaf2 = undefined;
  }
}

function scheduleReleaseProgrammaticScroll(): void {
  if (releaseSuppressRaf1 !== undefined) window.cancelAnimationFrame(releaseSuppressRaf1);
  if (releaseSuppressRaf2 !== undefined) window.cancelAnimationFrame(releaseSuppressRaf2);
  releaseSuppressRaf1 = window.requestAnimationFrame(() => {
    releaseSuppressRaf1 = undefined;
    releaseSuppressRaf2 = window.requestAnimationFrame(() => {
      releaseSuppressRaf2 = undefined;
      suppressScrollTracking = false;
    });
  });
}

function syncScrollBottomButton(metrics = readScrollMetrics()): void {
  const btn = $<HTMLButtonElement>("#scroll-bottom-btn");
  if (!btn) return;
  const show = shouldShowScrollBottomButton(thoughtsScroll, metrics, {
    isThoughtsTabActive: state.tab === "thoughts",
    hasContent: hasRenderedThoughtsContent(),
    modalOpen: state.updateDrawerOpen || state.installingUpdate,
  });
  btn.hidden = !show;
  btn.classList.toggle("has-unread", thoughtsScroll.hasUnreadBelow);
  btn.textContent = thoughtsScroll.hasUnreadBelow ? "↓ 有新内容" : "↓ 回到底部";
}

function scrollToBottomNow(): void {
  cancelPendingAutoScroll();
  beginProgrammaticScroll();
  const el = getScrollContainer();
  el.scrollTop = el.scrollHeight;
  thoughtsScroll = { ...thoughtsScroll, savedScrollTop: el.scrollTop };
  pendingAutoScrollRaf = window.requestAnimationFrame(() => {
    pendingAutoScrollRaf = undefined;
    if (state.tab !== "thoughts" || state.updateDrawerOpen || state.installingUpdate) return;
    if (!thoughtsScroll.pinnedToBottom) return;
    beginProgrammaticScroll();
    const target = getScrollContainer();
    target.scrollTop = target.scrollHeight;
    thoughtsScroll = { ...thoughtsScroll, savedScrollTop: target.scrollTop };
    syncScrollBottomButton(readScrollMetrics());
    scheduleReleaseProgrammaticScroll();
  });
  scheduleReleaseProgrammaticScroll();
}

function scheduleLayoutSync(): void {
  cancelLayoutSync();
  layoutSyncRaf = window.requestAnimationFrame(() => {
    layoutSyncRaf = undefined;
    if (state.tab !== "thoughts" || state.updateDrawerOpen || state.installingUpdate) return;
    const metrics = readScrollMetrics();
    thoughtsScroll = syncScrollStateAfterLayout(thoughtsScroll, metrics);
    syncScrollBottomButton(metrics);
  });
}

async function refreshEngine(showError = false): Promise<void> {
  try {
    const status = await callTool<EngineStatusView>("engine", { action: "status" });
    state.engine = status;
    if (showError && status.error) showToast("err", status.error);
  } catch (error) {
    if (showError) showToast("err", error instanceof Error ? error.message : String(error));
  }
}

async function refreshThoughts(silent = false): Promise<void> {
  if (pollingThoughts) return;
  if (!state.conversationId) {
    if (!silent) render();
    return;
  }
  pollingThoughts = true;
  if (!silent) {
    state.thoughtsLoading = true;
    render();
  }
  let shouldAutoScroll = false;
  try {
    const snapshot = await callTool<ThoughtSnapshot>("thoughts", {
      action: "get",
      conversationId: state.conversationId,
      translate: true,
      maxSteps: 200,
    });
    const signature = JSON.stringify(snapshot);
    state.thoughtsError = snapshot.status === "error" ? snapshot.error : undefined;
    if (signature !== lastThoughtsSignature) {
      const hadPreviousSnapshot = Boolean(state.thoughtSnapshot);
      lastThoughtsSignature = signature;
      syncLatestTurnExpansion(snapshot);
      state.thoughtSnapshot = snapshot;
      const update = onThoughtsContentUpdated(thoughtsScroll, {
        hadPreviousSnapshot,
        isThoughtsTabVisible: state.tab === "thoughts" && !state.updateDrawerOpen && !state.installingUpdate,
      });
      thoughtsScroll = update.next;
      shouldAutoScroll = update.shouldScrollToBottom;
      if (silent) {
        render({ autoScrollThoughts: shouldAutoScroll });
      }
    }
  } catch (error) {
    state.thoughtsError = error instanceof Error ? error.message : String(error);
    if (!silent) showToast("err", state.thoughtsError);
  } finally {
    pollingThoughts = false;
    if (!silent) {
      state.thoughtsLoading = false;
      render({ autoScrollThoughts: shouldAutoScroll });
    }
  }
}

async function retranslateThoughts(): Promise<void> {
  if (!state.conversationId || state.thoughtsRetranslating) return;
  state.thoughtsRetranslating = true;
  render();
  let shouldAutoScroll = false;
  try {
    const snapshot = await callTool<ThoughtSnapshot>("thoughts", {
      action: "retranslate",
      conversationId: state.conversationId,
      maxSteps: 200,
    });
    const hadPreviousSnapshot = Boolean(state.thoughtSnapshot);
    lastThoughtsSignature = JSON.stringify(snapshot);
    syncLatestTurnExpansion(snapshot);
    state.thoughtSnapshot = snapshot;
    const update = onThoughtsContentUpdated(thoughtsScroll, {
      hadPreviousSnapshot,
      isThoughtsTabVisible: state.tab === "thoughts" && !state.updateDrawerOpen && !state.installingUpdate,
    });
    thoughtsScroll = update.next;
    shouldAutoScroll = update.shouldScrollToBottom;
    state.thoughtsError = snapshot.status === "error" ? snapshot.error : undefined;
    showToast("ok", "已重新翻译当前轨迹");
  } catch (error) {
    showToast("err", error instanceof Error ? error.message : String(error));
  } finally {
    state.thoughtsRetranslating = false;
    render({ autoScrollThoughts: shouldAutoScroll });
  }
}

let lastTitlesSignature = "";

async function refreshTitles(silent = false): Promise<void> {
  if (state.titlesLoading) return;
  state.titlesLoading = true;
  if (!silent) {
    state.titlesError = undefined;
    render();
  }
  let changed = false;
  try {
    const result = await callTool<TitleListResult>("titles", {
      action: "list",
      includeArchived: false,
      pageSize: 100,
    });
    const nextTitles = Array.isArray(result.conversations) ? result.conversations : [];
    const nextSignature = JSON.stringify(
      nextTitles.map((item) => [item.id, item.currentTitle, item.status, item.locked]),
    );
    changed = nextSignature !== lastTitlesSignature;
    lastTitlesSignature = nextSignature;
    state.titles = nextTitles;
    if (result.settings) state.titleSettings = result.settings;
    state.titlesError = undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    state.titlesError = message;
    if (!silent) showToast("err", message);
  } finally {
    state.titlesLoading = false;
    const selectFocused = document.activeElement?.id === "conversation-select";
    if (!silent || Boolean(state.titlesError) || (changed && !selectFocused && !state.editingTitleCid)) {
      render();
    }
  }
}

async function runTitleAction(label: string, work: () => Promise<string>): Promise<void> {
  if (state.titlesBusy) return;
  state.titlesBusy = true;
  render();
  try {
    const message = await work();
    state.titleMessage = { kind: "ok", text: message };
    state.titlesError = undefined;
  } catch (error) {
    state.titleMessage = {
      kind: "err",
      text: error instanceof Error ? error.message : String(error),
    };
  } finally {
    state.titlesBusy = false;
    await refreshTitles(true);
    render();
  }
}

async function translateTitle(cid: string, force = false): Promise<void> {
  await runTitleAction("translate", async () => {
    const res = await callTool<TitleResult>("titles", {
      action: "translate",
      conversationId: cid,
      force,
    });
    if (!res.ok) throw new Error(res.error || "标题翻译失败");
    if (res.skipped) {
      const map: Record<string, string> = {
        locked: "该标题已锁定",
        "empty-title": "标题尚未生成",
        "not-needed": "已是中文或无需翻译",
        "already-translated": "已经翻译过",
        unchanged: "翻译结果与原文相同",
      };
      return map[res.reason || ""] || "已跳过";
    }
    return `标题已翻译为「${res.translatedTitle || ""}」`;
  });
}

async function previewBatch(): Promise<void> {
  await runTitleAction("preview", async () => {
    const res = await callTool<BatchResult>("titles", {
      action: "batch_translate",
      dryRun: true,
      includeArchived: false,
      pageSize: 100,
    });
    state.batchPreview = res;
    return `发现 ${res.total} 个待翻译英文标题`;
  });
}

async function runBatch(): Promise<void> {
  await runTitleAction("batch", async () => {
    const res = await callTool<BatchResult>("titles", {
      action: "batch_translate",
      dryRun: false,
      includeArchived: false,
      pageSize: 100,
    });
    state.batchPreview = undefined;
    return `批量翻译完成：成功 ${res.translated} 个，失败 ${res.failed} 个`;
  });
}

async function restoreTitle(cid: string): Promise<void> {
  await runTitleAction("restore", async () => {
    const res = await callTool<TitleResult>("titles", {
      action: "restore",
      conversationId: cid,
      locked: true,
    });
    if (!res.ok) throw new Error(res.error || "还原失败");
    return "已还原原始英文标题并锁定";
  });
}

async function toggleLock(cid: string, locked: boolean): Promise<void> {
  await runTitleAction("lock", async () => {
    await callTool("titles", { action: "toggle_lock", conversationId: cid, locked });
    return locked ? "已锁定该对话（不再自动翻译）" : "已解锁该对话";
  });
}

async function saveCustomTitle(cid: string): Promise<void> {
  const value = state.editingTitleValue.trim();
  if (!value) {
    showToast("err", "标题不能为空");
    return;
  }
  state.editingTitleCid = undefined;
  await runTitleAction("custom", async () => {
    const res = await callTool<TitleResult>("titles", {
      action: "set_custom",
      conversationId: cid,
      title: value,
      locked: true,
    });
    if (!res.ok) throw new Error(res.error || "修改标题失败");
    return `标题已修改为「${res.translatedTitle || value}」并锁定`;
  });
}

async function setAutoTranslate(enabled: boolean): Promise<void> {
  if (state.titlesBusy) return;
  state.titleSettings = { autoTranslateTitles: enabled };
  render();
  try {
    const res = await callTool<{ autoTranslateTitles: boolean }>("titles", {
      action: "set_auto",
      enabled,
    });
    state.titleSettings = res;
    showToast("ok", enabled ? "已开启新对话自动中文标题" : "已关闭新对话自动中文标题");
  } catch (error) {
    state.titleSettings = { autoTranslateTitles: !enabled };
    showToast("err", error instanceof Error ? error.message : String(error));
  }
}

async function refreshInlineSettings(): Promise<void> {
  try {
    const res = await callTool<InlineTranslationSettings & { bridgeActive?: boolean }>("thoughts", {
      action: "get_inline_settings",
    });
    if (typeof res.enabled === "boolean") {
      state.inlineSettings = {
        enabled: res.enabled,
        mode: res.mode === "full" || res.mode === "summary" ? res.mode : state.inlineSettings.mode,
        includeTools:
          typeof res.includeTools === "boolean" ? res.includeTools : state.inlineSettings.includeTools,
      };
    }
    if (typeof res.bridgeActive === "boolean") {
      state.inlineBridgeActive = res.bridgeActive;
    }
    render();
  } catch {
    // non-fatal
  }
}

async function updateInlineSettings(
  patch: Partial<InlineTranslationSettings>,
  toastMessage: string,
): Promise<void> {
  if (state.inlineBusy) return;
  const previous = { ...state.inlineSettings };
  state.inlineBusy = true;
  state.inlineSettings = { ...state.inlineSettings, ...patch };
  render();
  try {
    const res = await callTool<InlineTranslationSettings & { bridgeActive?: boolean }>("thoughts", {
      action: "set_inline_settings",
      ...patch,
    });
    state.inlineSettings = {
      enabled: typeof res.enabled === "boolean" ? res.enabled : state.inlineSettings.enabled,
      mode: res.mode === "full" || res.mode === "summary" ? res.mode : state.inlineSettings.mode,
      includeTools:
        typeof res.includeTools === "boolean" ? res.includeTools : state.inlineSettings.includeTools,
    };
    if (typeof res.bridgeActive === "boolean") {
      state.inlineBridgeActive = res.bridgeActive;
    }
    state.inlineBusy = false;
    showToast("ok", toastMessage);
    if (patch.enabled === true) {
      void refreshEngine();
    }
  } catch (error) {
    state.inlineSettings = previous;
    state.inlineBusy = false;
    showToast("err", error instanceof Error ? error.message : String(error));
  }
}

async function prepareEngine(): Promise<void> {
  if (state.engineBusy) return;
  state.engineBusy = true;
  render();
  try {
    const res = await callTool<EngineStatusView>("engine", { action: "prepare" });
    state.engine = res;
    showToast("ok", "翻译模型已预热完成");
  } catch (error) {
    showToast("err", error instanceof Error ? error.message : String(error));
  } finally {
    state.engineBusy = false;
    await refreshEngine();
    render();
  }
}

async function restartEngine(): Promise<void> {
  if (state.engineBusy) return;
  state.engineBusy = true;
  render();
  try {
    const res = await callTool<EngineStatusView>("engine", { action: "restart" });
    state.engine = res;
    showToast("ok", "翻译引擎已重启");
  } catch (error) {
    showToast("err", error instanceof Error ? error.message : String(error));
  } finally {
    state.engineBusy = false;
    render();
  }
}

async function clearThoughtCache(): Promise<void> {
  try {
    const res = await callTool<{ cacheCount: number }>("thoughts", { action: "clear_cache" });
    state.cacheEntries = res.cacheCount ?? 0;
    showToast("ok", "已清空轨迹翻译缓存");
  } catch (error) {
    showToast("err", error instanceof Error ? error.message : String(error));
  }
}

async function testTranslate(): Promise<void> {
  const text = state.testInput.trim();
  if (!text || state.testing) return;
  state.testing = true;
  render();
  try {
    const res = await callTool<TestResult>("engine", {
      action: "test_translate",
      text,
    });
    state.testResult = res;
    await refreshEngine();
    showToast("ok", `翻译完成（${res.durationMs} ms）`);
  } catch (error) {
    showToast("err", error instanceof Error ? error.message : String(error));
  } finally {
    state.testing = false;
    render();
  }
}

function isUpdateInfoStale(info?: UpdateCheckResult): boolean {
  if (!info?.checkedAt) return true;
  const ts = Date.parse(info.checkedAt);
  if (!Number.isFinite(ts)) return true;
  return Date.now() - ts > 60_000;
}

async function checkUpdate(force = false, silent = false): Promise<void> {
  if (state.checkingUpdate || state.installingUpdate) return;
  state.checkingUpdate = true;
  if (!silent) {
    state.updateDrawerOpen = true;
    state.installError = undefined;
  }
  render();
  try {
    const res = await callTool<UpdateCheckResult>("update", { action: "check", force });
    if (res.currentVersion) state.version = res.currentVersion;
    state.updateInfo = res;
    if (!silent && res.error) showToast("err", res.error);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    state.updateInfo = {
      currentVersion: state.version,
      onDiskVersion: state.version,
      hasUpdate: false,
      repo: "hjd-hitsz/antigravity_cn_translator",
      pluginRoot: "",
      installKind: "unknown",
      canAutoInstall: false,
      checkedAt: new Date().toISOString(),
      cached: false,
      error: msg,
    };
    if (!silent) showToast("err", msg);
  } finally {
    state.checkingUpdate = false;
    render();
  }
}

async function runUpgrade(): Promise<void> {
  if (state.installingUpdate || state.checkingUpdate) return;
  state.installingUpdate = true;
  state.updateDrawerOpen = true;
  state.installError = undefined;
  state.installProgressPct = 0;
  state.installProgressMessage = "准备升级…";
  render();
  try {
    const res = await app.callServerTool(
      { name: "update", arguments: { action: "install" } },
      {
        timeout: 12 * 60 * 1000,
        resetTimeoutOnProgress: true,
        maxTotalTimeout: 15 * 60 * 1000,
        onprogress: (progress: { progress?: number; total?: number; message?: string }) => {
          if (typeof progress.progress === "number") {
            const total = typeof progress.total === "number" && progress.total > 0 ? progress.total : 100;
            state.installProgressPct = Math.max(0, Math.min(100, Math.round((progress.progress / total) * 100)));
          }
          const message = typeof progress.message === "string" ? progress.message.trim() : "";
          if (message) state.installProgressMessage = message;
          render();
        },
      },
    );
    const err = extractToolError(res);
    if (err) throw new Error(err);
    const sc = res.structuredContent as unknown as UpdateInstallResult | undefined;
    if (sc && sc.upgraded) {
      state.installResult = sc;
      state.installProgressPct = 100;
      if (state.updateInfo) {
        state.updateInfo = {
          ...state.updateInfo,
          onDiskVersion: sc.installedVersion,
          pendingRestartVersion: sc.installedVersion,
          hasUpdate: false,
        };
      }
    }
  } catch (error) {
    state.installError = error instanceof Error ? error.message : String(error);
  } finally {
    state.installingUpdate = false;
    state.installProgressMessage = "";
    render();
  }
}

function openReleaseLink(): void {
  const url = state.updateInfo?.releaseUrl;
  if (!url) return;
  void app.openLink({ url }).catch(() => undefined);
}

// ---- Rendering ----

function engineBadge(): string {
  const e = state.engine;
  if (e.ready) {
    return `<span class="engine-badge ok" title="${esc(e.weightsDir || "")}"><span class="dot"></span>模型就绪</span>`;
  }
  if (e.error) {
    return `<span class="engine-badge err" title="${esc(e.error)}"><span class="dot"></span>引擎异常</span>`;
  }
  if (e.weightsDir) {
    return `<span class="engine-badge warn" title="${esc(e.weightsDir)}"><span class="dot"></span>待预热</span>`;
  }
  return `<span class="engine-badge"><span class="dot"></span>模型加载中</span>`;
}

function engineDot(): string {
  const e = state.engine;
  if (e.ready) {
    const tip = `v${state.version} · 模型就绪${e.weightsDir ? ` (${e.weightsDir})` : ""}`;
    return `<span class="engine-dot ok" title="${esc(tip)}" aria-label="模型就绪"></span>`;
  }
  if (e.error) {
    return `<span class="engine-dot err" title="${esc(e.error)}" aria-label="引擎异常"></span>`;
  }
  if (e.weightsDir) {
    return `<span class="engine-dot warn" title="${esc(`待预热 (${e.weightsDir})`)}" aria-label="待预热"></span>`;
  }
  return `<span class="engine-dot" title="模型加载中" aria-label="模型加载中"></span>`;
}

function renderTopbar(): string {
  const conversations = [...state.bridgeConversations];
  if (state.conversationId && !conversations.some((c) => c.conversationId === state.conversationId)) {
    conversations.unshift({ conversationId: state.conversationId });
  }
  const titleById = new Map(state.titles.map((t) => [t.id, t]));
  let selectedTooltip = state.conversationId;
  const optionsHtml = conversations
    .map((c) => {
      const { label, tooltip } = formatConversationOption(c, titleById);
      const isSelected = c.conversationId === state.conversationId;
      if (isSelected) selectedTooltip = tooltip;
      const selected = isSelected ? "selected" : "";
      return `<option value="${esc(c.conversationId)}" ${selected} title="${esc(tooltip)}">${esc(label)}</option>`;
    })
    .join("");
  const selectHtml =
    conversations.length > 0
      ? `<select id="conversation-select" class="conversation-select" aria-label="切换对话" title="${esc(selectedTooltip)}">${optionsHtml}</select>`
      : `<span class="traj-muted">未识别对话</span>`;

  const hasUpdate = Boolean(state.updateInfo?.hasUpdate);
  const pillClass = hasUpdate ? "has-update" : "";
  const pillText = state.checkingUpdate
    ? "检查中…"
    : hasUpdate
      ? `v${state.updateInfo?.latestVersion || ""}`
      : state.updateInfo?.pendingRestartVersion
        ? "待重启"
        : state.updateInfo?.error
          ? "更新失败"
          : "更新";
  const pillTitle = state.updateInfo?.error
    ? state.updateInfo.error
    : hasUpdate
      ? `发现新版本 v${state.updateInfo?.latestVersion || ""}`
      : `CN Translator v${state.version} · 检查更新`;

  return `
    <header class="topbar">
      <div class="brand" title="CN Translator">
        <span class="brand-logo" aria-hidden="true">译</span>
        <span class="brand-title">CN Translator</span>
        ${engineDot()}
      </div>
      <div class="topbar-right">
        ${selectHtml}
        <button type="button" id="update-pill" class="update-pill ${pillClass}" title="${esc(pillTitle)}">${esc(pillText)}</button>
      </div>
    </header>
  `;
}

function renderTabs(): string {
  const pendingTitles = state.titles.filter((t) => t.status === "pending").length;
  const actionsHtml =
    state.tab === "thoughts"
      ? `
        <div class="tabs-actions">
          <button type="button" class="traj-action-btn" id="refresh-thoughts-btn" ${state.thoughtsLoading ? "disabled" : ""}>刷新</button>
          <button type="button" class="traj-action-btn" id="retranslate-thoughts-btn" ${state.thoughtsRetranslating || !state.conversationId ? "disabled" : ""}>${state.thoughtsRetranslating ? "重译中…" : "重译"}</button>
        </div>
      `
      : "";
  return `
    <nav class="tabs-nav" role="tablist" aria-label="CN Translator 功能页签">
      <div class="tabs-group">
        <button type="button" role="tab" class="tab-btn ${state.tab === "thoughts" ? "active" : ""}" data-tab="thoughts" aria-selected="${state.tab === "thoughts"}">
          <span>轨迹</span>
        </button>
        <button type="button" role="tab" class="tab-btn ${state.tab === "titles" ? "active" : ""}" data-tab="titles" aria-selected="${state.tab === "titles"}">
          <span>标题</span>
          ${pendingTitles > 0 ? `<span class="tab-count num">${pendingTitles}</span>` : ""}
        </button>
        <button type="button" role="tab" class="tab-btn ${state.tab === "settings" ? "active" : ""}" data-tab="settings" aria-selected="${state.tab === "settings"}">
          <span>设置</span>
        </button>
      </div>
      ${actionsHtml}
    </nav>
  `;
}

function formatDuration(sec?: number): string {
  if (typeof sec !== "number" || !Number.isFinite(sec) || sec < 1) return "";
  const total = Math.round(sec);
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

function renderSectionPureChinese(section: ThoughtSection): string {
  const heading = section.translatedHeading || section.originalHeading;
  const body = section.translatedBody || section.originalBody;
  return `
    ${heading ? `<div class="traj-think-heading">${esc(heading)}</div>` : ""}
    ${section.state === "error" ? `<div class="section-error">翻译失败：${esc(section.error || "未知错误")}</div>` : ""}
    ${section.state === "translating" ? `<div class="traj-muted">翻译中…</div>` : ""}
    ${body ? `<div class="traj-think-body">${renderMarkdown(body)}</div>` : ""}
  `;
}

function renderThinkingItem(item: TrajectoryThinkingItem): string {
  const label =
    typeof item.durationSec === "number" && item.durationSec >= 1
      ? `思考了 ${Math.round(item.durationSec)} 秒`
      : "思考";
  return `
    <div class="traj-think">
      <div class="traj-think-label">${esc(label)}</div>
      <div class="traj-think-body-wrap">
        ${item.sections.map((section) => renderSectionPureChinese(section)).join("")}
      </div>
    </div>
  `;
}

function renderToolItem(item: TrajectoryToolItem): string {
  const summary = item.translatedSummary || item.originalSummary || "";
  let contentHtml = "";
  if (item.category === "read" || item.category === "search") {
    contentHtml = `<span class="traj-code">${esc(item.targetLabel || item.toolName)}</span>${item.lineRange ? ` <span class="traj-line">${esc(item.lineRange)}</span>` : ""}`;
  } else if (item.category === "edit" || item.category === "write") {
    contentHtml = `<span class="traj-code">${esc(item.targetLabel || item.toolName)}</span>${summary ? ` <span class="traj-muted">· ${esc(summary)}</span>` : ""}`;
  } else if (item.category === "mcp" && item.targetLabel && summary) {
    contentHtml = `<span class="traj-code">${esc(item.targetLabel)}</span> <span class="traj-muted">· ${esc(summary)}</span>`;
  } else {
    contentHtml = `<span>${esc(summary || item.targetLabel || item.toolName)}</span>`;
  }

  const statusHtml =
    typeof item.exitCode === "number" && item.exitCode !== 0
      ? ` <span class="traj-err">· 退出码 ${item.exitCode}</span>`
      : item.failed
        ? ` <span class="traj-err">· 失败</span>`
        : "";

  const errTitle = item.state === "error" && item.error ? ` title="${esc(item.error)}"` : "";
  return `
    <div class="traj-tool-row"${errTitle}>
      <span class="traj-verb">${esc(item.verb)}</span>
      <span class="traj-tool-content">${contentHtml}${statusHtml}</span>
    </div>
  `;
}

function renderFocusGroup(group: TrajectoryFocusGroup): string {
  const title = group.translatedTitle || group.originalTitle || "";
  const itemsHtml = group.items
    .map((item) => (item.kind === "thinking" ? renderThinkingItem(item) : renderToolItem(item)))
    .join("");
  if (!title) {
    return `<div class="traj-focus-items ungrouped">${itemsHtml}</div>`;
  }
  const expanded = !state.collapsedFocus[group.id];
  const duration = formatDuration(group.durationSec);
  const meta = [duration, expanded ? "⌄" : "›"].filter(Boolean).join(" ");
  return `
    <div class="traj-focus-group">
      <button type="button" class="traj-focus-btn" data-focus-toggle="${esc(group.id)}" aria-expanded="${expanded}">
        <span class="traj-focus-title">${esc(title)}</span>
        <span class="traj-focus-meta">${esc(meta)}</span>
      </button>
      ${expanded ? `<div class="traj-focus-items">${itemsHtml}</div>` : ""}
    </div>
  `;
}

function resolveFocusGroupsForTurn(turn: ThoughtTurn): TrajectoryFocusGroup[] {
  if (Array.isArray(turn.focusGroups) && turn.focusGroups.length > 0) {
    return turn.focusGroups;
  }
  if (!Array.isArray(turn.entries) || turn.entries.length === 0) {
    return [];
  }
  return [
    {
      id: `${turn.turnId}-fallback-focus`,
      items: turn.entries.map(
        (entry): TrajectoryThinkingItem => ({
          kind: "thinking",
          id: `step-${entry.stepIndex}-thinking`,
          stepIndex: entry.stepIndex,
          createdAt: entry.createdAt,
          model: entry.model,
          toolNames: entry.toolNames,
          sections: entry.sections,
        }),
      ),
    },
  ];
}

function resolveTurns(snapshot?: ThoughtSnapshot): ThoughtTurn[] {
  if (!snapshot) return [];
  if (Array.isArray(snapshot.turns) && snapshot.turns.length > 0) return snapshot.turns;
  if (Array.isArray(snapshot.entries) && snapshot.entries.length > 0) {
    return [
      {
        turnId: "turn-fallback",
        turnIndex: 1,
        userPrompt: "",
        entries: snapshot.entries,
      },
    ];
  }
  return [];
}

function syncLatestTurnExpansion(snapshot: ThoughtSnapshot): void {
  const turns = resolveTurns(snapshot);
  const latestTurnId = turns.length > 0 ? turns[turns.length - 1].turnId : undefined;
  if (latestTurnId && latestTurnId !== state.lastKnownLatestTurnId) {
    state.expandedTurns = {};
    state.collapsedFocus = {};
    state.lastKnownLatestTurnId = latestTurnId;
  }
}

function isTurnExpanded(turnId: string, latestTurnId: string): boolean {
  if (Object.prototype.hasOwnProperty.call(state.expandedTurns, turnId)) {
    return state.expandedTurns[turnId];
  }
  return turnId === latestTurnId;
}

function renderThoughtTurn(
  turn: ThoughtTurn,
  expanded: boolean,
): string {
  const promptText = turn.userPrompt?.trim() ? turn.userPrompt.trim() : "（未记录用户提问）";
  const promptExpanded = Boolean(state.expandedPrompts[turn.turnId]);
  const time = turn.userCreatedAt ? formatTime(turn.userCreatedAt) : "";
  const groups = expanded ? resolveFocusGroupsForTurn(turn) : [];

  return `
    <section class="traj-turn">
      <div class="traj-turn-head">
        <button type="button" class="traj-turn-toggle" data-turn-toggle="${esc(turn.turnId)}" aria-expanded="${expanded}">
          <span aria-hidden="true">${expanded ? "▾" : "▸"}</span>
          <span class="traj-turn-num">#${turn.turnIndex}</span>
        </button>
        <button type="button" class="traj-prompt-btn ${promptExpanded ? "full" : "clamped"}" data-prompt-toggle="${esc(turn.turnId)}">${esc(promptText)}</button>
        ${time ? `<span class="traj-time">${esc(time)}</span>` : ""}
      </div>
      ${expanded ? `<div class="traj-turn-body">${groups.map((group) => renderFocusGroup(group)).join("")}</div>` : ""}
    </section>
  `;
}

function renderThoughtsTab(): string {
  const snapshot = state.thoughtSnapshot;
  const turns = resolveTurns(snapshot);
  const latestTurnId = turns.length > 0 ? turns[turns.length - 1].turnId : "";

  if (!state.conversationId) {
    return `
      <div class="empty-state">
        <div class="empty-title">未识别到当前对话</div>
        <div>开始一次对话后，插件会自动捕获当前会话并实时翻译轨迹。</div>
      </div>
    `;
  }
  if (state.thoughtsLoading && !snapshot) {
    return `<div class="empty-state"><div class="empty-title">正在读取并翻译轨迹…</div><div>首次加载需要预热本地 ONNX 模型。</div></div>`;
  }
  if (!snapshot || turns.length === 0) {
    return `
      <div class="empty-state">
        <div class="empty-title">暂无轨迹记录</div>
        <div>${esc(snapshot?.error || "当前对话还没有思考或工具调用轨迹记录。")}</div>
      </div>
    `;
  }

  const turnsHtml = turns
    .map((turn) => {
      const expanded = isTurnExpanded(turn.turnId, latestTurnId);
      return renderThoughtTurn(turn, expanded);
    })
    .join("");
  return `
    ${state.thoughtsError ? `<div class="banner err">${esc(state.thoughtsError)}</div>` : ""}
    <div class="traj-list">${turnsHtml}</div>
  `;
}

function statusLabel(status: TitleView["status"]): string {
  switch (status) {
    case "translated":
      return "已翻译";
    case "locked":
      return "已锁定";
    case "pending":
      return "待翻译";
    case "chinese":
      return "中文";
    default:
      return "待生成";
  }
}

function renderTitleRow(view: TitleView): string {
  const isEditing = state.editingTitleCid === view.id;
  const disabled = state.titlesBusy ? "disabled" : "";
  const actions: string[] = [];
  if (view.currentTitle.trim()) {
    if (view.status === "pending" || view.status === "empty") {
      actions.push(`<button type="button" class="btn btn-xs btn-primary" data-title-action="translate" data-cid="${esc(view.id)}" ${disabled}>翻译</button>`);
    } else if (view.status === "translated") {
      actions.push(`<button type="button" class="btn btn-xs" data-title-action="retranslate" data-cid="${esc(view.id)}" ${disabled}>重译</button>`);
    } else if (view.status === "locked" && view.needsTranslation) {
      actions.push(`<button type="button" class="btn btn-xs" data-title-action="retranslate" data-cid="${esc(view.id)}" ${disabled}>强制翻译</button>`);
    }
  }
  if (view.originalTitle && view.originalTitle !== view.currentTitle) {
    actions.push(`<button type="button" class="btn btn-xs" data-title-action="restore" data-cid="${esc(view.id)}" ${disabled}>还原并锁定</button>`);
  }
  if (view.locked) {
    actions.push(`<button type="button" class="btn btn-xs" data-title-action="unlock" data-cid="${esc(view.id)}" ${disabled}>解锁</button>`);
  } else {
    actions.push(`<button type="button" class="btn btn-xs" data-title-action="lock" data-cid="${esc(view.id)}" ${disabled}>锁定</button>`);
  }
  actions.push(`<button type="button" class="btn btn-xs btn-ghost" data-title-action="edit" data-cid="${esc(view.id)}" ${disabled}>改名</button>`);

  const metaBits: string[] = [];
  if (view.archived) metaBits.push("已归档");
  if (view.updatedAt) metaBits.push(formatTime(view.updatedAt));
  if (view.mode) metaBits.push(`来源: ${view.mode}`);

  return `
    <div class="title-row" data-row-cid="${esc(view.id)}">
      <div class="title-row-top">
        <div class="title-meta">
          <div class="toolbar" style="gap:6px">
            <span class="status-badge ${view.status}"><span class="dot"></span>${statusLabel(view.status)}</span>
            <span class="title-current">${esc(view.currentTitle || "（空标题）")}</span>
          </div>
          ${view.originalTitle && view.originalTitle !== view.currentTitle ? `<div class="title-original">原始：${esc(view.originalTitle)}</div>` : ""}
          ${metaBits.length > 0 ? `<div class="title-original">${esc(metaBits.join(" · "))}</div>` : ""}
        </div>
      </div>
      ${isEditing ? `
        <div class="title-edit-row">
          <input id="title-edit-input" class="input" type="text" value="${esc(state.editingTitleValue)}" placeholder="输入自定义标题…" />
          <button type="button" class="btn btn-xs btn-primary" id="title-edit-save" data-cid="${esc(view.id)}" ${disabled}>保存并锁定</button>
          <button type="button" class="btn btn-xs" id="title-edit-cancel">取消</button>
        </div>
      ` : `<div class="title-row-actions">${actions.join("")}</div>`}
    </div>
  `;
}

function renderTitlesTab(): string {
  const settingsCard = `
    <div class="card">
      <div class="switch-row">
        <div>
          <div class="section-title">新对话自动中文标题</div>
          <div class="section-desc" style="margin:2px 0 0">每轮对话结束后自动将英文标题翻译为中文并写回 Antigravity 侧边栏（已锁定或中文标题会跳过）。</div>
        </div>
        <label class="switch" aria-label="新对话自动中文标题">
          <input type="checkbox" id="auto-title-toggle" ${state.titleSettings.autoTranslateTitles ? "checked" : ""} />
          <span class="switch-track"></span>
          <span class="switch-thumb"></span>
        </label>
      </div>
    </div>
  `;

  const actionCard = `
    <div class="card">
      <div class="toolbar">
        <button type="button" class="btn btn-sm" id="preview-batch-btn" ${state.titlesBusy ? "disabled" : ""}>预览待翻译</button>
        <button type="button" class="btn btn-sm btn-primary" id="run-batch-btn" ${state.titlesBusy ? "disabled" : ""}>${state.titlesBusy ? "处理中…" : "一键翻译全部英文标题"}</button>
        <button type="button" class="btn btn-sm btn-ghost" id="refresh-titles-btn" ${state.titlesLoading ? "disabled" : ""}>刷新</button>
        <span class="muted">共 ${state.titles.length} 个对话</span>
      </div>
      ${state.batchPreview ? `<div class="banner info" style="margin-top:8px">预览：发现 ${state.batchPreview.total} 个待翻译英文标题${state.batchPreview.candidates.length > 0 ? `（${state.batchPreview.candidates.slice(0, 3).map((c) => `「${esc(c.title.slice(0, 40))}」`).join("、")}${state.batchPreview.candidates.length > 3 ? " 等" : ""}）` : ""}</div>` : ""}
      ${state.titleMessage ? `<div class="banner ${state.titleMessage.kind === "ok" ? "ok" : "err"}" style="margin-top:8px">${esc(state.titleMessage.text)}</div>` : ""}
      ${state.titlesError && state.titlesError !== state.titleMessage?.text ? `<div class="banner err" style="margin-top:8px">${esc(state.titlesError)}</div>` : ""}
    </div>
  `;

  const emptyTitle = state.titlesLoading
    ? "正在加载对话列表…"
    : state.titlesError
      ? "无法连接 Antigravity 会话服务"
      : "暂无对话记录";
  const emptyDesc = state.titlesLoading
    ? "正在读取 ConversationService 对话列表，请稍候。"
    : state.titlesError
      ? "请确认 Antigravity 正在运行，然后点击「刷新」重试。"
      : "当前没有可管理的未归档对话。";

  const listHtml =
    state.titles.length === 0
      ? `<div class="empty-state"><div class="empty-title">${emptyTitle}</div><div>${emptyDesc}</div></div>`
      : `<div class="titles-list">${state.titles.map((view) => renderTitleRow(view)).join("")}</div>`;

  return `${settingsCard}${actionCard}${listHtml}`;
}

function renderSettingsTab(): string {
  const inlineCfg = state.inlineSettings;
  const inlineCard = `
    <div class="card">
      <div class="switch-row">
        <div>
          <div class="section-title">对话流内联实时翻译</div>
          <div class="section-desc" style="margin:2px 0 0">每轮工具调用完成后通过 Hook 自动在对话流中插入中文思维链摘要与步骤译文（模型不可见、零 Token 消耗）。</div>
        </div>
        <label class="switch" aria-label="对话流内联实时翻译">
          <input type="checkbox" id="inline-translate-toggle" ${inlineCfg.enabled ? "checked" : ""} ${state.inlineBusy ? "disabled" : ""} />
          <span class="switch-track"></span>
          <span class="switch-thumb"></span>
        </label>
      </div>
      <div class="inline-settings-options ${inlineCfg.enabled ? "" : "dimmed"}">
        <div class="inline-option-row">
          <span class="inline-option-label">思维链展示</span>
          <div class="seg-group" role="group" aria-label="内联思维链展示方式">
            <button type="button" class="seg-btn ${inlineCfg.mode === "summary" ? "active" : ""}" data-inline-mode="summary" ${state.inlineBusy ? "disabled" : ""}>摘要（推荐）</button>
            <button type="button" class="seg-btn ${inlineCfg.mode === "full" ? "active" : ""}" data-inline-mode="full" ${state.inlineBusy ? "disabled" : ""}>完整正文</button>
          </div>
        </div>
        <div class="inline-option-row">
          <span class="inline-option-label">包含工具步骤翻译</span>
          <label class="switch switch-sm" aria-label="包含工具步骤翻译">
            <input type="checkbox" id="inline-include-tools-toggle" ${inlineCfg.includeTools ? "checked" : ""} ${state.inlineBusy ? "disabled" : ""} />
            <span class="switch-track"></span>
            <span class="switch-thumb"></span>
          </label>
        </div>
      </div>
      ${inlineCfg.enabled && !state.inlineBridgeActive ? `<div class="banner warn" style="margin-top:8px">本地内联桥接服务尚未就绪，请重启插件 MCP 服务后生效。</div>` : ""}
    </div>
  `;

  const e = state.engine;
  const engineCard = `
    <div class="card">
      <div class="section-head">
        <h2 class="section-title">本地翻译引擎</h2>
        ${engineBadge()}
      </div>
      <div class="kv-grid">
        <span class="kv-key">模型</span><span class="kv-val mono">edge-en-zh</span>
        <span class="kv-key">当前平台</span><span class="kv-val mono">${esc(e.platform || "unknown")}</span>
        <span class="kv-key">模型版本</span><span class="kv-val mono">${esc(e.modelVersion || "未加载")}</span>
        <span class="kv-key">分词器版本</span><span class="kv-val mono">${esc(e.tokenizerVersion || "未加载")}</span>
        <span class="kv-key">权重目录</span><span class="kv-val mono">${esc(e.weightsDir || "—")}</span>
        <span class="kv-key">翻译缓存</span><span class="kv-val num">${state.cacheEntries} 条</span>
      </div>
      ${e.error ? `<div class="banner err" style="margin-top:8px">${esc(e.error)}</div>` : ""}
      <div class="toolbar" style="margin-top:10px">
        <button type="button" class="btn btn-sm btn-primary" id="prepare-engine-btn" ${state.engineBusy ? "disabled" : ""}>${state.engineBusy ? "处理中…" : "预热模型"}</button>
        <button type="button" class="btn btn-sm" id="restart-engine-btn" ${state.engineBusy ? "disabled" : ""}>重启引擎</button>
        <button type="button" class="btn btn-sm btn-ghost" id="clear-cache-btn">清空缓存</button>
      </div>
    </div>
  `;

  const testCard = `
    <div class="card">
      <div class="section-head"><h2 class="section-title">翻译测试</h2></div>
      <textarea id="test-input" class="textarea" placeholder="输入英文句子，测试本地离线翻译…">${esc(state.testInput)}</textarea>
      <div class="toolbar" style="margin-top:8px">
        <button type="button" class="btn btn-sm btn-primary" id="test-translate-btn" ${state.testing ? "disabled" : ""}>${state.testing ? "翻译中…" : "测试翻译"}</button>
      </div>
      ${state.testResult ? `
        <div class="result-box ok">
          <div><strong>原文：</strong>${esc(state.testResult.original)}</div>
          <div style="margin-top:4px"><strong>译文：</strong>${esc(state.testResult.translated)}</div>
          <div class="muted" style="margin-top:4px">耗时 ${state.testResult.durationMs} ms</div>
        </div>
      ` : ""}
    </div>
  `;

  const u = state.updateInfo;
  const canAutoInstallReady = Boolean(u?.hasUpdate && u.canAutoInstall && u.assetUrl && u.sha256Url);
  const missingAssetsNotice = Boolean(u?.hasUpdate && u.canAutoInstall && (!u.assetUrl || !u.sha256Url));
  const settingsInstalledVersion = state.installResult?.installedVersion || u?.pendingRestartVersion;
  const updateCard = `
    <div class="card">
      <div class="section-head">
        <h2 class="section-title">插件更新</h2>
        <button type="button" class="btn btn-sm" id="check-update-btn" ${state.checkingUpdate || state.installingUpdate ? "disabled" : ""}>${state.checkingUpdate ? "检查中…" : "检查更新"}</button>
      </div>
      <div class="kv-grid">
        <span class="kv-key">当前版本</span><span class="kv-val mono">v${esc(state.version)}</span>
        <span class="kv-key">目标平台</span><span class="kv-val mono">${esc(u?.targetPlatform || e.platform || "unknown")}</span>
        <span class="kv-key">最新版本</span><span class="kv-val mono">${u?.latestVersion ? `v${esc(u.latestVersion)}` : "—"}</span>
        <span class="kv-key">仓库</span><span class="kv-val mono">${esc(u?.repo || "hjd-hitsz/antigravity_cn_translator")}</span>
        <span class="kv-key">上次检查</span><span class="kv-val mono">${u?.checkedAt ? esc(formatTime(u.checkedAt)) : "—"}</span>
      </div>
      ${u?.error ? `<div class="banner err" style="margin-top:8px">${esc(u.error)}</div>` : ""}
      ${state.installResult?.upgraded ? `<div class="banner ok" style="margin-top:8px">已升级到 v${esc(state.installResult.installedVersion)}（${esc(state.installResult.method)}）。${esc(state.installResult.restartHint)}</div>` : ""}
      ${u?.pendingRestartVersion && !state.installResult ? `<div class="banner ok" style="margin-top:8px">已安装 v${esc(u.pendingRestartVersion)}，重启 MCP 服务后生效。</div>` : ""}
      ${!state.checkingUpdate && u && !u.error && !u.hasUpdate && !settingsInstalledVersion && u.latestVersion ? `<div class="banner ok" style="margin-top:8px">当前已是最新版本（v${esc(u.latestVersion)}）。</div>` : ""}
      ${u?.hasUpdate && !u.canAutoInstall ? `<div class="banner warn" style="margin-top:8px">${esc(u.cannotInstallReason || "当前安装方式不支持页内自动升级，请手动安装发行包。")}</div>` : ""}
      ${missingAssetsNotice ? `<div class="banner warn" style="margin-top:8px">检测到新版本 v${esc(u?.latestVersion || "")}，但当前平台（${esc(u?.targetPlatform || e.platform || "unknown")}）发行包或校验文件尚未就绪，请稍后重新检查或前往发行页查看。</div>` : ""}
      ${u?.releaseNotes ? `<pre class="release-notes" style="margin-top:8px">${esc(u.releaseNotes)}</pre>` : ""}
      <div class="toolbar" style="margin-top:10px">
        ${canAutoInstallReady ? `<button type="button" class="btn btn-sm btn-primary" id="open-update-modal-btn">升级到 v${esc(u?.latestVersion || "")}</button>` : ""}
        ${u?.releaseUrl ? `<button type="button" class="btn btn-sm" id="release-link-btn-2">打开发行页</button>` : ""}
        <button type="button" class="btn btn-sm btn-ghost" id="open-update-details-btn">更新详情</button>
      </div>
    </div>
  `;

  return `${inlineCard}${engineCard}${testCard}${updateCard}`;
}

function renderUpdateModal(): string {
  if (!state.updateDrawerOpen && !state.installingUpdate) return "";
  const u = state.updateInfo;
  const canInstall = Boolean(u?.hasUpdate && u.canAutoInstall && u.assetUrl && u.sha256Url);
  const missingAssetsNotice = Boolean(u?.hasUpdate && u.canAutoInstall && (!u.assetUrl || !u.sha256Url));
  const notes = u?.releaseNotes
    ? `<pre class="release-notes">${esc(u.releaseNotes)}</pre>`
    : "";
  const installedVersion = state.installResult?.installedVersion || u?.pendingRestartVersion;

  return `
    <div class="modal-overlay" id="update-modal-overlay">
      <div class="modal" role="dialog" aria-modal="true" aria-label="CN Translator 插件更新">
        <div class="modal-head">
          <h3 class="modal-title">插件更新</h3>
          <button type="button" class="btn btn-xs btn-ghost" id="update-modal-close">关闭</button>
        </div>
        <div class="kv-grid">
          <span class="kv-key">当前版本</span><span class="kv-val mono">v${esc(state.version)}</span>
          <span class="kv-key">磁盘版本</span><span class="kv-val mono">v${esc(u?.onDiskVersion || state.version)}</span>
          <span class="kv-key">目标平台</span><span class="kv-val mono">${esc(u?.targetPlatform || state.engine.platform || "unknown")}</span>
          <span class="kv-key">最新版本</span><span class="kv-val mono">${u?.latestVersion ? `v${esc(u.latestVersion)}` : "—"}</span>
          <span class="kv-key">发行包</span><span class="kv-val mono">${esc(u?.assetName || "—")}</span>
          <span class="kv-key">仓库</span><span class="kv-val mono">${esc(u?.repo || "hjd-hitsz/antigravity_cn_translator")}</span>
          <span class="kv-key">上次检查</span><span class="kv-val mono">${u?.checkedAt ? esc(formatTime(u.checkedAt)) : "—"}</span>
        </div>
        ${state.checkingUpdate ? `<div class="banner info">正在检查 GitHub 最新版本…</div>` : ""}
        ${u?.error ? `<div class="banner err">${esc(u.error)}</div>` : ""}
        ${state.installError ? `<div class="banner err">升级失败：${esc(state.installError)}</div>` : ""}
        ${installedVersion && !state.installingUpdate ? `<div class="banner ok">已${state.installResult?.upgraded ? "升级" : "安装"}到 v${esc(installedVersion)}。${esc(state.installResult?.restartHint || "请重启 MCP 服务以加载新版本。")}</div>` : ""}
        ${!state.checkingUpdate && u && !u.error && !u.hasUpdate && !installedVersion && u.latestVersion ? `<div class="banner ok">当前已是最新版本（v${esc(u.latestVersion)}）。</div>` : ""}
        ${state.installingUpdate ? `
          <div class="banner info">${esc(state.installProgressMessage || "正在升级…")}</div>
          <div class="progress-track"><div class="progress-fill" style="width:${state.installProgressPct}%"></div></div>
          <div class="muted num">${state.installProgressPct}%</div>
        ` : ""}
        ${notes}
        ${u?.hasUpdate && !state.installingUpdate && !u.canAutoInstall ? `<div class="banner warn">${esc(u.cannotInstallReason || "当前安装方式不支持页内自动升级，请手动安装发行包。")}</div>` : ""}
        ${missingAssetsNotice && !state.installingUpdate ? `<div class="banner warn">检测到新版本 v${esc(u?.latestVersion || "")}，但当前平台发行包或 SHA256SUMS.txt 暂未就绪，请稍后重新检查或前往发行页下载。</div>` : ""}
        <div class="toolbar">
          ${canInstall && !state.installingUpdate ? `<button type="button" class="btn btn-sm btn-primary" id="upgrade-now-btn">${state.installResult ? "重新安装" : `立即升级到 v${esc(u?.latestVersion || "")}`}</button>` : ""}
          ${state.installError && !state.installingUpdate ? `<button type="button" class="btn btn-sm btn-primary" id="upgrade-retry-btn">重试升级</button>` : ""}
          <button type="button" class="btn btn-sm" id="modal-recheck-btn" ${state.checkingUpdate || state.installingUpdate ? "disabled" : ""}>${state.checkingUpdate ? "检查中…" : "重新检查"}</button>
          ${u?.releaseUrl ? `<button type="button" class="btn btn-sm" id="release-link-btn">打开发行页</button>` : ""}
          <button type="button" class="btn btn-sm btn-ghost" id="update-modal-close-2">关闭</button>
        </div>
      </div>
    </div>
  `;
}

function formatTime(raw: string): string {
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  return sameDay
    ? date.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" }) +
        " " +
        date.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
}

interface RenderOptions {
  autoScrollThoughts?: boolean;
  restoreScrollTop?: number;
}

function render(options?: RenderOptions): void {
  const root = document.getElementById("app");
  if (!root) return;
  const prevScrollTop = readScrollMetrics().scrollTop;
  let activeHtml = "";
  if (state.tab === "thoughts") activeHtml = renderThoughtsTab();
  else if (state.tab === "titles") activeHtml = renderTitlesTab();
  else activeHtml = renderSettingsTab();

  beginProgrammaticScroll();
  root.innerHTML = `
    <div class="shell">
      ${renderTopbar()}
      ${renderTabs()}
      <main class="main">${activeHtml}</main>
    </div>
    ${renderUpdateModal()}
    <button type="button" id="scroll-bottom-btn" class="scroll-bottom-btn${thoughtsScroll.hasUnreadBelow ? " has-unread" : ""}" hidden>${thoughtsScroll.hasUnreadBelow ? "↓ 有新内容" : "↓ 回到底部"}</button>
    <div class="toast-host" id="toast-host">
      ${state.toast ? `<div class="toast ${state.toast.kind}">${esc(state.toast.message)}</div>` : ""}
    </div>
  `;
  bindEvents();

  if (options?.autoScrollThoughts && state.tab === "thoughts" && !state.updateDrawerOpen && !state.installingUpdate) {
    cancelLayoutSync();
    scrollToBottomNow();
    syncScrollBottomButton();
    return;
  }

  cancelPendingAutoScroll();
  const targetTop = typeof options?.restoreScrollTop === "number" ? options.restoreScrollTop : prevScrollTop;
  getScrollContainer().scrollTop = targetTop;
  syncScrollBottomButton();
  scheduleReleaseProgrammaticScroll();

  if (state.tab === "thoughts" && !state.updateDrawerOpen && !state.installingUpdate) {
    scheduleLayoutSync();
  } else {
    cancelLayoutSync();
  }
}

function $<T extends HTMLElement = HTMLElement>(selector: string): T | null {
  return document.querySelector<T>(selector);
}

function bindEvents(): void {
  const conversationSelect = $<HTMLSelectElement>("#conversation-select");
  if (conversationSelect) {
    conversationSelect.addEventListener("change", () => {
      state.conversationId = conversationSelect.value;
      state.thoughtSnapshot = undefined;
      state.thoughtsError = undefined;
      state.expandedTurns = {};
      state.expandedPrompts = {};
      state.collapsedFocus = {};
      state.lastKnownLatestTurnId = undefined;
      lastThoughtsSignature = "";
      thoughtsScroll = createThoughtsScrollState();
      render();
      void refreshThoughts();
    });
  }

  $<HTMLButtonElement>("#scroll-bottom-btn")?.addEventListener("click", () => {
    cancelPendingAutoScroll();
    thoughtsScroll = onJumpToBottom(thoughtsScroll);
    scrollToBottomNow();
    syncScrollBottomButton();
  });

  $<HTMLButtonElement>("#update-pill")?.addEventListener("click", () => {
    state.updateDrawerOpen = true;
    render();
    if (!state.updateInfo || state.updateInfo.error || !state.updateInfo.hasUpdate) {
      void checkUpdate(true, false);
    }
  });

  document.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab;
      if (!isTab(tab)) return;
      const prevTab = state.tab;
      if (prevTab === "thoughts") {
        thoughtsScroll = { ...thoughtsScroll, savedScrollTop: readScrollMetrics().scrollTop };
      }
      state.tab = tab;
      if (tab === "thoughts") {
        render(
          thoughtsScroll.pinnedToBottom
            ? { autoScrollThoughts: true }
            : { restoreScrollTop: thoughtsScroll.savedScrollTop },
        );
      } else {
        render({ restoreScrollTop: prevTab === tab ? undefined : 0 });
      }
      if (tab === "titles") void refreshTitles();
      if (tab === "settings") {
        void refreshInlineSettings();
        void refreshEngine();
        if (!state.updateInfo || state.updateInfo.error || isUpdateInfoStale(state.updateInfo)) {
          void checkUpdate(false, true);
        }
      }
    });
  });

  $<HTMLButtonElement>("#refresh-thoughts-btn")?.addEventListener("click", () => {
    void refreshThoughts();
    void refreshTitles(true);
  });
  $<HTMLButtonElement>("#retranslate-thoughts-btn")?.addEventListener("click", () => void retranslateThoughts());
  document.querySelectorAll<HTMLButtonElement>("[data-turn-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const turnId = btn.dataset.turnToggle;
      if (!turnId) return;
      const turns = resolveTurns(state.thoughtSnapshot);
      const latestTurnId = turns.length > 0 ? turns[turns.length - 1].turnId : "";
      const current = isTurnExpanded(turnId, latestTurnId);
      state.expandedTurns = { ...state.expandedTurns, [turnId]: !current };
      render();
    });
  });
  document.querySelectorAll<HTMLButtonElement>("[data-prompt-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const turnId = btn.dataset.promptToggle;
      if (!turnId) return;
      const turns = resolveTurns(state.thoughtSnapshot);
      const latestTurnId = turns.length > 0 ? turns[turns.length - 1].turnId : "";
      if (!isTurnExpanded(turnId, latestTurnId)) {
        state.expandedTurns = { ...state.expandedTurns, [turnId]: true };
      } else {
        state.expandedPrompts = {
          ...state.expandedPrompts,
          [turnId]: !state.expandedPrompts[turnId],
        };
      }
      render();
    });
  });
  document.querySelectorAll<HTMLButtonElement>("[data-focus-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const groupId = btn.dataset.focusToggle;
      if (!groupId) return;
      state.collapsedFocus = {
        ...state.collapsedFocus,
        [groupId]: !state.collapsedFocus[groupId],
      };
      render();
    });
  });

  $<HTMLInputElement>("#auto-title-toggle")?.addEventListener("change", (event) => {
    const checked = (event.target as HTMLInputElement).checked;
    void setAutoTranslate(checked);
  });
  $<HTMLButtonElement>("#preview-batch-btn")?.addEventListener("click", () => void previewBatch());
  $<HTMLButtonElement>("#run-batch-btn")?.addEventListener("click", () => void runBatch());
  $<HTMLButtonElement>("#refresh-titles-btn")?.addEventListener("click", () => void refreshTitles());

  document.querySelectorAll<HTMLButtonElement>("[data-title-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const action = btn.dataset.titleAction;
      const cid = btn.dataset.cid;
      if (!cid || !action) return;
      if (action === "translate") void translateTitle(cid, false);
      else if (action === "retranslate") void translateTitle(cid, true);
      else if (action === "restore") void restoreTitle(cid);
      else if (action === "lock") void toggleLock(cid, true);
      else if (action === "unlock") void toggleLock(cid, false);
      else if (action === "edit") {
        const view = state.titles.find((item) => item.id === cid);
        state.editingTitleCid = cid;
        state.editingTitleValue = view?.currentTitle || "";
        render();
        const input = document.getElementById("title-edit-input") as HTMLInputElement | null;
        input?.focus();
        input?.select();
      }
    });
  });

  const editInput = document.getElementById("title-edit-input") as HTMLInputElement | null;
  if (editInput) {
    editInput.addEventListener("input", () => {
      state.editingTitleValue = editInput.value;
    });
    editInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        if (state.editingTitleCid) void saveCustomTitle(state.editingTitleCid);
      } else if (event.key === "Escape") {
        state.editingTitleCid = undefined;
        render();
      }
    });
  }
  $<HTMLButtonElement>("#title-edit-save")?.addEventListener("click", () => {
    if (state.editingTitleCid) void saveCustomTitle(state.editingTitleCid);
  });
  $<HTMLButtonElement>("#title-edit-cancel")?.addEventListener("click", () => {
    state.editingTitleCid = undefined;
    render();
  });

  $<HTMLInputElement>("#inline-translate-toggle")?.addEventListener("change", (event) => {
    const checked = (event.target as HTMLInputElement).checked;
    void updateInlineSettings(
      { enabled: checked },
      checked ? "已开启对话流内联实时翻译" : "已关闭对话流内联实时翻译",
    );
  });
  $<HTMLInputElement>("#inline-include-tools-toggle")?.addEventListener("change", (event) => {
    const checked = (event.target as HTMLInputElement).checked;
    void updateInlineSettings(
      { includeTools: checked },
      checked ? "内联翻译已包含工具步骤" : "内联翻译已隐藏工具步骤",
    );
  });
  document.querySelectorAll<HTMLButtonElement>("[data-inline-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.inlineMode as InlineTranslationMode | undefined;
      if (mode !== "summary" && mode !== "full") return;
      if (state.inlineSettings.mode === mode) return;
      void updateInlineSettings(
        { mode },
        mode === "full" ? "内联思维链已切换为完整正文" : "内联思维链已切换为摘要模式",
      );
    });
  });

  $<HTMLButtonElement>("#prepare-engine-btn")?.addEventListener("click", () => void prepareEngine());
  $<HTMLButtonElement>("#restart-engine-btn")?.addEventListener("click", () => void restartEngine());
  $<HTMLButtonElement>("#clear-cache-btn")?.addEventListener("click", () => void clearThoughtCache());

  const testInput = document.getElementById("test-input") as HTMLTextAreaElement | null;
  if (testInput) {
    testInput.addEventListener("input", () => {
      state.testInput = testInput.value;
    });
  }
  $<HTMLButtonElement>("#test-translate-btn")?.addEventListener("click", () => void testTranslate());

  $<HTMLButtonElement>("#check-update-btn")?.addEventListener("click", () => void checkUpdate(true, false));
  $<HTMLButtonElement>("#modal-recheck-btn")?.addEventListener("click", () => void checkUpdate(true, false));
  $<HTMLButtonElement>("#open-update-modal-btn")?.addEventListener("click", () => {
    state.updateDrawerOpen = true;
    render();
  });
  $<HTMLButtonElement>("#open-update-details-btn")?.addEventListener("click", () => {
    state.updateDrawerOpen = true;
    render();
  });
  $<HTMLButtonElement>("#release-link-btn")?.addEventListener("click", () => openReleaseLink());
  $<HTMLButtonElement>("#release-link-btn-2")?.addEventListener("click", () => openReleaseLink());
  $<HTMLButtonElement>("#upgrade-now-btn")?.addEventListener("click", () => void runUpgrade());
  $<HTMLButtonElement>("#upgrade-retry-btn")?.addEventListener("click", () => void runUpgrade());

  const closeModal = () => {
    if (state.installingUpdate) return;
    state.updateDrawerOpen = false;
    render(
      state.tab === "thoughts" && thoughtsScroll.pinnedToBottom
        ? { autoScrollThoughts: true }
        : undefined,
    );
  };
  $<HTMLButtonElement>("#update-modal-close")?.addEventListener("click", closeModal);
  $<HTMLButtonElement>("#update-modal-close-2")?.addEventListener("click", closeModal);
  $<HTMLElement>("#update-modal-overlay")?.addEventListener("click", (event) => {
    if (event.target === $("#update-modal-overlay")) closeModal();
  });

  // Keep title editing input state if user clicks outside while render didn't replace it.
  const footerLink = $<HTMLButtonElement>("#dismiss-toast-btn");
  footerLink?.addEventListener("click", () => {
    state.toast = undefined;
    render();
  });
}

// ---- Host integration ----

app.onhostcontextchanged = applyHostTheme;
app.ontoolresult = (result) => {
  const structured = result.structuredContent;
  if (structured && typeof structured === "object") {
    const prevCid = state.conversationId;
    const prevTab = state.tab;
    if (prevTab === "thoughts") {
      thoughtsScroll = { ...thoughtsScroll, savedScrollTop: readScrollMetrics().scrollTop };
    }
    applyPanelPayload(structured as Record<string, unknown>);
    if (state.conversationId && state.conversationId !== prevCid) {
      state.thoughtSnapshot = undefined;
      state.thoughtsError = undefined;
      state.expandedTurns = {};
      state.expandedPrompts = {};
      state.collapsedFocus = {};
      state.lastKnownLatestTurnId = undefined;
      lastThoughtsSignature = "";
      thoughtsScroll = createThoughtsScrollState();
      render();
      void refreshThoughts(true);
    } else {
      render({
        autoScrollThoughts:
          state.tab === "thoughts" && prevTab !== "thoughts" && thoughtsScroll.pinnedToBottom,
        restoreScrollTop:
          state.tab === "thoughts" && prevTab !== "thoughts" && !thoughtsScroll.pinnedToBottom
            ? thoughtsScroll.savedScrollTop
            : undefined,
      });
    }
    if (
      state.conversationId &&
      !state.titles.some((t) => t.id === state.conversationId && t.currentTitle.trim())
    ) {
      void refreshTitles(true);
    }
  }
};

void (async () => {
  const onUserScrollIntent = () => {
    cancelPendingAutoScroll();
    clearProgrammaticScrollSuppression();
  };
  window.addEventListener("wheel", onUserScrollIntent, { passive: true });
  window.addEventListener("touchstart", onUserScrollIntent, { passive: true });
  window.addEventListener("pointerdown", onUserScrollIntent, { passive: true });
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "ArrowUp" || event.key === "PageUp" || event.key === "Home") {
        onUserScrollIntent();
      }
    },
    { passive: true },
  );
  window.addEventListener(
    "scroll",
    () => {
      if (suppressScrollTracking) return;
      if (state.tab !== "thoughts" || state.updateDrawerOpen || state.installingUpdate) return;
      const metrics = readScrollMetrics();
      thoughtsScroll = onUserScroll(thoughtsScroll, metrics);
      syncScrollBottomButton(metrics);
    },
    { passive: true },
  );
  window.addEventListener(
    "resize",
    () => {
      if (state.tab !== "thoughts" || state.updateDrawerOpen || state.installingUpdate) return;
      if (thoughtsScroll.pinnedToBottom) {
        scrollToBottomNow();
      } else {
        const metrics = readScrollMetrics();
        thoughtsScroll = syncScrollStateAfterLayout(thoughtsScroll, metrics);
        syncScrollBottomButton(metrics);
      }
    },
    { passive: true },
  );

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && state.updateDrawerOpen && !state.installingUpdate) {
      state.updateDrawerOpen = false;
      render(
        state.tab === "thoughts" && thoughtsScroll.pinnedToBottom
          ? { autoScrollThoughts: true }
          : undefined,
      );
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      void refreshThoughts(true);
      if (!state.updateInfo || state.updateInfo.error || isUpdateInfoStale(state.updateInfo)) {
        void checkUpdate(false, true);
      }
    }
  });

  render();
  try {
    await app.connect();
    applyHostTheme(app.getHostContext());
  } catch (error) {
    state.thoughtsError = `MCP App 连接失败：${error instanceof Error ? error.message : String(error)}`;
    render();
    return;
  }

  await Promise.allSettled([
    refreshEngine(),
    refreshInlineSettings(),
    refreshTitles(true),
    checkUpdate(false, true),
    refreshThoughts(),
  ]);
  render({
    autoScrollThoughts:
      state.tab === "thoughts" && thoughtsScroll.pinnedToBottom && hasRenderedThoughtsContent(),
  });

  window.setInterval(() => {
    if (state.tab === "thoughts" && document.visibilityState === "visible") {
      void refreshThoughts(true);
    }
  }, 1800);
})();
