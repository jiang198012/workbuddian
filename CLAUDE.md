# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Workbuddian is a **desktop-only Obsidian community plugin** (`isDesktopOnly: true`, Obsidian ≥ 1.7.2) that embeds a local AI agent CLI as a chat agent inside a vault. There are three backends: **CodeBuddy** (the official CLI only), **Hermes Agent**, and an experimental generic one for any other ACP agent. Its UI references Claudian (MIT). Windows + macOS only; Linux is unsupported. Logs are prefixed `[WB]`.

## Commands

```bash
npm install            # required first — node_modules is not checked in
npm run dev            # esbuild watch build (rebuilds main.js on save)
npm run build          # tsc -noEmit typecheck THEN esbuild production bundle
npm test               # jest --coverage
npm run test:watch     # jest watch mode
npx jest tests/manager.test.ts     # run a single test file
npx jest -t "substring of test name"   # run tests matching a name
```

`npm run build` runs `tsc -noEmit -skipLibCheck` purely as a typecheck gate — the actual bundle is produced by esbuild, not tsc. There is no separate lint step.

## Build & distribution model

- Entry point `src/main.ts` (default export `WorkbuddianPlugin`) is bundled by `esbuild.config.mjs` into a single **`main.js` at the repo root**. `obsidian`, `electron`, CodeMirror packages, and Node builtins are marked `external`.
- **`main.js` is committed** — `.gitignore` ignores all `*.js` but re-includes `!main.js`. The distributable plugin is the three files `main.js` + `manifest.json` + `styles.css`. When you change source, the committed `main.js` is only correct after a build.
- `package.json`, `package-lock.json`, `manifest.json` and `versions.json` all carry the release version and must agree; the release workflow fails if the tag differs from `manifest.json`. `version-bump.mjs` (via `npm version`) syncs `manifest.json` + `versions.json`.

## Architecture

Layered, single-responsibility modules under `src/`. The flow of a message: `features/chat/input.ts` → `core/context/assembleContext.ts` → the backend's provider (built on `providers/acp`, one persistent process) → streams `StreamChunk`s back into the DOM and into `core/session/manager.ts` for persistence.

- **`providers/acp/` — the shared ACP engine.** `AcpProvider.sendMessage()` is an **async generator** over a single long-lived agent process (stdio ndjson JSON-RPC, multi-session). Its contract is `StreamChunk { type: 'thinking'|'text'|'tool'|'error'|'done' }`, with errors thrown, not yielded. Everything that differs between backends (CLI path, spawn arguments, mode names, how forking works) lives in an `AcpBackendProfile` (`profile.ts`); add backend differences there instead of branching in the engine. Pure Node, no Obsidian imports: `client.ts` (lazy spawn + handshake + failure tiers + id-matched request dispatch + death detection), `session.ts` (per-session state machine `idle → prompting → (awaitingPermission → prompting)* → idle`, lazy `session/load`/`session/new` with `Conversation.acpSessionId` write-back, `SessionRegistry`), `events.ts` (ACP `session/update` → `StreamChunk` pure mapping), `permission.ts` (`session/request_permission` → approval-card data pure mapping). Permission/usage/config flow via side-channel callbacks (`onPermissionRequest`/`onUsage`/`onConfigUpdate` registered per conversation key by the view); `cancel(sessionId?)` is targeted per session (dual-panel safe); process death fails in-flight turns and the next send auto-restarts + `session/load`s context back.

- **`providers/codebuddy/` — CodeBuddy and WorkBuddy.** `CodebuddyProvider` is a thin subclass of `AcpProvider`. The official CLI runs over stdio. WorkBuddy's bundled CLI is blocked in `AcpClient.ensureStarted()`: on 2026-12-27, one chat message through the WorkBuddy account made the server sign WorkBuddy out within seconds (Chinese edition 5.13.2, twice). The same day, the official CLI with the same account signed both out after about 30 seconds while WorkBuddy was running, and worked for 6 minutes, paid model included, once WorkBuddy had quit. So one account apparently cannot be used in two programs at once. `workbuddySidecar.ts`, `workbuddyNative.ts` and the files they use are therefore unreachable. Never test that route with a real account without asking the user first, and do not disguise the plugin as an official client to get around the limit.

- **`providers/hermes/` — Hermes Agent.** `HermesProvider` chooses between local ACP (`HermesAcpProvider`) and an HTTP lite mode (`HermesHttpProvider`). Lite mode has no approval cards, so with a local gateway it is used only after the user confirms; never switch to it automatically.

- **`providers/generic/` — any other ACP agent.** `GenericAcpProvider` runs the user's start command (presets in `shared/acpAgents.ts`). Its profile sets `standard` (`providers/acp/standard.ts`), which makes the engine follow the ACP spec strictly: restore only by the advertised method, never reload a live session, and set modes and models only from what the agent advertises. CodeBuddy and Hermes must not use `standard`; they depend on the engine's workarounds. A missing permission mode may only fall back to a stricter one; if the agent offers no plan mode, or no mode known to ask, the send must be blocked unless the user chose Full access. Approval cards for these agents must show every argument, and must not take their name or type from arguments, which the model writes.

- **`utils/cliPath.ts` — cross-platform auto-discovery.** `resolveCodebuddyPath()` and `findNodeExecutable()` probe a long list of Windows/macOS install locations (npm global, PATH, Homebrew, nvm/volta, WorkBuddy's bundled CLI and Node). The official CodeBuddy CLI always wins over WorkBuddy's. When nothing is found, the CLI path is `''` (reported as not installed), while Node falls back to the bare string `'node'` so the OS resolves it via PATH. This is pure Node (`fs`/`path`/`process`) with no Obsidian imports.

- **`core/session/manager.ts` — `ConversationManager`.** In-memory `Map<id, Conversation>` with a `persistCallback` wired up in `main.ts` (writes through Obsidian's `saveData`). Note the deliberate design: **one shared manager instance backs both the sidebar view and the main-pane view** (created once in `onload`) so the two panels never clobber each other's state with stale snapshots. Views therefore track their own `activeConvId` and read via `getById()`, NOT the manager's internal `getActive()`. `hasConversations()` lets a second view reuse already-loaded memory instead of re-reading from disk.

- **`core/context/assembleContext.ts` — prompt assembly.** `assembleContextText()` composes the user text with optional blocks separated by `---`: vault-path preamble (when `injectVaultContext`), current-note link (when `injectCurrentNoteLink`), and an `@`-reference block. Pure function, unit-tested.

- **`features/chat/` — the Obsidian view layer.** `view.ts` (`WorkbuddianChatView extends ItemView`, `VIEW_TYPE_CHAT = "workbuddian-panel"`) builds the DOM; `input.ts` owns `sendMessage()` (the streaming loop that mutates the assistant bubble live and calls `manager.updateMessage(..., skipSave=true)` during the stream, then `manager.flush()` once at the end); `render.ts` renders messages via Obsidian's `MarkdownRenderer`; `tabs.ts` handles tab bar, rename, delete, search, and the export context menu. The model picker lists what the ACP handshake reports (`session/new` result); before it, only the profile's `fallbackModels` are offered.

- **`shared/` — pure helpers.** `atReferences.ts` parses `@[[note]]` references; `export.ts` formats a conversation as Markdown; `wordDiff.ts` does minimal inline (prefix/suffix-trim) diffs for the word-level highlighting in tool diff blocks and approval-card edit previews.

- **`types/index.ts` — shared types + safety + migration.** Type guards (`isObject`/`getString`/`getNumber`/`getBoolean`), `generateId`, and the **settings migration pipeline**: `normalizePersistedData()` (splits `{ conversations, settings }`) and `migrateSettings()` (upgrades to `CURRENT_SETTINGS_VERSION`, filling defaults for missing/invalid fields). Always route persisted data through these — raw `loadData()` output is untrusted.

- **`features/settings/tab.ts`** — settings UI. Hosts the MCP servers / custom agents JSON settings (injected into `session/new|load` and the CLI's `--agents` spawn flag respectively) and the `thoughtLevel` dropdown (per-session `session/set_config_option`). Chat extras on top of the v2 base: conversation forking via the tab context menu (`/branch` + `newSessionId` capture for CodeBuddy, the `session/fork` RPC for Hermes), native image content blocks for in-vault image attachments (base64 `{type:'image'}` prompt blocks instead of path injection), and Bash terminal output blocks from completed `rawOutput`.

`core/providers`, `core/runtime`, `core/security` and `style` contain only a `.gitkeep`; they are placeholders for the roadmap (`ROADMAP.md`), not live code.

## Testing conventions

- Jest + ts-jest (`jest.config.js`, `testEnvironment: node`). Coverage is on by default.
- **Tests deliberately cover only the Obsidian-free logic modules** — `providers`, `utils`, `core`, `shared`, `types`, `i18n`. There is **no `moduleNameMapper` for `obsidian`**, so any module that `import ... from 'obsidian'` (`main.ts`, everything in `features/`, `shared/icon.ts`, `shared/configEvents.ts`) is untestable as-is and no test imports it. `tests/mocks/obsidian.ts` exists but is currently unreferenced.
- **Keep new logic testable by keeping it out of `obsidian`-importing files** — put pure logic in `core`/`shared`/`utils`/`types` and have the view layer call into it, mirroring the existing split (e.g. `input.ts` delegates to `assembleContext.ts` and `atReferences.ts`).
- `tests/acpClient.test.ts` mocks `child_process` (`jest.mock('child_process')`) to drive the ACP transport without a real CLI; `tests/api.test.ts` / `tests/providerCallbacks.test.ts` instead mock `providers/acp/client` (shared harness: `tests/helpers/fakeAcpClient.ts`) to pin the generator contract. `scripts/acp-smoke.mjs` runs a manual regression against the real CLI (not part of jest).

### 更新 Obsidian 市场
1. 在浏览器登录 `https://community.obsidian.md/account/plugins/workbuddian`。
2. 点击右上角 **⋯ → Check for new releases**。
3. 等待市场扫描完成，Reviews 中对应版本显示 **Completed**。
4. 确认 **Current release** 的版本号已更新。

## Obsidian 插件发布规则

### 发版前检查

1. 读取当前项目的发布说明、`package.json`、`manifest.json`、`versions.json` 和 `.github/workflows/release.yml`，确认本次发布范围、版本和工作流行为，不沿用文档中的历史版本号。
2. 发版前执行 `npm test` 和 `npm run build`，确认测试通过、类型检查与生产构建成功；检查 `main.js`、`manifest.json`、`styles.css` 与本次代码对应。
3. 确认 `manifest.json` 的 `version` 为本次版本，`minAppVersion` 满足实际使用的 Obsidian API 最低要求，`isDesktopOnly` 符合产品需求；API 最低版本按当前官方文档核实，不硬编码旧示例值。

### GitHub Release

1. 普通推送仅限用户授权的 GitHub 分支。先检查 `git remote get-url --push --all origin` 只有本项目的 GitHub 目标。发布版本、推送标签和更新市场需另行授权。
2. 推送前核对实际远程地址、发布分支、版本及分支和标签推送的授权；本项目 GitHub 仓库为 `jiang198012/workbuddian`，执行时仍以实际远程配置核实，不套用其他项目仓库或历史分支名。
3. 创建 annotated tag；标签必须与 `manifest.json` 的 `version` 完全一致，不加 `v` 前缀。推送前检查同名标签，推送后逐个核对实际目标远程的引用及其指向的提交。
4. 发布前读取 `.github/workflows/release.yml` 的实际触发条件、构建、测试和发布步骤；由工作流自动发布时，等待本次运行完成，并核验实际 Release，不能仅凭标签已推送就认定发布成功。
5. 使用 `gh release view` 核对本次 Release，确认直接附带 `main.js`、`manifest.json`、`styles.css` 三个资产且与本次版本一致，不以源码压缩包代替插件资产。
6. 按发布工作流生成并核验构建证明。本项目工作流对 `main.js`、`styles.css` 生成证明；下载本次资产后使用 `gh attestation verify` 核验。调用前确认当前 CLI 参数、仓库和 signer workflow，签名工作流应指向本项目的 `.github/workflows/release.yml`，不硬编码旧 action 版本。

### 常见问题

- Release tag 与 `manifest.json` 版本不一致：先核实发布状态、引用关系和影响，再按授权修复，不默认删除标签或 Release。
- `minAppVersion` 不满足 API 要求：核实实际最低版本，并同步修正兼容性声明。
- 设置页标题：按项目约定使用 `new Setting(containerEl).setName(...).setHeading()`；使用前核实当前 API 的适用性，避免直接 `createEl("h3")` 导致审核问题。
- 缺少构建证明：先检查项目发布要求和工作流，再修正生成与上传步骤。
