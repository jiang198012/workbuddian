import { resolveAgentCommand } from '../../utils/cliPath';
import type { AcpBackendProfile } from '../acp/profile';
import { StandardAcp } from '../acp/standard';

export type GenericProfile = AcpBackendProfile & { acpArgs: string[]; readonly standard: StandardAcp };

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

/** Kimi 把参数作为一段 JSON 文字放在首条事件里；之后的文字是工具输出，不能当参数 */
function inputOf(update: { rawInput?: unknown; [key: string]: unknown }): Record<string, unknown> {
    if (update.rawInput !== undefined || update.sessionUpdate !== 'tool_call' || !Array.isArray(update.content)) return rec(update.rawInput);
    const { text } = rec(rec(update.content[0]).content);
    try { return rec(JSON.parse(String(text))); } catch { return {}; }
}

/** 把标准字段换成界面已有的写法：文件改动在 content 的 diff 里，命令在 rawInput.command 里 */
const normalizeToolCall: AcpBackendProfile['normalizeToolCall'] = (update) => {
    // 先数清一共改了几处：删除等没有新内容的也算，不能因为格式不同就漏掉
    const diffs = (Array.isArray(update.content) ? update.content.map(rec) : []).filter((c) => c.type === 'diff');
    if (diffs.length > 1) return { rawInput: { files: diffs.map((d) => d.path) } }; // 只显示其中一个会误导批准
    const { path, oldText, newText } = diffs[0] ?? {};
    if (typeof path === 'string' && typeof newText === 'string') {
        return typeof oldText === 'string'
            ? { toolName: 'Edit', rawInput: { file_path: path, old_string: oldText, new_string: newText } }
            : { toolName: 'Write', rawInput: { file_path: path, content: newText } };
    }
    const input = inputOf(update);
    const { command } = input;
    const text = Array.isArray(command) ? command.map((a: unknown) => (/\s/.test(String(a)) ? JSON.stringify(a) : a)).join(' ') : command;
    return update.kind === 'execute' && typeof text === 'string' && text ? { toolName: 'Bash', rawInput: { ...input, command: text } }
        : update.rawInput === undefined && Object.keys(input).length ? { rawInput: input } : {};
};

/** 任何遵守 ACP 标准的智能体；每个 provider 一份，因为里面记着当前智能体的能力 */
export function createGenericProfile(): GenericProfile {
    return {
        id: 'acp',
        resolveCliPath: resolveAgentCommand,
        acpArgs: [],
        spawnViaNode: false,
        fallbackModels: ['auto'],
        // 权限和模型都由 standard 按智能体报出来的选项设置，这三项不会用到
        mapOutgoingMode: (mode) => mode,
        mapIncomingMode: () => undefined,
        applyRemoteModel: async () => {},
        supportsThoughtLevel: false,
        supportsQuestions: false,
        isReplayUpdate: () => false,
        toolNameMetaKeys: [],
        forkMode: 'native-rpc',
        normalizeToolCall,
        standard: new StandardAcp(),
    };
}
