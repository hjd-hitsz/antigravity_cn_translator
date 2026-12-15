import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  extractAppDataDirFromBrainPath,
  readLsRuntime,
  writeAtomicJson,
} from "../src/bridge.js";
import {
  conversationApi,
  discoverConversationServiceConfig,
  normalizeConversationServiceConfig,
  resetConversationServiceDiscoveryCache,
} from "../src/conversation-api.js";
import {
  buildEndpointCandidatesForRecord,
  parseDaemonDiscoveryJson,
  scanDaemonDiscoveryRecords,
} from "../src/ls-discovery.js";

const TRACKED_ENV_KEYS = [
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_CSRF_TOKEN",
  "ANTIGRAVITY_APP_DATA_DIR",
  "CN_TRANSLATOR_DATA_DIR",
  "CN_TRANSLATOR_BRIDGE_DIR",
  "PLUGIN_DATA",
  "CN_TRANSLATOR_DAEMON_DIRS",
  "HOME",
] as const;

type TrackedEnvKey = (typeof TRACKED_ENV_KEYS)[number];

function createEphemeralTlsCert(dir: string): { key: string; cert: string } {
  const keyPath = path.join(dir, "localhost.key.pem");
  const certPath = path.join(dir, "localhost.cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1",
    ],
    { stdio: "pipe" },
  );
  return {
    key: fs.readFileSync(keyPath, "utf8"),
    cert: fs.readFileSync(certPath, "utf8"),
  };
}

async function getClosedPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Unexpected net server address")));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

describe("ConversationService discovery & loopback transport", () => {
  let tempDir: string;
  let savedEnv: Partial<Record<TrackedEnvKey, string | undefined>>;
  const openServers: Array<http.Server | https.Server> = [];

  async function startMockServer(
    opts: {
      tls?: { key: string; cert: string };
      expectedToken?: string;
      onCall?: (
        method: string,
        body: Record<string, unknown>,
        headers: http.IncomingHttpHeaders,
      ) => { status?: number; json?: unknown };
    } = {},
  ): Promise<{ port: number; requests: Array<{ method: string; body: Record<string, unknown>; token?: string }> }> {
    const requests: Array<{ method: string; body: Record<string, unknown>; token?: string }> = [];

    const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
        const method = (req.url ?? "").replace(/^\/product\.v1\.ConversationService\//, "");
        const headerToken = req.headers["x-antigravity-csrf-token"];
        const token = Array.isArray(headerToken) ? headerToken[0] : headerToken;
        requests.push({ method, body: parsedBody, token });

        if (opts.expectedToken && token !== opts.expectedToken) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid csrf token" }));
          return;
        }

        if (opts.onCall) {
          const outcome = opts.onCall(method, parsedBody, req.headers);
          res.writeHead(outcome.status ?? 200, { "content-type": "application/json" });
          res.end(JSON.stringify(outcome.json ?? {}));
          return;
        }

        if (method === "ListConversations") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              conversations: [
                {
                  id: "conv-1",
                  annotations: { title: "Initial Conversation" },
                },
              ],
            }),
          );
          return;
        }

        if (method === "UpdateConversation") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              conversation: {
                id: parsedBody.conversationId,
                annotations: parsedBody.annotations,
              },
            }),
          );
          return;
        }

        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      });
    };

    const server = opts.tls ? https.createServer(opts.tls, handler) : http.createServer(handler);
    openServers.push(server);

    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Unexpected server address"));
          return;
        }
        resolve(addr.port);
      });
    });

    return { port, requests };
  }

  beforeEach(() => {
    savedEnv = {};
    for (const key of TRACKED_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cn-translator-ls-test-"));
    const dataDir = path.join(tempDir, "plugin-data");
    const fakeHome = path.join(tempDir, "home");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;
    process.env.CN_TRANSLATOR_DATA_DIR = dataDir;
    process.env.CN_TRANSLATOR_DAEMON_DIRS = "none";
    resetConversationServiceDiscoveryCache();
  });

  afterEach(async () => {
    resetConversationServiceDiscoveryCache();
    await Promise.all(
      openServers.splice(0).map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.closeAllConnections?.();
            srv.close(() => resolve());
          }),
      ),
    );
    for (const key of TRACKED_ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("normalizes loopback HTTP, HTTPS, and IPv6 endpoints while rejecting unsafe inputs", () => {
    expect(normalizeConversationServiceConfig("http://127.0.0.1:42100/", "tok-1")).toMatchObject({
      baseUrl: "http://127.0.0.1:42100",
      protocol: "http",
      hostname: "127.0.0.1",
      port: 42100,
      explicitProtocol: true,
      csrfToken: "tok-1",
    });

    expect(normalizeConversationServiceConfig("https://localhost:42101/", "tok-2")).toMatchObject({
      baseUrl: "https://localhost:42101",
      protocol: "https",
      hostname: "localhost",
      port: 42101,
      explicitProtocol: true,
    });

    expect(normalizeConversationServiceConfig("127.0.0.1:42102", "tok-3")).toMatchObject({
      baseUrl: "http://127.0.0.1:42102",
      protocol: "http",
      hostname: "127.0.0.1",
      port: 42102,
      explicitProtocol: false,
    });

    expect(normalizeConversationServiceConfig("localhost:42103/", "tok-4")).toMatchObject({
      baseUrl: "http://localhost:42103",
      protocol: "http",
      hostname: "localhost",
      port: 42103,
      explicitProtocol: false,
    });

    expect(normalizeConversationServiceConfig("[::1]:42104", "tok-5")).toMatchObject({
      baseUrl: "http://[::1]:42104",
      protocol: "http",
      hostname: "::1",
      port: 42104,
      explicitProtocol: false,
    });

    expect(normalizeConversationServiceConfig("::1:42105", "tok-6")).toMatchObject({
      baseUrl: "http://[::1]:42105",
      protocol: "http",
      hostname: "::1",
      port: 42105,
      explicitProtocol: false,
    });

    expect(normalizeConversationServiceConfig("https://[::1]:42106/", "tok-7")).toMatchObject({
      baseUrl: "https://[::1]:42106",
      protocol: "https",
      hostname: "::1",
      port: 42106,
      explicitProtocol: true,
    });

    const rejected: Array<[string | undefined, string | undefined]> = [
      ["192.168.1.10:42100", "tok"],
      ["https://example.com:443", "tok"],
      ["ftp://127.0.0.1:21", "tok"],
      ["127.0.0.1", "tok"],
      ["127.0.0.1:0", "tok"],
      ["127.0.0.1:65536", "tok"],
      ["http://user:pass@127.0.0.1:42100", "tok"],
      ["http://127.0.0.1:42100/path", "tok"],
      ["http://127.0.0.1:42100?a=1", "tok"],
      ["http://127.0.0.1:42100", ""],
      ["http://127.0.0.1:42100", "tok\nline"],
      [undefined, "tok"],
    ];
    for (const [addr, token] of rejected) {
      expect(normalizeConversationServiceConfig(addr, token)).toBeUndefined();
    }
  });

  it("extracts appDataDir from POSIX, Windows, and UNC brain paths", () => {
    expect(
      extractAppDataDirFromBrainPath(
        "/home/alice/.gemini/antigravity/brain/conv-123/.system_generated/logs/transcript.jsonl",
      ),
    ).toBe("/home/alice/.gemini/antigravity");

    expect(
      extractAppDataDirFromBrainPath("C:\\Users\\alice\\.gemini\\jetski\\brain\\conv-456\\transcript.jsonl"),
    ).toBe("C:\\Users\\alice\\.gemini\\jetski");

    expect(
      extractAppDataDirFromBrainPath("\\\\wsl.localhost\\Ubuntu\\home\\alice\\.gemini\\antigravity\\brain\\conv-789"),
    ).toBe("\\\\wsl.localhost\\Ubuntu\\home\\alice\\.gemini\\antigravity");

    expect(extractAppDataDirFromBrainPath(undefined)).toBeUndefined();
    expect(extractAppDataDirFromBrainPath("")).toBeUndefined();
    expect(extractAppDataDirFromBrainPath("/tmp/logs/transcript.jsonl")).toBeUndefined();
    expect(extractAppDataDirFromBrainPath("/brain/conv-1")).toBeUndefined();
    expect(extractAppDataDirFromBrainPath("/home/alice/.gemini/antigravity/brain")).toBeUndefined();
  });

  it("parses hub_*.json and ls_*.json daemon discovery payloads including snake_case fields", () => {
    const hub = parseDaemonDiscoveryJson(
      JSON.stringify({
        pid: 12345,
        httpPort: 41000,
        httpsPort: 41001,
        csrfToken: "hub-token-abc",
        lsVersion: "1.2.3",
      }),
      "/tmp/daemon/hub_41000.json",
      "/tmp/app",
      5000,
    );
    expect(hub).toMatchObject({
      filePath: "/tmp/daemon/hub_41000.json",
      appDataDir: "/tmp/app",
      pid: 12345,
      httpPort: 41000,
      httpsPort: 41001,
      csrfToken: "hub-token-abc",
      lsVersion: "1.2.3",
      mtimeMs: 5000,
    });
    expect(buildEndpointCandidatesForRecord(hub!).map((c) => c.baseUrl)).toEqual([
      "http://127.0.0.1:41000",
      "http://[::1]:41000",
      "https://127.0.0.1:41001",
      "https://[::1]:41001",
    ]);

    const snakeLs = parseDaemonDiscoveryJson(
      JSON.stringify({
        pid: 54321,
        http_port: 42000,
        https_port: 42001,
        port: 42002,
        csrf_token: "ls-token-xyz",
        lsAddress: "localhost:42000",
      }),
      "/tmp/daemon/ls_hash.json",
      "/tmp/app",
    );
    expect(snakeLs).toMatchObject({
      pid: 54321,
      httpPort: 42000,
      httpsPort: 42001,
      fallbackPort: 42002,
      address: "localhost:42000",
      csrfToken: "ls-token-xyz",
    });

    expect(parseDaemonDiscoveryJson("not json")).toBeUndefined();
    expect(parseDaemonDiscoveryJson(JSON.stringify({ httpPort: 41000 }))).toBeUndefined();
    expect(parseDaemonDiscoveryJson(JSON.stringify({ httpPort: 41000, csrfToken: "bad token" }))).toBeUndefined();
    expect(parseDaemonDiscoveryJson(JSON.stringify({ csrfToken: "tok-no-ports" }))).toBeUndefined();
  });

  it("auto-discovers daemon files via bridge/latest.json transcriptPath and persists ls-runtime.json (0600)", async () => {
    delete process.env.CN_TRANSLATOR_DAEMON_DIRS;

    const appDataDir = path.join(tempDir, "remote-gemini", "antigravity");
    const daemonDir = path.join(appDataDir, "daemon");
    fs.mkdirSync(daemonDir, { recursive: true });

    const { port, requests } = await startMockServer({ expectedToken: "daemon-secret-123" });

    writeAtomicJson(path.join(tempDir, "plugin-data", "bridge", "latest.json"), {
      conversationId: "conv-1",
      transcriptPath: path.join(appDataDir, "brain", "conv-1", ".system_generated", "logs", "transcript.jsonl"),
      updatedAt: new Date().toISOString(),
    });

    fs.writeFileSync(
      path.join(daemonDir, `hub_${port}.json`),
      JSON.stringify({
        pid: process.pid,
        httpPort: port,
        csrfToken: "daemon-secret-123",
      }),
      "utf8",
    );

    const listRes = await conversationApi.listConversations({ pageSize: 20 });
    expect(listRes.conversations).toHaveLength(1);
    expect(listRes.conversations?.[0]?.id).toBe("conv-1");

    const updated = await conversationApi.updateConversation("conv-1", { title: "你好世界" });
    expect(updated.annotations?.title).toBe("你好世界");

    expect(requests.map((r) => ({ method: r.method, pageSize: r.body.pageSize }))).toEqual([
      { method: "ListConversations", pageSize: 1 },
      { method: "ListConversations", pageSize: 20 },
      { method: "UpdateConversation", pageSize: undefined },
    ]);
    expect(requests[0]?.token).toBe("daemon-secret-123");

    const runtimePath = path.join(tempDir, "plugin-data", "bridge", "ls-runtime.json");
    const runtime = readLsRuntime();
    expect(runtime).toMatchObject({
      lsAddress: `http://127.0.0.1:${port}`,
      csrfToken: "daemon-secret-123",
      appDataDir,
      source: "daemon-file",
      pid: process.pid,
    });
    if (process.platform !== "win32") {
      expect(fs.statSync(runtimePath).mode & 0o777).toBe(0o600);
    }
  });

  it("supports live loopback HTTPS auto-discovery with self-signed cert and scheme-less env HTTPS fallback", async () => {
    const tls = createEphemeralTlsCert(tempDir);
    const { port, requests } = await startMockServer({
      tls,
      expectedToken: "https-secret-456",
    });

    const daemonDir = path.join(tempDir, "https-app", "daemon");
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.writeFileSync(
      path.join(daemonDir, "ls_deadbeef.json"),
      JSON.stringify({
        pid: process.pid,
        httpsPort: port,
        csrfToken: "https-secret-456",
      }),
      "utf8",
    );

    process.env.CN_TRANSLATOR_DAEMON_DIRS = daemonDir;
    const discoveredRes = await conversationApi.listConversations();
    expect(discoveredRes.conversations?.[0]?.id).toBe("conv-1");
    expect(readLsRuntime()?.lsAddress).toBe(`https://127.0.0.1:${port}`);

    // Now test scheme-less ANTIGRAVITY_LS_ADDRESS falling back from HTTP to HTTPS
    resetConversationServiceDiscoveryCache();
    process.env.CN_TRANSLATOR_DAEMON_DIRS = "none";
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = "https-secret-456";

    const fallbackRes = await conversationApi.listConversations();
    expect(fallbackRes.conversations?.[0]?.id).toBe("conv-1");
    expect(requests.length).toBeGreaterThanOrEqual(2);
  });

  it("recovers from closed-port and HTTP 401 stale ls-runtime.json and skips dead-PID daemon files", async () => {
    const closedPort = await getClosedPort();
    const daemonDir = path.join(tempDir, "recovery-app", "daemon");
    fs.mkdirSync(daemonDir, { recursive: true });
    process.env.CN_TRANSLATOR_DAEMON_DIRS = daemonDir;

    // Dead PID discovery file should be ignored
    fs.writeFileSync(
      path.join(daemonDir, "hub_dead.json"),
      JSON.stringify({
        pid: 99999999,
        httpPort: closedPort,
        csrfToken: "dead-token",
      }),
      "utf8",
    );

    const liveServer = await startMockServer({ expectedToken: "live-token-v2" });
    fs.writeFileSync(
      path.join(daemonDir, "ls_live.json"),
      JSON.stringify({
        pid: process.pid,
        httpPort: liveServer.port,
        csrfToken: "live-token-v2",
      }),
      "utf8",
    );

    // Case 1: Stale closed port in ls-runtime.json
    const runtimePath = path.join(tempDir, "plugin-data", "bridge", "ls-runtime.json");
    writeAtomicJson(
      runtimePath,
      {
        lsAddress: `http://127.0.0.1:${closedPort}`,
        csrfToken: "stale-closed-token",
        updatedAt: new Date().toISOString(),
      },
      0o600,
    );

    const res1 = await conversationApi.listConversations();
    expect(res1.conversations?.[0]?.id).toBe("conv-1");
    expect(readLsRuntime()?.lsAddress).toBe(`http://127.0.0.1:${liveServer.port}`);
    expect(readLsRuntime()?.csrfToken).toBe("live-token-v2");

    // Case 2: Stale server rejecting old token with HTTP 401
    const oldServer = await startMockServer({ expectedToken: "rotated-token-v3" });
    const oldDaemonFile = path.join(daemonDir, "ls_live.json");
    fs.writeFileSync(
      oldDaemonFile,
      JSON.stringify({
        pid: process.pid,
        httpPort: oldServer.port,
        csrfToken: "rotated-token-v3",
      }),
      "utf8",
    );

    resetConversationServiceDiscoveryCache();
    writeAtomicJson(
      runtimePath,
      {
        lsAddress: `http://127.0.0.1:${liveServer.port}`,
        csrfToken: "wrong-or-expired-token",
        updatedAt: new Date().toISOString(),
      },
      0o600,
    );

    const res2 = await conversationApi.listConversations();
    expect(res2.conversations?.[0]?.id).toBe("conv-1");
    expect(readLsRuntime()?.lsAddress).toBe(`http://127.0.0.1:${oldServer.port}`);
    expect(readLsRuntime()?.csrfToken).toBe("rotated-token-v3");
  });

  it("prioritizes ancestor PID daemon records over newer unrelated PID records", () => {
    const daemonDir = path.join(tempDir, "ancestor-app", "daemon");
    fs.mkdirSync(daemonDir, { recursive: true });

    const parentFile = path.join(daemonDir, "hub_parent.json");
    const otherFile = path.join(daemonDir, "ls_other.json");

    fs.writeFileSync(
      parentFile,
      JSON.stringify({ pid: 4242, httpPort: 43001, csrfToken: "parent-tok" }),
      "utf8",
    );
    fs.writeFileSync(
      otherFile,
      JSON.stringify({ pid: 9999, httpPort: 43002, csrfToken: "other-tok" }),
      "utf8",
    );

    const nowSec = Date.now() / 1000;
    fs.utimesSync(parentFile, nowSec - 60, nowSec - 60);
    fs.utimesSync(otherFile, nowSec + 60, nowSec + 60);

    const scan = scanDaemonDiscoveryRecords({
      dirs: [{ daemonDir, appDataDir: path.dirname(daemonDir), priority: 0 }],
      isPidAlive: () => true,
      ancestorPids: new Set([4242]),
    });

    expect(scan.records.map((r) => r.pid)).toEqual([4242, 9999]);
  });

  it("produces clear secret-free diagnostics when discovery fails", async () => {
    const closedPort = await getClosedPort();
    const daemonDir = path.join(tempDir, "fail-app", "daemon");
    fs.mkdirSync(daemonDir, { recursive: true });
    process.env.CN_TRANSLATOR_DAEMON_DIRS = daemonDir;

    const secretToken = "super-secret-csrf-xyz-999";
    fs.writeFileSync(
      path.join(daemonDir, "hub_unreachable.json"),
      JSON.stringify({
        pid: process.pid,
        httpPort: closedPort,
        csrfToken: secretToken,
      }),
      "utf8",
    );

    expect(await discoverConversationServiceConfig()).toBeUndefined();

    let caughtMessage = "";
    try {
      await conversationApi.listConversations();
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error);
    }

    expect(caughtMessage).toContain("尚未获取到可用的 Antigravity ConversationService 凭据");
    expect(caughtMessage).toContain("已扫描 1 个守护进程目录");
    expect(caughtMessage).toContain("发现 1 个发现文件");
    expect(caughtMessage).toContain("--sync-runtime");
    expect(caughtMessage).not.toContain(secretToken);
  });
});
