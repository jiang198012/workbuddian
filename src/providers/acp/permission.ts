import { ACP_DEFAULT_PROFILE, type AcpBackendProfile } from './profile';
import { parseAskQuestions, type AskQuestion } from '../../shared/askQuestion';

export interface PermissionOptionData {
    optionId: string;
    kind: string;
    label: string;
}

export type PermissionDetail =
    | { kind: 'write'; path: string; lines: number }
    | { kind: 'edit'; path: string; oldText: string; newText: string }
    | { kind: 'bash'; command: string }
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

/** 标准 ACP 没有可识别的参数时：说明文字、涉及的文件和参数都列出来，让人看清在批准什么 */
function describeToolCall(toolCall: Record<string, unknown>, rawInput: Record<string, unknown>): string {
    const items = (v: unknown) => (Array.isArray(v) ? v.map(asRecord) : []);
    const lines = [
        ...items(toolCall.content).map((c) => asRecord(c.content).text),
        ...items(toolCall.locations).map((l) => l.path),
        Object.keys(rawInput).length ? JSON.stringify(rawInput) : '',
    ].filter((s): s is string => typeof s === 'string' && !!s);
    return [...new Set(lines)].join('\n').slice(0, 4000);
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
    const toolName = norm.toolName ?? (typeof metaName === 'string' && metaName
        ? (metaName === 'DeferExecuteTool' && rawToolName ? rawToolName : metaName)
        : rawToolName || (typeof toolCall.title === 'string' ? toolCall.title : 'tool'));
    // 计划批准特化只看内层工具：rawInput.toolName === 'ExitPlanMode'
    // （DeferExecuteTool 也会包装普通 MCP/委托调用——2026-08-03 实测 mcp__fake__echo 走同一包装器）
    // 2.177 起 CLI 也会直接调用 ExitPlanMode，此时入参为空，只有工具名
    const isPlan = rawToolName === 'ExitPlanMode' || toolName === 'ExitPlanMode';
    const isQuestion = profile.supportsQuestions && toolName === 'AskUserQuestion';
    const withDescription = (detail: PermissionDetail): PermissionDetail => (profile.standard && detail.kind === 'generic'
        ? { kind: 'generic', summary: describeToolCall(toolCall, rawInput) } : detail);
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
            : withDescription(buildDetail(toolName, rawInput, isPlan)),
        options,
        isPlanApproval: isPlan,
    };
}

/** client 应答线形：{"result":{"outcome":{"outcome":"selected","optionId":"..."}}}（traffic.jsonl 实证） */
export function buildPermissionResult(optionId: string): { outcome: { outcome: 'selected'; optionId: string } } {
    return { outcome: { outcome: 'selected', optionId } };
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
