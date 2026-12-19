# CN Translator (`antigravity-cn-translator`)

> **Archived / No longer maintained**
>
> Development of this project has stopped and this repository is archived as read-only.
>
> **[Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools)** already covers the core translation workflows this plugin was built for — including thinking/reasoning translation, step summary translation, and automatic new conversation title translation directly in the native Antigravity UI — so maintaining a separate plugin is no longer necessary.
>
> _Note on differences:_ Agy Powertools uses online free translation endpoints or custom AI APIs instead of this plugin's bundled offline local ONNX model (`weights/edge-en-zh`), and operates inline rather than providing a standalone MCP App panel for batch historical title translation and restore/lock management. Existing source code and GitHub Releases remain available as-is for reference.

---

Offline English → Chinese translator plugin for Antigravity. It translates **conversation titles** automatically and renders **live pure-Chinese translations of full execution & reasoning trajectories** (`PLANNER_RESPONSE.thinking`, `update_focus`, and tool call summaries) in the right-hand Side Panel (`aux_pane`) or full-page dashboard.

- **Zero API keys / zero token cost**: local ONNX Marian-SSRU Edge translation model running on CPU.
- **Linux x64 & Windows x64**: platform-specific native tokenizer binary, ONNX runtime weights, and release packages.
- **Automatic + batch title translation**: translates English titles via `ConversationService.UpdateConversation`, with original-title restore and per-conversation lock.
- **Full trajectory translation**: parses `transcript.jsonl` / `transcript_full.jsonl` (`PLANNER_RESPONSE.thinking`, `tool_calls[].args`, `update_focus`, and paired `GENERIC` outputs), preserves code/file paths/line ranges verbatim, caches translations on disk, and updates live.
- **Verified self-updater**: checks GitHub Releases (`hjd-hitsz/antigravity_cn_translator`), selects the archive for your platform, verifies `SHA256SUMS.txt`, and installs via `agy plugin install` (or atomic directory swap).

## Features

### 1. Full Trajectory Translation (`轨迹`)
- Official MCP App Side Panel (`aux_pane`) and full-page dashboard (`global`).
- Minimalist pure-Chinese timeline grouped by user turns and `update_focus` phases, with thinking summaries expanded by default.
- Translates reasoning summaries and English tool summaries (`run_command`, `manage_task`, `edit_file`, `search_web`, `invoke_subagent`, etc.) while keeping file reads (`settings.json #L1-18`) and code spans untouched, and shows paired non-zero exit codes.
- Priority queue (`high` for titles/focus/headings/tool summaries, `normal` for thinking bodies) and persistent LRU translation cache.

### 2. Conversation Title Management (`标题`)
- Toggle automatic translation of new English titles after each turn.
- Preview eligible English titles (`dryRun`) and batch-translate all historical English titles with one click.
- Per-conversation actions: translate, re-translate, restore original title & lock, lock/unlock, set custom title.
- Records `{ originalTitle, translatedTitle, locked, mode }` persistently in `$PLUGIN_DATA/title-translations.json`.

### 3. Engine & Updates (`设置`)
- Inspect model/tokenizer versions, weights path, platform, cache entries.
- Warm up, restart, clear cache, and run an interactive test translation.
- Check GitHub Releases and upgrade in-place with live progress, SHA-256 verification, and tar path-traversal/symlink protection.

## Installation

### From a GitHub Release archive

Download the archive for your platform from the [Releases](https://github.com/hjd-hitsz/antigravity_cn_translator/releases) page:

- **Full package (for new installations, includes offline translation model `weights/edge-en-zh`)**:
  - `antigravity-cn-translator-v<version>-linux-x64.tar.gz`
  - `antigravity-cn-translator-v<version>-win32-x64.tar.gz`
- **Lite update package (for existing users updating, excludes `weights/edge-en-zh`)**:
  - `antigravity-cn-translator-v<version>-linux-x64-lite.tar.gz`
  - `antigravity-cn-translator-v<version>-win32-x64-lite.tar.gz`

> The built-in self-updater automatically downloads the `-lite` package when valid local weights are already present, and falls back to the full package otherwise.

Fresh install (full package):

```bash
tar -xzf antigravity-cn-translator-v0.1.0-linux-x64.tar.gz
agy plugin install antigravity-cn-translator
```

On Windows (PowerShell):

```powershell
tar -xzf antigravity-cn-translator-v0.1.0-win32-x64.tar.gz
agy plugin install antigravity-cn-translator
```

Manual update (lite package, extract over your existing plugin directory so `weights/edge-en-zh` is preserved):

```bash
tar -xzf antigravity-cn-translator-v<version>-linux-x64-lite.tar.gz -C ~/.gemini/config/plugins
```

Restart Antigravity / the plugin MCP server after installation.

### From source

Weights live in a public ModelScope Git LFS submodule (`weights/edge-en-zh`). Clone with submodules:

```bash
git clone --recurse-submodules https://github.com/hjd-hitsz/antigravity_cn_translator.git
cd antigravity_cn_translator
git -C weights/edge-en-zh lfs install --local
git -C weights/edge-en-zh lfs pull
npm ci
npm run build
npm test
node scripts/smoke-engine.mjs
agy plugin install .
```

> Note: `onnxruntime-node` by default tries to download optional CUDA providers on Linux. This repository sets `ONNXRUNTIME_NODE_INSTALL=skip` in CI/release scripts; for local `npm ci`, run `ONNXRUNTIME_NODE_INSTALL=skip npm ci` (or keep the bundled `.npmrc`).

## Usage

After installing, open the panel from the Antigravity right-side `+` menu (**中文翻译**) or the left sidebar (**中文翻译**), or call the `panel` MCP tool.

The plugin registers:

- `panel` — open/refresh the Side Panel or full-page dashboard.
- `thoughts` — `get | retranslate | clear_cache` thinking summaries.
- `titles` — `list | translate | batch_translate | restore | set_custom | toggle_lock | set_auto`.
- `engine` — `status | prepare | restart | test_translate` (app UI only).
- `update` — `check | install` GitHub Releases updater (app UI only).

Hooks (`SessionStart`, `PreInvocation`, `PostInvocation`, `Stop`, `PreToolUse`) persist conversation metadata, ConversationService credentials, and title-check queue triggers without blocking the conversation.

## Architecture

- `src/engine/` — weight resolution (plugin `weights/edge-en-zh` → local `claudex-web` fallback), native tokenizer IPC, ONNX Marian-SSRU inference with sentence segmentation, priority worker, auto-restarting client.
- `native/tokenizer.c` — cross-platform C tokenizer bridge loading `libonnxruntime-genai.so` (Linux) or `onnxruntime-genai.dll` (Windows).
- `src/markdown-translator.ts` — `needsTranslation`, Markdown AST leaf translation preserving code/math/HTML, thought section extraction, title cleanup.
- `src/title-translator.ts` — debounced queue watcher, auto/batch/manual translation, lock/restore/custom title record store.
- `src/thought-translator.ts` — transcript/transcript_full resolver, heading-first translation, LRU disk cache.
- `src/updater.ts` / `src/updater-http.ts` — proxy-aware GitHub Releases updater with platform asset selection and strict verification.
- `ui/` — single-file MCP App dashboard (`esbuild` bundled) themed with Antigravity host variables.

## Development

```bash
npm ci
npm run typecheck
npm run build
npm test
npm run validate:plugin
npm run package:release -- --target linux-x64 --out-dir release-artifacts
```

## License

[Apache-2.0](./LICENSE). Model weights are distributed via the public ModelScope submodule `KokomiPai/Edge-Translator` (Microsoft Edge en→zh translation components).
