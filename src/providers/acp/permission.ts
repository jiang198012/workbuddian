import { ACP_DEFAULT_PROFILE, type AcpBackendProfile } from './profile';
import { parseAskQuestions, type AskQuestion } from '../../shared/askQuestion';
import { t } from '../../i18n';

export interface PermissionOptionData {
    optionId: string;
    kind: string;
    label: string;
}

export type PermissionDetail =
    | { kind: 'write'; path: string; lines: number }
    /** extra：卡片主体没有显示出来的内容（只用于标准 ACP） */
    | { kind: 'edit'; path: string; oldText: string; newText: string; extra?: string }
    | { kind: 'bash'; command: string; extra?: string }
    | { kind: 'plan' }
    | { kind: 'question'; toolCallId: string; questions: AskQuestion[] }
    | { kind: 'generic'; summary: string };

export interface PermissionCardData {
    requestId: number;
    sessionId: string;
    toolName: string;
    detail: PermissionDetail;
    options: PermissionOptionData[];
    isPlanApproval: boolean;
}

function asRecord(v: unknown): Record<string, unknown> {
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

function summarize(rawInput: Record<string, unknown>): string {
    try {
        const s = JSON.stringify(rawInput);
        return s.length > 200 ? s.slice(0, 197) + '...' : s;
    } catch {
        return '';
    }
}

function buildDetail(toolName: string, rawInput: Record<string, unknown>, isPlan: boolean): PermissionDetail {
    if (isPlan) return { kind: 'plan' };
    const path = typeof rawInput.file_path === 'string' ? rawInput.file_path
        : typeof rawInput.path === 'string' ? rawInput.path : '';
    // hermes write_file 与 codebuddy Write 同构（归一化后 arguments 平铺为 {path, content}，探针实证）
    if ((toolName === 'Write' || toolName === 'write_file') && typeof rawInput.content === 'string') {
        return { kind: 'write', path, lines: rawInput.content.split('\n').length };
    }
    if (toolName === 'Edit' || toolName === 'MultiEdit') {
        return {
            kind: 'edit', path,
            oldText: typeof rawInput.old_string === 'string' ? rawInput.old_string : '',
            newText: typeof rawInput.new_string === 'string' ? rawInput.new_string : '',
        };
    }
    if ((toolName === 'Bash' || toolName === 'Shell') && typeof rawInput.command === 'string') {
        return { kind: 'bash', command: rawInput.command };
    }
    return { kind: 'generic', summary: summarize(rawInput) };
}

/** 太长时写明还有多少没显示，不能悄悄截掉 */
function clip(text: string, max: number): string {
    return text.length <= max ? text : text.slice(0, max) + t('approval.clipped').replace('{count}', String(text.length - max));
}

const items = (v: unknown) => (Array.isArray(v) ? v.map(asRecord) : []);
const joinLines = (values: unknown[]) => [...new Set(values.filter((s): s is string => typeof s === 'string' && !!s))].join('\n');
/** 参数的原样文字；空对象和没有参数时为空 */
const rawText = (v: unknown) => (v === undefined || v === null || JSON.stringify(v) === '{}' ? '' : JSON.stringify(v));

/** content 里的每一项都要有显示：改动、说明文字，以及链接等其他内容 */
function describeContent(content: Array<Record<string, unknown>>): string[] {
    const diff = (d: Record<string, unknown>) => [
        d.path, ...(typeof d.oldText === 'string' ? [`- ${d.oldText}`] : []), ...(typeof d.newText === 'string' ? [`+ ${d.newText}`] : []),
    ].join('\n');
    return [
        clip(joinLines(content.filter((c) => c.type === 'diff').map(diff)), 8000),
        clip(joinLines(content.filter((c) => c.type !== 'diff').map((c) => asRecord(c.content).text ?? JSON.stringify(c.content ?? c))), 2000),
    ];
}

/**
 * 标准 ACP 的通用卡片：原始参数、涉及的文件、每处改动和说明都列出来。
 * 参数和路径在前，各段单独限长：说明文字可以很长，不能把它们挤掉。
 */
function describeToolCall(toolCall: Record<string, unknown>): string {
    const content = items(toolCall.content);
    return [
        clip(rawText(toolCall.rawInput), 8000),
        clip(joinLines([...items(toolCall.locations), ...content].map((x) => x.path)), 2000),
        ...describeContent(content),
    ].filter(Boolean).join('\n');
}

/**
 * 标准 ACP 的批准卡：以智能体发来的原始数据为准，主体没显示的一律列在 extra 里，
 * 例如关闭沙盒、在哪台机器上执行。按参数名和值一起比对：值相同但含义不同的也要显示。
 */
function completeDetail(detail: PermissionDetail, toolName: string, toolCall: Record<string, unknown>): PermissionDetail {
    if (detail.kind !== 'bash' && detail.kind !== 'edit') return { kind: 'generic', summary: describeToolCall(toolCall) };
    const shown: Record<string, unknown> = detail.kind === 'bash' ? { command: detail.command } : {
        file_path: detail.path, path: detail.path, old_string: detail.oldText, new_string: detail.newText, content: detail.newText,
    };
    const raw = toolCall.rawInput;
    const rest = raw && typeof raw === 'object' && !Array.isArray(raw)
        ? Object.fromEntries(Object.entries(raw).filter(([key, value]) => !(key in shown && shown[key] === value))) : raw;
    const extra = joinLines([
        toolCall.title !== toolName ? clip(String(toolCall.title ?? ''), 500) : '',
        clip(rawText(rest), 8000),
        clip(joinLines(items(toolCall.locations).map((l) => l.path).filter((path) => path !== shown.path)), 2000),
        ...describeContent(items(toolCall.content).filter((c) => !(detail.kind === 'edit' && c.type === 'diff'
            && c.path === detail.path && (c.oldText ?? '') === detail.oldText && c.newText === detail.newText))),
    ]);
    return extra ? { ...detail, extra } : detail;
}

/** session/request_permission 的 params → 批准卡数据；DeferExecuteTool（rawInput.toolName==='ExitPlanMode'）特化为计划批准 */
export function mapPermissionRequest(
    requestId: number,
    params: unknown,
    profile: AcpBackendProfile = ACP_DEFAULT_PROFILE,
): PermissionCardData {
    const p = asRecord(params);
    const toolCall = asRecord(p.toolCall);
    const meta = asRecord(toolCall._meta);
    // hermes 的 rawInput 是 {tool, arguments} 嵌套（探针实证）：归一化后 toolName 取机器名、rawInput 取平铺参数
    const norm = profile.normalizeToolCall(toolCall);
    const rawInput = norm.rawInput ?? asRecord(toolCall.rawInput);
    const metaName = meta['codebuddy.ai/toolName'];
    const rawToolName = typeof rawInput.toolName === 'string' ? rawInput.toolName : '';
    // DeferExecuteTool 是委托包装器：展示名取内层工具（rawInput.toolName），如 mcp__fake__echo
    const title = typeof toolCall.title === 'string' && toolCall.title ? toolCall.title : 'tool';
    // 标准 ACP 的参数由模型填写，不能用来决定卡片的名字和类型
    const toolName = norm.toolName ?? (profile.standard ? title : typeof metaName === 'string' && metaName
        ? (metaName === 'DeferExecuteTool' && rawToolName ? rawToolName : metaName)
        : rawToolName || (typeof toolCall.title === 'string' ? toolCall.title : 'tool'));
    // 计划批准特化只看内层工具：rawInput.toolName === 'ExitPlanMode'
    // （DeferExecuteTool 也会包装普通 MCP/委托调用——2026-08-03 实测 mcp__fake__echo 走同一包装器）
    // 2.177 起 CLI 也会直接调用 ExitPlanMode，此时入参为空，只有工具名
    const isPlan = !profile.standard && (rawToolName === 'ExitPlanMode' || toolName === 'ExitPlanMode');
    const isQuestion = profile.supportsQuestions && toolName === 'AskUserQuestion';
    const built = buildDetail(toolName, rawInput, isPlan);
    // 只显示行数看不出写了什么：标准 ACP 按整篇新增显示
    const detail: PermissionDetail = profile.standard && built.kind === 'write'
        ? { kind: 'edit', path: built.path, oldText: '', newText: String(rawInput.content) } : built;
    const options: PermissionOptionData[] = (Array.isArray(p.options) ? p.options : [])
        .map((o) => {
            const rec = asRecord(o);
            return {
                optionId: typeof rec.optionId === 'string' ? rec.optionId : '',
                kind: typeof rec.kind === 'string' ? rec.kind : '',
                label: typeof rec.name === 'string' ? rec.name : '',
            };
        })
        .filter((o) => o.optionId);
    return {
        requestId,
        sessionId: typeof p.sessionId === 'string' ? p.sessionId : '',
        toolName,
        detail: isQuestion
            ? {
                kind: 'question',
                toolCallId: typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : '',
                questions: parseAskQuestions(rawInput),
            }
            : profile.standard ? completeDetail(detail, toolName, toolCall) : detail,
        options,
        isPlanApproval: isPlan,
    };
}

/** client 应答线形：{"result":{"outcome":{"outcome":"selected","optionId":"..."}}}（traffic.jsonl 实证） */
export function buildPermissionResult(optionId: string): { outcome: { outcome: 'selected'; optionId: string } } {
    return { outcome: { outcome: 'selected', optionId } };
}

type ApprovalKind = 'allow_once' | 'allow_always' | 'reject';
const APPROVAL_KINDS: readonly ApprovalKind[] = ['allow_once', 'allow_always', 'reject'];

/**
 * 标准 ACP 的批准按钮：每个选项一个，写明智能体给的名字。
 * “总是允许”可能只管这次会话，也可能永久生效，只写我们自己的说法会让人误会。
 */
export function approvalButtons(options: PermissionOptionData[]): Array<{ label: string; kind: ApprovalKind; optionId: string }> {
    const labels: Record<ApprovalKind, string> = { allow_once: t('approval.allow'), allow_always: t('approval.alwaysAllow'), reject: t('approval.reject') };
    const buttons = APPROVAL_KINDS.flatMap((kind) => options.filter((o) => o.kind.startsWith(kind))
        .map((o) => ({ kind, optionId: o.optionId, label: o.label ? `${labels[kind]}: ${o.label}` : labels[kind] })));
    return buttons.some((b) => b.kind === 'reject') ? buttons : [...buttons, { kind: 'reject', optionId: 'reject', label: labels.reject }];
}

/** 按 kind 找 optionId；allow_once 精确匹配以免撞上 allow_always */
export function pickOptionId(
    options: PermissionOptionData[],
    kindPrefix: 'allow_once' | 'allow_always' | 'reject',
): string | undefined {
    const hit = options.find((o) => kindPrefix === 'allow_once'
        ? o.kind === 'allow_once'
        : o.kind.startsWith(kindPrefix));
    return hit?.optionId;
}
