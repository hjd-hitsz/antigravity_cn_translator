import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertAllowedDownloadUrl,
  checkForUpdate,
  cleanupStalePluginTempDirs,
  compareSemver,
  getTargetPlatform,
  inPlaceSyncPluginDir,
  installUpdate,
  listSha256SumEntries,
  parseSha256Sums,
  requiredPluginFiles,
  resetUpdaterStateForTest,
  selectReleaseAssets,
} from "../src/updater.js";

function createValidPluginFiles(dir: string, version: string, marker = "original"): void {
  const target = getTargetPlatform();
  const isWindows = target.startsWith("win32");
  const tokenizerRel = isWindows ? "bin/tokenizer-win32-x64.exe" : "bin/tokenizer-linux-x64";
  const runtimeRel = isWindows
    ? "weights/edge-en-zh/runtime/win32-x64/onnxruntime-genai.dll"
    : "weights/edge-en-zh/runtime/linux-x64/libonnxruntime-genai.so";

  fs.mkdirSync(path.join(dir, "dist", "ui"), { recursive: true });
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
  fs.mkdirSync(path.join(dir, "skills", "cn-translator"), { recursive: true });
  fs.mkdirSync(path.dirname(path.join(dir, tokenizerRel)), { recursive: true });
  fs.mkdirSync(path.join(dir, "weights", "edge-en-zh", "model"), { recursive: true });
  fs.mkdirSync(path.dirname(path.join(dir, runtimeRel)), { recursive: true });

  fs.writeFileSync(
    path.join(dir, "plugin.json"),
    JSON.stringify({
      name: "antigravity-cn-translator",
      displayName: "CN Translator",
      version,
      description: "Test plugin",
      logo: "assets/logo.svg",
      author: { name: "hjd-hitsz", url: "https://github.com/hjd-hitsz" },
      repository: "https://github.com/hjd-hitsz/antigravity_cn_translator",
      license: "Apache-2.0",
    }),
  );
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "antigravity-cn-translator", version }));
  fs.writeFileSync(path.join(dir, "mcp_config.json"), JSON.stringify({ mcpServers: {} }));
  fs.writeFileSync(path.join(dir, "hooks.json"), JSON.stringify({}));
  fs.writeFileSync(path.join(dir, "README.md"), `# ${marker}\n`);
  fs.writeFileSync(path.join(dir, "README.zh-CN.md"), `# ${marker}\n`);
  fs.writeFileSync(path.join(dir, "LICENSE"), "Apache-2.0\n");
  fs.writeFileSync(path.join(dir, "assets", "logo.svg"), "<svg></svg>");
  fs.writeFileSync(
    path.join(dir, "skills", "cn-translator", "SKILL.md"),
    "---\nname: cn-translator\ndescription: test\n---\n",
  );
  fs.writeFileSync(path.join(dir, "dist", "mcp-server.mjs"), `// ${marker}\n`);
  fs.writeFileSync(path.join(dir, "dist", "translation-worker.mjs"), `// ${marker}\n`);
  fs.writeFileSync(path.join(dir, "dist", "ui", "dashboard.html"), `<!doctype html><!-- ${marker} -->`);
  fs.writeFileSync(path.join(dir, "scripts", "hook-bridge.mjs"), `#!/usr/bin/env node\n// ${marker}\n`);
  fs.writeFileSync(path.join(dir, tokenizerRel), "tokenizer-binary");
  fs.writeFileSync(path.join(dir, "weights", "edge-en-zh", "manifest.json"), JSON.stringify({ modelVersion: "test" }));
  for (const name of ["config.json", "genai_config.json", "tokenizer.json", "encoder.onnx", "decoder.onnx"]) {
    fs.writeFileSync(path.join(dir, "weights", "edge-en-zh", "model", name), "{}");
  }
  fs.writeFileSync(path.join(dir, runtimeRel), "runtime-library");
}

function buildArchiveTarGz(
  version: string,
  marker = "upgraded",
  opts?: { includeWeights?: boolean },
): { buf: Buffer; sha256: string; name: string } {
  const includeWeights = opts?.includeWeights ?? true;
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "cn-translator-tar-src-"));
  try {
    const pluginDir = path.join(stage, "antigravity-cn-translator");
    createValidPluginFiles(pluginDir, version, marker);
    if (!includeWeights) {
      fs.rmSync(path.join(pluginDir, "weights"), { recursive: true, force: true });
    }
    const target = getTargetPlatform();
    const suffix = includeWeights ? "" : "-lite";
    const name = `antigravity-cn-translator-v${version}-${target}${suffix}.tar.gz`;
    execFileSync("tar", ["-czf", name, "antigravity-cn-translator"], { cwd: stage });
    const buf = fs.readFileSync(path.join(stage, name));
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    return { buf, sha256, name };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function buildMaliciousTraversalTarGz(): { buf: Buffer; sha256: string } {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "cn-translator-bad-tar-"));
  try {
    const sub = path.join(stage, "nested");
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(stage, "escape.txt"), "bad");
    const outTar = path.join(stage, "bad.tar.gz");
    execFileSync("tar", ["-Pczf", outTar, "-C", sub, "../escape.txt"]);
    const buf = fs.readFileSync(outTar);
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    return { buf, sha256 };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

async function startMockReleaseServer(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => {
      server.closeAllConnections?.();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("updater helpers", () => {
  it("compares SemVer versions including prereleases", () => {
    expect(compareSemver("0.10.0", "0.2.0")).toBe(1);
    expect(compareSemver("v0.2.0", "0.2.0")).toBe(0);
    expect(compareSemver("1.0.0", "1.0.0-rc.1")).toBe(1);
    expect(compareSemver("1.0.0-rc.1", "1.0.0")).toBe(-1);
    expect(compareSemver("1.0.0-alpha.1", "1.0.0-alpha")).toBe(1);
  });

  it("parses SHA256SUMS.txt entries for matching asset names", () => {
    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);
    const content = [
      "# comment",
      `${hashA}  antigravity-cn-translator-v0.1.0-linux-x64.tar.gz`,
      `${hashB} *antigravity-cn-translator-v0.1.0-win32-x64.tar.gz`,
    ].join("\r\n");
    expect(parseSha256Sums(content, "antigravity-cn-translator-v0.1.0-linux-x64.tar.gz")).toBe(hashA);
    expect(parseSha256Sums(content, "antigravity-cn-translator-v0.1.0-win32-x64.tar.gz")).toBe(hashB);
    expect(parseSha256Sums(content, "missing.tar.gz")).toBeUndefined();
  });

  it("selects platform-specific release archives (full and lite) and SHA256SUMS.txt", () => {
    const assets = [
      { name: "antigravity-cn-translator-v0.2.0-linux-x64.tar.gz", browser_download_url: "https://example.com/linux" },
      { name: "antigravity-cn-translator-v0.2.0-linux-x64-lite.tar.gz", browser_download_url: "https://example.com/linux-lite" },
      { name: "antigravity-cn-translator-v0.2.0-win32-x64.tar.gz", browser_download_url: "https://example.com/win" },
      { name: "SHA256SUMS.txt", browser_download_url: "https://example.com/sums" },
    ];
    expect(selectReleaseAssets(assets, "linux-x64").archive?.name).toBe(
      "antigravity-cn-translator-v0.2.0-linux-x64.tar.gz",
    );
    expect(selectReleaseAssets(assets, "linux-x64", { preferLite: true }).archive?.name).toBe(
      "antigravity-cn-translator-v0.2.0-linux-x64-lite.tar.gz",
    );
    expect(selectReleaseAssets(assets, "win32-x64", { preferLite: true }).archive?.name).toBe(
      "antigravity-cn-translator-v0.2.0-win32-x64.tar.gz",
    );
    expect(selectReleaseAssets(assets, "darwin-arm64").archive).toBeUndefined();
    expect(selectReleaseAssets(assets, "linux-x64").sha256?.name).toBe("SHA256SUMS.txt");
  });

  it("validates download URL allowlist", () => {
    const repo = "hjd-hitsz/antigravity_cn_translator";
    expect(() =>
      assertAllowedDownloadUrl(`https://github.com/${repo}/releases/download/v0.1.0/pkg.tar.gz`, repo),
    ).not.toThrow();
    expect(() => assertAllowedDownloadUrl("http://github.com/a/b.tar.gz", repo)).toThrow(/non-HTTPS/);
    expect(() => assertAllowedDownloadUrl("https://evil.example.com/a.tar.gz", repo)).toThrow(/untrusted/);
    expect(() =>
      assertAllowedDownloadUrl("https://objects.githubusercontent.com/file.tar.gz", repo, "redirect"),
    ).not.toThrow();
    expect(() => assertAllowedDownloadUrl("https://evil.example.com/file.tar.gz", repo, "redirect")).toThrow(
      /untrusted/,
    );
  });

  it("requires platform tokenizer and runtime files", () => {
    const files = requiredPluginFiles("linux-x64");
    expect(files).toContain("bin/tokenizer-linux-x64");
    expect(files).toContain("weights/edge-en-zh/runtime/linux-x64/libonnxruntime-genai.so");
    expect(files).not.toContain("bin/tokenizer-win32-x64.exe");
    const winFiles = requiredPluginFiles("win32-x64");
    expect(winFiles).toContain("bin/tokenizer-win32-x64.exe");
    expect(winFiles).toContain("weights/edge-en-zh/runtime/win32-x64/onnxruntime-genai.dll");
  });
});

describe("update check and install flow", () => {
  let tempDir: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cn-translator-updater-"));
    for (const key of [
      "CN_TRANSLATOR_PLUGIN_ROOT",
      "CN_TRANSLATOR_DATA_DIR",
      "CN_TRANSLATOR_BRIDGE_DIR",
      "CN_TRANSLATOR_UPDATE_API_BASE",
      "CN_TRANSLATOR_UPDATE_WEB_BASE",
      "CN_TRANSLATOR_UPDATE_PROXY",
      "CN_TRANSLATOR_AGY_BIN",
      "CN_TRANSLATOR_DISABLE_AGY_CLI",
      "GITHUB_TOKEN",
      "GH_TOKEN",
    ]) {
      savedEnv[key] = process.env[key];
    }
    process.env.CN_TRANSLATOR_DATA_DIR = path.join(tempDir, "data");
    process.env.CN_TRANSLATOR_BRIDGE_DIR = path.join(tempDir, "data", "bridge");
    process.env.CN_TRANSLATOR_DISABLE_AGY_CLI = "1";
    delete process.env.CN_TRANSLATOR_UPDATE_WEB_BASE;
    delete process.env.CN_TRANSLATOR_UPDATE_PROXY;
    delete process.env.CN_TRANSLATOR_AGY_BIN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    resetUpdaterStateForTest();
  });

  afterEach(() => {
    resetUpdaterStateForTest();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function setupPluginRoot(version = "0.1.0", marker = "original"): string {
    const pluginRoot = path.join(tempDir, ".gemini", "config", "plugins", "antigravity-cn-translator");
    createValidPluginFiles(pluginRoot, version, marker);
    process.env.CN_TRANSLATOR_PLUGIN_ROOT = pluginRoot;
    return pluginRoot;
  }

  it("checks platform-specific release and performs verified direct-swap upgrade", async () => {
    const pluginRoot = setupPluginRoot("0.1.0", "original");
    const target = getTargetPlatform();
    const archive = buildArchiveTarGz("0.2.0", "upgraded");
    const server = await startMockReleaseServer((req, res) => {
      const url = req.url || "/";
      if (url === "/repos/hjd-hitsz/antigravity_cn_translator/releases/latest") {
        const body = JSON.stringify({
          tag_name: "v0.2.0",
          name: "CN Translator v0.2.0",
          body: "## Changes\n- Fixed Windows packaging",
          html_url: "https://github.com/hjd-hitsz/antigravity_cn_translator/releases/tag/v0.2.0",
          published_at: "2026-12-15T10:00:00Z",
          assets: [
            {
              name: archive.name,
              browser_download_url: `${server.baseUrl}/download/${archive.name}`,
              size: archive.buf.length,
            },
            {
              name: "SHA256SUMS.txt",
              browser_download_url: `${server.baseUrl}/download/SHA256SUMS.txt`,
              size: 200,
            },
          ],
        });
        res.setHeader("Content-Type", "application/json");
        res.end(body);
        return;
      }
      if (url === "/download/SHA256SUMS.txt") {
        res.setHeader("Content-Type", "text/plain");
        res.end(`${archive.sha256}  ${archive.name}\n`);
        return;
      }
      if (url === `/download/${archive.name}`) {
        res.setHeader("Content-Length", String(archive.buf.length));
        res.end(archive.buf);
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });

    try {
      process.env.CN_TRANSLATOR_UPDATE_API_BASE = server.baseUrl;
      const check = await checkForUpdate({ force: true, runningVersion: "0.1.0" });
      expect(check.error).toBeUndefined();
      expect(check.hasUpdate).toBe(true);
      expect(check.latestVersion).toBe("0.2.0");
      expect(check.assetName).toBe(archive.name);
      expect(check.targetPlatform).toBe(target);
      expect(check.installKind).toBe("installed-plugin");
      expect(check.canAutoInstall).toBe(true);

      const progress: Array<{ progress: number; message: string }> = [];
      const result = await installUpdate({
        runningVersion: "0.1.0",
        onProgress: (info) => progress.push({ progress: info.progress, message: info.message }),
      });
      expect(result.upgraded).toBe(true);
      expect(result.installedVersion).toBe("0.2.0");
      expect(result.method).toBe(process.platform === "win32" ? "in-place-sync" : "direct-swap");
      expect(fs.readFileSync(path.join(pluginRoot, "dist", "mcp-server.mjs"), "utf8")).toContain("upgraded");
      expect(fs.readFileSync(path.join(pluginRoot, "README.md"), "utf8")).toContain("upgraded");
      expect(progress.some((p) => p.message.includes("Verifying SHA-256"))).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("rejects checksum mismatch and preserves the installed plugin", async () => {
    const pluginRoot = setupPluginRoot("0.1.0", "original");
    const archive = buildArchiveTarGz("0.2.0", "bad");
    const wrongHash = "0".repeat(64);
    const server = await startMockReleaseServer((req, res) => {
      const url = req.url || "/";
      if (url === "/repos/hjd-hitsz/antigravity_cn_translator/releases/latest") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            tag_name: "v0.2.0",
            html_url: "https://github.com/hjd-hitsz/antigravity_cn_translator/releases/tag/v0.2.0",
            assets: [
              {
                name: archive.name,
                browser_download_url: `${server.baseUrl}/download/${archive.name}`,
                size: archive.buf.length,
              },
              { name: "SHA256SUMS.txt", browser_download_url: `${server.baseUrl}/download/SHA256SUMS.txt` },
            ],
          }),
        );
        return;
      }
      if (url === "/download/SHA256SUMS.txt") {
        res.end(`${wrongHash}  ${archive.name}\n`);
        return;
      }
      if (url === `/download/${archive.name}`) {
        res.end(archive.buf);
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });

    try {
      process.env.CN_TRANSLATOR_UPDATE_API_BASE = server.baseUrl;
      await expect(
        installUpdate({ runningVersion: "0.1.0", force: true }),
      ).rejects.toThrow(/SHA-256 checksum mismatch/i);
      expect(fs.readFileSync(path.join(pluginRoot, "dist", "mcp-server.mjs"), "utf8")).toContain("original");
    } finally {
      await server.close();
    }
  });

  it.skipIf(process.platform === "win32")("rejects archives containing path traversal entries", async () => {
    setupPluginRoot("0.1.0", "original");
    const bad = buildMaliciousTraversalTarGz();
    const assetName = `antigravity-cn-translator-v0.2.0-${getTargetPlatform()}.tar.gz`;
    const server = await startMockReleaseServer((req, res) => {
      const url = req.url || "/";
      if (url === "/repos/hjd-hitsz/antigravity_cn_translator/releases/latest") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            tag_name: "v0.2.0",
            html_url: "https://github.com/hjd-hitsz/antigravity_cn_translator/releases/tag/v0.2.0",
            assets: [
              { name: assetName, browser_download_url: `${server.baseUrl}/download/archive.tar.gz`, size: bad.buf.length },
              { name: "SHA256SUMS.txt", browser_download_url: `${server.baseUrl}/download/SHA256SUMS.txt` },
            ],
          }),
        );
        return;
      }
      if (url === "/download/SHA256SUMS.txt") {
        res.end(`${bad.sha256}  ${assetName}\n`);
        return;
      }
      if (url === "/download/archive.tar.gz") {
        res.end(bad.buf);
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });
    try {
      process.env.CN_TRANSLATOR_UPDATE_API_BASE = server.baseUrl;
      await expect(
        installUpdate({ runningVersion: "0.1.0", force: true }),
      ).rejects.toThrow(/path traversal/i);
    } finally {
      await server.close();
    }
  });

  it("falls back to GitHub web releases on API 403 rate limit and completes installUpdate", async () => {
    const pluginRoot = setupPluginRoot("0.1.0", "original");
    const archive = buildArchiveTarGz("0.2.0", "web-upgraded");
    const repo = "hjd-hitsz/antigravity_cn_translator";

    const apiServer = await startMockReleaseServer((_req, res) => {
      res.statusCode = 403;
      res.setHeader("x-ratelimit-remaining", "0");
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ message: "API rate limit exceeded" }));
    });

    const webServer = await startMockReleaseServer((req, res) => {
      const url = req.url || "/";
      if (url === `/${repo}/releases/latest`) {
        res.statusCode = 302;
        res.setHeader("Location", `/${repo}/releases/tag/v0.2.0`);
        res.end();
        return;
      }
      if (url === `/${repo}/releases/download/v0.2.0/SHA256SUMS.txt`) {
        res.setHeader("Content-Type", "text/plain");
        res.end(`${archive.sha256}  ${archive.name}\n`);
        return;
      }
      if (url === `/${repo}/releases.atom`) {
        res.setHeader("Content-Type", "application/atom+xml");
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <title>v0.2.0</title>
    <updated>2026-12-15T12:00:00Z</updated>
    <link rel="alternate" type="text/html" href="${webServer.baseUrl}/${repo}/releases/tag/v0.2.0"/>
    <content type="html">&lt;ul&gt;&lt;li&gt;Fallback release note&lt;/li&gt;&lt;/ul&gt;</content>
  </entry>
</feed>`);
        return;
      }
      if (url === `/${repo}/releases/download/v0.2.0/${archive.name}`) {
        res.setHeader("Content-Length", String(archive.buf.length));
        res.end(archive.buf);
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });

    try {
      process.env.CN_TRANSLATOR_UPDATE_API_BASE = apiServer.baseUrl;
      process.env.CN_TRANSLATOR_UPDATE_WEB_BASE = webServer.baseUrl;
      const check = await checkForUpdate({ force: true, runningVersion: "0.1.0" });
      expect(check.error).toBeUndefined();
      expect(check.hasUpdate).toBe(true);
      expect(check.latestVersion).toBe("0.2.0");
      expect(check.source).toBe("github-web");
      expect(check.releaseName).toBe("v0.2.0");
      expect(check.releaseNotes).toContain("Fallback release note");
      expect(check.assetName).toBe(archive.name);
      expect(listSha256SumEntries(`${archive.sha256}  ${archive.name}`)).toHaveLength(1);

      const res = await installUpdate({ runningVersion: "0.1.0" });
      expect(res.upgraded).toBe(true);
      expect(res.installedVersion).toBe("0.2.0");
      expect(fs.readFileSync(path.join(pluginRoot, "dist", "mcp-server.mjs"), "utf8")).toContain("web-upgraded");
    } finally {
      await apiServer.close();
      await webServer.close();
    }
  });

  it("retries API check without Authorization header when GITHUB_TOKEN returns 401", async () => {
    setupPluginRoot("0.1.0", "original");
    const archive = buildArchiveTarGz("0.2.0", "token-retry");
    const seenAuth: Array<string | undefined> = [];

    const server = await startMockReleaseServer((req, res) => {
      if (req.url === "/repos/hjd-hitsz/antigravity_cn_translator/releases/latest") {
        const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
        seenAuth.push(auth);
        if (auth) {
          res.statusCode = 401;
          res.end(JSON.stringify({ message: "Bad credentials" }));
          return;
        }
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            tag_name: "v0.2.0",
            assets: [
              { name: archive.name, browser_download_url: `${server.baseUrl}/download/${archive.name}` },
              { name: "SHA256SUMS.txt", browser_download_url: `${server.baseUrl}/download/SHA256SUMS.txt` },
            ],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });

    try {
      process.env.CN_TRANSLATOR_UPDATE_API_BASE = server.baseUrl;
      process.env.GITHUB_TOKEN = "ghp_stale_test_token";
      const check = await checkForUpdate({ force: true, runningVersion: "0.1.0" });
      expect(check.error).toBeUndefined();
      expect(check.hasUpdate).toBe(true);
      expect(check.latestVersion).toBe("0.2.0");
      expect(check.source).toBe("github-api");
      expect(seenAuth).toEqual(["Bearer ghp_stale_test_token", undefined]);
    } finally {
      await server.close();
    }
  });

  it("resumes interrupted archive download using HTTP Range 206 and passes SHA-256 verification", async () => {
    const pluginRoot = setupPluginRoot("0.1.0", "original");
    const archive = buildArchiveTarGz("0.2.0", "resumed-ok");
    const splitPoint = Math.floor(archive.buf.length / 2);
    let downloadCalls = 0;

    const server = await startMockReleaseServer((req, res) => {
      const url = req.url || "/";
      if (url === "/repos/hjd-hitsz/antigravity_cn_translator/releases/latest") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            tag_name: "v0.2.0",
            assets: [
              {
                name: archive.name,
                browser_download_url: `${server.baseUrl}/download/${archive.name}`,
                size: archive.buf.length,
              },
              { name: "SHA256SUMS.txt", browser_download_url: `${server.baseUrl}/download/SHA256SUMS.txt` },
            ],
          }),
        );
        return;
      }
      if (url === "/download/SHA256SUMS.txt") {
        res.end(`${archive.sha256}  ${archive.name}\n`);
        return;
      }
      if (url === `/download/${archive.name}`) {
        downloadCalls += 1;
        const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : "";
        if (downloadCalls === 1) {
          res.statusCode = 200;
          res.setHeader("Content-Length", String(archive.buf.length));
          res.write(archive.buf.subarray(0, splitPoint));
          setTimeout(() => {
            res.socket?.destroy();
          }, 20);
          return;
        }
        const match = rangeHeader.match(/^bytes=(\d+)-$/);
        if (!match) {
          res.statusCode = 400;
          res.end("expected Range header");
          return;
        }
        const start = Number.parseInt(match[1]!, 10);
        const rest = archive.buf.subarray(start);
        res.statusCode = 206;
        res.setHeader("Content-Range", `bytes ${start}-${archive.buf.length - 1}/${archive.buf.length}`);
        res.setHeader("Content-Length", String(rest.length));
        res.end(rest);
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });

    try {
      process.env.CN_TRANSLATOR_UPDATE_API_BASE = server.baseUrl;
      const result = await installUpdate({ runningVersion: "0.1.0" });
      expect(downloadCalls).toBe(2);
      expect(result.upgraded).toBe(true);
      expect(result.installedVersion).toBe("0.2.0");
      expect(fs.readFileSync(path.join(pluginRoot, "dist", "mcp-server.mjs"), "utf8")).toContain("resumed-ok");
    } finally {
      await server.close();
    }
  });

  it("invokes beforeInstall and falls back to direct-swap when agy CLI install fails", async () => {
    const pluginRoot = setupPluginRoot("0.1.0", "original");
    const archive = buildArchiveTarGz("0.2.0", "agy-fallback");

    const fakeBinDir = path.join(tempDir, "fake-bin");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    let fakeAgyPath: string;
    if (process.platform === "win32") {
      fakeAgyPath = path.join(fakeBinDir, "agy.cmd");
      fs.writeFileSync(
        fakeAgyPath,
        `@echo off\r\nif "%1"=="--version" exit /b 0\r\nexit /b 1\r\n`,
        "utf8",
      );
    } else {
      fakeAgyPath = path.join(fakeBinDir, "agy");
      fs.writeFileSync(
        fakeAgyPath,
        `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "agy 1.0.0"; exit 0; fi\nexit 1\n`,
        "utf8",
      );
      fs.chmodSync(fakeAgyPath, 0o755);
    }

    const server = await startMockReleaseServer((req, res) => {
      const url = req.url || "/";
      if (url === "/repos/hjd-hitsz/antigravity_cn_translator/releases/latest") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            tag_name: "v0.2.0",
            assets: [
              { name: archive.name, browser_download_url: `${server.baseUrl}/download/${archive.name}` },
              { name: "SHA256SUMS.txt", browser_download_url: `${server.baseUrl}/download/SHA256SUMS.txt` },
            ],
          }),
        );
        return;
      }
      if (url === "/download/SHA256SUMS.txt") {
        res.end(`${archive.sha256}  ${archive.name}\n`);
        return;
      }
      if (url === `/download/${archive.name}`) {
        res.end(archive.buf);
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });

    try {
      delete process.env.CN_TRANSLATOR_DISABLE_AGY_CLI;
      process.env.CN_TRANSLATOR_AGY_BIN = fakeAgyPath;
      process.env.CN_TRANSLATOR_UPDATE_API_BASE = server.baseUrl;

      let versionDuringBeforeInstall: string | undefined;
      const result = await installUpdate({
        runningVersion: "0.1.0",
        beforeInstall: () => {
          versionDuringBeforeInstall = JSON.parse(
            fs.readFileSync(path.join(pluginRoot, "plugin.json"), "utf8"),
          ).version;
        },
      });
      expect(versionDuringBeforeInstall).toBe("0.1.0");
      expect(result.upgraded).toBe(true);
      expect(result.method).toBe(process.platform === "win32" ? "in-place-sync" : "direct-swap");
      expect(result.installedVersion).toBe("0.2.0");
      expect(fs.readFileSync(path.join(pluginRoot, "dist", "mcp-server.mjs"), "utf8")).toContain("agy-fallback");
    } finally {
      await server.close();
    }
  });

  it("inPlaceSyncPluginDir skips unchanged files, updates changed files, removes obsolete files, and refuses .git", () => {
    const srcDir = path.join(tempDir, "sync-src");
    const destDir = path.join(tempDir, "sync-dest");
    createValidPluginFiles(srcDir, "0.2.0", "new-code");
    createValidPluginFiles(destDir, "0.1.0", "old-code");

    const encoderRel = path.join("weights", "edge-en-zh", "model", "encoder.onnx");
    const unchangedTarget = path.join(destDir, encoderRel);
    const pastTime = new Date("2020-01-01T00:00:00Z");
    fs.utimesSync(unchangedTarget, pastTime, pastTime);
    const statBefore = fs.statSync(unchangedTarget);

    const obsoleteDir = path.join(destDir, "obsolete-dir");
    fs.mkdirSync(obsoleteDir, { recursive: true });
    fs.writeFileSync(path.join(obsoleteDir, "stale.txt"), "remove me");

    inPlaceSyncPluginDir(srcDir, destDir);

    const statAfter = fs.statSync(unchangedTarget);
    expect(statAfter.ino).toBe(statBefore.ino);
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);
    expect(fs.readFileSync(path.join(destDir, "dist", "mcp-server.mjs"), "utf8")).toContain("new-code");
    expect(JSON.parse(fs.readFileSync(path.join(destDir, "plugin.json"), "utf8")).version).toBe("0.2.0");
    expect(fs.existsSync(obsoleteDir)).toBe(false);

    fs.mkdirSync(path.join(destDir, ".git"), { recursive: true });
    expect(() => inPlaceSyncPluginDir(srcDir, destDir)).toThrow(/Git repository/i);
  });

  it("prefers lite archive when local weights exist, preserves weights on upgrade, and falls back to full when weights are missing", async () => {
    const pluginRoot = setupPluginRoot("0.1.0", "original");
    const encoderPath = path.join(pluginRoot, "weights", "edge-en-zh", "model", "encoder.onnx");
    fs.writeFileSync(encoderPath, "existing-local-weights-payload");

    const fullArchive = buildArchiveTarGz("0.2.0", "full-upgraded", { includeWeights: true });
    const liteArchive = buildArchiveTarGz("0.2.0", "lite-upgraded", { includeWeights: false });

    const server = await startMockReleaseServer((req, res) => {
      const url = req.url || "/";
      if (url === "/repos/hjd-hitsz/antigravity_cn_translator/releases/latest") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            tag_name: "v0.2.0",
            assets: [
              {
                name: fullArchive.name,
                browser_download_url: `${server.baseUrl}/download/${fullArchive.name}`,
                size: fullArchive.buf.length,
              },
              {
                name: liteArchive.name,
                browser_download_url: `${server.baseUrl}/download/${liteArchive.name}`,
                size: liteArchive.buf.length,
              },
              { name: "SHA256SUMS.txt", browser_download_url: `${server.baseUrl}/download/SHA256SUMS.txt` },
            ],
          }),
        );
        return;
      }
      if (url === "/download/SHA256SUMS.txt") {
        res.setHeader("Content-Type", "text/plain");
        res.end(`${fullArchive.sha256}  ${fullArchive.name}\n${liteArchive.sha256}  ${liteArchive.name}\n`);
        return;
      }
      if (url === `/download/${liteArchive.name}`) {
        res.setHeader("Content-Length", String(liteArchive.buf.length));
        res.end(liteArchive.buf);
        return;
      }
      if (url === `/download/${fullArchive.name}`) {
        res.setHeader("Content-Length", String(fullArchive.buf.length));
        res.end(fullArchive.buf);
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });

    try {
      process.env.CN_TRANSLATOR_UPDATE_API_BASE = server.baseUrl;

      const checkWithWeights = await checkForUpdate({ force: true, runningVersion: "0.1.0" });
      expect(checkWithWeights.assetName).toBe(liteArchive.name);

      const res = await installUpdate({ runningVersion: "0.1.0" });
      expect(res.upgraded).toBe(true);
      expect(res.installedVersion).toBe("0.2.0");
      expect(fs.readFileSync(path.join(pluginRoot, "dist", "mcp-server.mjs"), "utf8")).toContain("lite-upgraded");
      expect(fs.readFileSync(encoderPath, "utf8")).toBe("existing-local-weights-payload");

      // When local weights are missing, checkForUpdate should select the full archive.
      fs.rmSync(path.join(pluginRoot, "weights"), { recursive: true, force: true });
      const checkWithoutWeights = await checkForUpdate({ force: true, runningVersion: "0.2.0" });
      expect(checkWithoutWeights.assetName).toBe(fullArchive.name);
    } finally {
      await server.close();
    }
  });

  it("cleans up stale .antigravity-cn-translator-new-* and -backup-* directories inside plugins/", () => {
    const pluginRoot = setupPluginRoot("0.1.0", "original");
    const pluginsDir = path.dirname(pluginRoot);
    const staleNew = path.join(pluginsDir, ".antigravity-cn-translator-new-123-456-abc");
    const staleBackup = path.join(pluginsDir, ".antigravity-cn-translator-backup-123-456-abc");
    const unrelatedDir = path.join(pluginsDir, "other-plugin");

    fs.mkdirSync(staleNew, { recursive: true });
    fs.writeFileSync(path.join(staleNew, "plugin.json"), "{}", "utf8");
    fs.mkdirSync(staleBackup, { recursive: true });
    fs.mkdirSync(unrelatedDir, { recursive: true });

    cleanupStalePluginTempDirs(pluginRoot);

    expect(fs.existsSync(staleNew)).toBe(false);
    expect(fs.existsSync(staleBackup)).toBe(false);
    expect(fs.existsSync(unrelatedDir)).toBe(true);
    expect(fs.existsSync(pluginRoot)).toBe(true);
  });

  it("never exposes a second plugin.json or leaves stale temp dirs in plugins/ during direct-swap", async () => {
    const pluginRoot = setupPluginRoot("0.1.0", "original");
    const pluginsDir = path.dirname(pluginRoot);
    const staleNew = path.join(pluginsDir, ".antigravity-cn-translator-new-old-1");
    fs.mkdirSync(staleNew, { recursive: true });
    fs.writeFileSync(path.join(staleNew, "plugin.json"), "{}", "utf8");

    const archive = buildArchiveTarGz("0.2.0", "clean-swap");
    const target = getTargetPlatform();
    const server = await startMockReleaseServer((req, res) => {
      const url = req.url || "/";
      if (url === "/repos/hjd-hitsz/antigravity_cn_translator/releases/latest") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            tag_name: "v0.2.0",
            assets: [
              {
                name: `antigravity-cn-translator-v0.2.0-${target}.tar.gz`,
                browser_download_url: `${server.baseUrl}/download/archive.tar.gz`,
                size: archive.buf.length,
              },
              { name: "SHA256SUMS.txt", browser_download_url: `${server.baseUrl}/download/SHA256SUMS.txt` },
            ],
          }),
        );
        return;
      }
      if (url === "/download/SHA256SUMS.txt") {
        res.setHeader("Content-Type", "text/plain");
        res.end(`${archive.sha256}  antigravity-cn-translator-v0.2.0-${target}.tar.gz\n`);
        return;
      }
      if (url === "/download/archive.tar.gz") {
        res.setHeader("Content-Length", String(archive.buf.length));
        res.end(archive.buf);
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });

    try {
      process.env.CN_TRANSLATOR_UPDATE_API_BASE = server.baseUrl;
      const result = await installUpdate({ runningVersion: "0.1.0" });
      expect(result.upgraded).toBe(true);
      expect(fs.readdirSync(pluginsDir)).toEqual(["antigravity-cn-translator"]);
    } finally {
      await server.close();
    }
  });
});

