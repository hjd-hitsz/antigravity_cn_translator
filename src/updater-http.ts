import { execFileSync } from "node:child_process";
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
	onResponseStart?: (info: { status: number; statusText: string; headers: Record<string, string | undefined> }) => void;
	onData?: (chunk: Buffer) => void;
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

export interface WindowsProxySettings {
	enabled: boolean;
	proxyServer?: string;
	proxyOverride?: string;
}

const WINDOWS_PROXY_CACHE_TTL_MS = 15_000;
let cachedWindowsProxy: { expiresAt: number; settings: WindowsProxySettings } | undefined;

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
	let trimmed = rawCandidate.trim();
	if (!trimmed) return undefined;
	if (/^socks:\/\//i.test(trimmed)) {
		trimmed = `socks5://${trimmed.slice("socks://".length)}`;
	}
	const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
	const normalized = hasScheme ? trimmed : `http://${trimmed}`;
	try {
		const parsed = new URL(normalized);
		if (
			parsed.protocol !== "http:" &&
			parsed.protocol !== "https:" &&
			parsed.protocol !== "socks5:" &&
			parsed.protocol !== "socks5h:"
		) {
			return undefined;
		}
		if (!parsed.hostname) return undefined;
		return parsed;
	} catch {
		return undefined;
	}
}

export function parseWindowsInternetSettings(regOutput: string): WindowsProxySettings {
	let enabled = false;
	let proxyServer: string | undefined;
	let proxyOverride: string | undefined;

	for (const rawLine of regOutput.split(/\r?\n/)) {
		const enableMatch = rawLine.match(/^\s*ProxyEnable\s+REG_\w+\s+(\S+)/i);
		if (enableMatch) {
			const parsedNum = Number.parseInt(enableMatch[1], 0);
			enabled = Number.isFinite(parsedNum) && parsedNum !== 0;
			continue;
		}
		const serverMatch = rawLine.match(/^\s*ProxyServer\s+REG_\w+\s*(.*)$/i);
		if (serverMatch) {
			const val = serverMatch[1].trim();
			proxyServer = val || undefined;
			continue;
		}
		const overrideMatch = rawLine.match(/^\s*ProxyOverride\s+REG_\w+\s*(.*)$/i);
		if (overrideMatch) {
			const val = overrideMatch[1].trim();
			proxyOverride = val || undefined;
		}
	}

	return {
		enabled,
		...(proxyServer ? { proxyServer } : {}),
		...(proxyOverride ? { proxyOverride } : {}),
	};
}

export function shouldBypassWindowsProxy(targetUrl: URL, proxyOverride?: string): boolean {
	if (!proxyOverride || !proxyOverride.trim()) return false;

	const targetHost = stripIpBrackets(targetUrl.hostname).toLowerCase().replace(/\.+$/, "");
	const targetPort = targetUrl.port || getDefaultPort(targetUrl.protocol);

	for (const rawPart of proxyOverride.split(";")) {
		let entry = rawPart.trim().toLowerCase();
		if (!entry) continue;

		if (entry === "<local>") {
			if (!targetHost.includes(".") || targetHost === "localhost" || targetHost === "127.0.0.1" || targetHost === "::1") {
				return true;
			}
			continue;
		}

		const schemeMatch = entry.match(/^(https?):\/\/(.*)$/i);
		if (schemeMatch) {
			if (`${schemeMatch[1].toLowerCase()}:` !== targetUrl.protocol) continue;
			entry = schemeMatch[2];
			if (!entry) continue;
		}

		let patternHost = entry;
		let entryPort: string | undefined;

		if (entry.startsWith("[")) {
			const closeIdx = entry.indexOf("]");
			if (closeIdx === -1) continue;
			patternHost = entry.slice(1, closeIdx);
			const rest = entry.slice(closeIdx + 1);
			if (rest) {
				if (!rest.startsWith(":") || !/^\d+$/.test(rest.slice(1))) continue;
				entryPort = rest.slice(1);
			}
		} else {
			const firstColon = entry.indexOf(":");
			const lastColon = entry.lastIndexOf(":");
			if (firstColon !== -1 && firstColon === lastColon) {
				const maybeHost = entry.slice(0, firstColon);
				const maybePort = entry.slice(firstColon + 1);
				if (/^\d+$/.test(maybePort)) {
					patternHost = maybeHost;
					entryPort = maybePort;
				}
			}
		}

		if (entryPort !== undefined && entryPort !== targetPort) {
			continue;
		}

		patternHost = patternHost.replace(/\.+$/, "");
		if (!patternHost) continue;
		if (patternHost === "*") return true;

		if (patternHost.includes("*")) {
			const escaped = patternHost.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
			if (new RegExp(`^${escaped}$`, "i").test(targetHost)) {
				return true;
			}
			continue;
		}

		if (patternHost.startsWith(".")) {
			if (targetHost.endsWith(patternHost)) return true;
			continue;
		}

		if (targetHost === patternHost) {
			return true;
		}
	}

	return false;
}

export function resolveWindowsSystemProxy(targetUrl: URL, settings: WindowsProxySettings): URL | undefined {
	if (!settings.enabled || !settings.proxyServer?.trim()) return undefined;
	if (shouldBypassWindowsProxy(targetUrl, settings.proxyOverride)) return undefined;

	const raw = settings.proxyServer.trim();
	const segments = raw.split(";").map((s) => s.trim()).filter(Boolean);
	const protoMap = new Map<string, string>();
	let hasMappedEntries = false;

	for (const seg of segments) {
		const eqIdx = seg.indexOf("=");
		if (eqIdx > 0) {
			const proto = seg.slice(0, eqIdx).trim().toLowerCase();
			const val = seg.slice(eqIdx + 1).trim();
			if (/^[a-z0-9]+$/.test(proto) && val) {
				hasMappedEntries = true;
				protoMap.set(proto, val);
			}
		}
	}

	if (!hasMappedEntries) {
		return parseProxyCandidate(raw);
	}

	const preferredKeys =
		targetUrl.protocol === "https:"
			? ["https", "http", "socks5h", "socks5", "socks"]
			: targetUrl.protocol === "http:"
				? ["http", "socks5h", "socks5", "socks"]
				: [];

	for (const key of preferredKeys) {
		const val = protoMap.get(key);
		if (!val) continue;
		const normalizedVal =
			key.startsWith("socks") && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(val)
				? `${key === "socks5h" ? "socks5h" : "socks5"}://${val}`
				: val;
		const parsed = parseProxyCandidate(normalizedVal);
		if (parsed) return parsed;
	}

	return undefined;
}

function readWindowsSystemProxy(): WindowsProxySettings {
	if (process.platform !== "win32") return { enabled: false };
	const now = Date.now();
	if (cachedWindowsProxy && cachedWindowsProxy.expiresAt > now) {
		return cachedWindowsProxy.settings;
	}
	let settings: WindowsProxySettings = { enabled: false };
	try {
		const stdout = execFileSync(
			"reg",
			["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
			{
				encoding: "utf8",
				timeout: 2000,
				windowsHide: true,
			},
		);
		settings = parseWindowsInternetSettings(stdout);
	} catch {
		settings = { enabled: false };
	}
	cachedWindowsProxy = {
		expiresAt: now + WINDOWS_PROXY_CACHE_TTL_MS,
		settings,
	};
	return settings;
}

export function resolveProxyForUrl(
	targetUrl: URL,
	env?: NodeJS.ProcessEnv,
	opts?: { windowsSettings?: WindowsProxySettings; disableSystemProxy?: boolean },
): URL | undefined {
	const hasExplicitEnv = env !== undefined;
	const effectiveEnv = env ?? process.env;
	const noProxy = effectiveEnv.no_proxy ?? effectiveEnv.NO_PROXY;
	if (shouldBypassProxy(targetUrl, noProxy)) {
		return undefined;
	}

	let candidates: Array<string | undefined>;
	if (targetUrl.protocol === "https:") {
		candidates = [
			effectiveEnv.CN_TRANSLATOR_UPDATE_PROXY,
			effectiveEnv.https_proxy,
			effectiveEnv.HTTPS_PROXY,
			effectiveEnv.http_proxy,
			effectiveEnv.HTTP_PROXY,
			effectiveEnv.all_proxy,
			effectiveEnv.ALL_PROXY,
		];
	} else if (targetUrl.protocol === "http:") {
		candidates = [
			effectiveEnv.CN_TRANSLATOR_UPDATE_PROXY,
			effectiveEnv.http_proxy,
			effectiveEnv.HTTP_PROXY,
			effectiveEnv.all_proxy,
			effectiveEnv.ALL_PROXY,
		];
	} else {
		return undefined;
	}

	for (const candidate of candidates) {
		if (!candidate) continue;
		const parsed = parseProxyCandidate(candidate);
		if (parsed) return parsed;
	}

	if (!opts?.disableSystemProxy) {
		const winSettings =
			opts?.windowsSettings ?? (!hasExplicitEnv && process.platform === "win32" ? readWindowsSystemProxy() : undefined);
		if (winSettings) {
			return resolveWindowsSystemProxy(targetUrl, winSettings);
		}
	}

	return undefined;
}

function buildProxyAuthorization(proxyUrl: URL): string | undefined {
	if (!proxyUrl.username && !proxyUrl.password) return undefined;
	const user = decodeURIComponent(proxyUrl.username);
	const pass = decodeURIComponent(proxyUrl.password);
	return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

function encodeIpv6Bytes(rawHost: string): Buffer {
	const zoneIdx = rawHost.indexOf("%");
	let ip = zoneIdx === -1 ? rawHost : rawHost.slice(0, zoneIdx);

	// Convert trailing IPv4-mapped segment (e.g. ::ffff:127.0.0.1) to two 16-bit hex groups.
	const lastColon = ip.lastIndexOf(":");
	if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
		const v4Parts = ip.slice(lastColon + 1).split(".").map((n) => Number.parseInt(n, 10));
		if (v4Parts.length !== 4 || v4Parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
			throw new Error(`Invalid IPv6 address: ${rawHost}`);
		}
		const hi = ((v4Parts[0] << 8) | v4Parts[1]).toString(16);
		const lo = ((v4Parts[2] << 8) | v4Parts[3]).toString(16);
		ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
	}

	const parts = ip.split("::");
	if (parts.length > 2) {
		throw new Error(`Invalid IPv6 address: ${rawHost}`);
	}

	const head = parts[0] ? parts[0].split(":").filter(Boolean) : [];
	const tail = parts.length === 2 && parts[1] ? parts[1].split(":").filter(Boolean) : [];
	const missing = 8 - (head.length + tail.length);
	if ((parts.length === 1 && missing !== 0) || (parts.length === 2 && missing < 0)) {
		throw new Error(`Invalid IPv6 address: ${rawHost}`);
	}

	const groups = [
		...head,
		...Array.from({ length: Math.max(0, missing) }, () => "0"),
		...tail,
	];
	const out = Buffer.alloc(16);
	for (let i = 0; i < 8; i++) {
		const val = Number.parseInt(groups[i]!, 16);
		if (!Number.isInteger(val) || val < 0 || val > 0xffff) {
			throw new Error(`Invalid IPv6 address: ${rawHost}`);
		}
		out.writeUInt16BE(val, i * 2);
	}
	return out;
}

function encodeSocks5Target(targetHost: string, targetPort: number): Buffer {
	const ipKind = net.isIP(targetHost);
	const portBuf = Buffer.alloc(2);
	portBuf.writeUInt16BE(targetPort, 0);

	if (ipKind === 4) {
		const octets = targetHost.split(".").map((n) => Number.parseInt(n, 10));
		return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x01]), Buffer.from(octets), portBuf]);
	}
	if (ipKind === 6) {
		return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x04]), encodeIpv6Bytes(targetHost), portBuf]);
	}
	const hostBuf = Buffer.from(targetHost, "utf8");
	if (hostBuf.length === 0 || hostBuf.length > 255) {
		throw new Error(`Target host length out of range for SOCKS5: ${targetHost}`);
	}
	return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]);
}

function describeSocks5ReplyCode(rep: number): string {
	switch (rep) {
		case 0x01:
			return "general SOCKS server failure";
		case 0x02:
			return "connection not allowed by ruleset";
		case 0x03:
			return "network unreachable";
		case 0x04:
			return "host unreachable";
		case 0x05:
			return "connection refused";
		case 0x06:
			return "TTL expired";
		case 0x07:
			return "command not supported";
		case 0x08:
			return "address type not supported";
		default:
			return `reply code 0x${rep.toString(16)}`;
	}
}

async function performSocks5Connect(
	sock: net.Socket,
	proxyUrl: URL,
	targetHost: string,
	targetPort: number,
	resetIdle: () => void,
	isSettled: () => boolean,
): Promise<void> {
	let buf: Buffer = Buffer.alloc(0);
	let waiting: { needed: number; resolve: (chunk: Buffer) => void; reject: (err: Error) => void } | undefined;
	let ended = false;
	let socketError: Error | undefined;

	const cleanupListeners = () => {
		sock.removeListener("data", onData);
		sock.removeListener("end", onEnd);
		sock.removeListener("close", onClose);
		sock.removeListener("error", onError);
	};

	const failWaiter = (err: Error) => {
		if (!waiting) return;
		const w = waiting;
		waiting = undefined;
		w.reject(err);
	};

	const onData = (chunk: Buffer) => {
		if (isSettled()) return;
		resetIdle();
		buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
		if (waiting && buf.length >= waiting.needed) {
			const w = waiting;
			waiting = undefined;
			const out = buf.subarray(0, w.needed);
			buf = buf.subarray(w.needed);
			w.resolve(out);
		}
	};

	const onEnd = () => {
		ended = true;
		failWaiter(new Error("SOCKS5 proxy closed connection during handshake."));
	};

	const onClose = () => {
		ended = true;
		failWaiter(socketError ?? new Error("SOCKS5 proxy socket closed during handshake."));
	};

	const onError = (err: Error) => {
		socketError = err;
		failWaiter(err);
	};

	sock.on("data", onData);
	sock.on("end", onEnd);
	sock.on("close", onClose);
	sock.on("error", onError);

	const readExact = (n: number): Promise<Buffer> => {
		if (isSettled()) return Promise.reject(new Error("Request aborted"));
		if (buf.length >= n) {
			const out = buf.subarray(0, n);
			buf = buf.subarray(n);
			return Promise.resolve(out);
		}
		if (socketError) return Promise.reject(socketError);
		if (ended || sock.destroyed) {
			return Promise.reject(new Error("SOCKS5 proxy closed connection during handshake."));
		}
		return new Promise<Buffer>((resolve, reject) => {
			waiting = { needed: n, resolve, reject };
		});
	};

	try {
		const hasAuth = Boolean(proxyUrl.username || proxyUrl.password);
		const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
		sock.write(greeting);

		const methodReply = await readExact(2);
		if (methodReply[0] !== 0x05) {
			throw new Error(`Invalid SOCKS5 greeting version: ${methodReply[0]}`);
		}
		const chosenMethod = methodReply[1];
		if (chosenMethod === 0xff) {
			throw new Error("SOCKS5 proxy rejected authentication methods.");
		}
		if (chosenMethod === 0x02) {
			if (!hasAuth) {
				throw new Error("SOCKS5 proxy requires username/password authentication.");
			}
			const user = Buffer.from(decodeURIComponent(proxyUrl.username), "utf8");
			const pass = Buffer.from(decodeURIComponent(proxyUrl.password), "utf8");
			if (user.length > 255 || pass.length > 255) {
				throw new Error("SOCKS5 username or password exceeds 255 bytes.");
			}
			const authPacket = Buffer.concat([
				Buffer.from([0x01, user.length]),
				user,
				Buffer.from([pass.length]),
				pass,
			]);
			sock.write(authPacket);
			const authReply = await readExact(2);
			if (authReply[0] !== 0x01 || authReply[1] !== 0x00) {
				throw new Error(`SOCKS5 authentication failed (status=${authReply[1]}).`);
			}
		} else if (chosenMethod !== 0x00) {
			throw new Error(`Unsupported SOCKS5 authentication method: ${chosenMethod}`);
		}

		sock.write(encodeSocks5Target(targetHost, targetPort));
		const head = await readExact(4);
		if (head[0] !== 0x05) {
			throw new Error(`Invalid SOCKS5 CONNECT reply version: ${head[0]}`);
		}
		const atyp = head[3];
		if (atyp === 0x01) {
			await readExact(4 + 2);
		} else if (atyp === 0x04) {
			await readExact(16 + 2);
		} else if (atyp === 0x03) {
			const lenBuf = await readExact(1);
			await readExact(lenBuf[0]! + 2);
		} else {
			throw new Error(`Invalid SOCKS5 reply ATYP: ${atyp}`);
		}

		if (head[1] !== 0x00) {
			throw new Error(`SOCKS5 CONNECT failed: ${describeSocks5ReplyCode(head[1])}`);
		}

		sock.pause();
		cleanupListeners();
		if (buf.length > 0) {
			sock.unshift(buf);
		}
	} catch (err) {
		cleanupListeners();
		throw err;
	}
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

	const proxyUrl = resolveProxyForUrl(targetUrl, opts.env);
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

			const isSuccessPayload = status >= 200 && status < 300;
			if (isSuccessPayload) {
				opts.onResponseStart?.({ status, statusText, headers });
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
				if (isSuccessPayload) {
					opts.onData?.(buf);
				}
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

			if (proxyUrl.protocol === "socks5:" || proxyUrl.protocol === "socks5h:") {
				const proxyPort = Number(proxyUrl.port) || 1080;
				const targetHost = stripIpBrackets(targetUrl.hostname);
				const targetPort = Number(targetUrl.port) || (targetUrl.protocol === "https:" ? 443 : 80);
				const sock = net.connect({ host: proxyHost, port: proxyPort });
				activeTunnelSocket = sock;
				activeSocket = sock;

				sock.once("connect", () => {
					resetIdle();
					void performSocks5Connect(sock, proxyUrl, targetHost, targetPort, resetIdle, () => settled)
						.then(() => {
							if (settled) {
								sock.destroy();
								return;
							}
							resetIdle();
							const tunneledHeaders: Record<string, string> = {
								...reqHeaders,
								Host: targetUrl.host,
							};
							if (targetUrl.protocol === "https:") {
								const tunneledReq = https.request(targetUrl, {
									method: "GET",
									defaultPort: 443,
									port: targetPort,
									headers: tunneledHeaders,
									createConnection: () => {
										const tlsSock = tls.connect({
											socket: sock,
											servername: net.isIP(targetHost) !== 0 ? undefined : targetHost,
											rejectUnauthorized: true,
											...(opts.tlsCa ? { ca: opts.tlsCa } : {}),
											checkServerIdentity: (_host, cert) => tls.checkServerIdentity(targetHost, cert),
										});
										if (sock.isPaused()) sock.resume();
										return tlsSock;
									},
								});
								attachRequestListeners(tunneledReq, true);
								tunneledReq.end();
							} else {
								const tunneledReq = http.request(targetUrl, {
									method: "GET",
									defaultPort: 80,
									port: targetPort,
									headers: tunneledHeaders,
									createConnection: () => sock,
								});
								attachRequestListeners(tunneledReq, false);
								tunneledReq.once("socket", (assignedSock) => {
									if (assignedSock.isPaused()) assignedSock.resume();
								});
								tunneledReq.end();
							}
						})
						.catch((err) => {
							fail(err instanceof Error ? err : new Error(String(err)));
						});
				});

				sock.on("error", (err) => {
					if (!activeReq && !settled) {
						fail(err instanceof Error ? err : new Error(String(err)));
					}
				});
				return;
			}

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
