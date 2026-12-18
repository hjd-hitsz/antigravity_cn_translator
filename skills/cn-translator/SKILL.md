---
name: cn-translator
description: Use when the user wants to translate Antigravity conversation titles or live full execution/reasoning trajectories into Chinese, open the CN Translator side panel, batch-translate historical English titles, restore or lock original titles, or check for CN Translator plugin updates.
---

# CN Translator

Offline English → Chinese translator for Antigravity conversation titles and full execution/reasoning trajectories (`PLANNER_RESPONSE.thinking`, `update_focus`, and tool call summaries), powered by a local ONNX Marian-SSRU model.

## Workflow

1. **Open the panel**
   - Call `panel` (with optional `tab: "thoughts" | "titles" | "settings"` and `conversationId`) to open the right-hand Side Panel (`aux_pane`) or full-page dashboard.
   - The panel has three tabs: `轨迹`, `标题`, and `设置`.

2. **Translate / manage titles** (`titles` tool)
   - `action: "list"` lists conversations with translation status.
   - `action: "batch_translate"` with `dryRun: true` previews eligible English titles; without `dryRun` translates and writes them back via `ConversationService.UpdateConversation`.
   - `action: "translate"` translates a single conversation title (`force: true` to re-translate).
   - `action: "restore"` restores the original title and locks it (`locked: true`).
   - `action: "set_custom"` sets a custom title and locks it.
   - `action: "toggle_lock"` locks/unlocks automatic translation for a conversation.
   - `action: "set_auto"` toggles automatic translation of new English titles after each turn.
   - `ConversationService` credentials are automatically discovered from Antigravity's local daemon files (`~/.gemini/<appDataDir>/daemon/hub_*.json` or `ls_*.json`) and persisted to `ls-runtime.json`. In standalone environments without daemon discovery files, run `node <plugin-root>/scripts/hook-bridge.mjs --sync-runtime` inside an Antigravity terminal to sync credentials.

3. **Inspect trajectory translations & inline mode** (`thoughts` tool)
   - `action: "get"` returns pure-Chinese translated thinking steps, phase focus headings, and tool summaries for the active or given `conversationId`.
   - `action: "retranslate"` bypasses the disk cache and translates again.
   - `action: "clear_cache"` clears the translation cache.
   - `action: "get_inline_settings"` / `action: "set_inline_settings"` inspects or updates hook-based inline chat translation (`enabled`, `mode: "summary" | "full"`, `includeTools`), which injects `systemMessage.metadata.user_markdown` on `PostInvocation` with zero model tokens.

4. **Engine and updates**
   - `engine` (`status | prepare | restart | test_translate`) manages the local ONNX translation worker.
   - `update` (`check | install`) checks GitHub Releases and performs verified self-upgrade.
