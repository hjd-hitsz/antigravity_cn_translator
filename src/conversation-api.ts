import { readLsRuntime } from "./bridge.js";
import type {
  Conversation,
  ConversationAnnotations,
  ConversationListResponse,
} from "./types.js";

export interface ConversationApi {
  listConversations(params?: {
    pageSize?: number;
    includeArchived?: boolean;
  }): Promise<ConversationListResponse>;
  getConversation(conversationId: string): Promise<Conversation>;
  updateConversation(
    conversationId: string,
    annotations: ConversationAnnotations,
  ): Promise<Conversation>;
}

export interface ConversationServiceConfig {
  baseUrl: string;
  csrfToken: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const AUTHORITY_RE = /^(?:127\.0\.0\.1|localhost|\[::1\]|::1):([1-9]\d{0,4})$/i;

export function normalizeConversationServiceConfig(
  lsAddress: string | undefined,
  csrfToken: string | undefined,
): ConversationServiceConfig | undefined {
  const rawAddress = String(lsAddress ?? "").trim();
  const token = String(csrfToken ?? "").trim();
  if (!rawAddress || !token) return undefined;
  if (/[\s\x00-\x1f\x7f\\]/.test(rawAddress)) return undefined;
  if (/[\r\n\x00-\x1f\x7f]/.test(token)) return undefined;

  let authority = rawAddress;
  if (/^http:\/\//i.test(rawAddress)) {
    authority = rawAddress.slice("http://".length).replace(/\/+$/, "");
  } else if (rawAddress.includes("://")) {
    return undefined;
  }
  const match = AUTHORITY_RE.exec(authority);
  if (!match) return undefined;
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(`http://${authority}`);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" || parsed.username || parsed.password) return undefined;
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) return undefined;
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return undefined;
  return {
    baseUrl: `http://${parsed.hostname.toLowerCase()}:${port}`,
    csrfToken: token,
  };
}

export function resolveConversationServiceConfig(): ConversationServiceConfig | undefined {
  const envConfig = normalizeConversationServiceConfig(
    process.env.ANTIGRAVITY_LS_ADDRESS,
    process.env.ANTIGRAVITY_CSRF_TOKEN,
  );
  if (envConfig) return envConfig;
  const runtime = readLsRuntime();
  if (!runtime) return undefined;
  return normalizeConversationServiceConfig(runtime.lsAddress, runtime.csrfToken);
}

export async function callConversationService<T = unknown>(
  method: "ListConversations" | "GetConversation" | "UpdateConversation",
  body: Record<string, unknown>,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<T> {
  const config = resolveConversationServiceConfig();
  if (!config) {
    throw new Error(
      "尚未获取到 Antigravity ConversationService 凭据。请确认插件 Hook 已运行并写入 ls-runtime.json。",
    );
  }
  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const timer = setTimeout(() => controller.abort(new Error("ConversationService 请求超时")), timeoutMs);
  timer.unref?.();
  const onAbort = () => controller.abort(opts.signal?.reason);
  if (opts.signal) {
    if (opts.signal.aborted) {
      clearTimeout(timer);
      throw new Error("ConversationService 请求已取消");
    }
    opts.signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const response = await fetch(
      `${config.baseUrl}/product.v1.ConversationService/${method}`,
      {
        method: "POST",
        redirect: "error",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": config.csrfToken,
        },
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) {
      let detail = "";
      try {
        const text = await response.text();
        if (text) detail = `: ${text.slice(0, 300)}`;
      } catch {
        // ignore
      }
      throw new Error(`ConversationService.${method} 失败 (HTTP ${response.status})${detail}`);
    }
    return (await response.json()) as T;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

function unwrapConversation(payload: unknown): Conversation {
  if (payload && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    if (record.conversation && typeof record.conversation === "object") {
      return record.conversation as Conversation;
    }
    return record as unknown as Conversation;
  }
  throw new Error("ConversationService 返回了无效的会话数据");
}

export const conversationApi: ConversationApi = {
  async listConversations(params = {}) {
    const pageSize = Math.min(Math.max(Math.trunc(params.pageSize ?? 50), 1), 100);
    const body: Record<string, unknown> = { pageSize };
    if (params.includeArchived !== undefined) body.includeArchived = params.includeArchived;
    return callConversationService<ConversationListResponse>("ListConversations", body);
  },
  async getConversation(conversationId) {
    const payload = await callConversationService("GetConversation", { conversationId });
    return unwrapConversation(payload);
  },
  async updateConversation(conversationId, annotations) {
    const payload = await callConversationService("UpdateConversation", {
      conversationId,
      annotations,
    });
    return unwrapConversation(payload);
  },
};
