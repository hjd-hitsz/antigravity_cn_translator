import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const argv = process.argv.slice(2);
const skipWeightsCheck = argv.includes("--skip-weights-check");
const errors = [];
const check = (cond, msg) => {
  if (!cond) errors.push(msg);
};

for (const bad of ["AGENTS.md", "GEMINI.md", ".mcp.json", "mcp.json"]) {
  check(!fs.existsSync(path.join(root, bad)), `Root multi-tool file should not exist: ${bad}`);
}

const manifest = JSON.parse(fs.readFileSync(path.join(root, "plugin.json"), "utf8"));
const allowedManifestKeys = new Set([
  "$schema",
  "name",
  "displayName",
  "description",
  "version",
  "disabled",
  "logo",
  "suggestedPrompts",
  "skills",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
  "extensions",
]);
for (const key of Object.keys(manifest)) {
  check(allowedManifestKeys.has(key), `Unexpected key in plugin.json: ${key}`);
}
check(/^[a-z0-9]+(-[a-z0-9]+)*$/.test(manifest.name || ""), "plugin.json name must be kebab-case");
for (const req of ["displayName", "description", "version", "logo", "author", "license", "repository"]) {
  check(Boolean(manifest[req]), `plugin.json missing required field: ${req}`);
}
check(manifest.name === "antigravity-cn-translator", "plugin.json name must be antigravity-cn-translator");
check(manifest.license === "Apache-2.0", "plugin.json license must be Apache-2.0");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
check(pkg.name === "antigravity-cn-translator", "package.json name must be antigravity-cn-translator");
check(pkg.license === "Apache-2.0", "package.json license must be Apache-2.0");
check(
  manifest.version === pkg.version,
  `plugin.json version (${manifest.version}) must match package.json version (${pkg.version})`,
);
check(
  Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length > 0 && manifest.suggestedPrompts.length <= 3,
  "suggestedPrompts must contain 1-3 items",
);
check(fs.existsSync(path.join(root, manifest.logo || "")), `Missing logo file: ${manifest.logo}`);

const mcp = JSON.parse(fs.readFileSync(path.join(root, "mcp_config.json"), "utf8"));
check(Boolean(mcp.mcpServers && typeof mcp.mcpServers === "object"), "mcp_config.json missing mcpServers");
check(Boolean(mcp.mcpServers?.translator), "mcp_config.json missing mcpServers.translator");
for (const [key, cfg] of Object.entries(mcp.mcpServers || {})) {
  check(Boolean(cfg.command || cfg.serverUrl || cfg.url), `mcpServers.${key} missing command or url`);
  check(
    !("PLUGIN_ROOT" in (cfg.env || {})) && !("PLUGIN_DATA" in (cfg.env || {})),
    `mcpServers.${key}.env must not duplicate PLUGIN_ROOT/PLUGIN_DATA`,
  );
  if (key === "translator") {
    check(
      Array.isArray(cfg.args) && cfg.args.includes("${PLUGIN_ROOT}/dist/mcp-server.mjs"),
      "mcpServers.translator.args must include ${PLUGIN_ROOT}/dist/mcp-server.mjs",
    );
    check(
      cfg.env?.CN_TRANSLATOR_DATA_DIR === "${PLUGIN_DATA}",
      "mcpServers.translator.env.CN_TRANSLATOR_DATA_DIR must be ${PLUGIN_DATA}",
    );
    check(cfg.timeoutSeconds === -1, "mcpServers.translator.timeoutSeconds must be -1");
    for (const requiredTool of ["panel", "titles", "thoughts"]) {
      check(Boolean(cfg.tools?.[requiredTool]?.eager), `mcpServers.translator.tools.${requiredTool} should be eager`);
    }
    check(cfg.tools?.panel?.background === "off", "mcpServers.translator.tools.panel.background must be off");
  }
  for (const [toolName, toolCfg] of Object.entries(cfg.tools || {})) {
    if (toolCfg && typeof toolCfg === "object" && "background" in toolCfg && toolCfg.background !== undefined) {
      check(
        toolCfg.background === "off" || toolCfg.background === "always",
        `mcpServers.${key}.tools.${toolName}.background must be "off" or "always"`,
      );
    }
  }
}

const hooks = JSON.parse(fs.readFileSync(path.join(root, "hooks.json"), "utf8"));
check(Boolean(hooks["antigravity-cn-translator-bridge"]), "hooks.json missing antigravity-cn-translator-bridge group");
for (const [group, def] of Object.entries(hooks)) {
  check(def.enabled === true, `${group}.enabled must be true`);
  for (const ev of ["SessionStart", "PreInvocation", "PostInvocation", "Stop"]) {
    if (def[ev]) {
      check(
        Array.isArray(def[ev]) && def[ev].every((h) => typeof h.command === "string" && h.command.includes("hook-bridge.mjs")),
        `${group}.${ev} must be flat handler array calling hook-bridge.mjs`,
      );
    }
  }
  if (def.PreToolUse) {
    check(
      Array.isArray(def.PreToolUse) &&
        def.PreToolUse.every((m) => "matcher" in m && Array.isArray(m.hooks)),
      `${group}.PreToolUse must use { matcher, hooks } objects`,
    );
  }
}

const hookPath = path.join(root, "scripts", "hook-bridge.mjs");
check(fs.existsSync(hookPath), "Missing scripts/hook-bridge.mjs");
if (process.platform !== "win32") {
  const hookMode = fs.statSync(hookPath).mode & 0o111;
  check(hookMode !== 0, "scripts/hook-bridge.mjs must be executable (0755)");
}

const skillsDir = path.join(root, "skills");
check(fs.existsSync(skillsDir), "Missing skills directory");
if (fs.existsSync(skillsDir)) {
  for (const name of fs.readdirSync(skillsDir)) {
    const skillPath = path.join(skillsDir, name, "SKILL.md");
    check(fs.existsSync(skillPath), `Missing skills/${name}/SKILL.md`);
    if (!fs.existsSync(skillPath)) continue;
    const md = fs.readFileSync(skillPath, "utf8");
    const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    check(
      Boolean(m && new RegExp(`^name:\\s*${name}\\s*$`, "m").test(m[1])),
      `skills/${name}/SKILL.md frontmatter name must match folder`,
    );
  }
}

for (const built of ["dist/mcp-server.mjs", "dist/translation-worker.mjs", "dist/ui/dashboard.html"]) {
  check(fs.existsSync(path.join(root, built)), `Missing built artifact: ${built}`);
}

const platform = `${process.platform}-${process.arch}`;
if (platform === "linux-x64" || platform === "win32-x64") {
  const tokenizer = path.join(root, "bin", platform === "win32-x64" ? "tokenizer-win32-x64.exe" : "tokenizer-linux-x64");
  check(fs.existsSync(tokenizer), `Missing native tokenizer binary for ${platform}: ${path.relative(root, tokenizer)}`);
  if (process.platform !== "win32" && fs.existsSync(tokenizer)) {
    check((fs.statSync(tokenizer).mode & 0o111) !== 0, "bin/tokenizer-linux-x64 must be executable (0755)");
  }
}

if (!skipWeightsCheck) {
  const weightsDir = path.join(root, "weights", "edge-en-zh");
  const manifestPath = path.join(weightsDir, "manifest.json");
  check(fs.existsSync(manifestPath), "Missing weights/edge-en-zh/manifest.json (submodule not initialized?)");
  if (fs.existsSync(manifestPath)) {
    try {
      const wm = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const target = platform === "win32-x64" ? "win32-x64" : "linux-x64";
      const runtimeRel = wm.platforms?.[target]?.library || `runtime/${target}/${
        target === "win32-x64" ? "onnxruntime-genai.dll" : "libonnxruntime-genai.so"
      }`;
      const required = [
        "model/config.json",
        "model/genai_config.json",
        "model/tokenizer.json",
        "model/encoder.onnx",
        "model/decoder.onnx",
        runtimeRel,
      ];
      for (const rel of required) {
        check(fs.existsSync(path.join(weightsDir, rel)), `Missing weights file: ${rel}`);
      }
      if (wm.files) {
        for (const [rel, meta] of Object.entries(wm.files)) {
          if (typeof meta?.size !== "number") continue;
          if (rel.startsWith("runtime/") && !rel.startsWith(`runtime/${target}/`) && rel !== runtimeRel) continue;
          const full = path.join(weightsDir, rel);
          if (fs.existsSync(full)) {
            const size = fs.statSync(full).size;
            check(size === meta.size, `Weights file size mismatch: ${rel} (expected ${meta.size}, got ${size})`);
          }
        }
      }
    } catch (error) {
      errors.push(`Failed to parse weights manifest: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

if (errors.length > 0) {
  console.error("Plugin validation FAILED:\n- " + errors.join("\n- "));
  process.exit(1);
}
console.log("Plugin validation PASSED (0 errors, 0 warnings).");
