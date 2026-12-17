import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import * as esbuild from "esbuild";

const root = path.resolve(import.meta.dirname, "..");
const pluginManifest = JSON.parse(fs.readFileSync(path.join(root, "plugin.json"), "utf8"));
const pluginVersion = typeof pluginManifest.version === "string" ? pluginManifest.version : "0.0.0";

fs.mkdirSync(path.join(root, "bin"), { recursive: true });
fs.mkdirSync(path.join(root, "dist", "ui"), { recursive: true });

function findVcvars64() {
  const candidates = [];
  const vswhere = path.join(
    process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
    "Microsoft Visual Studio",
    "Installer",
    "vswhere.exe",
  );
  if (fs.existsSync(vswhere)) {
    try {
      const installPath = execFileSync(
        vswhere,
        ["-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"],
        { encoding: "utf8" },
      ).trim();
      if (installPath) {
        candidates.push(path.join(installPath, "VC", "Auxiliary", "Build", "vcvars64.bat"));
      }
    } catch {
      // fall through
    }
  }
  const pf = process.env.ProgramFiles || "C:\\Program Files";
  for (const edition of ["Enterprise", "Professional", "Community", "BuildTools"]) {
    candidates.push(path.join(pf, "Microsoft Visual Studio", "2022", edition, "VC", "Auxiliary", "Build", "vcvars64.bat"));
  }
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function compileTokenizer() {
  const source = path.join(root, "native", "tokenizer.c");
  if (process.platform === "win32") {
    const output = path.join(root, "bin", "tokenizer-win32-x64.exe");
    const obj = path.join(root, "bin", "tokenizer-win32-x64.obj");
    const cc = process.env.CC;
    if (cc) {
      execFileSync(cc, ["-O2", "-Wall", "-Wextra", source, "-o", output], { stdio: "inherit" });
      console.log("Built bin/tokenizer-win32-x64.exe via CC");
      return;
    }
    try {
      execFileSync("cl", ["/nologo", "/O2", "/W3", source, `/Fe:${output}`, `/Fo:${obj}`], { stdio: "inherit" });
      fs.rmSync(obj, { force: true });
      console.log("Built bin/tokenizer-win32-x64.exe via MSVC (PATH)");
      return;
    } catch {
      // cl not on PATH yet; fall back to vcvars64.bat
    }
    const vcvars = findVcvars64();
    if (vcvars) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cn-translator-msvc-"));
      const batchPath = path.join(tmpDir, "build-tokenizer.cmd");
      try {
        const batchContent = [
          "@echo off",
          `call "${vcvars}" >nul || exit /b %errorlevel%`,
          `cl /nologo /O2 /W3 "${source}" /Fe:"${output}" /Fo:"${obj}" || exit /b %errorlevel%`,
        ].join("\r\n");
        fs.writeFileSync(batchPath, batchContent, "utf8");
        execFileSync("cmd.exe", ["/d", "/c", batchPath], { stdio: "inherit" });
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        fs.rmSync(obj, { force: true });
      }
      console.log("Built bin/tokenizer-win32-x64.exe via MSVC");
      return;
    }
    for (const candidate of ["gcc", "clang"]) {
      try {
        execFileSync(candidate, ["-O2", "-Wall", "-Wextra", source, "-o", output], { stdio: "inherit" });
        console.log(`Built bin/tokenizer-win32-x64.exe via ${candidate}`);
        return;
      } catch {
        // try next compiler
      }
    }
    throw new Error("No C compiler found on Windows (tried MSVC vcvars64, gcc, clang). Set CC or install Visual Studio Build Tools.");
  }

  const output = path.join(root, "bin", "tokenizer-linux-x64");
  const compiler = process.env.CC || "cc";
  execFileSync(compiler, ["-O2", "-Wall", "-Wextra", source, "-ldl", "-o", output], {
    stdio: "inherit",
  });
  fs.chmodSync(output, 0o755);
  console.log("Built bin/tokenizer-linux-x64");
}

function stageWindowsOnnxRuntimeDll() {
  if (process.platform !== "win32") return;
  const require = createRequire(import.meta.url);
  const ortPackageDir = path.dirname(require.resolve("onnxruntime-node/package.json"));
  const ortDllSrc = path.join(ortPackageDir, "bin", "napi-v6", "win32", "x64", "onnxruntime.dll");
  if (!fs.existsSync(ortDllSrc)) {
    throw new Error(`Missing onnxruntime-node Windows runtime DLL: ${ortDllSrc}`);
  }
  const ortDllDest = path.join(root, "bin", "onnxruntime.dll");
  fs.copyFileSync(ortDllSrc, ortDllDest);
  console.log("Copied bin/onnxruntime.dll");
}

compileTokenizer();
stageWindowsOnnxRuntimeDll();

await esbuild.build({
  entryPoints: [path.join(root, "src", "server.ts")],
  outfile: path.join(root, "dist", "mcp-server.mjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  packages: "external",
  banner: { js: "#!/usr/bin/env node" },
});
if (process.platform !== "win32") {
  fs.chmodSync(path.join(root, "dist", "mcp-server.mjs"), 0o755);
}

await esbuild.build({
  entryPoints: [path.join(root, "src", "engine", "worker.ts")],
  outfile: path.join(root, "dist", "translation-worker.mjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  packages: "external",
});

const cssResult = await esbuild.build({
  entryPoints: [path.join(root, "ui", "styles", "index.css")],
  bundle: true,
  minify: true,
  write: false,
});
const sharedCss = cssResult.outputFiles[0].text;

const uiResult = await esbuild.build({
  entryPoints: [path.join(root, "ui", "dashboard.ts")],
  bundle: true,
  write: false,
  platform: "browser",
  target: "es2022",
  format: "iife",
  charset: "utf8",
  minify: true,
  define: {
    __CN_TRANSLATOR_VERSION__: JSON.stringify(pluginVersion),
  },
});
const js = uiResult.outputFiles[0].text;
const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>CN Translator</title>
<style>${sharedCss}</style>
</head>
<body class="page-dashboard">
<div id="app"></div>
<script>${js}</script>
</body>
</html>`;
fs.writeFileSync(path.join(root, "dist", "ui", "dashboard.html"), html, "utf8");

console.log("Built dist/mcp-server.mjs, dist/translation-worker.mjs, dist/ui/dashboard.html");
