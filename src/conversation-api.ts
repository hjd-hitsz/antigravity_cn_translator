import http from "node:http";
import https from "node:https";
import { readLsRuntime, writeLsRuntime } from "./bridge.js";
import {
  buildEndpointCandidatesForRecord,
  normalizeConversationServiceConfig,
  scanDaemonDiscoveryRecords,
  type ConversationServiceConfig,
} from "./ls-discovery.js";
import type {
  Conversation,
  ConversationAnnotations,
  ConversationListResponse,
} from "./types.js";

export { normalizeConversationServiceConfig, type ConversationServiceConfig };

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

const STRICT_LOOPBACK_REQUEST_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 1500;

class ConversationServiceTransportError extends Error {
  readonly retryableForRediscovery = true;
  readonly code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.name = "ConversationServiceTransportError";
    this.code = code;
  }
}

class ConversationServiceHttpError extends Error {
  readonly status: number;
  readonly retryableForRediscovery: boolean;
  constructor(status: number, method: string, detail = "") {
    super(`ConversationService.${method} 失败 (HTTP ${status})${detail}`);
    this.name = "ConversationServiceHttpError";
    this.status = status;
    this.retryableForRediscovery = status === 401 || status === 403;
  }
}

function isRetryableForRediscovery(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "retryableForRediscovery" in error &&
      (error as { retryableForRediscovery?: unknown }).retryableForRediscovery === true,
  );
}

function redactSecret(text: string, secret: string): string {
  if (!secret || !text) return text;
  return text.includes(secret) ? text.split(secret).join("[REDACTED]") : text;
}

export async function postLoopbackJson<T = unknown>(
  config: ConversationServiceConfig,
  method: "ListConversations" | "GetConversation" | "UpdateConversation",
  body: Record<string, unknown>,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<T> {
  if (!STRICT_LOOPBACK_REQUEST_HOSTS.has(config.hostname.toLowerCase())) {
    throw new Error(`拒绝非回环地址请求: ${config.hostname}`);
  }
  if (opts.signal?.aborted) {
    throw new Error("ConversationService 请求已取消");
  }

  const payload = Buffer.from(JSON.stringify(body), "utf8");
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const requestPath = `/product.v1.ConversationService/${method}`;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let activeSocket: { destroy: () => void } | undefined;

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      reject(err);
    };

    const finishSuccess = (data: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve(data);
    };

    const transportOptions: http.RequestOptions = {
      hostname: config.hostname,
      port: config.port,
      path: requestPath,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": payload.length,
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": config.csrfToken,
      },
    };

    const req =
      config.protocol === "https"
        ? https.request({
            ...transportOptions,
            // Scoped strictly to loopback Antigravity Language Server self-signed TLS certs.
            rejectUnauthorized: false,
          })
        : http.request(transportOptions);

    req.on("socket", (socket) => {
      activeSocket = socket;
    });

    const onAbort = () => {
      const cancelErr = new Error("ConversationService 请求已取消");
      req.destroy(cancelErr);
      activeSocket?.destroy();
      finishError(cancelErr);
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      const timeoutErr = new ConversationServiceTransportError("ConversationService 请求超时");
      req.destroy(timeoutErr);
      activeSocket?.destroy();
      finishError(timeoutErr);
    }, timeoutMs);
    timer.unref?.();

    req.on("response", (res) => {
      const status = res.statusCode ?? 0;
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on("data", (chunk: Buffer | string) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        totalBytes += buf.length;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          const sizeErr = new Error("ConversationService 响应体积超过 16MB 限制");
          req.destroy(sizeErr);
          res.destroy();
          finishError(sizeErr);
          return;
        }
        chunks.push(buf);
      });

      res.on("end", () => {
        if (settled) return;
        const text = Buffer.concat(chunks).toString("utf8").trim();

        if (status >= 300 && status < 400) {
          finishError(new ConversationServiceHttpError(status, method, ": 拒绝重定向响应"));
          return;
        }
        if (status < 200 || status >= 300) {
          const safeDetail = text ? `: ${redactSecret(text.slice(0, 300), config.csrfToken)}` : "";
          finishError(new ConversationServiceHttpError(status, method, safeDetail));
          return;
        }

        if (!text) {
          finishSuccess({} as T);
          return;
        }
        try {
          finishSuccess(JSON.parse(text) as T);
        } catch {
          finishError(new ConversationServiceTransportError(`ConversationService.${method} 返回了无效 JSON`));
        }
      });

      res.on("error", (err) => {
        const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code ?? "") : undefined;
        finishError(
          new ConversationServiceTransportError(
            redactSecret(err instanceof Error ? err.message : String(err), config.csrfToken),
            code || undefined,
          ),
        );
      });
    });

    req.on("error", (err) => {
      if (opts.signal?.aborted) {
        finishError(new Error("ConversationService 请求已取消"));
        return;
      }
      if (err instanceof ConversationServiceTransportError) {
        finishError(err);
        return;
      }
      const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code ?? "") : undefined;
      const msg = redactSecret(err instanceof Error ? err.message : String(err), config.csrfToken);
      finishError(new ConversationServiceTransportError(msg, code || undefined));
    });

    req.end(payload);
  });
}

interface DiscoveryAttemptResult {
  config?: ConversationServiceConfig;
  summary: string;
  scannedDirs: string[];
  totalFiles: number;
  skippedDeadPids: number;
}

let cachedDiscoveredConfig: ConversationServiceConfig | undefined;
let inflightDiscovery: Promise<DiscoveryAttemptResult> | undefined;
let cacheEpoch = 0;

export function resetConversationServiceDiscoveryCache(): void {
  cacheEpoch += 1;
  cachedDiscoveredConfig = undefined;
  inflightDiscovery = undefined;
}

async function runDaemonDiscovery(opts: {
  skipKeys?: Set<string>;
  signal?: AbortSignal;
} = {}): Promise<DiscoveryAttemptResult> {
  const epoch = cacheEpoch;
  const scan = scanDaemonDiscoveryRecords();
  const triedKeys = new Set<string>(opts.skipKeys ?? []);
  const probeErrors: string[] = [];

  for (const record of scan.records) {
    const candidates = buildEndpointCandidatesForRecord(record);
    for (const candidate of candidates) {
      if (opts.signal?.aborted) {
        throw new Error("ConversationService 请求已取消");
      }
      const key = `${candidate.baseUrl}|${candidate.csrfToken}`;
      if (triedKeys.has(key)) continue;
      triedKeys.add(key);

      try {
        const res = await postLoopbackJson<unknown>(
          candidate,
          "ListConversations",
          { pageSize: 1 },
          { timeoutMs: PROBE_TIMEOUT_MS, signal: opts.signal },
        );
        if (!res || typeof res !== "object" || Array.isArray(res)) {
          probeErrors.push(`${candidate.baseUrl} (返回格式无效)`);
          continue;
        }
        if (epoch === cacheEpoch) {
          cachedDiscoveredConfig = candidate;
          try {
            writeLsRuntime({
              lsAddress: candidate.baseUrl,
              csrfToken: candidate.csrfToken,
              appDataDir: candidate.appDataDir || "",
              source: "daemon-file",
              ...(candidate.pid ? { pid: candidate.pid } : {}),
              updatedAt: new Date().toISOString(),
            });
          } catch {
            // Best-effort persistence only.
          }
        }
        return {
          config: candidate,
          summary: `已通过守护进程文件自动发现 ${candidate.baseUrl}`,
          scannedDirs: scan.scannedDirs,
          totalFiles: scan.totalFiles,
          skippedDeadPids: scan.skippedDeadPids,
        };
      } catch (error) {
        if (opts.signal?.aborted) {
          throw new Error("ConversationService 请求已取消");
        }
        const rawMsg = error instanceof Error ? error.message : String(error);
        const safeMsg = redactSecret(rawMsg, candidate.csrfToken);
        if (probeErrors.length < 3) {
          probeErrors.push(`${candidate.baseUrl} (${safeMsg})`);
        }
      }
    }
  }

  const parts = [
    `已扫描 ${scan.scannedDirs.length} 个守护进程目录`,
    `发现 ${scan.totalFiles} 个发现文件`,
  ];
  if (scan.skippedDeadPids > 0) {
    parts.push(`跳过 ${scan.skippedDeadPids} 个已退出进程`);
  }
  if (probeErrors.length > 0) {
    parts.push(`探测失败: ${probeErrors.join("; ")}`);
  }

  return {
    summary: parts.join("，"),
    scannedDirs: scan.scannedDirs,
    totalFiles: scan.totalFiles,
    skippedDeadPids: scan.skippedDeadPids,
  };
}

async function discoverFromDaemonFiles(opts: {
  skipKeys?: Set<string>;
  signal?: AbortSignal;
} = {}): Promise<DiscoveryAttemptResult> {
  if (opts.skipKeys && opts.skipKeys.size > 0) {
    return runDaemonDiscovery(opts);
  }
  if (inflightDiscovery) {
    return inflightDiscovery;
  }
  const epoch = cacheEpoch;
  const promise = runDaemonDiscovery(opts).finally(() => {
    if (epoch === cacheEpoch && inflightDiscovery === promise) {
      inflightDiscovery = undefined;
    }
  });
  inflightDiscovery = promise;
  return promise;
}

export function resolveConversationServiceConfig(): ConversationServiceConfig | undefined {
  const envConfig = normalizeConversationServiceConfig(
    process.env.ANTIGRAVITY_LS_ADDRESS,
    process.env.ANTIGRAVITY_CSRF_TOKEN,
    {
      source: "env",
      appDataDir: process.env.ANTIGRAVITY_APP_DATA_DIR?.trim() || undefined,
    },
  );
  if (envConfig) return envConfig;
  if (cachedDiscoveredConfig) return cachedDiscoveredConfig;
  const runtime = readLsRuntime();
  if (!runtime) return undefined;
  return normalizeConversationServiceConfig(runtime.lsAddress, runtime.csrfToken, {
    source: "runtime-file",
    ...(typeof runtime.pid === "number" && runtime.pid > 0 ? { pid: runtime.pid } : {}),
    ...(runtime.appDataDir ? { appDataDir: runtime.appDataDir } : {}),
  });
}

export async function discoverConversationServiceConfig(
  opts: {
    forceRefresh?: boolean;
    signal?: AbortSignal;
    skipKeys?: Set<string>;
  } = {},
): Promise<ConversationServiceConfig | undefined> {
  if (!opts.forceRefresh) {
    const existing = resolveConversationServiceConfig();
    if (existing) return existing;
  } else {
    const envConfig = normalizeConversationServiceConfig(
      process.env.ANTIGRAVITY_LS_ADDRESS,
      process.env.ANTIGRAVITY_CSRF_TOKEN,
      {
        source: "env",
        appDataDir: process.env.ANTIGRAVITY_APP_DATA_DIR?.trim() || undefined,
      },
    );
    if (envConfig) return envConfig;
    cachedDiscoveredConfig = undefined;
  }

  const discovery = await discoverFromDaemonFiles({
    signal: opts.signal,
    skipKeys: opts.skipKeys,
  });
  return discovery.config;
}

export async function callConversationService<T = unknown>(
  method: "ListConversations" | "GetConversation" | "UpdateConversation",
  body: Record<string, unknown>,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<T> {
  // Step A: Explicit environment variables
  const rawEnvAddr = process.env.ANTIGRAVITY_LS_ADDRESS?.trim() || "";
  const rawEnvToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim() || "";
  const envConfig = normalizeConversationServiceConfig(rawEnvAddr, rawEnvToken, {
    source: "env",
    appDataDir: process.env.ANTIGRAVITY_APP_DATA_DIR?.trim() || undefined,
  });
  if (envConfig) {
    try {
      return await postLoopbackJson<T>(envConfig, method, body, opts);
    } catch (error) {
      if (
        error instanceof ConversationServiceTransportError &&
        envConfig.explicitProtocol === false &&
        error.code !== "ECONNREFUSED"
      ) {
        const httpsConfig: ConversationServiceConfig = {
          ...envConfig,
          protocol: "https",
          baseUrl: envConfig.baseUrl.replace(/^http:\/\//i, "https://"),
          explicitProtocol: true,
        };
        return await postLoopbackJson<T>(httpsConfig, method, body, opts);
      }
      throw error;
    }
  }

  // Step B: In-memory cache or ls-runtime.json with stale-credential rediscovery
  const cachedOrRuntime = (() => {
    if (cachedDiscoveredConfig) return cachedDiscoveredConfig;
    const runtime = readLsRuntime();
    if (!runtime) return undefined;
    return normalizeConversationServiceConfig(runtime.lsAddress, runtime.csrfToken, {
      source: "runtime-file",
      ...(typeof runtime.pid === "number" && runtime.pid > 0 ? { pid: runtime.pid } : {}),
      ...(runtime.appDataDir ? { appDataDir: runtime.appDataDir } : {}),
    });
  })();

  if (cachedOrRuntime) {
    try {
      return await postLoopbackJson<T>(cachedOrRuntime, method, body, opts);
    } catch (error) {
      if (
        error instanceof ConversationServiceTransportError &&
        cachedOrRuntime.explicitProtocol === false &&
        error.code !== "ECONNREFUSED"
      ) {
        const httpsConfig: ConversationServiceConfig = {
          ...cachedOrRuntime,
          protocol: "https",
          baseUrl: cachedOrRuntime.baseUrl.replace(/^http:\/\//i, "https://"),
          explicitProtocol: true,
        };
        try {
          const res = await postLoopbackJson<T>(httpsConfig, method, body, opts);
          cachedDiscoveredConfig = httpsConfig;
          return res;
        } catch (httpsError) {
          if (!isRetryableForRediscovery(httpsError) || opts.signal?.aborted) {
            throw httpsError;
          }
        }
      }
      if (!isRetryableForRediscovery(error) || opts.signal?.aborted) {
        throw error;
      }
      cachedDiscoveredConfig = undefined;
      const skipKeys = new Set<string>([`${cachedOrRuntime.baseUrl}|${cachedOrRuntime.csrfToken}`]);
      const rediscovery = await discoverFromDaemonFiles({ skipKeys, signal: opts.signal });
      if (rediscovery.config) {
        return await postLoopbackJson<T>(rediscovery.config, method, body, opts);
      }
      const errMsg = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Antigravity ConversationService 凭据已失效或无法连接（${errMsg}）；${rediscovery.summary}。请确认 Antigravity 正在本地运行，或在 Antigravity 终端执行 node <插件目录>/scripts/hook-bridge.mjs --sync-runtime 同步凭据。`,
      );
    }
  }

  // Step C: Auto-discover from Antigravity daemon discovery files
  const discovery = await discoverFromDaemonFiles({ signal: opts.signal });
  if (discovery.config) {
    return await postLoopbackJson<T>(discovery.config, method, body, opts);
  }

  // Step D: Clear, secret-free diagnostic error
  const reasons: string[] = [];
  if (rawEnvAddr && !rawEnvToken) {
    reasons.push("环境变量 ANTIGRAVITY_LS_ADDRESS 已设置，但缺少 ANTIGRAVITY_CSRF_TOKEN");
  } else if (!rawEnvAddr && rawEnvToken) {
    reasons.push("环境变量 ANTIGRAVITY_CSRF_TOKEN 已设置，但缺少 ANTIGRAVITY_LS_ADDRESS");
  } else if (rawEnvAddr && rawEnvToken) {
    reasons.push(`环境变量 ANTIGRAVITY_LS_ADDRESS 格式无效 (${rawEnvAddr})`);
  }

  const rawRuntime = readLsRuntime();
  if (rawRuntime) {
    reasons.push("ls-runtime.json 中的地址或凭据格式无效");
  }

  reasons.push(discovery.summary);

  throw new Error(
    `尚未获取到可用的 Antigravity ConversationService 凭据（${reasons.join("；")}）。请确认 Antigravity 正在本地运行；若在独立 CLI 环境中无守护进程发现文件，可在 Antigravity 终端执行 node <插件目录>/scripts/hook-bridge.mjs --sync-runtime 同步凭据。`,
  );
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
