# CN Translator (`antigravity-cn-translator`)

> **已归档 / 停止维护**
>
> 本项目已停止开发，仓库已归档为只读状态。
>
> **[Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools)** 已经覆盖了本插件的核心使用场景——包括在 Antigravity 原生界面内直接进行思维过程翻译、步骤摘要翻译，以及新会话标题自动翻译——因此不再需要继续单独开发和维护本插件。
>
> _差异说明：_ Agy Powertools 使用在线免费翻译接口或自定义 AI 模型接口，而非本插件内置的本地离线 ONNX 模型（`weights/edge-en-zh`）；其翻译直接内嵌于原生界面，不提供本插件独立的 MCP App 侧边栏面板、历史标题批量翻译及还原/锁定管理表。现有源代码与 GitHub Releases 仅作存档保留。

---

Antigravity 离线英译中插件：自动将英文**对话标题**翻译为中文，并在右侧边栏面板（`aux_pane`）或全页仪表盘中实时翻译**完整调用与推理轨迹**（`PLANNER_RESPONSE.thinking`、阶段聚焦 `update_focus` 与工具调用摘要）。

- **完全离线、零 API Key、零 Token 成本**：本地 CPU ONNX Marian-SSRU Edge 翻译模型。
- **同时支持 Linux x64 与 Windows x64**：按平台提供原生分词器、ONNX 运行时库与独立发行包。
- **标题自动翻译 + 批量翻译**：通过 `ConversationService.UpdateConversation` 写回中文标题，支持一键还原原始标题并锁定、单条重译与自定义标题。
- **完整轨迹实时翻译**：解析 `transcript.jsonl` / `transcript_full.jsonl`（思考过程、`tool_calls[].args` 与配对 `GENERIC` 执行结果），保留代码块/行内代码/文件路径/行号，磁盘 LRU 缓存增量翻译。
- **可验证的页内自更新**：读取 GitHub Releases，按当前平台选择发行包，校验 `SHA256SUMS.txt`，优先通过 `agy plugin install`（失败回退原子目录替换）安装。

## 功能特性

### 1. 轨迹翻译（`轨迹`）
- 官方 MCP App 侧边栏面板（`aux_pane`）+ 全页面板（`global`）。
- 极简纯中文时间线：按提问 Turn 与阶段聚焦（`update_focus`）分组，思维链摘要默认展开。
- 自动翻译英文思考正文与工具摘要（`run_command`、`manage_task`、`edit_file`、`search_web`、`invoke_subagent` 等），无需翻译的文件阅读（如 `settings.json #L1-18`）原样保留，并关联显示非零退出码。
- 优先队列（标题、阶段聚焦、思考小标题与工具摘要 `high` 优先于正文 `normal`），持久化 LRU 缓存。

### 2. 标题管理（`标题`）
- 开关控制「新对话自动中文标题」：每轮对话结束后防抖 2 秒检查，英文标题自动翻译并写回。
- 预览待翻译（dry-run）与「一键翻译全部英文标题」。
- 单条操作：翻译 / 重译 / 还原并锁定 / 锁定 / 解锁 / 自定义改名并锁定。
- 在 `$PLUGIN_DATA/title-translations.json` 持久化 `{ originalTitle, translatedTitle, locked, mode }`。

### 3. 引擎与更新（`设置`）
- 查看模型版本、分词器版本、权重路径、当前平台、缓存条数。
- 预热模型 / 重启引擎 / 清空缓存 / 翻译测试框。
- GitHub Releases 检测与一键升级（实时进度条、SHA-256 校验、tar 路径穿越与软链拦截）。

## 安装

### 使用 GitHub Release 发行包

在 [Releases](https://github.com/hjd-hitsz/antigravity_cn_translator/releases) 页面下载对应平台压缩包：

- **完整包（供新用户首次安装，包含离线翻译模型 `weights/edge-en-zh`）**：
  - `antigravity-cn-translator-v<version>-linux-x64.tar.gz`
  - `antigravity-cn-translator-v<version>-win32-x64.tar.gz`
- **轻量更新包（供老用户更新使用，不含翻译模型 `weights/edge-en-zh`）**：
  - `antigravity-cn-translator-v<version>-linux-x64-lite.tar.gz`
  - `antigravity-cn-translator-v<version>-win32-x64-lite.tar.gz`

> 插件内置的页内自更新会在检测到本地已有完整模型权重时自动优先下载 `-lite` 更新包；若本地缺少模型则自动下载完整包。

首次安装（完整包）：

```bash
tar -xzf antigravity-cn-translator-v0.1.0-linux-x64.tar.gz
agy plugin install antigravity-cn-translator
```

Windows（PowerShell）：

```powershell
tar -xzf antigravity-cn-translator-v0.1.0-win32-x64.tar.gz
agy plugin install antigravity-cn-translator
```

手动覆盖更新（轻量包，直接解压覆盖已有插件目录以保留 `weights/edge-en-zh`）：

```bash
tar -xzf antigravity-cn-translator-v<version>-linux-x64-lite.tar.gz -C ~/.gemini/config/plugins
```

安装或更新后重启 Antigravity 或重启插件的 MCP 服务。

### 从源码构建

权重存放于公开的 ModelScope Git LFS 子模块 `weights/edge-en-zh`（`KokomiPai/Edge-Translator`）：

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

> 说明：Linux 下 `onnxruntime-node` 默认会尝试下载可选 CUDA Provider；本仓库在 CI/Release 脚本中设置了 `ONNXRUNTIME_NODE_INSTALL=skip`。本地执行 `npm ci` 时建议使用 `ONNXRUNTIME_NODE_INSTALL=skip npm ci`（仓库内 `.npmrc` 已默认跳过）。

## 使用方式

安装后，在 Antigravity 右侧 `+` 菜单选择「中文翻译」，或左侧栏打开「中文翻译」全页面板；也可以让 Agent 调用 `panel` 工具打开。

插件注册的 MCP 工具：

- `panel`：打开/刷新侧边栏或全页仪表盘。
- `thoughts`：`get | retranslate | clear_cache` 获取/重译/清空思维链译文。
- `titles`：`list | translate | batch_translate | restore | set_custom | toggle_lock | set_auto`。
- `engine`：`status | prepare | restart | test_translate`（仅面板可见）。
- `update`：`check | install`（仅面板可见）。

Hook（`SessionStart`、`PreInvocation`、`PostInvocation`、`Stop`、`PreToolUse`）负责持久化会话上下文、ConversationService 凭据并写入标题检查队列，均非阻塞（`<20ms`）。

## 架构说明

- `src/engine/`：权重解析（插件 `weights/edge-en-zh` → 本地 `claudex-web` 回退）、分词器 IPC、ONNX Marian-SSRU 推理与分句、优先级 Worker、崩溃自动重启 Client。
- `native/tokenizer.c`：跨平台 C 分词器桥接，Linux 加载 `libonnxruntime-genai.so`，Windows 加载 `onnxruntime-genai.dll`。
- `src/markdown-translator.ts`：`needsTranslation`、Markdown AST 叶子翻译（保护代码/数学/HTML）、思维链分段、标题清理。
- `src/title-translator.ts`：队列监听、自动/批量/手动翻译、锁定/还原/自定义标题持久化。
- `src/thought-translator.ts`：`transcript.jsonl` / `transcript_full.jsonl` 解析、标题优先翻译、LRU 磁盘缓存。
- `src/updater.ts` / `src/updater-http.ts`：兼容代理的 GitHub Releases 平台化自更新与严格安全校验。
- `ui/`：`esbuild` 打包的单文件 MCP App 仪表盘，适配 Antigravity 浅/深色主题。

## 开发与测试

```bash
npm ci
npm run typecheck
npm run build
npm test
npm run validate:plugin
npm run package:release -- --target linux-x64 --out-dir release-artifacts
```

## 许可证

[Apache-2.0](./LICENSE)。模型权重通过公开 ModelScope 子模块 `KokomiPai/Edge-Translator` 分发（Microsoft Edge 英→中翻译组件）。
