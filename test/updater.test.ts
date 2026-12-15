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
  compareSemver,
  getTargetPlatform,
  installUpdate,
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

function buildArchiveTarGz(version: string, marker = "upgraded"): { buf: Buffer; sha256: string; name: string } {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "cn-translator-tar-src-"));
  try {
    const pluginDir = path.join(stage, "antigravity-cn-translator");
    createValidPluginFiles(pluginDir, version, marker);
    const target = getTargetPlatform();
    const name = `antigravity-cn-translator-v${version}-${target}.tar.gz`;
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

  it("selects platform-specific release archives and SHA256SUMS.txt", () => {
    const assets = [
      { name: "antigravity-cn-translator-v0.2.0-linux-x64.tar.gz", browser_download_url: "https://example.com/linux" },
      { name: "antigravity-cn-translator-v0.2.0-win32-x64.tar.gz", browser_download_url: "https://example.com/win" },
      { name: "SHA256SUMS.txt", browser_download_url: "https://example.com/sums" },
    ];
    expect(selectReleaseAssets(assets, "linux-x64").archive?.name).toBe(
      "antigravity-cn-translator-v0.2.0-linux-x64.tar.gz",
    );
    expect(selectReleaseAssets(assets, "win32-x64").archive?.name).toBe(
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
      "CN_TRANSLATOR_DISABLE_AGY_CLI",
    ]) {
      savedEnv[key] = process.env[key];
    }
    process.env.CN_TRANSLATOR_DATA_DIR = path.join(tempDir, "data");
    process.env.CN_TRANSLATOR_BRIDGE_DIR = path.join(tempDir, "data", "bridge");
    process.env.CN_TRANSLATOR_DISABLE_AGY_CLI = "1";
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
      expect(result.method).toBe("direct-swap");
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
});
