import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REQUIRED_BUILT_FILES = [
  "dist/mcp-server.mjs",
  "dist/translation-worker.mjs",
  "dist/ui/dashboard.html",
  "scripts/hook-bridge.mjs",
];

const RUNTIME_FILES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "package.json",
  "README.md",
  "README.zh-CN.md",
  "LICENSE",
];

const RUNTIME_DIRS = ["assets", "skills", "dist"];

function targetInfo(target) {
  if (target === "linux-x64") {
    return { os: "linux", arch: "x64", tokenizer: "tokenizer-linux-x64", runtimeLib: "libonnxruntime-genai.so" };
  }
  if (target === "win32-x64") {
    return {
      os: "win32",
      arch: "x64",
      tokenizer: "tokenizer-win32-x64.exe",
      runtimeLib: "onnxruntime-genai.dll",
    };
  }
  throw new Error(`Unsupported --target: ${target} (supported: linux-x64, win32-x64)`);
}

function assertNoUnsafeEntries(dir) {
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current)) {
      const full = path.join(current, entry);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing release bundle containing symbolic link: ${path.relative(dir, full)}`);
      }
      if (stat.isFIFO() || stat.isCharacterDevice() || stat.isBlockDevice() || stat.isSocket()) {
        throw new Error(`Refusing release bundle containing special file: ${path.relative(dir, full)}`);
      }
      if (stat.isDirectory()) stack.push(full);
    }
  }
}

function removeSymlinksSafely(stageDir) {
  const realStage = fs.realpathSync(stageDir);
  const stack = [stageDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir)) {
      const fullPath = path.join(dir, entry);
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        const resolved = fs.realpathSync(fullPath);
        const rel = path.relative(realStage, resolved);
        if (rel.startsWith("..") || path.isAbsolute(rel)) {
          throw new Error(`Refusing symlink escaping release bundle: ${fullPath} -> ${resolved}`);
        }
        const targetStat = fs.statSync(resolved);
        fs.unlinkSync(fullPath);
        if (targetStat.isDirectory()) {
          fs.cpSync(resolved, fullPath, { recursive: true, dereference: true });
          stack.push(fullPath);
        } else {
          fs.copyFileSync(resolved, fullPath);
        }
      } else if (stat.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }
}

function copyNodeModulesSafely(srcDir, destDir, realAllowedRoot) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir)) {
    if (entry === ".bin") continue;
    const srcFull = path.join(srcDir, entry);
    const destFull = path.join(destDir, entry);
    const stat = fs.lstatSync(srcFull);
    if (stat.isSymbolicLink()) {
      const resolved = fs.realpathSync(srcFull);
      const rel = path.relative(realAllowedRoot, resolved);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error(`Refusing symlink escaping source root: ${srcFull} -> ${resolved}`);
      }
      const targetStat = fs.statSync(resolved);
      if (targetStat.isDirectory()) {
        copyNodeModulesSafely(resolved, destFull, realAllowedRoot);
      } else if (targetStat.isFile()) {
        fs.copyFileSync(resolved, destFull);
        if (process.platform !== "win32") fs.chmodSync(destFull, targetStat.mode);
      }
    } else if (stat.isDirectory()) {
      copyNodeModulesSafely(srcFull, destFull, realAllowedRoot);
    } else if (stat.isFile()) {
      fs.copyFileSync(srcFull, destFull);
      if (process.platform !== "win32") fs.chmodSync(destFull, stat.mode);
    }
  }
}

function pruneOnnxRuntimeBin(nodeModulesDir, target) {
  const info = targetInfo(target);
  const ortDir = path.join(nodeModulesDir, "onnxruntime-node");
  if (!fs.existsSync(ortDir)) {
    throw new Error("Missing production dependency onnxruntime-node in node_modules.");
  }
  const binDir = path.join(ortDir, "bin");
  if (!fs.existsSync(binDir)) {
    throw new Error("Missing onnxruntime-node/bin directory.");
  }
  const keepRel = path.join("napi-v6", info.os, info.arch);
  const keepAbs = path.join(binDir, keepRel);
  if (!fs.existsSync(keepAbs)) {
    throw new Error(`Missing onnxruntime-node binary directory for ${target}: ${keepRel}`);
  }

  for (const entry of fs.readdirSync(binDir)) {
    const full = path.join(binDir, entry);
    if (entry !== "napi-v6") {
      fs.rmSync(full, { recursive: true, force: true });
    }
  }
  const napiDir = path.join(binDir, "napi-v6");
  for (const osName of fs.readdirSync(napiDir)) {
    const osPath = path.join(napiDir, osName);
    if (osName !== info.os) {
      fs.rmSync(osPath, { recursive: true, force: true });
      continue;
    }
    for (const archName of fs.readdirSync(osPath)) {
      const archPath = path.join(osPath, archName);
      if (archName !== info.arch) {
        fs.rmSync(archPath, { recursive: true, force: true });
      }
    }
  }

  for (const required of info.os === "win32" ? ["onnxruntime.dll", "onnxruntime_binding.node"] : ["libonnxruntime.so.1", "onnxruntime_binding.node"]) {
    const file = path.join(keepAbs, required);
    if (!fs.existsSync(file)) {
      throw new Error(`Missing required onnxruntime-node binary: ${path.relative(binDir, file)}`);
    }
  }
}

function normalizeVariant(variant = "full") {
  if (variant === "full" || variant === "lite") return variant;
  throw new Error(`Unsupported --variant: ${variant} (supported: full, lite, all)`);
}

function updateSha256SumsFile(sumsPath, archiveName, shaLine) {
  let existingLines = [];
  if (fs.existsSync(sumsPath)) {
    existingLines = fs
      .readFileSync(sumsPath, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => {
        if (!line) return false;
        const match = line.match(/^[0-9a-fA-F]{64}\s+[* ]?(.+)$/);
        if (!match) return true;
        return path.posix.basename(match[1].trim().replace(/\\/g, "/")) !== archiveName;
      });
  }
  existingLines.push(shaLine.trimEnd());
  fs.writeFileSync(sumsPath, `${existingLines.join("\n")}\n`, "utf8");
}

export async function packageRelease(options = {}) {
  const root = path.resolve(options.root ?? path.resolve(import.meta.dirname, ".."));
  const target = options.target ?? `${process.platform}-${process.arch}`;
  const variant = normalizeVariant(options.variant ?? "full");
  const includeWeights = variant === "full";
  const info = targetInfo(target);
  const outDir = path.resolve(options.outDir ?? path.join(root, ".tmp", "release"));
  const useExistingNodeModules = Boolean(options.useExistingNodeModules);
  const expectTag = options.expectTag;

  const manifest = JSON.parse(fs.readFileSync(path.join(root, "plugin.json"), "utf8"));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

  if (!manifest.version || !pkg.version) {
    throw new Error("Both plugin.json and package.json must define a version.");
  }
  if (manifest.version !== pkg.version) {
    throw new Error(`Version mismatch: plugin.json (${manifest.version}) !== package.json (${pkg.version})`);
  }
  if (expectTag) {
    const normalizedTag = expectTag.replace(/^v/i, "");
    if (manifest.version !== normalizedTag) {
      throw new Error(`Tag mismatch: expected ${expectTag}, found version ${manifest.version}`);
    }
  }

  for (const rel of REQUIRED_BUILT_FILES) {
    if (!fs.existsSync(path.join(root, rel))) {
      throw new Error(`Missing required built artifact: ${rel}. Run npm run build first.`);
    }
  }
  const tokenizerRel = path.join("bin", info.tokenizer);
  if (!fs.existsSync(path.join(root, tokenizerRel))) {
    throw new Error(`Missing native tokenizer for ${target}: ${tokenizerRel}. Run npm run build on the target platform first.`);
  }

  const weightsSrc = path.join(root, "weights", "edge-en-zh");
  const runtimeSrc = path.join(weightsSrc, "runtime", target);
  if (includeWeights) {
    if (!fs.existsSync(path.join(weightsSrc, "manifest.json"))) {
      throw new Error("Missing weights/edge-en-zh/manifest.json. Run git submodule update --init --recursive and git lfs pull.");
    }
    for (const rel of ["model/config.json", "model/genai_config.json", "model/tokenizer.json", "model/encoder.onnx", "model/decoder.onnx"]) {
      if (!fs.existsSync(path.join(weightsSrc, rel))) {
        throw new Error(`Missing weights file: weights/edge-en-zh/${rel}`);
      }
    }
    if (!fs.existsSync(path.join(runtimeSrc, info.runtimeLib))) {
      throw new Error(`Missing weights runtime library for ${target}: runtime/${target}/${info.runtimeLib}`);
    }
  }

  fs.mkdirSync(outDir, { recursive: true });
  const stageRoot = fs.mkdtempSync(path.join(outDir, ".stage-"));
  const stageDir = path.join(stageRoot, "antigravity-cn-translator");

  try {
    fs.mkdirSync(stageDir, { recursive: true });

    for (const file of RUNTIME_FILES) {
      const src = path.join(root, file);
      if (!fs.existsSync(src)) {
        throw new Error(`Missing required runtime file: ${file}`);
      }
      fs.copyFileSync(src, path.join(stageDir, file));
    }

    for (const dir of RUNTIME_DIRS) {
      const src = path.join(root, dir);
      if (!fs.existsSync(src)) {
        throw new Error(`Missing required runtime directory: ${dir}`);
      }
      fs.cpSync(src, path.join(stageDir, dir), { recursive: true });
    }

    fs.mkdirSync(path.join(stageDir, "scripts"), { recursive: true });
    fs.copyFileSync(
      path.join(root, "scripts", "hook-bridge.mjs"),
      path.join(stageDir, "scripts", "hook-bridge.mjs"),
    );

    fs.mkdirSync(path.join(stageDir, "bin"), { recursive: true });
    fs.copyFileSync(path.join(root, tokenizerRel), path.join(stageDir, tokenizerRel));

    if (includeWeights) {
      const stageWeights = path.join(stageDir, "weights", "edge-en-zh");
      fs.mkdirSync(path.join(stageWeights, "runtime", target), { recursive: true });
      fs.copyFileSync(path.join(weightsSrc, "manifest.json"), path.join(stageWeights, "manifest.json"));
      const weightsReadme = path.join(weightsSrc, "README.md");
      if (fs.existsSync(weightsReadme)) {
        fs.copyFileSync(weightsReadme, path.join(stageWeights, "README.md"));
      }
      fs.cpSync(path.join(weightsSrc, "model"), path.join(stageWeights, "model"), { recursive: true });
      fs.cpSync(runtimeSrc, path.join(stageWeights, "runtime", target), { recursive: true });
    }

    if (useExistingNodeModules) {
      const nmSrc = path.join(root, "node_modules");
      if (!fs.existsSync(nmSrc)) {
        throw new Error("Missing node_modules directory for --use-existing-node-modules.");
      }
      copyNodeModulesSafely(nmSrc, path.join(stageDir, "node_modules"), fs.realpathSync(root));
    } else {
      const lockSrc = path.join(root, "package-lock.json");
      if (!fs.existsSync(lockSrc)) {
        throw new Error("Missing package-lock.json for production dependency installation.");
      }
      const lockDest = path.join(stageDir, "package-lock.json");
      fs.copyFileSync(lockSrc, lockDest);
      execFileSync("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund"], {
        cwd: stageDir,
        stdio: "inherit",
        env: {
          ...process.env,
          ONNXRUNTIME_NODE_INSTALL: "skip",
          npm_config_onnxruntime_node_install: "skip",
        },
      });
      fs.rmSync(lockDest, { force: true });
    }

    fs.rmSync(path.join(stageDir, "node_modules", ".bin"), { recursive: true, force: true });
    pruneOnnxRuntimeBin(path.join(stageDir, "node_modules"), target);
    removeSymlinksSafely(stageDir);
    assertNoUnsafeEntries(stageDir);

    if (target === "win32-x64") {
      const stagedOrtDll = path.join(stageDir, "node_modules", "onnxruntime-node", "bin", "napi-v6", "win32", "x64", "onnxruntime.dll");
      if (!fs.existsSync(stagedOrtDll)) {
        throw new Error(`Missing staged onnxruntime.dll: ${stagedOrtDll}`);
      }
      fs.copyFileSync(stagedOrtDll, path.join(stageDir, "bin", "onnxruntime.dll"));
    }

    if (process.platform !== "win32") {
      fs.chmodSync(path.join(stageDir, "dist", "mcp-server.mjs"), 0o755);
      fs.chmodSync(path.join(stageDir, "scripts", "hook-bridge.mjs"), 0o755);
      if (target === "linux-x64") {
        fs.chmodSync(path.join(stageDir, "bin", "tokenizer-linux-x64"), 0o755);
      }
    }

    const requiredInStage = [
      "plugin.json",
      "mcp_config.json",
      "hooks.json",
      "dist/mcp-server.mjs",
      "dist/translation-worker.mjs",
      "dist/ui/dashboard.html",
      "scripts/hook-bridge.mjs",
      tokenizerRel,
      ...(target === "win32-x64" ? ["bin/onnxruntime.dll"] : []),
      ...(includeWeights
        ? [
            "weights/edge-en-zh/manifest.json",
            "weights/edge-en-zh/model/config.json",
            "weights/edge-en-zh/model/genai_config.json",
            "weights/edge-en-zh/model/tokenizer.json",
            "weights/edge-en-zh/model/encoder.onnx",
            "weights/edge-en-zh/model/decoder.onnx",
            `weights/edge-en-zh/runtime/${target}/${info.runtimeLib}`,
          ]
        : []),
    ];
    for (const rel of requiredInStage) {
      if (!fs.existsSync(path.join(stageDir, rel))) {
        throw new Error(`Release staging missing required file: ${rel}`);
      }
    }

    const archiveSuffix = includeWeights ? "" : "-lite";
    const archiveName = `antigravity-cn-translator-v${manifest.version}-${target}${archiveSuffix}.tar.gz`;
    const archivePath = path.join(outDir, archiveName);
    const stageRootName = path.basename(stageRoot);
    execFileSync("tar", ["-czf", archiveName, "-C", stageRootName, "antigravity-cn-translator"], {
      cwd: outDir,
      stdio: "inherit",
    });

    const sha256 = crypto.createHash("sha256").update(fs.readFileSync(archivePath)).digest("hex");
    const shaLine = `${sha256}  ${archiveName}\n`;
    const sha256Path = path.join(outDir, `${archiveName}.sha256`);
    const sumsPath = path.join(outDir, "SHA256SUMS.txt");
    fs.writeFileSync(sha256Path, shaLine, "utf8");
    updateSha256SumsFile(sumsPath, archiveName, shaLine);

    return { version: manifest.version, target, variant, archiveName, archivePath, sha256, sha256Path, sumsPath };
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--target") opts.target = argv[++i];
    else if (arg === "--out-dir") opts.outDir = argv[++i];
    else if (arg === "--root") opts.root = argv[++i];
    else if (arg === "--variant") opts.variant = argv[++i];
    else if (arg === "--lite") opts.variant = "lite";
    else if (arg === "--use-existing-node-modules") opts.useExistingNodeModules = true;
    else if (arg === "--expect-tag") opts.expectTag = argv[++i];
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  const variants = opts.variant === "all" ? ["full", "lite"] : [opts.variant ?? "full"];
  for (const variant of variants) {
    const result = await packageRelease({ ...opts, variant });
    console.log(
      `Packaged ${result.archivePath} (target=${result.target}, variant=${result.variant}, sha256: ${result.sha256})`,
    );
  }
}
