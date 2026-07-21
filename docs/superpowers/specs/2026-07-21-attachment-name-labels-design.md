# 用户消息显示附件文件名标签

## 背景

当前 Workbuddian 的附件流程：

1. 用户通过附件按钮选择文件，输入框上方出现文件名 chip（`view.attachments` 保存绝对路径）。
2. 点击发送后，`buildAttachmentBlock(view.attachments)` 把路径拼进给 CLI 的 prompt。
3. 发送完毕清空 `view.attachments`。
4. 历史消息 `ChatMessage` 只保存用户输入文本，没有附件元数据，因此对话中无法识别某条消息是否携带了附件。

## 目标

- 用户发送消息后，对话气泡中显示该消息所附加的文件名标签。
- 不影响 CLI 侧的文件读取行为。
- 不污染消息正文，不影响标题生成、搜索、导出。
- 旧消息（无附件信息）保持原样。

## 非目标

- 不在消息中预览附件内容。
- 不新增附件的持久化存储格式（仅扩展 `ChatMessage` 字段）。
- 不改动附件选择 UI。

## 方案

采用 **方案 A：扩展 `ChatMessage` 并渲染附件标签**。

### 类型扩展

在 `src/types/index.ts` 的 `ChatMessage` 中增加可选字段：

```ts
export interface ChatMessage {
    id: string;
    role: 'user' | 'assistant';
    content: string;
    timestamp: number;
    isError?: boolean;
    attachments?: string[]; // 附件文件名列表（不含路径）
}
```

### 会话管理器

`src/core/session/manager.ts` 的 `addMessage` 增加可选参数：

```ts
addMessage(
    convId: string,
    role: 'user' | 'assistant',
    content: string,
    attachments?: string[]
): ChatMessage | null
```

内部创建 `ChatMessage` 时，仅当 `attachments?.length` 大于 0 才写入该字段。

### 发送流程

`src/features/chat/input.ts` 的 `sendText` 中，调用 `view.manager.addMessage` 时传入当前附件的文件名列表：

```ts
const attachmentNames = view.attachments.map(fileBasename);
view.manager.addMessage(convId, 'user', text, attachmentNames);
```

附件内容仍通过 `buildAttachmentBlock(view.attachments)` 注入 prompt，之后清空 `view.attachments` 的逻辑保持不变。

### 渲染

`src/features/chat/render.ts` 的 `renderMessage` 中，对用户消息在气泡内追加附件标签行：

```ts
if (msg.role === 'user') {
    if (msg.attachments?.length) {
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

标签显示在消息正文上方，使用 `paperclip` 图标 + 文件名。

### 样式

在 `styles.css` 中新增：

```css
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

### 测试

- `tests/manager.test.ts`：补充 `addMessage` 带附件参数时消息对象包含 `attachments` 的断言；无附件时不包含该字段（或为空数组，取决于实现选择）。
- `tests/attachments.test.ts`：已有 `fileBasename` 测试，可补充从完整路径提取文件名的用例（如已覆盖则无需重复）。

## 验收标准

- [ ] `npm run build` 通过。
- [ ] `npm test` 通过。
- [ ] 发送带附件的用户消息后，对话气泡中显示附件文件名标签。
- [ ] 不带附件的消息保持原样。
- [ ] 旧消息（无 `attachments` 字段）正常渲染，不报错。
