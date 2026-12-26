import { getAllTags, Menu, Notice, setIcon, setTooltip, TFile } from 'obsidian';
import { getErrorMessage, DEFAULT_CONTEXT_WINDOW_SIZE, type ChatMessage, type ConversationWorkspace } from '../../types';
import { extractAtQuery, parseAtReferences, removeAtReference } from '../../shared/atReferences';
import { parseAgentNames, parseMcpServerNames } from '../../shared/mentionSources';
import { discoverSkills } from '../../shared/skills';
import { extractMcpNames, mcpMention } from '../../shared/mcpServers';
import { shouldSendMessage, isActivationKey, nextSuggestIndex } from '../../shared/inputKeys';
import { assembleContextText } from '../../core/context/assembleContext';
import type { WorkbuddianChatView } from './view';
import { renderMessages, renderMarkdownContent, scrollToBottom, renderMessageActions } from './render';
import { renderTabs, createNewChat } from './tabs';
import { parseSlashCommand, extractSlashQuery, filterSlashCommands, commandNameFromPath, parseCommandFrontmatter, type SlashCommandInfo } from '../../shared/slashCommand';
import { findTemplate, filterTemplates } from '../../shared/promptTemplates';
import { buildVaultStats } from '../../shared/vaultStats';
import { fileBasename, buildAttachmentBlock, attachmentDirs, isAbsolutePath, isPathInsideVault } from '../../shared/attachments';
import { parseFileChange, type FileEdit, type FileWrite } from '../../shared/toolDetail';
import { lineDiff, type DiffLine } from '../../shared/lineDiff';
import { toolIconName, toolsHeaderText } from '../../shared/toolSummary';
import { renderDiffRows } from '../../shared/diffRows';
import { approvalButtons, pickOptionId, type PermissionCardData, type PermissionDetail } from '../../providers/acp/permission';
import { extForMime, mimeForExt, pastedImageName, isImagePath, isRichTextPaste, writeImageFile, pruneImages } from '../../shared/imageStore';
import { parseInstructionInput } from '../../shared/instruction';
import { CodebuddyProvider } from '../../providers/codebuddy';
import { GenericAcpProvider } from '../../providers/generic';
import { AcpStartFailure } from '../../providers/acp/provider';
import { openInstructionModal } from './instructionModal';
import { openResumeModal } from './resumeModal';
import { buildSelectionBlock } from '../../shared/selection';
import { pickFinalContent, appendTextChunk } from '../../shared/responseFinalize';
import { confirmExternalAccess } from './externalAccessModal';
import { buildTitlePrompt, requestTitle, shouldApplyAutoTitle } from '../../shared/autoTitle';
import { applyTaskTool, carryOverTasks, type TaskItem } from '../../shared/taskProgress';
import { buildAskAnswers, type AskAnswers, type AskDraft, type AskQuestion } from '../../shared/askQuestion';
import { PERMISSION_MODE_CHOICES, isThoughtLevel, orderModels, modelLabel, type PermissionMode } from '../../shared/cliOptions';
import { contextPercent, usageTooltip, isUsageWarning } from '../../shared/contextUsage';
import { t } from '../../i18n';
import { bbLog, bbError } from '../../shared/logBuffer';
import { clampTextareaHeight, normalizeTextareaHeightBounds } from '../../shared/inputHeight';

/** 补全下拉当前的条目列表（@ 与斜杠命令共用同一个下拉容器） */
function suggestItems(view: WorkbuddianChatView): HTMLElement[] {
    return Array.from(view.atSuggestEl.querySelectorAll<HTMLElement>('.workbuddian-at-suggest-item'));
}

/** 关闭补全下拉并复位高亮 */
export function closeSuggest(view: WorkbuddianChatView) {
    view.atSuggestEl.addClass('workbuddian-hidden');
    view.atSuggestEl.empty();
    view.suggestIndex = -1;
}

/** 把第 idx 项设为高亮项（并滚入可视区）；idx 为 -1 表示无高亮 */
export function highlightSuggest(view: WorkbuddianChatView, idx: number) {
    view.suggestIndex = idx;
    suggestItems(view).forEach((el, i) => {
        el.toggleClass('workbuddian-at-suggest-active', i === idx);
        if (i === idx) el.scrollIntoView({ block: 'nearest' });
    });
}

export function adjustTextareaHeight(view: WorkbuddianChatView) {
    const bounds = normalizeTextareaHeightBounds(view.settings.inputMinHeight, view.settings.inputMaxHeight);
    view.inputEl.setCssProps({
        '--workbuddian-input-min-height': `${bounds.minHeight}px`,
        '--workbuddian-input-max-height': `${bounds.maxHeight}px`,
        '--workbuddian-input-height': 'auto',
    });
    view.inputEl.toggleClass('workbuddian-input-manual', !view.settings.inputAutoResize);
    if (!view.settings.inputAutoResize) return;

    // 先恢复自然高度再测量，否则 textarea.scrollHeight 会被当前撑高的 clientHeight 托住，无法收缩。
    view.inputEl.setCssProps({ '--workbuddian-input-height': 'auto' });
    const height = clampTextareaHeight(view.inputEl.scrollHeight, bounds.minHeight, bounds.maxHeight);
    view.inputEl.setCssProps({ '--workbuddian-input-height': `${height}px` });
}

export function updateAtSuggest(view: WorkbuddianChatView) {
    const cursorPos = view.inputEl.selectionStart ?? view.inputEl.value.length;
    const state = extractAtQuery(view.inputEl.value, cursorPos);
    if (!state) {
        view.atSuggestEl.addClass('workbuddian-hidden');
        view.atSuggestEl.empty();
        return;
    }

    const query = state.query.toLowerCase();
    // 四源聚合：子代理 / MCP 服务器（均读设置 JSON）→ vault 文件；统一渲染保证键盘高亮索引不错位
    const entries: Array<{ label: string; pick: () => void }> = [];
    // @stats 特殊引用:vault 统计(前缀 @st 匹配)
    if ('stats'.startsWith(query)) {
        entries.push({ label: '@stats（Vault 统计）', pick: () => insertTextMention(view, 'stats') });
    }
    for (const name of parseAgentNames(view.settings.customAgentsJson).filter(n => n.toLowerCase().includes(query))) {
        entries.push({ label: `@Agents/${name}`, pick: () => insertTextMention(view, name) });
    }
    for (const name of parseMcpServerNames(view.settings.mcpServersJson).filter(n => n.toLowerCase().includes(query))) {
        entries.push({ label: `@mcp/${name}`, pick: () => insertTextMention(view, mcpMention(name)) });
    }
    const files = view.app.vault.getFiles()
        .filter(f => f.name.toLowerCase().includes(query))
        .slice(0, 8);
    for (const file of files) {
        entries.push({ label: file.name, pick: () => insertAtReference(view, file) });
    }

    view.atSuggestEl.empty();
    if (entries.length === 0) {
        view.atSuggestEl.addClass('workbuddian-hidden');
        return;
    }
    view.atSuggestEl.removeClass('workbuddian-hidden');
    entries.forEach((entry, i) => {
        const item = view.atSuggestEl.createDiv({ cls: 'workbuddian-at-suggest-item', text: entry.label });
        item.onclick = entry.pick;
        // 鼠标移入即同步键盘高亮到该项，避免 hover 与 active 各自为政导致回车插错项（见 I5）
        item.onmouseenter = () => highlightSuggest(view, i);
    });
    highlightSuggest(view, 0); // 默认高亮首项，回车即可选中
}

/** 插入子代理/MCP 提及：纯文本 @name（CLI 侧经提示词识别；外部目录维持附件+批准卡方案） */
function insertTextMention(view: WorkbuddianChatView, name: string) {
    const cursorPos = view.inputEl.selectionStart ?? view.inputEl.value.length;
    const state = extractAtQuery(view.inputEl.value, cursorPos);
    if (state) {
        const { start } = state;
        const value = view.inputEl.value;
        let end = start + 1;
        while (end < value.length && !/[\s\]]/.test(value[end])) {
            end++;
        }
        const insertion = `@${name} `;
        view.inputEl.value = value.slice(0, start) + insertion + value.slice(end);
        const newCursorPos = start + insertion.length;
        view.inputEl.setSelectionRange(newCursorPos, newCursorPos);
        view.inputEl.focus();
    }
    closeSuggest(view);
    adjustTextareaHeight(view);
    view.scheduleDraftPersist();
}

export function insertAtReference(view: WorkbuddianChatView, file: TFile) {
    const cursorPos = view.inputEl.selectionStart ?? view.inputEl.value.length;
    const state = extractAtQuery(view.inputEl.value, cursorPos);
    if (state) {
        const { start } = state;
        const value = view.inputEl.value;
        let end = start + 1;
        while (end < value.length && !/[\s\]]/.test(value[end])) {
            end++;
        }
        const before = value.slice(0, start);
        const after = value.slice(end);
        if (file.extension === 'md') {
            // markdown 笔记：插入 @[[名]]，由 buildReferenceBlock 读正文
            const insertion = `@[[${file.basename}]] `;
            view.inputEl.value = before + insertion + after;
            const newCursorPos = before.length + insertion.length;
            view.inputEl.setSelectionRange(newCursorPos, newCursorPos);
        } else {
            // 非 md：清掉正在输入的 @query，改为加附件（绝对路径交 CLI 读）
            view.inputEl.value = before + after;
            view.inputEl.setSelectionRange(before.length, before.length);
            const abs = `${view.vaultPath}/${file.path}`;
            if (!view.attachments.includes(abs)) view.attachments.push(abs);
            renderAttachmentChips(view);
        }
        view.inputEl.focus();
    }

    closeSuggest(view);
    renderReferenceChips(view);
    adjustTextareaHeight(view);
    view.scheduleDraftPersist();
}

/** 渲染输入框上方的引用 chips（textarea 里 @[[...]] 的可视镜像 + 删除入口） */
export function renderReferenceChips(view: WorkbuddianChatView) {
    const names = parseAtReferences(view.inputEl.value);
    view.chipsEl.empty();
    if (names.length === 0) {
        view.chipsEl.addClass('workbuddian-hidden');
        return;
    }
    view.chipsEl.removeClass('workbuddian-hidden');
    for (const name of names) {
        const chip = view.chipsEl.createDiv({ cls: 'workbuddian-ref-chip' });
        chip.createSpan({ cls: 'workbuddian-ref-chip-name', text: name });
        const close = chip.createSpan({ cls: 'workbuddian-ref-chip-close', attr: { 'aria-label': t('input.removeReference'), role: 'button', tabindex: '0' } });
        setIcon(close, 'x');
        close.onclick = () => removeReference(view, name);
        close.onkeydown = (e: KeyboardEvent) => {
            if (isActivationKey(e.key)) {
                e.preventDefault();
                removeReference(view, name);
            }
        };
    }
}

/** 渲染附件 chips：图片显示缩略图，其它显示文件名；均带 ✕ 删除 */
export function renderAttachmentChips(view: WorkbuddianChatView) {
    view.scheduleDraftPersist();
    view.attachChipsEl.empty();
    if (view.attachments.length === 0) {
        view.attachChipsEl.addClass('workbuddian-hidden');
        return;
    }
    view.attachChipsEl.removeClass('workbuddian-hidden');
    view.attachments.forEach((p, idx) => {
        const chip = view.attachChipsEl.createDiv({ cls: 'workbuddian-ref-chip' });
        if (isImagePath(p)) {
            chip.addClass('workbuddian-image-chip');
            const img = chip.createEl('img', {
                cls: 'workbuddian-image-thumb',
                attr: { alt: fileBasename(p), title: p },
            });
            img.src = thumbSrc(view, p);
        } else {
            chip.createSpan({ cls: 'workbuddian-ref-chip-name', text: fileBasename(p), attr: { title: p } });
        }
        const close = chip.createSpan({ cls: 'workbuddian-ref-chip-close', attr: { 'aria-label': t('input.removeReference'), role: 'button', tabindex: '0' } });
        setIcon(close, 'x');
        const removeAttachment = () => {
            view.attachments.splice(idx, 1);
            renderAttachmentChips(view);
        };
        close.onclick = removeAttachment;
        close.onkeydown = (e: KeyboardEvent) => {
            if (isActivationKey(e.key)) {
                e.preventDefault();
                removeAttachment();
            }
        };
    });
}

/** vault 外文件的 data URL 缓存：读盘 + base64 编码较重，避免每次全量重渲染都重做 */
const thumbCache = new Map<string, string>();

const MAX_THUMB_SOURCE_BYTES = 5 * 1024 * 1024; // 超过 5MB 不内联，降级为文件名 chip

/** 缩略图源：vault 内文件用 Obsidian 资源路径（轻量，不缓存），vault 外文件读盘转 data URL（缓存）；失败或过大返回空串 */
export function thumbSrc(view: WorkbuddianChatView, absPath: string): string {
    const base = view.vaultPath;
    if (base && isPathInsideVault(absPath, base)) {
        const rel = absPath.slice(base.length).replace(/^[\\/]/, '');
        return view.app.vault.adapter.getResourcePath(rel);
    }
    const cached = thumbCache.get(absPath);
    if (cached !== undefined) return cached;
    let result = '';
    try {
        const fs = require('fs');
        if (fs.statSync(absPath).size <= MAX_THUMB_SOURCE_BYTES) {
            const buf = fs.readFileSync(absPath) as Buffer;
            const ext = require('path').extname(absPath);
            result = `data:${mimeForExt(ext)};base64,${buf.toString('base64')}`;
        }
    } catch {
        result = '';
    }
    thumbCache.set(absPath, result);
    return result;
}

/**
 * 撤销一次 Edit 改动：直接读盘找 newText 出现处替换回 oldText 再写回。
 * 找不到 newText 说明文件已被后续改动，直接跳过，不做危险的猜测替换（不按行号/模糊匹配）。
 * newText 在文件中出现不止一次时同样跳过——CLI 只保证 old_string 唯一，new_string 没有唯一性
 * 保证，若替换了错误的那一处，会一次操作制造两处错误却仍报告"成功"（见 C2）。
 */
function undoEdit(change: FileEdit, btn: HTMLButtonElement) {
    try {
        const fs = require('fs');
        const content = fs.readFileSync(change.path, 'utf8') as string;
        const idx = content.indexOf(change.newText);
        if (idx === -1) {
            new Notice(t('tool.undoStale'));
            return;
        }
        if (idx !== content.lastIndexOf(change.newText)) {
            new Notice(t('tool.undoAmbiguous'));
            return;
        }
        const reverted = content.slice(0, idx) + change.oldText + content.slice(idx + change.newText.length);
        fs.writeFileSync(change.path, reverted, 'utf8');
        btn.disabled = true;
        btn.setText(t('tool.undone'));
        // aria-label 存在时会作为元素的可访问名覆盖文本内容，title 也不会随 setText 变化——
        // 两者不跟着更新，GUI 自动化按可访问名读到的、屏幕阅读器读到的都仍是「撤销此修改」（见 I6）
        btn.setAttribute('title', t('tool.undone'));
        btn.setAttribute('aria-label', t('tool.undone'));
        btn.addClass('workbuddian-tool-diff-undone');
        new Notice(t('tool.undone')); // 按钮就地变文案不够显眼，补一条全局提示
    } catch {
        new Notice(t('tool.undoFailed'));
    }
}

/**
 * ACP 权限请求 → 气泡内批准卡（复用 v1.5.0 卡片样式体系）：Write→路径+行数、Edit→路径+diff 预览、
 * Bash→命令全文；DeferExecuteTool 特化为「计划已就绪」。点击即 respondPermission 应答 CLI；
 * 卡片应答后留存供回看（批准历史），悬挂卡在面板关闭/切会话/卸载时由 view 统一答 reject。
 */
async function renderApprovalCard(
    view: WorkbuddianChatView,
    container: HTMLElement,
    data: PermissionCardData,
    onResolved?: (kind: 'allow_once' | 'allow_always' | 'reject') => void,
): Promise<void> {
    if (!container.isConnected) {
        // 用户已切到别的会话，卡片看不到也点不了：与切走时的处理一致，直接拒绝，不让本轮干等到超时
        view.api.respondPermission(data.requestId, pickOptionId(data.options, 'reject') ?? 'reject');
        onResolved?.('reject');
        return;
    }
    const card = container.createDiv({ cls: 'workbuddian-approval-card workbuddian-approval-card-pending' });
    card.createDiv({
        cls: 'workbuddian-approval-card-title',
        text: data.isPlanApproval ? t('approval.planReady') : `${t('approval.title')}: ${data.toolName}`,
    });
    if (data.detail.kind !== 'plan') {
        // 计划正文已作为 message chunk 流在上方气泡，无需在卡里重复
        renderApprovalDetail(card.createDiv({ cls: 'workbuddian-approval-card-body' }), data.detail);
    }

    const actions = card.createDiv({ cls: 'workbuddian-approval-card-actions' });
    const rejectId = pickOptionId(data.options, 'reject') ?? 'reject';
    view.pendingApprovals.set(data.requestId, rejectId);
    const defs: Array<{ label: string; kind: 'allow_once' | 'allow_always' | 'reject'; resolved: string; cta?: boolean }> = data.isPlanApproval
        ? [
            { label: t('approval.execute'), kind: 'allow_once', resolved: t('approval.resolvedAllow'), cta: true },
            { label: t('approval.alwaysExecute'), kind: 'allow_always', resolved: t('approval.resolvedAlways') },
            { label: t('approval.cancel'), kind: 'reject', resolved: t('approval.resolvedReject') },
        ]
        : [
            { label: t('approval.allow'), kind: 'allow_once', resolved: t('approval.resolvedAllow'), cta: true },
            { label: t('approval.alwaysAllow'), kind: 'allow_always', resolved: t('approval.resolvedAlways') },
            { label: t('approval.reject'), kind: 'reject', resolved: t('approval.resolvedReject') },
        ];
    // 智能体没给的选项不显示；拒绝必须始终可用。通用智能体按它自己的选项显示
    const buttons = view.api instanceof GenericAcpProvider
        ? approvalButtons(data.options).map((b) => ({ ...defs.find((d) => d.kind === b.kind)!, ...b }))
        : defs.filter((d) => d.kind === 'reject' || pickOptionId(data.options, d.kind))
            .map((d) => ({ ...d, optionId: pickOptionId(data.options, d.kind) ?? rejectId }));
    let responded = false;
    for (const def of buttons) {
        const btn = actions.createEl('button', { text: def.label, cls: def.cta ? 'mod-cta' : '' });
        btn.onclick = () => {
            if (responded) return;
            responded = true;
            view.pendingApprovals.delete(data.requestId);
            view.api.respondPermission(data.requestId, def.optionId);
            onResolved?.(def.kind);
            card.removeClass('workbuddian-approval-card-pending');
            actions.empty();
            card.createDiv({ cls: 'workbuddian-approval-card-resolved', text: def.resolved });
        };
    }
}

/** 各会话的待办列表：两个面板共用，跨轮保留到全部完成；与工具行一样不持久化 */
const taskLists = new Map<string, TaskItem[]>();

const TASK_ICONS: Record<TaskItem['status'], string> = { pending: 'circle', in_progress: 'circle-dot', completed: 'check' };

/** 在当前回复里就地刷新待办进度；列表为空时移除 */
function renderTaskProgress(container: HTMLElement, tasks: TaskItem[]): void {
    let box = container.querySelector('.workbuddian-task-progress');
    if (!tasks.length) {
        box?.remove();
        return;
    }
    box ??= container.createDiv({ cls: 'workbuddian-task-progress' });
    box.empty();
    const done = tasks.filter((x) => x.status === 'completed').length;
    box.createDiv({ cls: 'workbuddian-approval-card-title', text: `${t('task.title')} ${done}/${tasks.length}` });
    for (const task of tasks) {
        const row = box.createDiv({ cls: `workbuddian-task workbuddian-task-${task.status}` });
        const icon = row.createSpan({ cls: 'workbuddian-task-icon', attr: { role: 'img', 'aria-label': t(`task.${task.status}`) } });
        setIcon(icon, TASK_ICONS[task.status]);
        row.createSpan({ text: task.subject });
    }
}

/**
 * agent 提问卡：逐题单选或多选，每题都可以自己填写；全部答完才能提交。
 * 不复用批准卡的按钮：只放行不给答案会让 CLI 一直等，普通拒绝会取消整轮。
 */
function renderQuestionCard(
    view: WorkbuddianChatView, container: HTMLElement, data: PermissionCardData, questions: AskQuestion[],
): void {
    if (!container.isConnected) {
        // 用户已切走，卡片看不到也点不了：跳过，不让本轮干等
        void view.api.answerQuestion(data.requestId, null);
        return;
    }
    const card = container.createDiv({ cls: 'workbuddian-approval-card workbuddian-approval-card-pending' });
    card.createDiv({ cls: 'workbuddian-approval-card-title', text: t('question.title') });
    const form = card.createDiv();
    const actions = card.createDiv({ cls: 'workbuddian-approval-card-actions' });
    const submitBtn = actions.createEl('button', { text: t('question.submit'), cls: 'mod-cta' });
    const skipBtn = actions.createEl('button', { text: t('question.skip') });
    submitBtn.disabled = true;

    const drafts: AskDraft[] = questions.map(() => ({ picked: [], other: '' }));
    const refresh = () => { submitBtn.disabled = buildAskAnswers(questions, drafts) === null; };
    questions.forEach((q, i) => {
        const group = form.createDiv({
            cls: 'workbuddian-question',
            attr: { role: q.multiSelect ? 'group' : 'radiogroup', 'aria-label': q.question },
        });
        if (q.header) group.createDiv({ cls: 'workbuddian-question-header', text: q.header });
        group.createDiv({ text: q.question });
        const boxes = q.options.map((opt) => {
            const row = group.createEl('label', { cls: 'workbuddian-question-option' });
            const box = row.createEl('input', {
                type: q.multiSelect ? 'checkbox' : 'radio',
                attr: { name: `workbuddian-question-${data.requestId}-${i}` },
            });
            const text = row.createDiv();
            text.createDiv({ text: opt.label });
            if (opt.description) text.createDiv({ cls: 'workbuddian-question-desc', text: opt.description });
            return box;
        });
        const other = group.createEl('input', {
            type: 'text', cls: 'workbuddian-question-other',
            attr: { placeholder: t('question.other'), 'aria-label': `${q.question} ${t('question.other')}` },
        });
        for (const box of boxes) {
            box.onchange = () => {
                drafts[i].picked = q.options.filter((_, n) => boxes[n].checked).map((o) => o.label);
                if (!q.multiSelect) other.value = drafts[i].other = ''; // 单选：选项与自己填写二选一
                refresh();
            };
        }
        other.oninput = () => {
            drafts[i].other = other.value;
            if (!q.multiSelect && other.value.trim()) {
                for (const box of boxes) box.checked = false;
                drafts[i].picked = [];
            }
            refresh();
        };
    });

    view.pendingApprovals.set(data.requestId, pickOptionId(data.options, 'reject') ?? 'reject');
    const finish = async (answers: AskAnswers | null) => {
        submitBtn.disabled = skipBtn.disabled = true;
        view.pendingApprovals.delete(data.requestId);
        const delivered = await view.api.answerQuestion(data.requestId, answers);
        card.removeClass('workbuddian-approval-card-pending');
        form.remove();
        actions.remove();
        const lines = !delivered ? [t('question.failed')]
            : !answers ? [t('question.skipped')]
            : questions.map((q, i) => `${q.question} ${[answers[`q_${i}`]].flat().join(', ')}`);
        for (const text of lines) card.createDiv({ cls: 'workbuddian-approval-card-resolved', text });
    };
    submitBtn.onclick = () => {
        const answers = buildAskAnswers(questions, drafts);
        if (answers) void finish(answers);
    };
    skipBtn.onclick = () => void finish(null);
    card.scrollIntoView({ block: 'nearest' }); // 本轮停在这里等用户，卡片要看得见
}

function renderApprovalDetail(body: HTMLElement, detail: PermissionDetail): void {
    renderApprovalMain(body, detail);
    if ('extra' in detail && detail.extra) body.createDiv({ cls: 'workbuddian-approval-card-text', text: detail.extra });
}

function renderApprovalMain(body: HTMLElement, detail: PermissionDetail): void {
    switch (detail.kind) {
        case 'write':
            body.setText(t('approval.writeLines').replace('{path}', detail.path).replace('{count}', String(detail.lines)));
            return;
        case 'edit': {
            body.createDiv({ cls: 'workbuddian-approval-card-path', text: detail.path });
            const diffEl = body.createDiv({ cls: 'workbuddian-tool-diff-body' });
            if (!detail.oldText) diffEl.addClass('workbuddian-approval-card-text'); // 整篇新增可能很长，在卡片里滚动
            renderDiffRows(diffEl, lineDiff(detail.oldText, detail.newText));
            return;
        }
        case 'bash':
            body.createEl('pre', { cls: 'workbuddian-approval-card-cmd', text: detail.command });
            return;
        case 'generic':
            body.addClass('workbuddian-approval-card-text');
            body.setText(detail.summary);
            return;
        default:
            return;
    }
}

/** CLI 为真相源：config_option_update 回流时同步工具栏与 settings（不回调 api.set*，避免回环） */
function applyToolbarConfig(view: WorkbuddianChatView, cfg: { mode?: string; model?: string; thoughtLevel?: string }): void {
    let changed = false;
    const current = view.getActiveWorkspace();
    const patch: Partial<ConversationWorkspace> = {};
    if (cfg.mode && (PERMISSION_MODE_CHOICES as readonly string[]).includes(cfg.mode) && cfg.mode !== current.permissionMode) {
        patch.permissionMode = cfg.mode as PermissionMode;
        changed = true;
    }
    if (cfg.model && cfg.model !== current.model) {
        patch.model = cfg.model;
        changed = true;
    }
    if (cfg.thoughtLevel && cfg.thoughtLevel !== current.thoughtLevel) {
        patch.thoughtLevel = cfg.thoughtLevel;
        changed = true;
    }
    if (changed) {
        view.updateActiveWorkspace(patch);
    }
}

/** 粘贴图存储目录：<vault>/.obsidian/plugins/workbuddian/pasted */
function pastedDir(view: WorkbuddianChatView): string {
    return `${view.vaultPath}/${view.app.vault.configDir}/plugins/workbuddian/pasted`;
}

/** 读取当前笔记编辑器的选中文字，存入 view.selection 并刷新选区 chip（无选区则清空） */
export function captureNoteSelection(view: WorkbuddianChatView) {
    const mv = view.lastMarkdownView;
    let text = '';
    try {
        text = mv?.editor?.getSelection() ?? '';
    } catch {
        text = '';
    }
    view.selection = text.trim() ? { text, note: mv?.file?.basename ?? '' } : null;
    renderSelectionChip(view);
}

/** 渲染选区 chip（笔记名 + 选区预览 + ✕ 移除）；无选区时隐藏 */
export function renderSelectionChip(view: WorkbuddianChatView) {
    view.selectionEl.empty();
    if (!view.selection) {
        view.selectionEl.addClass('workbuddian-hidden');
        return;
    }
    view.selectionEl.removeClass('workbuddian-hidden');
    const chip = view.selectionEl.createDiv({ cls: 'workbuddian-ref-chip workbuddian-selection-chip' });
    const icon = chip.createSpan({ cls: 'workbuddian-ref-chip-icon' });
    setIcon(icon, 'text-select');
    const preview = view.selection.text.replace(/\s+/g, ' ').trim().slice(0, 40);
    const label = view.selection.note ? `${view.selection.note}: ${preview}` : preview;
    chip.createSpan({ cls: 'workbuddian-ref-chip-name', text: label, attr: { title: view.selection.text } });
    // 实时镜像当前笔记选区，无手动 ✕：取消选择即消失
}

/**
 * 向屏幕阅读器播报一条消息。写入独立的视觉隐藏 live region，而非消息容器——后者每次
 * renderMessages 都会整体重建，挂 aria-live 会导致整段历史被反复朗读。
 * 先清空再写入，确保内容相同的连续两次播报也会被朗读（AT 靠内容变化触发）。
 */
export function announce(view: WorkbuddianChatView, text: string) {
    if (!view.liveRegionEl || !text) return;
    view.liveRegionEl.setText('');
    window.setTimeout(() => view.liveRegionEl.setText(text), 50);
}

/** 刷新工具栏的上下文用量圆环：无 usage 数据时隐藏，有则更新占比、悬停提示与警示态。
 *  窗口取值：用户改过 contextWindowSize 以用户值为准，否则用 CLI 上报的真实窗口（usage_update） */
export function renderContextUsage(view: WorkbuddianChatView, cliWindowSize?: number) {
    const usage = view.getActiveConversation()?.lastUsage;
    if (!usage) {
        view.usageEl.addClass('workbuddian-hidden');
        // 实际设上的是 Obsidian tooltip 与 aria-label（见下方），不是原生 title，
        // 这里清的应是它们本身，否则切到无 usage 的会话后仍留着上一个会话的用量文案
        setTooltip(view.usageEl, '');
        view.usageEl.removeAttribute('aria-label');
        view.usageBannerEl?.addClass('workbuddian-hidden'); // 预警条也是上一个会话的
        return;
    }
    const userWindow = view.settings.contextWindowSize;
    const windowSize = userWindow !== DEFAULT_CONTEXT_WINDOW_SIZE
        ? userWindow
        : (cliWindowSize ?? view.cliWindowSize ?? userWindow);
    const percent = contextPercent(usage.inputTokens, windowSize);
    view.usageEl.removeClass('workbuddian-hidden');
    view.usageEl.style.setProperty('--workbuddian-usage-pct', String(percent));
    // 用 Obsidian 的 tooltip 而非原生 title：后者要鼠标悬停约 1 秒才弹，可发现性差；
    // aria-label 一并设上，供屏幕阅读器读取。
    const tip = `${t('input.contextUsage')} ${usageTooltip(usage.inputTokens, windowSize)}`;
    setTooltip(view.usageEl, tip);
    view.usageEl.setAttribute('aria-label', tip);
    view.usageEl.toggleClass('workbuddian-usage-warning', isUsageWarning(percent));

    // 用量预警条:≥阈值时显示,带"压缩/新建"操作
    renderUsageBanner(view, percent);
}

/** 渲染上下文用量预警条(≥80% 时提示压缩或新建,避免长会话上下文耗尽) */
function renderUsageBanner(view: WorkbuddianChatView, percent: number) {
    const banner = view.usageBannerEl;
    if (!banner) return;
    if (!isUsageWarning(percent)) {
        banner.addClass('workbuddian-hidden');
        return;
    }
    banner.empty();
    banner.removeClass('workbuddian-hidden');
    banner.createSpan({ text: `${t('input.usageWarning')}（${percent}%）`, cls: 'workbuddian-usage-banner-text' });
    // 压缩:发送 /compact 到当前会话(透传 CLI)
    const compactBtn = banner.createEl('button', { text: t('input.usageCompact'), cls: 'workbuddian-usage-banner-btn' });
    compactBtn.onclick = () => {
        void sendText(view, '/compact');
        banner.addClass('workbuddian-hidden');
    };
    // 新建:开新对话
    const newBtn = banner.createEl('button', { text: t('input.usageNewChat'), cls: 'workbuddian-usage-banner-btn' });
    newBtn.onclick = () => {
        void createNewChat(view);
        banner.addClass('workbuddian-hidden');
    };
}

/**
 * 取所选文件的绝对路径。Electron ≥32（Obsidian 1.8+，当前已到 39）移除了 `File.path`，
 * 改用 `webUtils.getPathForFile`；老版本回退到 `File.path`。缺了这个兼容，`path` 恒为
 * undefined → 附件永远进不了 view.attachments → chip 不显示。
 */
function attachmentPath(f: File): string {
    const legacy = (f as File & { path?: string }).path;
    if (legacy) return legacy;
    try {
        const electron = require('electron') as { webUtils?: { getPathForFile?: (file: File) => string } };
        return electron.webUtils?.getPathForFile?.(f) ?? '';
    } catch {
        return '';
    }
}

/** 打开系统文件选择器挑任意文件，把绝对路径加入待发送附件 */
export function openAttachmentPicker(view: WorkbuddianChatView) {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.onchange = () => {
        for (const f of Array.from(input.files || [])) {
            const p = attachmentPath(f);
            if (p && !view.attachments.includes(p)) view.attachments.push(p);
        }
        renderAttachmentChips(view);
    };
    input.click();
}

/** 把剪贴板图片字节落盘并加入附件；tiff 先转 PNG（Chromium 不认 tiff，且扩展名须与真实字节一致） */
async function savePastedImage(view: WorkbuddianChatView, file: File, mime: string): Promise<void> {
    let bytes = new Uint8Array(await file.arrayBuffer());
    let ext = extForMime(mime);
    if (mime === 'image/tiff') {
        try {
            // 与 attachmentPath 同款内联结构类型：electron 无类型声明，不进依赖
            const { nativeImage } = require('electron') as {
                nativeImage: { createFromBuffer(b: Buffer): { toPNG(): Buffer } };
            };
            bytes = new Uint8Array(nativeImage.createFromBuffer(Buffer.from(bytes)).toPNG());
            ext = '.png';
        } catch {
            // 转换失败保留原始字节，扩展名仍按 MIME 兜底（.png），发送侧按扩展名报 MIME
        }
    }
    const seq = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const p = writeImageFile(pastedDir(view), bytes, pastedImageName(seq, ext));
    if (!view.attachments.includes(p)) view.attachments.push(p);
}

/**
 * Electron 原生剪贴板兜底（WB-008）：Finder 复制文件 / 部分原生图像不会桥接成
 * paste 事件的 DataTransferItem，Web 标准通道一个 image item 都拿不到，只能走原生 API。
 * 返回 true 表示已消费（须 preventDefault 阻止文本粘贴）。
 */
function pasteNativeClipboardImage(view: WorkbuddianChatView): boolean {
    try {
        // 与 attachmentPath 同款内联结构类型：electron 无类型声明，不进依赖
        const electron = require('electron') as {
            clipboard?: {
                readImage(): { isEmpty(): boolean; toPNG(): Buffer };
                read(format: string): string;
            };
        };
        const clip = electron.clipboard;
        if (!clip) return false;
        // 1) 原生图像（截图等）：直接落成 PNG
        const img = clip.readImage();
        if (!img.isEmpty()) {
            const seq = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
            const p = writeImageFile(pastedDir(view), new Uint8Array(img.toPNG()), pastedImageName(seq, '.png'));
            if (!view.attachments.includes(p)) view.attachments.push(p);
            pruneImages(pastedDir(view), view.settings.pastedImageKeep);
            renderAttachmentChips(view);
            return true;
        }
        // 2) Finder 复制的图片文件：按 handleDrop 语义以原路径入附件
        const fileUrl = clip.read('public.file-url');
        if (fileUrl) {
            const p = decodeURIComponent(fileUrl.replace(/^file:\/\//, ''));
            if (isImagePath(p)) {
                if (!view.attachments.includes(p)) view.attachments.push(p);
                renderAttachmentChips(view);
                return true;
            }
        }
    } catch (e) {
        bbLog('[WB] 原生剪贴板读取失败（忽略）:', e);
    }
    return false;
}

/** 粘贴：剪贴板里的图片落盘成文件加入附件；纯文本粘贴不拦截 */
export async function handlePaste(view: WorkbuddianChatView, e: ClipboardEvent) {
    if (isRichTextPaste(e.clipboardData?.getData('text/plain') ?? '', e.clipboardData?.getData('text/html') ?? '')) return;
    const items = Array.from(e.clipboardData?.items ?? []);
    const images = items.filter(it => it.kind === 'file' && it.type.startsWith('image/'));
    if (images.length === 0) {
        // Web 通道无图像：原生剪贴板兜底；也无命中则不拦截，让默认文本粘贴发生
        if (pasteNativeClipboardImage(view)) e.preventDefault();
        return;
    }
    e.preventDefault();
    const dir = pastedDir(view);
    for (const it of images) {
        const file = it.getAsFile();
        if (!file) continue;
        try {
            await savePastedImage(view, file, it.type);
        } catch {
            new Notice(t('input.imageSaveFailed'));
        }
    }
    pruneImages(dir, view.settings.pastedImageKeep);
    renderAttachmentChips(view);
}

/** 拖拽放下：文件（图片或其它）用其绝对路径加入附件 */
export function handleDrop(view: WorkbuddianChatView, e: DragEvent) {
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    e.preventDefault();
    for (const f of files) {
        const p = attachmentPath(f);
        if (p && !view.attachments.includes(p)) view.attachments.push(p);
    }
    renderAttachmentChips(view);
}

/** 各 permission 模式的区分图标（完全访问＝盾牌内感叹号） */
const PERMISSION_MODE_ICONS: Record<PermissionMode, string> = {
    default: 'shield',
    plan: 'eye',
    acceptEdits: 'check',
    bypassPermissions: 'shield-alert'
};

/** 当前 permission 模式对应的按钮图标（未知模式回退盾牌） */
export function permissionIcon(mode: PermissionMode): string {
    return PERMISSION_MODE_ICONS[mode] ?? 'shield';
}

/** 弹出 permission 模式菜单（仅默认 / 完全访问），选中后写设置 + 灌 CLI + 换图标 + 持久化 */
export function openPermissionMenu(view: WorkbuddianChatView, btn: HTMLElement, evt: MouseEvent) {
    const menu = new Menu();
    const workspace = view.getActiveWorkspace();
    for (const mode of PERMISSION_MODE_CHOICES) {
        menu.addItem(item => item
            .setTitle(t('perm.' + mode))
            .setIcon(permissionIcon(mode))
            .setChecked(workspace.permissionMode === mode)
            .onClick(async () => {
                view.updateActiveWorkspace({ permissionMode: mode });
                setIcon(btn, permissionIcon(mode));
                btn.setAttribute('title', `${t('input.permission')}: ${t('perm.' + mode)}`);
            }));
    }
    menu.showAtMouseEvent(evt);
}

/** 模型显示名优先使用后端握手返回的 name，旧静态标签只作为兜底。 */
export function modelDisplayLabel(view: WorkbuddianChatView, id: string): string {
    const hit = view.api.getAvailableModelLabels().find((m) => m.id === id);
    if (hit) return hit.label;
    return modelLabel(id);
}

/** 同步模型按钮的可见文案与无障碍名称，避免 AX 只读到通用的“模型”而看不到当前值。 */
export function updateModelButton(view: WorkbuddianChatView, btn: HTMLElement, id: string): void {
    const label = modelDisplayLabel(view, id) || modelLabel('auto');
    btn.setText(label);
    btn.setAttribute('aria-label', `${t('settings.model')}: ${label}`);
    btn.setAttribute('title', `${t('settings.model')}: ${label}`);
    btn.setAttribute('data-model-id', id || 'auto');
}

/** 弹出模型选择菜单（供悬停/点击触发），选中后写设置 + 灌 CLI + 更新按钮文字 + 持久化 */
export async function openModelMenu(view: WorkbuddianChatView, btn: HTMLElement) {
    let catalogError = '';
    try { await view.api.refreshAvailableModels(view.vaultPath); }
    catch (e) {
        // 通用智能体的报错写明了原因（没装、没登录等）
        catalogError = view.api instanceof GenericAcpProvider && e instanceof Error ? e.message : t('model.catalogUnavailable');
        new Notice(catalogError);
    }
    const menu = new Menu();
    if (catalogError) menu.addItem(item => item.setTitle(catalogError).setDisabled(true));
    const workspace = view.getActiveWorkspace();
    updateModelButton(view, btn, workspace.model);
    const availableModels = view.api.getAvailableModels();
    const models = view.api instanceof CodebuddyProvider
        ? availableModels
        : orderModels([...new Set(['auto', ...availableModels])], ['auto', ...availableModels]);
    const labelOf = (id: string) => modelDisplayLabel(view, id);
    for (const id of models) {
        menu.addItem(item => item
            .setTitle(labelOf(id))
            .setChecked(workspace.model === id)
            .onClick(async () => {
                view.updateActiveWorkspace({ model: id });
                updateModelButton(view, btn, id);
            }));
    }
    const rect = btn.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom });
}

/** 从 textarea 删除某条引用（点 chip 的 ✕）并刷新 chips */
export function removeReference(view: WorkbuddianChatView, name: string) {
    view.inputEl.value = removeAtReference(view.inputEl.value, name);
    renderReferenceChips(view);
    adjustTextareaHeight(view);
    view.scheduleDraftPersist();
    view.inputEl.focus();
}

/** 输入 / 命令补全：命中返回 true（渲染命令候选，@ 补全不接管），否则 false */
export function updateSlashSuggest(view: WorkbuddianChatView): boolean {
    const cursorPos = view.inputEl.selectionStart ?? view.inputEl.value.length;
    const query = extractSlashQuery(view.inputEl.value, cursorPos);
    if (query === null) return false;

    // 技能只读本地元数据，先同步刷新，保证第一次输入 `/` 就能看到已安装技能。
    view.installedSkills = discoverSkills(view.vaultPath);
    void loadCustomCommands(view); // 后台刷新自定义命令缓存，供下次补全使用

    const q = query.toLowerCase();
    const matches: Array<{ name: string; desc: string }> = [
        ...filterSlashCommands(query),
        ...view.customCommands.filter(c => c.name.toLowerCase().startsWith(q)),
        ...view.installedSkills
            .filter(s => s.name.toLowerCase().startsWith(q))
            .map(s => ({ name: s.name, desc: `⚡ ${s.description || t('input.skillCommand')} (${s.source === 'vault' ? 'Vault' : 'WorkBuddy'})` })),
        // A1 模板命令:prefix 加 ⚡ 标识,与 CLI/自定义命令区分
        ...filterTemplates(query).map(t => ({ name: t.name, desc: `⚡ ${t.desc}` })),
    ];
    view.atSuggestEl.empty();
    if (matches.length === 0) {
        view.atSuggestEl.addClass('workbuddian-hidden');
        return true;
    }
    view.atSuggestEl.removeClass('workbuddian-hidden');
    matches.forEach((cmd, i) => {
        const item = view.atSuggestEl.createDiv({ cls: 'workbuddian-at-suggest-item' });
        item.createSpan({ text: `/${cmd.name}` });
        item.createSpan({ cls: 'workbuddian-slash-cmd-desc', text: cmd.desc });
        item.onclick = () => insertSlashCommand(view, cmd.name);
        // 鼠标移入即同步键盘高亮到该项，避免 hover 与 active 各自为政导致回车插错项（见 I5）
        item.onmouseenter = () => highlightSuggest(view, i);
    });
    highlightSuggest(view, 0); // 默认高亮首项，回车即可选中
    return true;
}

/** 扫描 vault 下 .codebuddy/commands 内的命令 md，读 frontmatter，刷新自定义命令缓存 */
export async function loadCustomCommands(view: WorkbuddianChatView): Promise<void> {
    // Obsidian 不索引点开头的目录，vault.getFiles() 永远查不到这里，要直接读目录
    const root = '.codebuddy/commands';
    const adapter = view.app.vault.adapter;
    const cmds: SlashCommandInfo[] = [];
    const walk = async (dir: string): Promise<void> => {
        const { files, folders } = await adapter.list(dir);
        for (const path of files.filter((f) => f.endsWith('.md'))) {
            const fm = parseCommandFrontmatter(await adapter.read(path));
            cmds.push({ name: commandNameFromPath(path.slice(root.length + 1)), desc: fm.description || t('input.customCommand') });
        }
        for (const folder of folders) await walk(folder);
    };
    if (await adapter.exists(root)) {
        try { await walk(root); } catch (e) { bbLog('[WB] 读取自定义命令失败（忽略）:', e); }
    }
    view.customCommands = cmds;
    view.installedSkills = discoverSkills(view.vaultPath);
}

export function insertSlashCommand(view: WorkbuddianChatView, name: string) {
    // A1 模板命令:命中则直接填入模板 prompt(可编辑),不走 /name 透传
    const template = findTemplate(name);
    if (template) {
        view.inputEl.value = template.prompt;
        view.inputEl.setSelectionRange(0, 0);
        view.inputEl.focus();
        view.atSuggestEl.addClass('workbuddian-hidden');
        view.atSuggestEl.empty();
        adjustTextareaHeight(view);
        renderReferenceChips(view);
        view.scheduleDraftPersist();
        return;
    }
    view.inputEl.value = `/${name} `;
    const pos = view.inputEl.value.length;
    view.inputEl.setSelectionRange(pos, pos);
    view.inputEl.focus();
    view.atSuggestEl.addClass('workbuddian-hidden');
    view.atSuggestEl.empty();
    adjustTextareaHeight(view);
    view.scheduleDraftPersist();
}

/** 解析消息里所有 @[[笔记名]] 引用，读取笔记全文拼成独立的上下文区块 */
export async function buildReferenceBlock(view: WorkbuddianChatView, text: string): Promise<string> {
    // @stats 特殊引用:vault 统计摘要(文件/笔记/标签/文件示例)
    const parts: string[] = [];
    if (text.includes('@stats')) {
        const files = view.app.vault.getFiles().map((f) => {
            const cache = view.app.metadataCache.getFileCache(f);
            return { path: f.path, tags: cache ? getAllTags(cache) ?? [] : [] };
        });
        parts.push(`以下是当前 Vault 的统计信息：\n\n${buildVaultStats(files)}`, '');
    }

    const names = parseAtReferences(text);
    if (names.length === 0) return parts.join('\n').trimEnd();

    parts.push('以下是消息中通过 @ 引用的笔记内容：', '');
    for (const name of names) {
        const file = view.app.vault.getMarkdownFiles().find(f => f.basename === name);
        if (!file) {
            parts.push(`引用笔记「${name}」未找到，已跳过。`, '');
            continue;
        }
        const content = await view.app.vault.read(file);
        parts.push(`### ${name}`, content, '');
    }
    return parts.join('\n');
}

/** 生成"当前正在查看笔记"提示行；无活动笔记时返回空字符串 */
export function buildCurrentNoteLink(view: WorkbuddianChatView): string {
    const file = view.app.workspace.getActiveFile();
    if (!file) return '';
    return `当前正在查看笔记：《${file.basename}》（${file.path}）`;
}

export async function handleKeydown(view: WorkbuddianChatView, e: KeyboardEvent) {
    // Esc 关闭 @ / / 补全下拉；仅在下拉确实可见时拦截，避免吞掉 Obsidian 自身的 Esc 行为
    if (e.key === 'Escape' && !view.atSuggestEl.hasClass('workbuddian-hidden')) {
        e.stopPropagation();
        closeSuggest(view);
        return;
    }
    // 补全下拉打开时接管方向键与回车：否则回车会直接走发送，把「@」或「/xxx」当正文发出去
    if (!view.atSuggestEl.hasClass('workbuddian-hidden')) {
        const items = suggestItems(view);
        if (items.length > 0) {
            // 组字态（拼音选字）下方向键要留给输入法选候选，不能被这里拦截去移动补全高亮
            if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !e.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                highlightSuggest(view, nextSuggestIndex(view.suggestIndex, items.length, e.key === 'ArrowDown' ? 1 : -1));
                return;
            }
            // 用 shouldSendMessage 而非自行拼条件：它与「这次回车本来会发送消息」同一语义，
            // 也是这里唯一需要接管的场景——同时保证与其组字防护（isComposing + keyCode 229）
            // 完全一致，不会开出一条防护更弱的岔路（见 I4）
            if (shouldSendMessage(e)) {
                e.preventDefault();
                const idx = view.suggestIndex >= 0 && view.suggestIndex < items.length ? view.suggestIndex : 0;
                items[idx].click(); // 复用条目自身的插入逻辑
                return;
            }
        }
    }
    if (shouldSendMessage(e)) {
        e.preventDefault();
        await sendMessage(view);
    }
}

export async function sendMessage(view: WorkbuddianChatView) {
    if (view.isStreaming) return;

    const text = view.inputEl.value.trim();
    // 纯附件消息（粘贴图片后不打字直接发）也要能发出去，因此附件非空时不拦截
    if (!text && view.attachments.length === 0) return;

    // 指令模式：# 开头 → 打开常驻指令弹窗，不发送
    const instr = parseInstructionInput(text);
    if (instr !== null) {
        openInstructionModal(view, instr);
        return;
    }

    const slash = parseSlashCommand(text);
    // A1 模板命令:输入框里是 /翻译 这类纯命令(无参数)时,填入模板正文等待编辑,不发送
    if (slash && findTemplate(slash.name) && slash.rest === '') {
        view.inputEl.value = findTemplate(slash.name)!.prompt;
        view.inputEl.setSelectionRange(0, 0);
        adjustTextareaHeight(view);
        renderReferenceChips(view);
        view.scheduleDraftPersist();
        return;
    }
    if (slash?.name === 'clear') {
        // /clear：本地新建对话，不发 CLI
        await createNewChat(view);
        view.inputEl.value = '';
        adjustTextareaHeight(view);
        view.persistActiveDraft();
        return;
    }
    if (slash?.name === 'resume' && slash.rest === '') {
        // /resume（不带参数）：本地弹出会话选择器，不发 CLI；带参数保持原透传行为
        view.inputEl.value = '';
        adjustTextareaHeight(view);
        view.persistActiveDraft();
        openResumeModal(view);
        return;
    }

    view.inputEl.value = '';
    adjustTextareaHeight(view);
    renderReferenceChips(view);
    view.persistActiveDraft();
    await sendText(view, text);
}

/** 发送按钮随生成状态切换；界面重建后按钮是新的，也按当前状态设置 */
export function updateSendButton(view: WorkbuddianChatView) {
    const label = t(view.isStreaming ? 'input.stop' : 'input.send');
    setIcon(view.sendBtn, view.isStreaming ? 'square' : 'send');
    view.sendBtn.setAttribute('aria-label', label);
    view.sendBtn.setAttribute('title', label);
}

/** resend：重试 / 重新生成时带回原消息的附件；不传则使用并清空输入框里的附件 */
export async function sendText(view: WorkbuddianChatView, text: string, permissionModeOverride?: PermissionMode, resend?: string[]) {
    const slash = parseSlashCommand(text);
    const attachments = resend ?? [...view.attachments];
    // 在飞的自动标题是可丢弃后台任务：用户消息优先，取消它让出串行队列（否则用户要等标题轮 10-15s 才开始吐字）
    if (view.titleSessionKey) view.api.cancel(view.titleSessionKey);
    // 确保有活跃对话
    let conv = view.getActiveConversation();
    if (!conv) {
        conv = view.manager.createConversation();
        view.activeConvId = conv.id;
        renderTabs(view);
    }

    // 首次对话自动生成 sessionId，后续多轮对话保持上下文连贯
    if (!conv.sessionId) {
        conv.sessionId = view.api.generateId();
    }
    const workspace = view.getActiveWorkspace();

    // vault 外附件授权闸（WB-002）：CLI default 模式对 Read 一律自动放行（含 cwd 之外，实测），
    // 因此"读 vault 外附件必须先授权"由插件侧把关；取消则整条消息不发送（内容根本到不了模型）
    const vp = view.vaultPath;
    if (vp && attachments.length && !slash) {
        const allowed = new Set(view.settings.allowedExternalPaths);
        const pendingExternal = attachments.filter((p) => isAbsolutePath(p) && !isPathInsideVault(p, vp) && !allowed.has(p));
        if (pendingExternal.length) {
            const decision = await confirmExternalAccess(view.app, pendingExternal);
            if (decision === 'cancel') {
                view.inputEl.value = text; // 恢复未发送的正文，附件 chips 保持不动
                if (resend) {
                    view.attachments = [...resend]; // 重发时原消息已移除，附件也要放回输入框
                    renderAttachmentChips(view);
                }
                adjustTextareaHeight(view);
                renderReferenceChips(view); // @[[引用]] 的可视镜像一并恢复
                view.persistActiveDraft();
                return;
            }
            if (decision === 'always') {
                view.settings.allowedExternalPaths = [...allowed, ...pendingExternal];
                await view.saveSettingsCallback();
            }
        }
    }

    const isFirstExchange = conv.messages.length === 0;
    // 添加用户消息
    const convId = conv.id;
    // 存绝对路径（而非文件名），渲染层据此出缩略图；旧消息存的是文件名，由 isAbsolutePath 区分
    // 斜杠命令原样透传、不带附件：附件留在输入框，消息里也不能显示成已发送
    const titleBefore = conv.title;
    view.manager.addMessage(convId, 'user', text, slash ? [] : attachments);
    if (conv.title !== titleBefore) renderTabs(view); // 首条消息会成为会话标题
    await renderMessages(view);

    // 创建 AI 消息占位，标记为等待回复中
    const aiMsg = view.manager.addMessage(convId, 'assistant', '');
    if (!aiMsg) return;

    const sessionKey = conv.sessionId;
    view.streamingMsgId = aiMsg.id;
    view.streamingSessionKey = sessionKey;
    view.stopRequested = false;
    view.streamingRow = null;
    view.isStreaming = true;
    updateSendButton(view);
    await renderMessages(view);

    // 流式发送
    let firstChunk = true;
    let thinkingContent = '';
    let textContent = '';
    let resultText = '';
    let completed = false; // 收到 done 才算正常结束；用户停止时没有
    const chunkStats: Record<string, number> = {};
    const toolRows = new Map<string, HTMLElement>(); // toolCallId → 工具行（同 id 后续 chunk 就地更新）
    let turnRejected = false; // 本轮有批准卡被拒绝：收尾无正文时写本地化终态，不让 thinking 顶包（WB-009）
    try {
        let contextText: string;
        let addDirs: string[] = [];
        // vault 内图片附件 → ACP 原生图片块（图片在前文本在后）；vault 外/读失败的退回路径注入
        const images: Array<{ data: string; mimeType: string }> = [];
        if (slash) {
            // 斜杠命令：原样透传，不注入 vault 前缀 / 笔记链接 / @引用
            contextText = text;
        } else {
            const referenceBlock = await buildReferenceBlock(view, text);
            const pathAttachments: string[] = [];
            for (const attachPath of attachments) {
                if (isImagePath(attachPath) && view.vaultPath && isPathInsideVault(attachPath, view.vaultPath)) {
                    try {
                        const rel = attachPath.slice(view.vaultPath.length).replace(/^[\\/]/, '');
                        const buf = await view.app.vault.adapter.readBinary(rel);
                        images.push({
                            data: Buffer.from(buf).toString('base64'),
                            mimeType: mimeForExt(attachPath.slice(attachPath.lastIndexOf('.'))),
                        });
                        continue;
                    } catch (e) {
                        bbLog('[WB] 图片读取失败，退回路径注入:', attachPath, e);
                    }
                }
                pathAttachments.push(attachPath);
            }
            const attachmentBlock = buildAttachmentBlock(pathAttachments);
            // v1 用这些目录拼 --add-dir 放开读取权限；v2（ACP）起 provider 忽略 addDirs（占位兼容），
            // vault 外附件的读取授权由 sendText 入口的插件侧确认弹窗把关（WB-002；CLI default 模式对 Read 不弹卡）
            addDirs = attachmentDirs(pathAttachments);
            const selectionBlock = view.selection ? buildSelectionBlock(view.selection.text, view.selection.note) : '';
            const extraBlock = [referenceBlock, attachmentBlock, selectionBlock].filter(Boolean).join('\n\n---\n\n');
            const currentNoteLink = workspace.injectCurrentNoteLink ? buildCurrentNoteLink(view) : '';
            contextText = assembleContextText(
                text, view.vaultPath, workspace.injectVaultContext, currentNoteLink, extraBlock, workspace.customInstruction
            );
            // 附件用完即清空；选区是实时镜像，取消选择才消失，这里不清。重发用的是原消息的附件，不动输入框
            if (!resend && view.attachments.length) {
                view.attachments = [];
                renderAttachmentChips(view);
            }
        }

        // 渲染期间就切走时，这一行还没画出来：先建好放着，切回来由 renderMessages 放回
        if (!view.streamingRow) {
            view.streamingRow = createDiv({ cls: 'workbuddian-message-row workbuddian-message-assistant' });
            view.streamingRow.createDiv({ cls: 'workbuddian-bubble' });
        }
        const msgEl = view.streamingRow;
        const streamingBubble = msgEl.querySelector('.workbuddian-bubble');
        if (!(streamingBubble instanceof HTMLElement)) {
            throw new Error(t('input.bubbleNotFound'));
        }

        // 流式渲染节流：text chunk 只更新数据；DOM 渲染合并到 ≥150ms 节奏，流末强制 flush
        let lastDomRender = 0;
        let renderTimer: number | null = null;
        let rendering = false;
        let renderDirty = false;
        const pumpTextRender = async () => {
            if (rendering) { renderDirty = true; return; }
            rendering = true;
            do {
                renderDirty = false;
                lastDomRender = Date.now();
                await renderMarkdownContent(view, streamingBubble, textContent);
            } while (renderDirty);
            rendering = false;
        };
        const scheduleTextRender = () => {
            const wait = 150 - (Date.now() - lastDomRender);
            if (wait <= 0 && !rendering) { void pumpTextRender(); return; }
            if (renderTimer === null) {
                renderTimer = window.setTimeout(() => { renderTimer = null; void pumpTextRender(); }, Math.max(wait, 0));
            }
        };
        const flushTextRender = async () => {
            if (renderTimer !== null) { window.clearTimeout(renderTimer); renderTimer = null; }
            renderDirty = true;
            while (rendering) await new Promise((r) => window.setTimeout(r, 16));
            await pumpTextRender();
        };

        // ACP 旁路注册：批准卡渲染进当前 assistant 气泡区；用量/配置回流按会话 key 路由到本面板
        let tasks = carryOverTasks(taskLists.get(convId));
        view.api.onPermissionRequest(sessionKey, (data) => {
            if (data.detail.kind === 'question') {
                renderQuestionCard(view, msgEl, data, data.detail.questions);
            } else {
                void renderApprovalCard(view, msgEl, data, (kind) => { if (kind === 'reject') turnRejected = true; });
            }
        });
        view.api.onUsage(sessionKey, (used, size) => {
            view.cliWindowSize = size;
            view.manager.setUsage(convId, { inputTokens: used });
            renderContextUsage(view, size);
        });
        view.api.onConfigUpdate(sessionKey, (cfg) => applyToolbarConfig(view, cfg));

        // R10 context-saving MCP:本条消息里 @mcp/xxx 命中的服务器,按需注入本次会话加载
        const mcpNames = extractMcpNames(text);
        for await (const chunk of view.api.sendMessage(
            conv.sessionId,
            contextText,
            view.vaultPath,
            addDirs,
            permissionModeOverride,
            images,
            mcpNames.length ? mcpNames : undefined,
            { model: workspace.model, mode: workspace.permissionMode, thoughtLevel: workspace.thoughtLevel },
        )) {
            const bubble = streamingBubble;

            if (firstChunk) {
                firstChunk = false;
                // 移除思考指示器
                const thinking = bubble.querySelector('.workbuddian-thinking');
                if (thinking instanceof HTMLElement) {
                    thinking.addClass('workbuddian-thinking-fadeout');
                    await new Promise(r => window.setTimeout(r, 200));
                    thinking.remove();
                }
            }

            chunkStats[chunk.type] = (chunkStats[chunk.type] || 0) + 1;

            if (chunk.type === 'thinking') {
                thinkingContent += chunk.content;
                let block = bubble.querySelector('.workbuddian-thinking-block');
                if (!(block instanceof HTMLElement)) {
                    block = bubble.createDiv({ cls: 'workbuddian-thinking-block' });
                    const header = block.createDiv({ cls: 'workbuddian-thinking-header' });
                    const icon = header.createSpan({ cls: 'workbuddian-thinking-header-icon' });
                    setIcon(icon, 'sparkles');
                    header.createSpan({ cls: 'workbuddian-thinking-header-text', text: t('input.thinking') });
                    const chevron = header.createSpan({ cls: 'workbuddian-thinking-header-chevron', text: '▸' });

                    const bodyDiv = block.createDiv({ cls: 'workbuddian-thinking-body workbuddian-hidden' });
                    header.addEventListener('click', () => {
                        const hidden = bodyDiv.hasClass('workbuddian-hidden');
                        bodyDiv.toggleClass('workbuddian-hidden', !hidden);
                        chevron.textContent = hidden ? '▾' : '▸';
                    });
                }
                const body = block.querySelector('.workbuddian-thinking-body');
                if (body instanceof HTMLElement) {
                    body.setText(thinkingContent);
                }
            } else if (chunk.type === 'tool') {
                if (chunk.toolStatus === 'completed') {
                    const next = applyTaskTool(tasks, chunk.toolName ?? '', chunk.toolDetail ?? '', chunk.toolOutput ?? '');
                    if (next !== tasks) {
                        tasks = next;
                        taskLists.set(convId, tasks);
                        renderTaskProgress(msgEl, tasks);
                    }
                }
                let toolsBlock = bubble.querySelector('.workbuddian-tools-block');
                if (!(toolsBlock instanceof HTMLElement)) {
                    toolsBlock = bubble.createDiv({ cls: 'workbuddian-tools-block' });
                    const hdr = toolsBlock.createDiv({
                        cls: 'workbuddian-tools-header',
                        attr: { role: 'button', tabindex: '0', 'aria-expanded': 'false', 'aria-label': t('input.toolCallToggle') }
                    });
                    const icon = hdr.createSpan({ cls: 'workbuddian-tools-header-icon' });
                    setIcon(icon, 'wrench');
                    hdr.createSpan({ cls: 'workbuddian-tools-header-text', text: t('input.toolCall') });
                    const chevron = hdr.createSpan({ cls: 'workbuddian-tools-header-chevron', text: '▸' });

                    const toggleTools = () => {
                        const list = toolsBlock.querySelector('.workbuddian-tools-list');
                        if (list instanceof HTMLElement) {
                            const hidden = list.hasClass('workbuddian-hidden');
                            list.toggleClass('workbuddian-hidden', !hidden);
                            chevron.textContent = hidden ? '▾' : '▸';
                            hdr.setAttribute('aria-expanded', hidden ? 'true' : 'false');
                        }
                    };
                    hdr.addEventListener('click', toggleTools);
                    hdr.addEventListener('keydown', (e: KeyboardEvent) => {
                        if (isActivationKey(e.key)) {
                            e.preventDefault();
                            toggleTools();
                        }
                    });
                    toolsBlock.createDiv({ cls: 'workbuddian-tools-list workbuddian-hidden' });
                }
                const list = toolsBlock.querySelector('.workbuddian-tools-list');
                if (list instanceof HTMLElement) {
                    const toolName = chunk.toolName || '';
                    const toolDetail = chunk.toolDetail || '';
                    // completed chunk 的 toolDetail 是 JSON 快照：行文本只留路径，JSON 仅供 parseFileChange
                    const completedChange = chunk.toolStatus === 'completed' ? parseFileChange(toolName, toolDetail) : null;
                    let rowText = chunk.toolStatus === 'completed'
                        ? `${toolName} ${completedChange?.path ?? ''}`.trim()
                        : `${toolName} ${toolDetail}`.trim();
                    // completed 没解析出路径时保留流式阶段已有的行文本（可能已带路径），不反向覆盖成裸工具名（WB-003）
                    if (chunk.toolStatus === 'completed' && !completedChange?.path && chunk.toolCallId && toolRows.has(chunk.toolCallId)) {
                        rowText = toolRows.get(chunk.toolCallId)!.querySelector('.workbuddian-tool-call-text')?.textContent || rowText;
                    }
                    let row: HTMLElement;
                    if (chunk.toolCallId && toolRows.has(chunk.toolCallId)) {
                        // 同一工具调用的后续 chunk：就地更新行文本，不新增行
                        row = toolRows.get(chunk.toolCallId)!;
                        row.querySelector('.workbuddian-tool-call-text')?.setText(rowText);
                    } else {
                        row = list.createDiv({ cls: 'workbuddian-tool-call' });
                        const icon = row.createSpan({ cls: 'workbuddian-tool-call-icon' });
                        setIcon(icon, toolIconName(toolName));
                        row.createSpan({ cls: 'workbuddian-tool-call-text', text: rowText });
                        if (chunk.toolCallId) toolRows.set(chunk.toolCallId, row);
                    }
                    // 折叠行直接显示最近一次调用的命令/文件（#18），不用展开就知道在做什么
                    toolsBlock.querySelector('.workbuddian-tools-header-text')?.setText(toolsHeaderText(
                        Array.from(list.querySelectorAll('.workbuddian-tool-call-text'), el => el.textContent ?? '')));

                    // 终态：diff 预览 + 撤销按钮（v1 原路径复活）；dataset 幂等防重复 completed
                    if (completedChange && row.dataset.diffRendered !== '1') {
                        row.dataset.diffRendered = '1';
                        // 路径规范化：CLI 可能回相对路径，统一转成绝对路径，
                        // 否则 vault 内判定（撤销按钮）与 undoEdit 的 fs 读写都会落空（WB-003）
                        const change: FileEdit | FileWrite = view.vaultPath && !isAbsolutePath(completedChange.path)
                            ? { ...completedChange, path: `${view.vaultPath.replace(/[\\/]$/, '')}/${completedChange.path}` }
                            : completedChange;
                        const diffLines = change.kind === 'write'
                            ? lineDiff('', change.newText)
                            : lineDiff(change.oldText, change.newText);

                        const diffBlock = list.createDiv({ cls: 'workbuddian-tool-diff' });
                        // diff 跟在所属行之后（增量更新下行序与完成序可能交错）
                        list.insertBefore(diffBlock, row.nextSibling);
                        const diffHeader = diffBlock.createDiv({
                            cls: 'workbuddian-tool-diff-header',
                            attr: { role: 'button', tabindex: '0', 'aria-expanded': 'false', 'aria-label': t('tool.diffToggle') }
                        });
                        diffHeader.createSpan({ text: `${t('tool.diffTitle')} ${fileBasename(change.path)}` });
                        const diffChevron = diffHeader.createSpan({ text: '▸' });

                        // 撤销按钮：仅 Edit（Write 无旧内容可回退）且目标在 vault 内才提供。
                        // newText === '' 时排除：这是纯删除操作，indexOf('') 恒返回 0，
                        // 无法区分「文件未变」与「已面目全非」，也没有任何锚点能定位当初删除的位置——
                        // 任何插入都是猜测，因此和 Write 一样归为不可安全回滚，不显示按钮。
                        if (change.kind === 'edit' && change.newText !== '' && view.vaultPath && isPathInsideVault(change.path, view.vaultPath)) {
                            const undoBtn = diffHeader.createEl('button', {
                                cls: 'workbuddian-tool-diff-undo',
                                text: t('tool.undo'),
                                attr: { title: t('tool.undo'), 'aria-label': t('tool.undo') }
                            });
                            undoBtn.addEventListener('click', (evt) => {
                                evt.stopPropagation(); // 别顺带触发 header 的展开/折叠
                                undoEdit(change, undoBtn);
                            });
                            undoBtn.addEventListener('keydown', (evt) => {
                                // Enter/Space 激活按钮时 keydown 会冒泡到 diffHeader，同样要挡掉，
                                // 否则键盘用户点一下撤销按钮会顺带把 diff 折叠/展开
                                if (isActivationKey(evt.key)) evt.stopPropagation();
                            });
                        }

                        const diffBody = diffBlock.createDiv({ cls: 'workbuddian-tool-diff-body workbuddian-hidden' });
                        renderDiffRows(diffBody, diffLines);

                        const toggleDiff = () => {
                            const hidden = diffBody.hasClass('workbuddian-hidden');
                            diffBody.toggleClass('workbuddian-hidden', !hidden);
                            diffChevron.textContent = hidden ? '▾' : '▸';
                            diffHeader.setAttribute('aria-expanded', hidden ? 'true' : 'false');
                        };
                        diffHeader.addEventListener('click', toggleDiff);
                        diffHeader.addEventListener('keydown', (e: KeyboardEvent) => {
                            if (isActivationKey(e.key)) {
                                e.preventDefault();
                                toggleDiff();
                            }
                        });
                    }

                    // Bash/Shell 终态：终端输出块；Agent 终态：子代理中继输出块（与 diff 互斥——这两类本无 parseFileChange）
                    const outputTitle = toolName === 'Agent' ? t('tool.agentOutput') : t('tool.output');
                    if (chunk.toolStatus === 'completed' && chunk.toolOutput
                        && (toolName === 'Bash' || toolName === 'Shell' || toolName === 'Agent') && row.dataset.bashRendered !== '1') {
                        row.dataset.bashRendered = '1';
                        const bashBlock = list.createDiv({ cls: 'workbuddian-bash-block' });
                        const bashHeader = bashBlock.createDiv({
                            cls: 'workbuddian-tool-diff-header',
                            attr: { role: 'button', tabindex: '0', 'aria-expanded': 'true', 'aria-label': t('tool.outputToggle') }
                        });
                        bashHeader.createSpan({ text: outputTitle });
                        const bashChevron = bashHeader.createSpan({ text: '▾' });
                        // Bash 输出默认展开：这是用户关心的「命令结果」，不是过程细节；
                        // 思考/工具/diff 保持折叠（内部过程），避免长对话被过程块占满屏幕
                        const bashBody = bashBlock.createDiv({ cls: 'workbuddian-bash-body' });
                        bashBody.createEl('pre', { text: chunk.toolOutput });
                        const toggleBash = () => {
                            const hidden = bashBody.hasClass('workbuddian-hidden');
                            bashBody.toggleClass('workbuddian-hidden', !hidden);
                            bashChevron.textContent = hidden ? '▾' : '▸';
                            bashHeader.setAttribute('aria-expanded', hidden ? 'true' : 'false');
                        };
                        bashHeader.addEventListener('click', toggleBash);
                        bashHeader.addEventListener('keydown', (e: KeyboardEvent) => {
                            if (isActivationKey(e.key)) {
                                e.preventDefault();
                                toggleBash();
                            }
                        });
                        list.insertBefore(bashBlock, row.nextSibling);
                    }
                }
            } else if (chunk.type === 'text') {
                textContent = appendTextChunk(textContent, chunk.content); // 重叠感知拼接（WB-010）
                view.manager.updateMessage(convId, aiMsg.id, textContent, true);
                scheduleTextRender();
            } else if (chunk.type === 'error') {
                view.manager.setError(convId, aiMsg.id, chunk.content);
                new Notice(`${t('input.requestFailed')}: ${chunk.content}`);
            } else if (chunk.type === 'done') {
                completed = true;
                // result 事件带的 token 用量 → 存入会话，供上下文指示器渲染（末尾 flush 持久化）
                if (chunk.usage) view.manager.setUsage(convId, chunk.usage);
                // result 事件里的最终文本作兜底：有些回复只在这里给正文，不走流式 text chunk
                if (chunk.content) {
                    resultText = chunk.content;
                }
            }
        }

        await flushTextRender(); // 流末兜底：确保 bubble 与 textContent 一致再进收尾
        let finalContent = pickFinalContent(textContent, resultText);
        if (!finalContent && turnRejected) finalContent = t('input.rejectedTurn');
        if (!finalContent && view.stopRequested) finalContent = t('input.stoppedTurn');
        view.manager.updateMessage(convId, aiMsg.id, finalContent);

        let displayContent = finalContent;
        if (!finalContent) {
            // 诊断：本轮各类 chunk 计数 + result 文本长度，便于判断是纯工具轮/超时/真空回复
            // 零 chunk（路由被丢 / 并发被吞没的特征签名）升级为错误日志（WB-001）
            if (Object.keys(chunkStats).length === 0) {
                bbError('[WB] empty response — 零 chunk（路由丢失或并发吞没嫌疑）');
            } else {
                bbLog('[WB] empty response — chunks:', JSON.stringify(chunkStats), '| resultLen:', resultText.length);
            }
            displayContent = t('input.noResponse');
            view.manager.updateMessage(convId, aiMsg.id, displayContent);
        }

        // C1：这里不再整体 renderMessages——它会连带销毁本轮刚建好的工具行/diff/批准卡，
        // 且发生在 view.isStreaming 置假之前，批准卡按钮会因此等不到可用窗口。
        // text chunk 已经在流式过程中增量渲染进 bubble；只有最终内容退回到了 result
        // 兜底、拒绝终态或上面的空态兜底文案时，bubble 里还没有对应内容，才需要在这里补渲染一次。
        if (!textContent) {
            await renderMarkdownContent(view, streamingBubble, displayContent);
        }

        // 补复制按钮：本行是 isWaiting=true 时创建的（不渲染按钮），C1 又跳过了 renderMessages 整体重建，
        // 流式结束后这里补上，与其它消息一致（已存在则不重复添加）
        if (!msgEl.querySelector('.workbuddian-message-actions')) {
            renderMessageActions(view, msgEl, { ...aiMsg, content: displayContent });
        }

        // 清理占位的思考指示器：正常情况下已在首个 chunk 到达时移除（见上方 firstChunk 分支），
        // 这里是零 chunk（例如流式一开始就报错）场景的兜底
        const thinkingPlaceholder = streamingBubble.querySelector('.workbuddian-thinking');
        if (thinkingPlaceholder instanceof HTMLElement) {
            thinkingPlaceholder.remove();
        }
        const thinkingLabel = streamingBubble.querySelector('.workbuddian-thinking-header-text');
        if (thinkingLabel instanceof HTMLElement) {
            thinkingLabel.setText(t('input.thought'));
        }
        // renderMessages 原本顺带做的两件事，跳过它之后须显式补上：刷新用量圆环、滚到底部
        renderContextUsage(view);
        if (msgEl.isConnected) scrollToBottom(view); // 正在看别的会话时不动它的滚动位置
        announce(view, `${t('a11y.newReply')}${displayContent}`);
        await view.manager.flush();
        // 自动标题：首轮正常结束且开关开 → 一次性辅助会话生成；用户已改名则不覆盖。
        // 用户停止的首轮不生成：标题请求会在 CLI 处理取消时切走活动会话，紧接着发的下一条可能一直没有回复（实测）
        if (completed && isFirstExchange && view.settings.autoTitle) void maybeAutoTitle(view, convId, text);
        // /effort <level> 是 CLI 侧配置变更，但 CLI 不会回流 config_option_update（smoke 探针实测）：
        // 本轮无错完成后按用户输入乐观同步（WB-007）。必须同时进 provider config——
        // 否则 CLI 重启后 applyConfig 会把旧的 provider 值重新灌回并回流覆盖设置（WB-RT-006）
        if (slash?.name === 'effort') {
            const level = slash.rest.trim().split(/\s+/)[0] ?? '';
            if (isThoughtLevel(level) && level !== workspace.thoughtLevel) {
                view.updateActiveWorkspace({ thoughtLevel: level });
            }
        }
    } catch (error: unknown) {
        // 未登录是新手最常见的断点：自动弹出浏览器登录流程，而不是只丢一张错误卡
        if (view.settings.backend === 'codebuddy'
            && error instanceof AcpStartFailure && error.tier === 'auth-required') {
            document.dispatchEvent(new CustomEvent('workbuddian:codebuddy-login'));
        }
        const message = getErrorMessage(error);
        view.manager.setError(convId, aiMsg.id, message);
        new Notice(`${t('input.requestFailed')}: ${message}`);
        view.streamingRow = null; // 换成错误卡，不能再放回生成中的那一行
        view.streamingMsgId = null;
        await renderMessages(view);
        announce(view, `${t('input.requestFailed')}: ${message}`);
    } finally {
        view.isStreaming = false;
        view.streamingMsgId = null;
        view.streamingSessionKey = null;
        view.streamingRow = null;
        updateSendButton(view);
    }
}

/** 首轮结束后生成 AI 标题（一次性辅助会话）；失败静默保留 fallback，用户已改名不覆盖 */
async function maybeAutoTitle(view: WorkbuddianChatView, convId: string, userText: string) {
    const titleKey = view.api.generateId();
    view.titleSessionKey = titleKey;
    try {
        const title = await requestTitle(
            view.api, titleKey, buildTitlePrompt(t('chat.autoTitlePrompt'), userText), view.vaultPath, userText);
        const conv = view.manager.getById(convId);
        if (title && conv && shouldApplyAutoTitle(conv.title, userText)) {
            view.manager.renameConversation(convId, title);
            renderTabs(view);
        }
    } catch (e) {
        bbLog('[WB] 自动标题生成失败（忽略）:', e);
    } finally {
        if (view.titleSessionKey === titleKey) view.titleSessionKey = null;
    }
}

/** 可以重发的附件：旧消息只存了文件名，没有路径，无法再读取 */
function resendable(msg: { attachments?: string[] }): string[] {
    return (msg.attachments ?? []).filter(isAbsolutePath);
}

/** 重试最近一次出错的发送：删最后一对 user+assistant，用同一条 user 消息（文本和附件）重发 */
export async function retryLastMessage(view: WorkbuddianChatView) {
    if (view.isStreaming) return;
    const conv = view.getActiveConversation();
    if (!conv) return;
    const last = view.manager.deleteLastExchange(conv.id);
    if (!last) return;
    await renderMessages(view);
    await sendText(view, last.text, undefined, resendable(last));
}

/**
 * 编辑已发的 user 消息并重发：截断该条及之后消息,把该条文本填入输入框等待编辑,用户改完发送。
 * 不重发自动——用户先改再手动发(可调整/取消)。
 */
export async function editAndResendMessage(view: WorkbuddianChatView, msg: ChatMessage) {
    if (view.isStreaming) return;
    const conv = view.getActiveConversation();
    if (!conv) return;
    // 截断到该条(不含该条):删掉这条及之后,用户重新编辑这条的文本再发
    view.manager.truncateToMessage(conv.id, msg.id, false);
    await renderMessages(view);
    // 把原文填入输入框等待编辑
    view.inputEl.value = msg.content;
    view.attachments = resendable(msg);
    renderAttachmentChips(view);
    adjustTextareaHeight(view);
    renderReferenceChips(view);
    view.scheduleDraftPersist();
    view.inputEl.focus();
    new Notice(t('render.editResendHint'));
}

/** 重新生成某条 assistant 消息:截到该条前一条,基于上文让 AI 重答 */
export async function regenerateMessage(view: WorkbuddianChatView, msg: ChatMessage) {
    if (view.isStreaming) return;
    const conv = view.getActiveConversation();
    if (!conv) return;
    // 找到该 assistant 消息前最近的 user 消息,截断到 user 消息(含),让 AI 重答
    const messages = conv.messages;
    const idx = messages.findIndex((m) => m.id === msg.id);
    if (idx < 0) return;
    // 从目标 assistant 往前找最近的 user 消息
    let userIdx = -1;
    for (let i = idx - 1; i >= 0; i--) {
        if (messages[i].role === 'user') { userIdx = i; break; }
    }
    if (userIdx < 0) return; // 没有上文 user 消息,无法重新生成
    const userText = messages[userIdx].content;
    const attachments = resendable(messages[userIdx]);
    // 截断到 user 消息(不含该条之后的),然后用该 user 文本重发
    view.manager.truncateToMessage(conv.id, messages[userIdx].id, false);
    await renderMessages(view);
    await sendText(view, userText, undefined, attachments);
}

/** 打开 Workbuddian 设置页（Obsidian 私有 API，缺失时静默） */
export function openWorkbuddianSettings(view: WorkbuddianChatView) {
    const setting = (view.app as unknown as { setting?: { open?: () => void; openTabById?: (id: string) => void } }).setting;
    setting?.open?.();
    setting?.openTabById?.('workbuddian');
}
