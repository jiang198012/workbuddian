# 用户消息显示附件文件名标签 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让用户发送带附件的消息后，对话气泡中显示附件文件名标签，便于识别。

**Architecture:** 扩展 `ChatMessage` 增加可选 `attachments` 字段保存文件名；`ConversationManager.addMessage` 接受附件参数；发送流程在创建用户消息时传入附件名；渲染层对用户消息追加附件标签行；样式通过 `styles.css` 控制。

**Tech Stack:** TypeScript, Obsidian API, Jest + ts-jest, esbuild.

## Global Constraints

- 插件支持 Windows + macOS；代码中的路径处理需兼容 `/` 与 `\`。
- 不污染用户消息正文，不影响标题生成、搜索、导出。
- 旧消息（无 `attachments` 字段）必须正常渲染。
- 不新增 npm 依赖。
- 所有源码改动需通过 `npm run build`（tsc + esbuild）和 `npm test`。
- `main.js` 为提交产物，source 变更后必须重新构建。

---

## File Structure

| File | Responsibility |
|------|----------------|
| `src/types/index.ts` | 为 `ChatMessage` 增加可选 `attachments?: string[]` 字段。 |
| `src/core/session/manager.ts` | 让 `addMessage` 接受可选 `attachments` 参数并写入消息对象。 |
| `src/features/chat/input.ts` | 发送用户消息时把 `view.attachments` 的文件名传入 `addMessage`。 |
| `src/features/chat/render.ts` | 对用户消息渲染附件文件名标签行。 |
| `styles.css` | 新增附件标签的样式。 |
| `tests/manager.test.ts` | 补充 `addMessage` 带附件的单元测试。 |

---

### Task 1: 扩展 `ChatMessage` 类型

**Files:**
- Modify: `src/types/index.ts:4-10`

**Interfaces:**
- Produces: `ChatMessage.attachments?: string[]`

- [ ] **Step 1: 修改 `ChatMessage` 接口**

  把：
  ```ts
  export interface ChatMessage {
      id: string;
      role: 'user' | 'assistant';
      content: string;
      timestamp: number;
      isError?: boolean;
  }
  ```
  改为：
  ```ts
  export interface ChatMessage {
      id: string;
      role: 'user' | 'assistant';
      content: string;
      timestamp: number;
      isError?: boolean;
      attachments?: string[];
  }
  ```

- [ ] **Step 2: 运行类型检查**

  Run:
  ```bash
  npm run build
  ```

  Expected: 通过。

- [ ] **Step 3: Commit**

  ```bash
  git add src/types/index.ts
  git commit -m "feat: ChatMessage 增加可选 attachments 字段"
  ```

---

### Task 2: `ConversationManager.addMessage` 支持附件

**Files:**
- Modify: `src/core/session/manager.ts:124-144`

**Interfaces:**
- Consumes: `ChatMessage.attachments` 从 `src/types/index.ts`
- Produces: `addMessage(convId, role, content, attachments?)`

- [ ] **Step 1: 修改 `addMessage` 签名与实现**

  把：
  ```ts
  addMessage(convId: string, role: 'user' | 'assistant', content: string): ChatMessage | null {
  ```
  改为：
  ```ts
  addMessage(convId: string, role: 'user' | 'assistant', content: string, attachments?: string[]): ChatMessage | null {
  ```

  在创建 `ChatMessage` 对象处，把：
  ```ts
  const msg: ChatMessage = {
      id: generateId(),
      role,
      content,
      timestamp: Date.now()
  };
  ```
  改为：
  ```ts
  const msg: ChatMessage = {
      id: generateId(),
      role,
      content,
      timestamp: Date.now()
  };
  if (attachments && attachments.length > 0) {
      msg.attachments = attachments;
  }
  ```

- [ ] **Step 2: 运行现有测试**

  Run:
  ```bash
  npx jest tests/manager.test.ts
  ```

  Expected: 全部通过。

- [ ] **Step 3: Commit**

  ```bash
  git add src/core/session/manager.ts
  git commit -m "feat: ConversationManager.addMessage 支持 attachments 参数"
  ```

---

### Task 3: 发送流程传入附件文件名

**Files:**
- Modify: `src/features/chat/input.ts:331-333`

**Interfaces:**
- Consumes: `manager.addMessage(..., attachments)` 从 Task 2
- Consumes: `fileBasename` 从 `src/shared/attachments`

- [ ] **Step 1: 修改 `sendText` 中创建用户消息的调用**

  把：
  ```ts
  view.manager.addMessage(convId, 'user', text);
  ```
  改为：
  ```ts
  const attachmentNames = view.attachments.map(fileBasename);
  view.manager.addMessage(convId, 'user', text, attachmentNames);
  ```

  注意：此修改必须在 `buildAttachmentBlock(view.attachments)` 之后、清空 `view.attachments` 之前执行。当前代码顺序已满足（清空逻辑在第 369 行附近）。

- [ ] **Step 2: 运行类型检查**

  Run:
  ```bash
  npm run build
  ```

  Expected: 通过。

- [ ] **Step 3: Commit**

  ```bash
  git add src/features/chat/input.ts
  git commit -m "feat: 发送用户消息时保存附件文件名"
  ```

---

### Task 4: 渲染用户消息附件标签

**Files:**
- Modify: `src/features/chat/render.ts:1-44`

**Interfaces:**
- Consumes: `ChatMessage.attachments` 从 Task 1

- [ ] **Step 1: 导入 `setIcon`**

  确认文件顶部已有 `import { MarkdownRenderer, setIcon } from 'obsidian';`。如已存在则无需改动。

- [ ] **Step 2: 修改 `renderMessage` 的用户消息分支**

  把 `renderMessage` 中的：
  ```ts
  } else {
      bubble.createSpan({ text: msg.content });
  }
  ```
  改为：
  ```ts
  } else {
      if (msg.attachments && msg.attachments.length > 0) {
          const attachmentsRow = bubble.createDiv({ cls: 'workbuddian-message-attachments' });
          for (const name of msg.attachments) {
              const chip = attachmentsRow.createDiv({ cls: 'workbuddian-attachment-chip' });
              setIcon(chip.createSpan({ cls: 'workbuddian-attachment-chip-icon' }), 'paperclip');
              chip.createSpan({ cls: 'workbuddian-attachment-chip-name', text: name });
          }
      }
      bubble.createSpan({ text: msg.content });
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
  git add src/features/chat/render.ts
  git commit -m "feat: 用户消息气泡渲染附件文件名标签"
  ```

---

### Task 5: 添加附件标签样式

**Files:**
- Modify: `styles.css`

**Interfaces:**
- Produces: `.workbuddian-message-attachments`, `.workbuddian-attachment-chip`, `.workbuddian-attachment-chip-icon`, `.workbuddian-attachment-chip-name`

- [ ] **Step 1: 在 `styles.css` 末尾追加样式**

  ```css
  /* ===== 消息附件标签 ===== */
  .workbuddian-message-attachments {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 6px;
  }

  .workbuddian-attachment-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border-radius: 4px;
      background: var(--background-modifier-form-field);
      font-size: 0.85em;
      color: var(--text-muted);
  }

  .workbuddian-attachment-chip-icon svg {
      width: 12px;
      height: 12px;
  }
  ```

- [ ] **Step 2: Commit**

  ```bash
  git add styles.css
  git commit -m "style: 附件文件名标签样式"
  ```

---

### Task 6: 补充单元测试

**Files:**
- Modify: `tests/manager.test.ts`

**Interfaces:**
- Consumes: `addMessage(..., attachments)` 从 Task 2

- [ ] **Step 1: 在 `tests/manager.test.ts` 中找到 `addMessage` 的 describe 块并追加测试**

  追加：
  ```ts
  it('stores attachments when provided', () => {
      const conv = manager.createConversation();
      const msg = manager.addMessage(conv.id, 'user', 'hello', ['doc.pdf', 'img.png']);
      expect(msg).not.toBeNull();
      expect(msg!.attachments).toEqual(['doc.pdf', 'img.png']);
  });

  it('does not include attachments field when none provided', () => {
      const conv = manager.createConversation();
      const msg = manager.addMessage(conv.id, 'user', 'hello');
      expect(msg).not.toBeNull();
      expect(msg!.attachments).toBeUndefined();
  });
  ```

- [ ] **Step 2: 运行新增测试**

  Run:
  ```bash
  npx jest tests/manager.test.ts
  ```

  Expected: 全部通过。

- [ ] **Step 3: Commit**

  ```bash
  git add tests/manager.test.ts
  git commit -m "test: addMessage 附件参数覆盖"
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

  Expected: 全部通过。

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

  Expected: `main.js` 显示为已修改。

- [ ] **Step 4: Commit 构建产物**

  ```bash
  git add main.js
  git commit -m "build: 更新 main.js"
  ```

---

## Self-Review

- **Spec coverage:**
  - 类型扩展 → Task 1
  - 会话管理器支持 → Task 2
  - 发送流程传入 → Task 3
  - 渲染标签 → Task 4
  - 样式 → Task 5
  - 测试 → Task 6
- **Placeholder scan:** 无 TBD/TODO/"稍后实现"；所有步骤含具体代码。
- **Type consistency:**
  - `ChatMessage.attachments` 在 Task 1 与 Task 4 中一致。
  - `addMessage` 签名在 Task 2 与 Task 3 中一致。

## Execution Handoff

Plan complete and saved to `docs/superpowers/plans/2026-07-21-attachment-name-labels.md`. Two execution options:

1. **Subagent-Driven (recommended)** - I dispatch a fresh subagent per task, review between tasks, fast iteration.
2. **Inline Execution** - Execute tasks in this session using executing-plans, batch execution with checkpoints.

Which approach?
