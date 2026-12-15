---
name: cn-translator
description: Use when the user wants to translate Antigravity conversation titles or live chain-of-thought thinking summaries into Chinese, open the CN Translator side panel, batch-translate historical English titles, restore or lock original titles, or check for CN Translator plugin updates.
---

# CN Translator

Offline English → Chinese translator for Antigravity conversation titles and live `PLANNER_RESPONSE.thinking` summaries, powered by a local ONNX Marian-SSRU model.

## Workflow

1. **Open the panel**
   - Call `panel` (with optional `tab: "thoughts" | "titles" | "settings"` and `conversationId`) to open the right-hand Side Panel (`aux_pane`) or full-page dashboard.
   - The panel has three tabs: `思维链翻译`, `标题管理`, and `引擎与更新`.

2. **Translate / manage titles** (`titles` tool)
   - `action: "list"` lists conversations with translation status.
   - `action: "batch_translate"` with `dryRun: true` previews eligible English titles; without `dryRun` translates and writes them back via `ConversationService.UpdateConversation`.
   - `action: "translate"` translates a single conversation title (`force: true` to re-translate).
   - `action: "restore"` restores the original title and locks it (`locked: true`).
   - `action: "set_custom"` sets a custom title and locks it.
   - `action: "toggle_lock"` locks/unlocks automatic translation for a conversation.
   - `action: "set_auto"` toggles automatic translation of new English titles after each turn.
   - `ConversationService` credentials are automatically discovered from Antigravity's local daemon files (`~/.gemini/<appDataDir>/daemon/hub_*.json` or `ls_*.json`) and persisted to `ls-runtime.json`. In standalone environments without daemon discovery files, run `node <plugin-root>/scripts/hook-bridge.mjs --sync-runtime` inside an Antigravity terminal to sync credentials.

3. **Inspect thinking translations** (`thoughts` tool)
   - `action: "get"` returns translated `PLANNER_RESPONSE` thinking steps for the active or given `conversationId`.
   - `action: "retranslate"` bypasses the disk cache and translates again.
   - `action: "clear_cache"` clears the translation cache.

4. **Engine and updates**
   - `engine` (`status | prepare | restart | test_translate`) manages the local ONNX translation worker.
   - `update` (`check | install`) checks GitHub Releases and performs verified self-upgrade.
