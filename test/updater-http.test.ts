import http from "node:http";
import net from "node:net";
import { describe, expect, it } from "vitest";
import {
  httpGet,
  parseWindowsInternetSettings,
  resolveProxyForUrl,
  resolveWindowsSystemProxy,
  shouldBypassWindowsProxy,
} from "../src/updater-http.js";

async function startMockHttpServer(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  return {
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => {
      server.closeAllConnections?.();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface MockSocks5Options {
  username?: string;
  password?: string;
  fragmentReply?: boolean;
}

async function startMockSocks5Server(opts: MockSocks5Options = {}) {
  const requireAuth = Boolean(opts.username !== undefined && opts.password !== undefined);
  const sockets = new Set<net.Socket>();
  const connectedTargets: string[] = [];

  const server = net.createServer((client) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));

    let buf: Buffer = Buffer.alloc(0);
    let state: "greeting" | "auth" | "request" | "tunnel" = "greeting";
    let upstream: net.Socket | undefined;

    const processBuf = () => {
      if (state === "tunnel") return;

      if (state === "greeting") {
        if (buf.length < 2) return;
        const nMethods = buf[1]!;
        if (buf.length < 2 + nMethods) return;
        const methods = buf.subarray(2, 2 + nMethods);
        buf = buf.subarray(2 + nMethods);

        if (requireAuth) {
          if (!methods.includes(0x02)) {
            client.end(Buffer.from([0x05, 0xff]));
            return;
          }
          client.write(Buffer.from([0x05, 0x02]));
          state = "auth";
        } else {
          if (!methods.includes(0x00)) {
            client.end(Buffer.from([0x05, 0xff]));
            return;
          }
          client.write(Buffer.from([0x05, 0x00]));
          state = "request";
        }
        processBuf();
        return;
      }

      if (state === "auth") {
        if (buf.length < 2) return;
        const uLen = buf[1]!;
        if (buf.length < 2 + uLen + 1) return;
        const pLen = buf[2 + uLen]!;
        if (buf.length < 3 + uLen + pLen) return;

        const user = buf.subarray(2, 2 + uLen).toString("utf8");
        const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString("utf8");
        buf = buf.subarray(3 + uLen + pLen);

        if (user === opts.username && pass === opts.password) {
          client.write(Buffer.from([0x01, 0x00]));
          state = "request";
          processBuf();
        } else {
          client.end(Buffer.from([0x01, 0x01]));
        }
        return;
      }

      if (state === "request") {
        if (buf.length < 4) return;
        const atyp = buf[3]!;
        let addrLen = 0;
        let host = "";
        let offset = 4;

        if (atyp === 0x01) {
          addrLen = 4;
          if (buf.length < offset + addrLen + 2) return;
          host = Array.from(buf.subarray(offset, offset + 4)).join(".");
          offset += 4;
        } else if (atyp === 0x03) {
          if (buf.length < offset + 1) return;
          const dLen = buf[offset]!;
          if (buf.length < offset + 1 + dLen + 2) return;
          host = buf.subarray(offset + 1, offset + 1 + dLen).toString("utf8");
          offset += 1 + dLen;
        } else if (atyp === 0x04) {
          addrLen = 16;
          if (buf.length < offset + addrLen + 2) return;
          const groups: string[] = [];
          for (let i = 0; i < 16; i += 2) {
            groups.push(buf.readUInt16BE(offset + i).toString(16));
          }
          host = groups.join(":");
          offset += 16;
        } else {
          client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }

        const port = buf.readUInt16BE(offset);
        const remaining = buf.subarray(offset + 2);
        buf = Buffer.alloc(0);
        connectedTargets.push(`${host}:${port}`);

        upstream = net.connect({ host, port }, () => {
          state = "tunnel";
          const reply = Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]);
          if (opts.fragmentReply) {
            client.write(reply.subarray(0, 3));
            setTimeout(() => {
              if (!client.destroyed) {
                client.write(reply.subarray(3));
                if (remaining.length > 0) upstream?.write(remaining);
                client.pipe(upstream!);
                upstream!.pipe(client);
              }
            }, 15);
          } else {
            client.write(reply);
            if (remaining.length > 0) upstream?.write(remaining);
            client.pipe(upstream!);
            upstream!.pipe(client);
          }
        });

        upstream.on("error", () => {
          if (!client.destroyed) client.destroy();
        });
      }
    };

    client.on("data", (chunk) => {
      if (state === "tunnel") return;
      buf = Buffer.concat([buf, chunk]);
      processBuf();
    });
    client.on("error", () => upstream?.destroy());
    client.on("close", () => upstream?.destroy());
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  return {
    port: addr.port,
    connectedTargets,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("updater-http Windows proxy helpers", () => {
  it("parses reg query Internet Settings output", () => {
    const regEnabled = [
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
      "    MigrateProxy    REG_DWORD    0x1",
      "    ProxyEnable    REG_DWORD    0x1",
      "    ProxyServer    REG_SZ    127.0.0.1:7890",
      "    ProxyOverride    REG_SZ    localhost;127.*;*.corp.local;<local>",
    ].join("\r\n");

    expect(parseWindowsInternetSettings(regEnabled)).toEqual({
      enabled: true,
      proxyServer: "127.0.0.1:7890",
      proxyOverride: "localhost;127.*;*.corp.local;<local>",
    });

    const regDisabled = [
      "    ProxyEnable    REG_DWORD    0x0",
      "    ProxyServer    REG_SZ    127.0.0.1:7890",
    ].join("\n");
    expect(parseWindowsInternetSettings(regDisabled)).toEqual({
      enabled: false,
      proxyServer: "127.0.0.1:7890",
    });
  });

  it("evaluates Windows ProxyOverride rules (<local>, wildcards, and ports)", () => {
    const override = "localhost;127.*;*.corp.local;api.example.com:8443;<local>";
    expect(shouldBypassWindowsProxy(new URL("http://localhost:3000"), override)).toBe(true);
    expect(shouldBypassWindowsProxy(new URL("http://127.0.0.1:8080"), override)).toBe(true);
    expect(shouldBypassWindowsProxy(new URL("http://[::1]:8080"), override)).toBe(true);
    expect(shouldBypassWindowsProxy(new URL("http://intranet/status"), override)).toBe(true);
    expect(shouldBypassWindowsProxy(new URL("https://git.corp.local/repo"), override)).toBe(true);
    expect(shouldBypassWindowsProxy(new URL("https://api.example.com:8443/v1"), override)).toBe(true);
    expect(shouldBypassWindowsProxy(new URL("https://api.example.com:443/v1"), override)).toBe(false);
    expect(shouldBypassWindowsProxy(new URL("https://github.com/hjd-hitsz"), override)).toBe(false);
  });

  it("resolves single and per-protocol Windows ProxyServer entries", () => {
    const targetHttps = new URL("https://api.github.com/repos/a/b");
    const targetHttp = new URL("http://example.com/file");

    expect(
      resolveWindowsSystemProxy(targetHttps, {
        enabled: true,
        proxyServer: "127.0.0.1:7890",
      })?.toString(),
    ).toBe("http://127.0.0.1:7890/");

    const mapped = {
      enabled: true,
      proxyServer: "http=127.0.0.1:8001;https=127.0.0.1:8002;socks=127.0.0.1:1080",
      proxyOverride: "<local>;127.*",
    };
    expect(resolveWindowsSystemProxy(targetHttps, mapped)?.toString()).toBe("http://127.0.0.1:8002/");
    expect(resolveWindowsSystemProxy(targetHttp, mapped)?.toString()).toBe("http://127.0.0.1:8001/");
    expect(resolveWindowsSystemProxy(new URL("https://127.0.0.1:8443"), mapped)).toBeUndefined();

    const socksOnly = {
      enabled: true,
      proxyServer: "socks=127.0.0.1:1080",
    };
    expect(resolveWindowsSystemProxy(targetHttps, socksOnly)?.toString()).toBe("socks5://127.0.0.1:1080");
    expect(resolveWindowsSystemProxy(targetHttps, { enabled: false, proxyServer: "127.0.0.1:7890" })).toBeUndefined();
  });

  it("applies proxy env var precedence and falls back to Windows settings", () => {
    const target = new URL("https://api.github.com/repos/hjd-hitsz/antigravity_cn_translator");

    expect(
      resolveProxyForUrl(target, {
        CN_TRANSLATOR_UPDATE_PROXY: "socks5h://127.0.0.1:1080",
        HTTPS_PROXY: "http://127.0.0.1:7890",
        ALL_PROXY: "socks5://127.0.0.1:1081",
      })?.toString(),
    ).toBe("socks5h://127.0.0.1:1080");

    expect(
      resolveProxyForUrl(target, {
        HTTPS_PROXY: "http://127.0.0.1:7890",
        ALL_PROXY: "socks5://127.0.0.1:1081",
      })?.toString(),
    ).toBe("http://127.0.0.1:7890/");

    expect(
      resolveProxyForUrl(target, {
        ALL_PROXY: "socks5://127.0.0.1:1081",
      })?.toString(),
    ).toBe("socks5://127.0.0.1:1081");

    expect(
      resolveProxyForUrl(
        target,
        {
          CN_TRANSLATOR_UPDATE_PROXY: "http://127.0.0.1:7890",
          NO_PROXY: "api.github.com",
        },
        { windowsSettings: { enabled: true, proxyServer: "127.0.0.1:9999" } },
      ),
    ).toBeUndefined();

    expect(
      resolveProxyForUrl(
        target,
        {},
        { windowsSettings: { enabled: true, proxyServer: "127.0.0.1:8888" } },
      )?.toString(),
    ).toBe("http://127.0.0.1:8888/");
  });
});

describe("updater-http SOCKS5 transport", () => {
  it("tunnels HTTP GET through a no-auth SOCKS5 proxy (including fragmented reply)", async () => {
    const targetServer = await startMockHttpServer((req, res) => {
      if (req.url === "/hello") {
        res.setHeader("Content-Type", "text/plain");
        res.end("ok-via-socks5");
        return;
      }
      res.statusCode = 404;
      res.end("missing");
    });
    const socks = await startMockSocks5Server({ fragmentReply: true });

    try {
      const res = await httpGet(`${targetServer.baseUrl}/hello`, {
        timeoutMs: 5_000,
        idleTimeoutMs: 5_000,
        maxBytes: 1024 * 1024,
        env: { ALL_PROXY: `socks5://127.0.0.1:${socks.port}` },
      });
      expect(res.status).toBe(200);
      expect(res.body.toString("utf8")).toBe("ok-via-socks5");
      expect(socks.connectedTargets).toEqual([`127.0.0.1:${targetServer.port}`]);
    } finally {
      await socks.close();
      await targetServer.close();
    }
  });

  it("tunnels HTTP GET through a username/password authenticated SOCKS5 proxy", async () => {
    const targetServer = await startMockHttpServer((req, res) => {
      res.setHeader("Content-Type", "text/plain");
      res.end(`auth-ok:${req.url}`);
    });
    const socks = await startMockSocks5Server({ username: "alice", password: "s3cret!password" });

    try {
      const res = await httpGet(`${targetServer.baseUrl}/release`, {
        timeoutMs: 5_000,
        idleTimeoutMs: 5_000,
        maxBytes: 1024 * 1024,
        env: {
          CN_TRANSLATOR_UPDATE_PROXY: `socks5://alice:${encodeURIComponent("s3cret!password")}@127.0.0.1:${socks.port}`,
        },
      });
      expect(res.status).toBe(200);
      expect(res.body.toString("utf8")).toBe("auth-ok:/release");

      await expect(
        httpGet(`${targetServer.baseUrl}/release`, {
          timeoutMs: 5_000,
          idleTimeoutMs: 5_000,
          maxBytes: 1024 * 1024,
          env: {
            CN_TRANSLATOR_UPDATE_PROXY: `socks5://alice:wrong@127.0.0.1:${socks.port}`,
          },
        }),
      ).rejects.toThrow(/SOCKS5 authentication failed/i);
    } finally {
      await socks.close();
      await targetServer.close();
    }
  });
});
