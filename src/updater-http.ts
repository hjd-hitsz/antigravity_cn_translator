import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

export interface UpdaterHttpOptions {
	headers?: Record<string, string>;
	timeoutMs: number;
	idleTimeoutMs?: number;
	maxBytes: number;
	signal?: AbortSignal;
	env?: NodeJS.ProcessEnv;
	onProgress?: (info: { loaded: number; total?: number }) => void;
	tlsCa?: string | Buffer;
	proxyTlsCa?: string | Buffer;
}

export interface UpdaterHttpResponse {
	status: number;
	statusText: string;
	headers: Record<string, string | undefined>;
	body: Buffer;
}

function stripIpBrackets(host: string): string {
	return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function getDefaultPort(protocol: string): string {
	if (protocol === "https:") return "443";
	if (protocol === "http:") return "80";
	return "";
}

interface ParsedNoProxyEntry {
	wildcard: boolean;
	host: string;
	port?: string;
}

function parseNoProxyEntry(rawEntry: string): ParsedNoProxyEntry | null {
	const entry = rawEntry.trim().toLowerCase();
	if (!entry) return null;
	if (entry === "*") {
		return { wildcard: true, host: "*" };
	}

	if (entry.startsWith("[")) {
		const closeIdx = entry.indexOf("]");
		if (closeIdx === -1) return null;
		const host = entry.slice(1, closeIdx);
		const rest = entry.slice(closeIdx + 1);
		if (!host) return null;
		if (!rest) return { wildcard: false, host };
		if (rest.startsWith(":") && /^\d+$/.test(rest.slice(1))) {
			return { wildcard: false, host, port: rest.slice(1) };
		}
		return null;
	}

	const firstColon = entry.indexOf(":");
	const lastColon = entry.lastIndexOf(":");
	if (firstColon !== -1 && firstColon !== lastColon) {
		// Unbracketed IPv6 literal without port
		return { wildcard: false, host: entry };
	}
	if (firstColon !== -1) {
		const host = entry.slice(0, firstColon);
		const port = entry.slice(firstColon + 1);
		if (!host) return null;
		if (!port) return { wildcard: host === "*", host };
		if (!/^\d+$/.test(port)) return null;
		return { wildcard: host === "*", host, port };
	}

	return { wildcard: false, host: entry };
}

export function shouldBypassProxy(targetUrl: URL, noProxyRaw?: string): boolean {
	if (!noProxyRaw || !noProxyRaw.trim()) return false;

	const targetHost = stripIpBrackets(targetUrl.hostname).toLowerCase().replace(/\.+$/, "");
	const targetPort = targetUrl.port || getDefaultPort(targetUrl.protocol);
	const targetIsIp = net.isIP(targetHost) !== 0;

	for (const part of noProxyRaw.split(",")) {
		const parsed = parseNoProxyEntry(part);
		if (!parsed) continue;
		if (parsed.port !== undefined && parsed.port !== targetPort) {
			continue;
		}
		if (parsed.wildcard) {
			return true;
		}

		const patternHost = parsed.host.replace(/\.+$/, "");
		if (!patternHost) continue;

		if (targetIsIp) {
			if (targetHost === patternHost) return true;
			continue;
		}

		const wildcardSubdomainOnly = patternHost.startsWith("*.");
		const domain = wildcardSubdomainOnly
			? patternHost.slice(2)
			: patternHost.startsWith(".")
				? patternHost.slice(1)
				: patternHost;
		if (!domain) continue;

		if (!wildcardSubdomainOnly && targetHost === domain) {
			return true;
		}
		if (targetHost.endsWith(`.${domain}`)) {
			return true;
		}
	}

	return false;
}

function parseProxyCandidate(rawCandidate: string): URL | undefined {
	const trimmed = rawCandidate.trim();
	if (!trimmed) return undefined;
	const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
	const normalized = hasScheme ? trimmed : `http://${trimmed}`;
	try {
		const parsed = new URL(normalized);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return undefined;
		}
		if (!parsed.hostname) return undefined;
		return parsed;
	} catch {
		return undefined;
	}
}

export function resolveProxyForUrl(targetUrl: URL, env: NodeJS.ProcessEnv = process.env): URL | undefined {
	const noProxy = env.no_proxy ?? env.NO_PROXY;
	if (shouldBypassProxy(targetUrl, noProxy)) {
		return undefined;
	}

	let candidates: Array<string | undefined>;
	if (targetUrl.protocol === "https:") {
		candidates = [env.https_proxy, env.HTTPS_PROXY, env.http_proxy, env.HTTP_PROXY, env.all_proxy, env.ALL_PROXY];
	} else if (targetUrl.protocol === "http:") {
		candidates = [env.http_proxy, env.HTTP_PROXY, env.all_proxy, env.ALL_PROXY];
	} else {
		return undefined;
	}

	for (const candidate of candidates) {
		if (!candidate) continue;
		const parsed = parseProxyCandidate(candidate);
		if (parsed) return parsed;
	}
	return undefined;
}

function buildProxyAuthorization(proxyUrl: URL): string | undefined {
	if (!proxyUrl.username && !proxyUrl.password) return undefined;
	const user = decodeURIComponent(proxyUrl.username);
	const pass = decodeURIComponent(proxyUrl.password);
	return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

function normalizeHeaders(raw: http.IncomingHttpHeaders): Record<string, string | undefined> {
	const out: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(raw)) {
		const lower = key.toLowerCase();
		if (Array.isArray(value)) {
			out[lower] = value.join(", ");
		} else {
			out[lower] = value;
		}
	}
	return out;
}

function toAbortError(signal?: AbortSignal): Error {
	const reason = signal?.reason;
	if (reason instanceof Error) return reason;
	if (typeof reason === "string" && reason) return new Error(reason);
	return new Error("Request aborted");
}

export async function httpGet(rawUrl: string | URL, opts: UpdaterHttpOptions): Promise<UpdaterHttpResponse> {
	opts.signal?.throwIfAborted();

	const targetUrl = typeof rawUrl === "string" ? new URL(rawUrl) : rawUrl;
	if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
		throw new Error(`Unsupported URL protocol: ${targetUrl.protocol}`);
	}
	if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) {
		throw new Error(`Request timed out after ${Math.max(0, Math.round(opts.timeoutMs))}ms`);
	}

	const proxyUrl = resolveProxyForUrl(targetUrl, opts.env ?? process.env);
	const reqHeaders: Record<string, string> = {
		Connection: "close",
		...(opts.headers ?? {}),
	};

	return new Promise<UpdaterHttpResponse>((resolve, reject) => {
		let settled = false;
		let totalTimer: ReturnType<typeof setTimeout> | undefined;
		let idleTimer: ReturnType<typeof setTimeout> | undefined;
		let activeReq: http.ClientRequest | undefined;
		let activeTunnelReq: http.ClientRequest | undefined;
		let activeSocket: net.Socket | undefined;
		let activeTunnelSocket: net.Socket | undefined;
		let activeRes: http.IncomingMessage | undefined;

		const cleanup = () => {
			if (totalTimer) {
				clearTimeout(totalTimer);
				totalTimer = undefined;
			}
			if (idleTimer) {
				clearTimeout(idleTimer);
				idleTimer = undefined;
			}
			if (opts.signal) {
				opts.signal.removeEventListener("abort", onAbort);
			}
		};

		const destroyActive = () => {
			try {
				activeRes?.destroy();
			} catch {
				// ignore
			}
			try {
				activeReq?.destroy();
			} catch {
				// ignore
			}
			try {
				activeTunnelReq?.destroy();
			} catch {
				// ignore
			}
			try {
				activeSocket?.destroy();
			} catch {
				// ignore
			}
			try {
				activeTunnelSocket?.destroy();
			} catch {
				// ignore
			}
		};

		const fail = (err: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			destroyActive();
			reject(err);
		};

		const succeed = (res: UpdaterHttpResponse, forceDestroy = false) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (forceDestroy) {
				destroyActive();
			} else {
				try {
					activeSocket?.end();
				} catch {
					// ignore
				}
				try {
					activeTunnelSocket?.end();
				} catch {
					// ignore
				}
			}
			resolve(res);
		};

		const resetIdle = () => {
			if (settled || !opts.idleTimeoutMs || opts.idleTimeoutMs <= 0) return;
			if (idleTimer) clearTimeout(idleTimer);
			idleTimer = setTimeout(() => {
				fail(new Error(`Download stalled after ${opts.idleTimeoutMs}ms without data.`));
			}, opts.idleTimeoutMs);
		};

		const onAbort = () => {
			fail(toAbortError(opts.signal));
		};

		if (opts.signal) {
			if (opts.signal.aborted) {
				fail(toAbortError(opts.signal));
				return;
			}
			opts.signal.addEventListener("abort", onAbort, { once: true });
		}

		totalTimer = setTimeout(() => {
			fail(new Error(`Request timed out after ${opts.timeoutMs}ms`));
		}, opts.timeoutMs);

		resetIdle();

		const handleResponse = (res: http.IncomingMessage) => {
			if (settled) {
				res.resume();
				return;
			}
			activeRes = res;
			resetIdle();

			const status = res.statusCode ?? 0;
			const statusText = res.statusMessage ?? "";
			const headers = normalizeHeaders(res.headers);

			if (status >= 300 && status < 400) {
				res.resume();
				succeed(
					{
						status,
						statusText,
						headers,
						body: Buffer.alloc(0),
					},
					true,
				);
				return;
			}

			const clRaw = headers["content-length"];
			let declaredTotal: number | undefined;
			if (clRaw !== undefined) {
				const parsedCl = Number.parseInt(clRaw, 10);
				if (Number.isFinite(parsedCl) && parsedCl >= 0) {
					declaredTotal = parsedCl;
					if (parsedCl > opts.maxBytes) {
						fail(new Error(`Download exceeds maximum allowed size (${parsedCl} > ${opts.maxBytes} bytes).`));
						return;
					}
				}
			}

			const chunks: Buffer[] = [];
			let loaded = 0;

			res.on("data", (chunk: Buffer | string) => {
				if (settled) return;
				resetIdle();
				const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
				loaded += buf.byteLength;
				if (loaded > opts.maxBytes) {
					fail(new Error(`Download exceeded maximum allowed size (${opts.maxBytes} bytes).`));
					return;
				}
				chunks.push(buf);
				opts.onProgress?.({ loaded, total: declaredTotal });
			});

			res.on("end", () => {
				if (settled) return;
				succeed({
					status,
					statusText,
					headers,
					body: Buffer.concat(chunks),
				});
			});

			res.on("error", (err) => {
				fail(err instanceof Error ? err : new Error(String(err)));
			});

			res.on("close", () => {
				if (!settled && !res.complete) {
					fail(new Error("Connection closed prematurely while receiving response."));
				}
			});
		};

		const attachRequestListeners = (req: http.ClientRequest, isTls: boolean) => {
			activeReq = req;
			req.on("response", handleResponse);
			req.on("socket", (sock) => {
				activeSocket = sock;
				sock.once(isTls ? "secureConnect" : "connect", resetIdle);
			});
			req.on("error", (err) => {
				fail(err instanceof Error ? err : new Error(String(err)));
			});
		};

		try {
			if (!proxyUrl) {
				if (targetUrl.protocol === "https:") {
					const req = https.request(targetUrl, {
						method: "GET",
						headers: reqHeaders,
						agent: false,
						rejectUnauthorized: true,
						...(opts.tlsCa ? { ca: opts.tlsCa } : {}),
					});
					attachRequestListeners(req, true);
					req.end();
					return;
				}

				const req = http.request(targetUrl, {
					method: "GET",
					headers: reqHeaders,
					agent: false,
				});
				attachRequestListeners(req, false);
				req.end();
				return;
			}

			const proxyHost = stripIpBrackets(proxyUrl.hostname);
			const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === "https:" ? 443 : 80);
			const proxyAuth = buildProxyAuthorization(proxyUrl);

			if (targetUrl.protocol === "http:") {
				const absTarget = targetUrl.href.split("#")[0] ?? targetUrl.href;
				const forwardHeaders: Record<string, string> = {
					...reqHeaders,
					Host: targetUrl.host,
				};
				if (proxyAuth) {
					forwardHeaders["Proxy-Authorization"] = proxyAuth;
				}
				const req =
					proxyUrl.protocol === "https:"
						? https.request({
								host: proxyHost,
								port: proxyPort,
								path: absTarget,
								method: "GET",
								headers: forwardHeaders,
								agent: false,
								rejectUnauthorized: true,
								...(opts.proxyTlsCa ? { ca: opts.proxyTlsCa } : {}),
							})
						: http.request({
								host: proxyHost,
								port: proxyPort,
								path: absTarget,
								method: "GET",
								headers: forwardHeaders,
								agent: false,
							});
				attachRequestListeners(req, proxyUrl.protocol === "https:");
				req.end();
				return;
			}

			// HTTPS target via HTTP/HTTPS CONNECT tunnel
			const targetPort = targetUrl.port || "443";
			const targetHost = stripIpBrackets(targetUrl.hostname);
			const authority = `${targetUrl.hostname}:${targetPort}`;
			const connectHeaders: Record<string, string> = {
				Host: authority,
			};
			if (proxyAuth) {
				connectHeaders["Proxy-Authorization"] = proxyAuth;
			}

			const connectReq =
				proxyUrl.protocol === "https:"
					? https.request({
							host: proxyHost,
							port: proxyPort,
							method: "CONNECT",
							path: authority,
							headers: connectHeaders,
							agent: false,
							rejectUnauthorized: true,
							...(opts.proxyTlsCa ? { ca: opts.proxyTlsCa } : {}),
						})
					: http.request({
							host: proxyHost,
							port: proxyPort,
							method: "CONNECT",
							path: authority,
							headers: connectHeaders,
							agent: false,
						});

			activeTunnelReq = connectReq;

			connectReq.on("socket", (sock) => {
				activeSocket = sock;
				sock.once(proxyUrl.protocol === "https:" ? "secureConnect" : "connect", resetIdle);
			});

			connectReq.on("connect", (connectRes, socket, head) => {
				activeTunnelReq = undefined;
				activeTunnelSocket = socket;
				activeSocket = socket;
				if (settled) {
					socket.destroy();
					return;
				}
				if (connectRes.statusCode !== 200) {
					socket.destroy();
					fail(
						new Error(
							`Proxy CONNECT failed with HTTP ${connectRes.statusCode ?? "unknown"} (${connectRes.statusMessage || "error"})`,
						),
					);
					return;
				}
				if (socket.destroyed) {
					fail(new Error("Proxy tunnel socket closed unexpectedly."));
					return;
				}
				try {
					if (head && head.length > 0) {
						socket.unshift(head);
					}
					resetIdle();

					const tunneledHeaders: Record<string, string> = {
						...reqHeaders,
						Host: targetUrl.host,
					};
					// Do NOT set `agent: false` here: in Node's ClientRequest, `agent: false`
					// instantiates `new https.Agent()` and takes `agent.addRequest(...)`, which
					// ignores `createConnection` and bypasses the CONNECT proxy tunnel. Because
					// `this.agent` is undefined when using `createConnection`, set `defaultPort: 443`
					// and `Host: targetUrl.host` so default-port HTTPS URLs don't fall back to
					// port 80 and emit `Host: <hostname>:80` (which GitHub rejects with HTTP 400).
					const tunneledReq = https.request(targetUrl, {
						method: "GET",
						defaultPort: 443,
						port: Number(targetPort),
						headers: tunneledHeaders,
						createConnection: () =>
							tls.connect({
								socket,
								servername: net.isIP(targetHost) !== 0 ? undefined : targetHost,
								rejectUnauthorized: true,
								...(opts.tlsCa ? { ca: opts.tlsCa } : {}),
								checkServerIdentity: (_host, cert) => tls.checkServerIdentity(targetHost, cert),
							}),
					});
					attachRequestListeners(tunneledReq, true);
					tunneledReq.end();
				} catch (err) {
					socket.destroy();
					fail(err instanceof Error ? err : new Error(String(err)));
				}
			});

			connectReq.on("response", (res) => {
				res.resume();
				fail(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode ?? "unknown"} (${res.statusMessage || "error"})`));
			});

			connectReq.on("error", (err) => {
				fail(err instanceof Error ? err : new Error(String(err)));
			});

			connectReq.end();
		} catch (err) {
			fail(err instanceof Error ? err : new Error(String(err)));
		}
	});
}
