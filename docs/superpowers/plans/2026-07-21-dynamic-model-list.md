# 动态拉取 CodeBuddy 模型列表 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 Workbuddian 的模型选择列表从硬编码改为启动时从 CodeBuddy CLI `--help` 动态拉取，失败时回退到硬编码列表。

**Architecture:** 新增纯模块 `src/providers/codebuddy/models.ts` 负责执行 `--help` 并解析模型列表；`CodebuddyProvider` 持有 `availableModels` 状态并提供 getter/setter；`main.ts` 在 `onload()` 中后台异步拉取；`input.ts` 的模型菜单改从 provider 读取。

**Tech Stack:** TypeScript, Node.js `child_process.spawn`, Jest + ts-jest, esbuild.

## Global Constraints

- 插件支持 Windows + macOS；CLI 启动方式需按路径类型区分（`.cmd/.exe/.bat` 直接 spawn，脚本文件通过 `node` spawn）。
- 失败时静默回退到硬编码模型列表，不弹 Notice。
- 不阻塞 Obsidian 启动，拉取在后台完成。
- 不新增 npm 依赖。
- 所有源码改动需通过 `npm run build`（tsc + esbuild）和 `npm test`。

---

## File Structure

| File | Responsibility |
|------|----------------|
| `src/providers/codebuddy/models.ts`（新增） | 执行 `codebuddy --help`，解析 `--model` 行，返回模型列表或 fallback。 |
| `src/providers/codebuddy/index.ts`（修改） | 增加 `availableModels` 状态、`getAvailableModels()` / `setAvailableModels()`。 |
| `src/shared/cliOptions.ts`（修改） | 将 `MODEL_OPTIONS` 重命名为 `FALLBACK_MODEL_OPTIONS`，作为初始化与兜底。 |
| `src/features/chat/input.ts`（修改） | `openModelMenu` 改从 `view.api.getAvailableModels()` 读取模型列表。 |
| `src/main.ts`（修改） | 后台调用 `fetchModels()` 并刷新已打开视图。 |
| `tests/models.test.ts`（新增） | 测试 `parseModelList` 与 `fetchModels` 的解析成功 / CLI 失败 fallback。 |

---

### Task 1: 新增 `src/providers/codebuddy/models.ts`

**Files:**
- Create: `src/providers/codebuddy/models.ts`
- Test: `tests/models.test.ts`（在 Task 5 完整编写，本任务先写解析函数的测试断言）

**Interfaces:**
- Produces: `ModelListResult` 接口、`parseModelList(helpText: string): string[]`、`fetchModels(scriptPath: string): Promise<ModelListResult>`

- [ ] **Step 1: 创建模块并导出类型**

  在 `src/providers/codebuddy/models.ts` 写入：

  ```ts
  import { spawn, type SpawnOptions } from 'child_process';
  import { FALLBACK_MODEL_OPTIONS } from '../../shared/cliOptions';
  import { findNodeExecutable, isBareFallback, isWindowsWrapper, needsWindowsShell } from '../../utils/cliPath';

  export interface ModelListResult {
      models: string[];
      source: 'cli' | 'fallback';
  }
  ```

- [ ] **Step 2: 实现 `parseModelList`**

  继续在同一文件写入：

  ```ts
  export function parseModelList(helpText: string): string[] {
      const match = helpText.match(/--model\s+<model>[^\n]*Currently supported:\s*\(([^)]+)\)/i);
      if (!match) return [];
      return match[1]
          .split(',')
          .map(s => s.trim())
          .filter(s => s && s !== 'auto');
  }
  ```

- [ ] **Step 3: 实现 `fetchModels`**

  继续在同一文件写入：

  ```ts
  export async function fetchModels(scriptPath: string): Promise<ModelListResult> {
      const fallback: ModelListResult = {
          models: Object.keys(FALLBACK_MODEL_OPTIONS),
          source: 'fallback',
      };

      return new Promise((resolve) => {
          const procOptions: SpawnOptions = { stdio: ['ignore', 'pipe', 'pipe'] };
          if (needsWindowsShell(scriptPath)) {
              procOptions.shell = true;
          }

          let proc: ReturnType<typeof spawn>;
          if (isWindowsWrapper(scriptPath) || isBareFallback(scriptPath)) {
              proc = spawn(scriptPath, ['--help'], procOptions);
          } else {
              const nodeBin = findNodeExecutable() || 'node';
              proc = spawn(nodeBin, [scriptPath, '--help'], procOptions);
          }

          let stdout = '';
          let stderr = '';

          proc.stdout?.on('data', (d: Buffer) => { stdout += d.toString(); });
          proc.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });

          proc.on('error', () => resolve(fallback));

          proc.on('close', (code) => {
              if (code !== 0) {
                  resolve(fallback);
                  return;
              }
              const text = stdout || stderr;
              const models = parseModelList(text);
              if (models.length === 0) {
                  resolve(fallback);
              } else {
                  resolve({ models, source: 'cli' });
              }
          });
      });
  }
  ```

- [ ] **Step 4: Commit**

  ```bash
  git add src/providers/codebuddy/models.ts
  git commit -m "feat: 新增 codebuddy --help 模型列表解析模块"
  ```

---

### Task 2: 重命名 `MODEL_OPTIONS` 为 `FALLBACK_MODEL_OPTIONS`

**Files:**
- Modify: `src/shared/cliOptions.ts`
- Modify: `src/features/chat/input.ts`（import 名称）

**Interfaces:**
- Produces: 导出 `FALLBACK_MODEL_OPTIONS` 替代 `MODEL_OPTIONS`

- [ ] **Step 1: 修改 `src/shared/cliOptions.ts`**

  把：
  ```ts
  export const MODEL_OPTIONS: Record<string, string> = {
  ```
  改为：
  ```ts
  export const FALLBACK_MODEL_OPTIONS: Record<string, string> = {
  ```

  文件顶部的注释也同步更新：
  ```ts
  /** CodeBuddy CLI 可选模型白名单（与 `codebuddy --help` 的 --model 候选一致，用于 CLI 不可用时兜底） */
  ```

- [ ] **Step 2: 修改 `src/features/chat/input.ts` 的 import**

  把：
  ```ts
  import { MODEL_OPTIONS, PERMISSION_MODE_CHOICES, type PermissionMode } from '../../shared/cliOptions';
  ```
  改为：
  ```ts
  import { FALLBACK_MODEL_OPTIONS, PERMISSION_MODE_CHOICES, type PermissionMode } from '../../shared/cliOptions';
  ```

  同时把下面临时的 `Object.keys(MODEL_OPTIONS)` 引用也改成 `FALLBACK_MODEL_OPTIONS`（后续 Task 4 会彻底替换，但此处保持编译通过）：
  ```ts
  for (const id of ['auto', ...Object.keys(FALLBACK_MODEL_OPTIONS)]) {
  ```

- [ ] **Step 3: 验证没有遗漏引用**

  Run:
  ```bash
  grep -r "MODEL_OPTIONS" --include="*.ts" src/ tests/
  ```

  Expected: 无匹配。

- [ ] **Step 4: Commit**

  ```bash
  git add src/shared/cliOptions.ts src/features/chat/input.ts
  git commit -m "refactor: 重命名 MODEL_OPTIONS 为 FALLBACK_MODEL_OPTIONS"
  ```

---

### Task 3: 为 `CodebuddyProvider` 增加可用模型状态

**Files:**
- Modify: `src/providers/codebuddy/index.ts`

**Interfaces:**
- Consumes: `FALLBACK_MODEL_OPTIONS` 从 `src/shared/cliOptions.ts`
- Produces: `getAvailableModels(): string[]`、`setAvailableModels(models: string[]): void`、`getScriptPath(): string`

- [ ] **Step 1: 导入 fallback 列表**

  在 `src/providers/codebuddy/index.ts` 顶部添加：
  ```ts
  import { FALLBACK_MODEL_OPTIONS, type PermissionMode } from '../../shared/cliOptions';
  ```

  注意现有 import 是 `import { type PermissionMode } from '../../shared/cliOptions';`，合并为：
  ```ts
  import { FALLBACK_MODEL_OPTIONS, type PermissionMode } from '../../shared/cliOptions';
  ```

- [ ] **Step 2: 增加状态与方法**

  在 `CodebuddyProvider` 类中，字段区添加：
  ```ts
  private availableModels: string[] = Object.keys(FALLBACK_MODEL_OPTIONS);
  ```

  在 `setPermissionMode` 方法之后添加：
  ```ts
  setAvailableModels(models: string[]): void {
      this.availableModels = models;
  }

  getAvailableModels(): string[] {
      return this.availableModels;
  }

  getScriptPath(): string {
      return this.scriptPath;
  }
  ```

- [ ] **Step 3: 运行类型检查**

  Run:
  ```bash
  npm run build
  ```

  Expected: 通过。

- [ ] **Step 4: Commit**

  ```bash
  git add src/providers/codebuddy/index.ts
  git commit -m "feat: CodebuddyProvider 增加可用模型状态与脚本路径 getter"
  ```

---

### Task 4: 模型菜单从 provider 读取列表

**Files:**
- Modify: `src/features/chat/input.ts`

**Interfaces:**
- Consumes: `view.api.getAvailableModels()`

- [ ] **Step 1: 修改 `openModelMenu`**

  把 `openModelMenu` 函数体改为：
  ```ts
  export function openModelMenu(view: WorkbuddianChatView, btn: HTMLElement) {
      const menu = new Menu();
      const models = view.api.getAvailableModels();
      for (const id of ['auto', ...models]) {
          menu.addItem(item => item
              .setTitle(id)
              .setChecked(view.settings.model === id)
              .onClick(async () => {
                  view.settings.model = id;
                  view.api.setModel(id);
                  btn.setText(id);
                  await view.saveSettingsCallback();
              }));
      }
      const rect = btn.getBoundingClientRect();
      menu.showAtPosition({ x: rect.left, y: rect.bottom });
  }
  ```

- [ ] **Step 2: 清理不再使用的 import**

  把 import 中的 `FALLBACK_MODEL_OPTIONS` 移除（若 Task 2 已改，则改回）：
  ```ts
  import { PERMISSION_MODE_CHOICES, type PermissionMode } from '../../shared/cliOptions';
  ```

- [ ] **Step 3: 运行类型检查**

  Run:
  ```bash
  npm run build
  ```

  Expected: 通过。

- [ ] **Step 4: Commit**

  ```bash
  git add src/features/chat/input.ts
  git commit -m "feat: 模型下拉菜单从 CodebuddyProvider 读取可用模型"
  ```

---

### Task 5: `main.ts` 启动时后台拉取模型列表

**Files:**
- Modify: `src/main.ts`

**Interfaces:**
- Consumes: `fetchModels(scriptPath)` 从 `src/providers/codebuddy/models.ts`
- Produces: `refreshAvailableModels()` 私有方法

- [ ] **Step 1: 导入 `fetchModels`**

  在 `src/main.ts` 顶部添加：
  ```ts
  import { fetchModels } from './providers/codebuddy/models';
  ```

- [ ] **Step 2: 在 `onload()` 中启动后台拉取**

  在 `this.applySettingsToApi();` 之后插入：
  ```ts
  // 后台刷新可用模型列表，不阻塞启动；失败时保留硬编码兜底
  void this.refreshAvailableModels();
  ```

- [ ] **Step 3: 新增 `refreshAvailableModels` 方法**

  在 `applySettingsToApi()` 方法之后添加：
  ```ts
  private async refreshAvailableModels(): Promise<void> {
      try {
          const result = await fetchModels(this.api.getScriptPath());
          if (result.source === 'cli') {
              this.api.setAvailableModels(result.models);
              this.refreshOpenViews();
          }
      } catch (e) {
          bbError('[WB] 拉取模型列表失败:', e);
      }
  }
  ```

- [ ] **Step 4: 运行类型检查**

  Run:
  ```bash
  npm run build
  ```

  Expected: 通过。

- [ ] **Step 5: Commit**

  ```bash
  git add src/main.ts
  git commit -m "feat: 启动时后台拉取 CodeBuddy 可用模型列表"
  ```

---

### Task 6: 新增 `tests/models.test.ts`

**Files:**
- Create: `tests/models.test.ts`

**Interfaces:**
- Consumes: `parseModelList`, `fetchModels` 从 `src/providers/codebuddy/models.ts`

- [ ] **Step 1: Mock `child_process`**

  在 `tests/models.test.ts` 写入：
  ```ts
  import { parseModelList, fetchModels } from '../src/providers/codebuddy/models';
  import { FALLBACK_MODEL_OPTIONS } from '../src/shared/cliOptions';

  jest.mock('child_process', () => ({
      spawn: jest.fn(),
  }));

  import { spawn } from 'child_process';

  const mockedSpawn = spawn as jest.MockedFunction<typeof spawn>;
  ```

- [ ] **Step 2: 编写 `parseModelList` 测试**

  继续写入：
  ```ts
  describe('parseModelList', () => {
      it('parses model list from --help output', () => {
          const help = `
--model <model>                                  Model for the current session. Please provide the model ID. Currently supported: (auto, hy3, glm-5.2, glm-5.1, glm-5v-turbo, minimax-m3, kimi-k2.7, kimi-k2.6, deepseek-v4-flash, deepseek-v4-pro)
          `;
          expect(parseModelList(help)).toEqual([
              'hy3',
              'glm-5.2',
              'glm-5.1',
              'glm-5v-turbo',
              'minimax-m3',
              'kimi-k2.7',
              'kimi-k2.6',
              'deepseek-v4-flash',
              'deepseek-v4-pro',
          ]);
      });

      it('returns empty array when --model line is missing', () => {
          expect(parseModelList('some other help text')).toEqual([]);
      });

      it('excludes auto from the list', () => {
          const help = 'Currently supported: (auto, hy3)';
          expect(parseModelList(help)).toEqual(['hy3']);
      });
  });
  ```

- [ ] **Step 3: 编写 `fetchModels` 成功测试**

  继续写入：
  ```ts
  function makeMockProc(stdout: string, code: number | null) {
      const stdoutHandlers: Record<string, ((data: Buffer) => void)[]> = {};
      const eventHandlers: Record<string, ((...args: unknown[]) => void)[]> = {};

      return {
          stdout: {
              on: jest.fn((event: string, handler: (data: Buffer) => void) => {
                  stdoutHandlers[event] = stdoutHandlers[event] || [];
                  stdoutHandlers[event].push(handler);
              }),
          },
          stderr: {
              on: jest.fn(),
          },
          on: jest.fn((event: string, handler: (...args: unknown[]) => void) => {
              eventHandlers[event] = eventHandlers[event] || [];
              eventHandlers[event].push(handler);
          }),
          emit: (event: string, ...args: unknown[]) => {
              if (event === 'data') {
                  (stdoutHandlers['data'] || []).forEach(h => h(Buffer.from(stdout)));
              } else {
                  (eventHandlers[event] || []).forEach(h => h(...args));
              }
          },
      } as unknown as ReturnType<typeof spawn>;
  }

  describe('fetchModels', () => {
      beforeEach(() => {
          mockedSpawn.mockClear();
      });

      it('returns CLI models when --help succeeds', async () => {
          const help = '--model <model> ... Currently supported: (auto, hy3)';
          const proc = makeMockProc(help, 0);
          mockedSpawn.mockReturnValue(proc);

          const result = await fetchModels('codebuddy');
          expect(result.source).toBe('cli');
          expect(result.models).toEqual(['hy3']);
      });
  });
  ```

- [ ] **Step 4: 编写 `fetchModels` fallback 测试**

  继续写入：
  ```ts
      it('returns fallback models when CLI exits with non-zero', async () => {
          const proc = makeMockProc('', 1);
          mockedSpawn.mockReturnValue(proc);

          const result = await fetchModels('codebuddy');
          expect(result.source).toBe('fallback');
          expect(result.models).toEqual(Object.keys(FALLBACK_MODEL_OPTIONS));
      });

      it('returns fallback models when --help output has no model line', async () => {
          const proc = makeMockProc('some other help', 0);
          mockedSpawn.mockReturnValue(proc);

          const result = await fetchModels('codebuddy');
          expect(result.source).toBe('fallback');
          expect(result.models).toEqual(Object.keys(FALLBACK_MODEL_OPTIONS));
      });

      it('returns fallback models on spawn error', async () => {
          const proc = makeMockProc('', null);
          mockedSpawn.mockReturnValue(proc);

          const promise = fetchModels('codebuddy');
          proc.emit('error', new Error('ENOENT'));

          const result = await promise;
          expect(result.source).toBe('fallback');
          expect(result.models).toEqual(Object.keys(FALLBACK_MODEL_OPTIONS));
      });
  });
  ```

- [ ] **Step 5: 运行新增测试**

  Run:
  ```bash
  npx jest tests/models.test.ts
  ```

  Expected: 全部通过。

- [ ] **Step 6: Commit**

  ```bash
  git add tests/models.test.ts
  git commit -m "test: 模型列表解析与 fetchModels fallback"
  ```

---

### Task 7: 全量测试与构建验证

**Files:**
- 无新增/修改文件

- [ ] **Step 1: 运行完整测试套件**

  Run:
  ```bash
  npm test
  ```

  Expected: 全部通过，覆盖率不下降。

- [ ] **Step 2: 运行生产构建**

  Run:
  ```bash
  npm run build
  ```

  Expected: `tsc -noEmit` 与 esbuild 均通过，`main.js` 已更新。

- [ ] **Step 3: 确认 `main.js` 已更新**

  Run:
  ```bash
  git status --short
  ```

  Expected: `main.js` 显示为已修改（esbuild 重新生成）。

- [ ] **Step 4: Commit 构建产物**

  Run:
  ```bash
  git add main.js
  git commit -m "build: 更新 main.js"
  ```

---

## Self-Review

- **Spec coverage:**
  - 启动时后台拉取 → Task 5
  - `--help` 解析 → Task 1
  - 失败回退 → Task 1 `fetchModels` 与 Task 6 测试
  - UI 从 provider 读取 → Task 4
  - 测试覆盖 → Task 6
- **Placeholder scan:** 无 TBD/TODO/"稍后实现"；所有步骤含具体代码。
- **Type consistency:**
  - `fetchModels(scriptPath: string)` 在 Task 1 与 Task 5 一致。
  - `getAvailableModels()` / `setAvailableModels(models: string[])` 在 Task 3 与 Task 4 一致。
  - `FALLBACK_MODEL_OPTIONS` 在 Task 2 重命名后在 Task 1、Task 3、Task 6 中一致使用。

## Execution Handoff

Plan complete and saved to `docs/superpowers/plans/2026-07-21-dynamic-model-list.md`. Two execution options:

1. **Subagent-Driven (recommended)** - I dispatch a fresh subagent per task, review between tasks, fast iteration.
2. **Inline Execution** - Execute tasks in this session using executing-plans, batch execution with checkpoints.

Which approach?
