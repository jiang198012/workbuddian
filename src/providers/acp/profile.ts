import type { PermissionMode } from '../../shared/cliOptions';
import { resolveCodebuddyPath } from '../../utils/cliPath';
import type { AcpUpdate } from './events';
import type { StandardAcp } from './standard';

/** applyRemoteModel 对传输层的最小依赖（AcpClient/AcpClientFacade 天然满足） */
export interface ModelConfigClient {
    request<T = unknown>(method: string, params: Record<string, unknown>): Promise<T>;
}

/** 后端方言剖面：ACP 共享引擎与具体 CLI 之间的全部差异点 */
export interface AcpBackendProfile {
    readonly id: 'codebuddy' | 'hermes' | 'acp';
    /** 有值 = 严格按 ACP 标准管理会话、权限和模型；CodeBuddy 和 Hermes 有各自的特殊行为，不用它 */
    readonly standard?: StandardAcp;
    /** CLI 路径解析；空值表示未找到可用的后端，不得自动切换其他产品。 */
    resolveCliPath(customPath: string): string;
    /** spawn 时 CLI 后的 ACP 入口参数 */
    readonly acpArgs: readonly string[];
    /**
     * 纯路径（非 wrapper/非 bare fallback）是否走 node 解释。
     * codebuddy CLI 是 JS 脚本 → true（v1 历史行为）；
     * hermes shim 是 bash（unset PYTHONPATH; exec venv/python）→ false，直接 spawn。
     */
    readonly spawnViaNode: boolean;
    /** 握手前仅提供默认模式，不把静态型号冒充实时可用目录。 */
    readonly fallbackModels: readonly string[];
    /** 插件权限模式 → agent 侧 mode id */
    mapOutgoingMode(mode: PermissionMode): string;
    /** agent 侧 mode id → 插件权限模式（不认识返回 undefined） */
    mapIncomingMode(modeId: string): PermissionMode | undefined;
    /** 模型下发到远端会话 */
    applyRemoteModel(client: ModelConfigClient, sessionId: string, model: string): Promise<void>;
    /** thoughtLevel 是否真下发（hermes 收下不执行 → false 跳过） */
    readonly supportsThoughtLevel: boolean;
    /** agent 能否向用户提问（AskUserQuestion）：决定握手是否声明能力、权限请求是否按提问处理 */
    readonly supportsQuestions: boolean;
    /** 用户拒绝一次批准后，是否要由插件停止本轮（agent 自己会结束的后端不需要） */
    readonly cancelAfterReject?: boolean;
    /** session/load 回放事件的 meta 判别（hermes 无标记 → 恒 false，靠引擎 load 窗口） */
    isReplayUpdate(update: AcpUpdate): boolean;
    /** extractToolName 读取的 _meta 键（空 = 只用 title 兜底） */
    readonly toolNameMetaKeys: readonly string[];
    /** fork 机制：/branch prompt 捕获（codebuddy）| session/fork RPC（hermes） */
    readonly forkMode: 'branch-prompt' | 'native-rpc';
    /** 工具事件归一化（探针实证 hermes rawInput 为 {tool, arguments} 嵌套）：返回平铺补丁，codebuddy 恒等 {} */
    normalizeToolCall(update: { title?: unknown; rawInput?: unknown; _meta?: unknown; [key: string]: unknown }):
        { toolName?: string; rawInput?: Record<string, unknown> };
}

/**
 * 引擎默认方言 = codebuddy（引擎的历史行为钉）。
 * 注意：本对象内联实现回放判别（与 events.ts 的 isReplayUpdate 同逻辑）——
 * profile.ts 不能运行时 import events.ts（events.ts 运行时 import 本文件拿默认值，会成环）。
 */
export const ACP_DEFAULT_PROFILE: AcpBackendProfile = {
    id: 'codebuddy',
    resolveCliPath: resolveCodebuddyPath,
    acpArgs: ['--acp'],
    spawnViaNode: true,
    fallbackModels: ['auto'],
    mapOutgoingMode: (m) => m,
    mapIncomingMode: (id) => id as PermissionMode,
    async applyRemoteModel(client, sessionId, model) {
        try {
            await client.request('session/set_config_option', { sessionId, configId: 'model', value: model });
        } catch { throw new Error(`模型设置失败：${model}`); }
    },
    supportsThoughtLevel: true,
    supportsQuestions: true,
    isReplayUpdate: (update) => {
        const meta = update._meta as Record<string, unknown> | undefined;
        const cb = meta?.['codebuddy.ai'] as { mode?: unknown } | undefined;
        return cb?.mode === 'history';
    },
    toolNameMetaKeys: ['codebuddy.ai/toolName'],
    forkMode: 'branch-prompt',
    normalizeToolCall: () => ({}),
};
