import type { StreamChunk } from './events';
import {
    mapSessionUpdate, mapToolCallUpdate, mapUsageUpdate, mapConfigUpdate, type AcpUpdate,
} from './events';
import { ACP_DEFAULT_PROFILE, type AcpBackendProfile } from './profile';
import type { StandardAcp } from './standard';
import {
    mapPermissionRequest, buildPermissionResult, pickOptionId, type PermissionCardData, type PermissionOptionData,
} from './permission';
import { appendTextChunk } from '../../shared/responseFinalize';
import type { PermissionMode } from '../../shared/cliOptions';
import type { AskAnswers } from '../../shared/askQuestion';
import { bbLog } from '../../shared/logBuffer';

/** session 层对传输层的最小依赖（AcpClient 天然满足；测试用 fake） */
export interface AcpClientFacade {
    request<T = unknown>(method: string, params: Record<string, unknown>): Promise<T>;
    /** 把"再激活 load + prompt"原子排入串行队列；fn 内发 prompt 本体须用 rawRequest 防自排队死锁 */
    enqueuePrompt<T = unknown>(fn: () => Promise<T>): Promise<T>;
    /** 绕过串行队列直接发请求：仅供 enqueuePrompt 的 fn 内部使用 */
    rawRequest<T = unknown>(method: string, params: Record<string, unknown>): Promise<T>;
    notify(method: string, params: Record<string, unknown>): void;
    respond(requestId: number, result: unknown): void;
}

/** provider 与插件持久化之间的桥：main.ts 注入，读写 Conversation.acpSessionId */
export interface ConversationLookup {
    getAcpSessionId(key: string): string | undefined;
    setAcpSessionId(key: string, acpSessionId: string): void;
}

export interface TurnHandlers {
    onChunk(chunk: StreamChunk): void;
    onError(message: string): void;
    onPermissionRequest?(data: PermissionCardData): void;
    onUsage?(used: number, size: number): void;
    onConfigUpdate?(cfg: { mode?: string; model?: string; thoughtLevel?: string }): void;
}

export type SessionStatus = 'idle' | 'loading' | 'prompting' | 'awaitingPermission';

/**
 * refusal 的服务端原因（WorkBuddy 放在 _meta['codebuddy.ai/errorMessage']，#14）：
 * 结构化错误取 message，纯文本原样，空值/无 message 的结构返回 undefined；过长截断。
 */
export function refusalDetail(result: { _meta?: Record<string, unknown> } | undefined): string | undefined {
    const raw = result?._meta?.['codebuddy.ai/errorMessage'];
    if (typeof raw !== 'string' || !raw.trim()) return undefined;
    let text = raw.trim();
    try {
        const parsed = JSON.parse(text) as { message?: unknown } | null;
        if (parsed === null || typeof parsed === 'object') {
            text = typeof parsed?.message === 'string' ? parsed.message.trim() : '';
        }
    } catch { /* 非 JSON：按纯文本展示 */ }
    return text ? text.slice(0, 200) : undefined;
}

/** provider 级当前配置；对象引用在 provider/registry/各 session 间共享，改字段即对新会话生效 */
export interface SessionConfig { model: string; mode: string; mcpServers?: unknown[]; thoughtLevel?: string; /** 会话当前模型（session/new|load 返回），用于跳过同模型 set_model */ currentModel?: string }

/** prompt 在这么短的时间内返回「已取消」且没有任何内容，说明 CLI 没有执行它 */
const DROPPED_PROMPT_MS = 500;

/** 单次消息可覆盖的会话配置；全局 provider 配置仍作为默认值。 */
export type SessionConfigOverride = Partial<Pick<SessionConfig, 'model' | 'mode' | 'thoughtLevel'>>;

/**
 * 单会话状态机：idle → loading → idle（懒加载）；
 * idle → prompting → (awaitingPermission → prompting)* → idle（cancel 也须等 prompt 响应落账，spike 瑕疵⑤）。
 * 消息历史以插件持久化为唯一真相，session/load 回放事件一律吞掉不进 UI。
 */
export class AcpSession {
    acpSessionId: string | null = null;
    loadingAcpSessionId: string | null = null; // 首次 load 应答前也让 registry 能将历史事件路由回来
    status: SessionStatus = 'idle';
    lastUsage: { used: number; size: number } | null = null;
    /** fork 轮进行中标记：fork 回报（session_info_update）可能挂在新会话 id 下，provider 据此把事件归给本会话（WB-004） */
    forkPending = false;
    private needsReload = false;
    private handlers: TurnHandlers | null = null;
    private pendingPermissions = new Map<number, PermissionCardData>();
    private toolInputs = new Map<string, unknown>(); // toolCallId → 最新 rawInput 快照（替换式，traffic 实证快照语义）
    private toolNames = new Map<string, string>(); // toolCallId → toolName（update 缺 _meta 时兜底）
    /** toolCallId → 智能体发来的原始字段（标准 ACP 的后续事件和批准请求可以只带变化的部分） */
    private rawToolCalls = new Map<string, Record<string, unknown>>();
    private lastForkedSessionId: string | null = null; // /branch 分叉后 CLI 经 session_info_update 回报的新会话 id
    private lastVaultPath: string | undefined; // ensureLoaded 记录，prompt 前再激活重放用
    /** 在飞 Agent 调用的 toolCallId → 累积的中继文本（窗口内文本=子代理中继，WB-RT-007），结束时挂为该行输出块 */
    private agentRelays = new Map<string, string>();
    private turnDone: Promise<void> | null = null; // 当前轮次落账（含取消）的时刻
    private turnHadContent = false; // 本次 prompt 收到过正文、思考或工具事件，说明 CLI 真的执行了
    private cancelPending = false; // 排队/在飞轮次被取消：到队首直接作废，不再占用 CLI
    private configOverride: SessionConfigOverride = {};
    private completedMessageIds = new Set<string>();
    /** 最近一次应用配置时，智能体没有对话里存的模型，已改用它的默认模型（只用于标准 ACP） */
    modelDropped = false;
    private turnMessageIds = new Set<string>();

    constructor(
        readonly key: string,
        private readonly client: AcpClientFacade,
        private readonly lookup: ConversationLookup,
        private readonly config: SessionConfig,
        private readonly profile: AcpBackendProfile = ACP_DEFAULT_PROFILE,
        // 全 registry 共享：CLI 当前活动会话（最近 new/load 者）。直构造函数（测试）时各持一份，不产生串扰
        private readonly activation: { current: string | null } = { current: null },
    ) {}

    /** 是否处于轮次内（有活跃 handlers）：轮外的 config 更新由 provider 旁路直推，不经本对象（WB-007） */
    get inTurn(): boolean { return this.handlers !== null; }

    /** 进程死亡后由 provider 标记：下次 ensureLoaded 重新 session/load（CLI 侧上下文不丢） */
    markStale(): void {
        if (this.acpSessionId) this.needsReload = true;
        if (this.activation.current === this.acpSessionId) this.activation.current = null;
    }

    async ensureLoaded(
        vaultPath?: string,
        mcpServersOverride?: unknown[],
        configOverride?: SessionConfigOverride,
    ): Promise<void> {
        this.configOverride = configOverride ?? {};
        if (this.acpSessionId && !this.needsReload) {
            await this.applyConfig();
            return;
        }
        this.status = 'loading';
        this.lastVaultPath = vaultPath;
        // R10 context-saving MCP:本次加载优先用调用方按需过滤的服务器（@mcp 激活才注入），否则回退全局配置
        const mcpServers = mcpServersOverride ?? this.config.mcpServers ?? [];
        try {
            if (this.profile.standard) {
                await this.openStandard(this.profile.standard, vaultPath ?? '', mcpServers);
            } else if (!this.acpSessionId) {
                // 懒加载链：插件存的 acpSessionId → 先试 v1 uuid（--session-id 时代 CLI 侧可能真存着）→ session/new 回写
                const candidate = this.lookup.getAcpSessionId(this.key) ?? this.key;
                this.loadingAcpSessionId = candidate;
                const loaded = await this.client.request<unknown>(
                    'session/load', { sessionId: candidate, cwd: vaultPath ?? '', mcpServers }).catch(() => null);
                // miss 判定（双端活探针 2026-08-25）：hermes 返回 {}；codebuddy 从不 miss（load 即建空会话，
                // 响应带 models/modes 全量）；异常（超时/进程死）也按 miss 走 session/new 兜底
                const isMiss = loaded == null
                    || (typeof loaded === 'object' && !Array.isArray(loaded)
                        && !('models' in loaded) && !('modes' in loaded));
                if (isMiss) {
                    const result = await this.client.request<{ sessionId: string }>(
                        'session/new', { cwd: vaultPath ?? '', mcpServers });
                    this.acpSessionId = result.sessionId;
                } else {
                    this.acpSessionId = candidate;
                }
                this.lookup.setAcpSessionId(this.key, this.acpSessionId);
            } else {
                await this.client.request('session/load', { sessionId: this.acpSessionId, cwd: vaultPath ?? '', mcpServers });
            }
            this.activation.current = this.acpSessionId; // new/load 都会把 CLI 的活动会话切到本会话
            this.needsReload = false;
            await this.applyConfig();
        } finally {
            this.loadingAcpSessionId = null;
            this.status = 'idle';
        }
    }

    /** 标准 ACP：恢复成功可以什么都不返回，报错才算失败；不支持恢复或恢复失败就新建 */
    private async openStandard(standard: StandardAcp, cwd: string, mcpServers: unknown[]): Promise<void> {
        const stored = this.acpSessionId ?? this.lookup.getAcpSessionId(this.key);
        if (stored && standard.restoreMethod) {
            this.loadingAcpSessionId = stored;
            try {
                standard.onSession(stored, await this.client.request(standard.restoreMethod, { sessionId: stored, cwd, mcpServers }));
                this.acpSessionId = stored;
                return;
            } catch (e) { bbLog('[WB] 恢复会话失败，改为新建（智能体不记得之前的内容）:', e); }
        }
        const result = await this.client.request<{ sessionId: string }>('session/new', { cwd, mcpServers });
        standard.onSession(result.sessionId, result);
        this.acpSessionId = result.sessionId;
        this.lookup.setAcpSessionId(this.key, result.sessionId);
    }

    /** provider setModel/setPermissionMode 时对已加载会话逐一应用（按会话设置，双面板泄漏在协议层绝迹） */
    async applyRemoteConfig(): Promise<void> {
        if (!this.acpSessionId || (this.profile.standard && this.needsReload)) return;
        // set_mode/set_config_option 可能同样跟随 CLI 活动会话指针（与 prompt 同病）：
        // 目标会话不是活动会话时先重发 load 激活，再灌配置（WB-RT-006/F3 完全访问仍弹卡的嫌疑路径）
        if (!this.profile.standard && this.activation.current !== this.acpSessionId) {
            await this.client.request('session/load', {
                sessionId: this.acpSessionId, cwd: this.lastVaultPath ?? '', mcpServers: this.config.mcpServers ?? [],
            });
            this.activation.current = this.acpSessionId;
        }
        await this.applyConfig();
    }

    private async applyConfig(): Promise<void> {
        const sessionId = this.acpSessionId;
        if (!sessionId) return;
        const config = { ...this.config, ...this.configOverride };
        if (this.profile.standard) {
            this.modelDropped = await this.profile.standard.applyConfig(this.client, sessionId, config);
            return;
        }
        try {
            // 选择“当前已生效的模型”时不要重发 set_model：Hermes 对同模型 set_model
            // 后首个 prompt 会 admitted_turn_failed（2026-10-30 本机实证）。
            if (config.model && config.model !== config.currentModel) {
                await this.profile.applyRemoteModel(this.client, sessionId, config.model);
            }
        } catch (e) {
            if (this.profile.id === 'codebuddy') throw e;
            bbLog('[WB] acp 设置模型失败（忽略）:', e);
        }
        try {
            if (config.mode) {
                const modeId = this.profile.mapOutgoingMode(config.mode as PermissionMode);
                try {
                    await this.client.request('session/set_mode', { sessionId, modeId });
                } catch {
                    await this.client.request('session/set_config_option', { sessionId, configId: 'mode', value: modeId });
                }
            }
        } catch (e) { bbLog('[WB] acp 设置权限模式失败（忽略）:', e); }
        try {
            // hermes 的 set_config_option 收下不执行（探针实证）→ profile 声明不支持即跳过
            if (config.thoughtLevel && this.profile.supportsThoughtLevel) {
                await this.client.request('session/set_config_option', { sessionId, configId: 'thought_level', value: config.thoughtLevel });
            }
        } catch (e) { bbLog('[WB] acp 设置思考力度失败（忽略）:', e); }
    }

    async prompt(text: string, handlers: TurnHandlers, images?: Array<{ data: string; mimeType: string }>): Promise<{ stopReason: string; detail?: string }> {
        if (this.status !== 'idle') throw new Error('session busy');
        if (!this.acpSessionId) throw new Error('session not loaded');
        const acpId = this.acpSessionId;
        // status 从调用时起占住（busy 护栏）；handlers 与再激活到队首才生效——
        // 排队期间到达的事件不属于本轮，不该进这一轮的 handlers
        this.status = 'prompting';
        let settle!: () => void;
        this.turnDone = new Promise<void>((resolve) => { settle = resolve; });
        try {
            const prompt: Array<Record<string, unknown>> = images?.length
                ? [...images.map((i) => ({ type: 'image', data: i.data, mimeType: i.mimeType })), { type: 'text', text }]
                : [{ type: 'text', text }];
            const result = await this.client.enqueuePrompt(async () => {
                // 排队期间被取消（如标题轮被用户消息抢占）：到队首直接作废，不占 CLI（吐字响应优先）
                if (this.cancelPending) return { stopReason: 'cancelled' };
                this.handlers = handlers;
                this.toolInputs.clear();
                this.toolNames.clear();
                this.rawToolCalls.clear();
                this.agentRelays.clear();
                // CLI 的流式事件与模型上下文跟随"最近 new/load 的会话"而非 prompt 的 sessionId
                //（acp-probe reactivate2/titlefix 实证）：到队首才再激活，排队期间指针不会被抢走。
                // 不激活则本轮事件被打到别的会话名下、模型用错上下文（WB-RT-001/005）
                // 标准 ACP 按 sessionId 分开管理会话，不需要也不能重复载入
                if (!this.profile.standard && this.activation.current !== acpId) {
                    bbLog('[WB] prompt 前重新激活会话:', acpId);
                    this.status = 'loading'; // 回放事件经 handleUpdate 的 loading 守卫丢弃
                    try {
                        await this.client.request('session/load', {
                            sessionId: acpId, cwd: this.lastVaultPath ?? '', mcpServers: this.config.mcpServers ?? [],
                        });
                        this.activation.current = acpId;
                        await this.applyConfig();
                    } finally {
                        this.status = 'prompting';
                    }
                }
                // 必须走 rawRequest：request('session/prompt') 会再排队，造成自等待死锁
                try {
                    for (let attempt = 0; ; attempt++) {
                        const startedAt = Date.now();
                        this.turnHadContent = false;
                        const result = await this.client.rawRequest<{ stopReason?: string; _meta?: Record<string, unknown> }>('session/prompt', {
                            sessionId: acpId,
                            prompt,
                        });
                        // 上一轮刚取消完，CLI 的取消状态还没复位：100ms 内发的下一条会在几毫秒内直接返回 cancelled，
                        // 没有任何内容（2.177.1 实测，也没有可等的事件）。它没有执行过，重发不会重复
                        const dropped = result.stopReason === 'cancelled' && !this.turnHadContent
                            && Date.now() - startedAt < DROPPED_PROMPT_MS;
                        if (!dropped || this.cancelPending || attempt >= 5) return result;
                        await new Promise((resolve) => window.setTimeout(resolve, 200));
                        if (this.cancelPending) return { stopReason: 'cancelled' };
                    }
                } catch (e) {
                    // hermes 取消与模型调用竞争时 prompt RPC 以 -32603 "Internal error" 收尾
                    //（其源码主路径是 stop_reason=cancelled）：用户已取消，按 cancelled 落账
                    if (this.cancelPending) return { stopReason: 'cancelled' };
                    throw e;
                }
            });
            let stopReason = typeof result.stopReason === 'string' ? result.stopReason : 'end_turn';
            // 拒绝一次批准后，CLI 会把下一轮正常答完的结果也标成 cancelled（2.177.1 实测）。
            // 正常答完的 finishReason 是 stop；真取消没有该字段，被拒绝的那轮是 tool_calls
            if (stopReason === 'cancelled' && !this.cancelPending
                && result._meta?.['codebuddy.ai/finishReason'] === 'stop') {
                bbLog('[WB] 忽略残留的取消标记，按正常结束处理');
                stopReason = 'end_turn';
            }
            const detail = stopReason === 'refusal' ? refusalDetail(result) : undefined;
            return detail ? { stopReason, detail } : { stopReason };
        } finally {
            if (this.pendingPermissions.size) this.rejectPendingPermissions();
            for (const id of this.turnMessageIds) this.rememberCompletedMessage(id);
            this.turnMessageIds.clear();
            this.status = 'idle';
            this.handlers = null;
            this.cancelPending = false;
            this.turnDone = null;
            settle();
        }
    }

    handleUpdate(update: AcpUpdate): void {
        const meta = update._meta as Record<string, unknown> | undefined;
        const rawMessageId = update.messageId || meta?.['codebuddy.ai/messageId'];
        const messageId = this.profile.id === 'codebuddy' && update.sessionUpdate === 'agent_message_chunk'
            && typeof rawMessageId === 'string' && rawMessageId ? rawMessageId : null;
        if (this.status === 'loading' || this.profile.isReplayUpdate(update)) {
            if (messageId) this.rememberCompletedMessage(messageId);
            return;
        }
        // 分叉回报须在 handlers 空检查之前捕获：fork 轮走丢弃 handlers，id 不能跟着被丢
        if (update.sessionUpdate === 'session_info_update') {
            const meta = update._meta as Record<string, unknown> | undefined;
            const forked = meta?.['codebuddy.ai/newSessionId'];
            if (meta?.['codebuddy.ai/sessionReset'] && typeof forked === 'string') {
                this.lastForkedSessionId = forked;
            }
        }
        const handlers = this.handlers;
        if (!handlers) return;
        if (['agent_message_chunk', 'agent_thought_chunk', 'tool_call'].includes(String(update.sessionUpdate))) this.turnHadContent = true;
        if (this.profile.standard && typeof update.toolCallId === 'string') {
            const toolCallId = update.toolCallId;
            const known = this.rawToolCalls.get(toolCallId) ?? {};
            update = { ...update, kind: update.kind ?? known.kind };
            const { title, kind, content, locations } = update;
            // 参数也可能只写在首条事件的文字里，这时用解析出来的
            const rawInput = update.rawInput ?? known.rawInput ?? this.profile.normalizeToolCall(update).rawInput;
            this.rawToolCalls.set(toolCallId, {
                title: title ?? known.title, kind, rawInput, content: content ?? known.content, locations: locations ?? known.locations,
            });
        }
        if (update.sessionUpdate === 'tool_call_update') {
            const id = typeof update.toolCallId === 'string' ? update.toolCallId : '';
            if (!id) return;
            // 只在事件自带 rawInput 时更新快照：不带 rawInput 的更新（常见于 completed）不能冲掉已累积的数据，
            // 否则完成态丢失路径/diff 数据源（WB-003）
            const norm = this.profile.normalizeToolCall(update);
            if (norm.rawInput || update.rawInput !== undefined) {
                this.toolInputs.set(id, norm.rawInput ?? update.rawInput); // 快照替换，非合并
            }
            const chunk = mapToolCallUpdate(update, this.toolInputs.get(id), this.profile);
            if (chunk) {
                if (this.profile.standard) {
                    // 标准 ACP 的更新只带有变化的字段，没带名字时沿用原来的
                    chunk.toolName = norm.toolName ?? this.toolNames.get(id) ?? chunk.toolName;
                    this.toolNames.set(id, chunk.toolName ?? 'tool');
                } else if (!update._meta && this.toolNames.has(id)) chunk.toolName = this.toolNames.get(id)!;
                if (update.status === 'completed') {
                    // 诊断：完成态是否有 diff 数据源（WB-RT-003/004 若再失败先看这行）
                    bbLog('[WB] 工具完成:', chunk.toolName ?? '?', '| 快照:', this.toolInputs.has(id) ? '有' : '无');
                    const relay = this.agentRelays.get(id);
                    // Agent 完成：窗口内累积的子代理中继挂为该行输出块，正文由主代理总结承担（WB-RT-007）
                    if (relay) chunk.toolOutput = relay;
                }
                handlers.onChunk(chunk);
            }
            // 失败也要结束窗口，否则之后主代理的正文会一直被当成中继吞掉
            if (update.status === 'completed' || update.status === 'failed') this.agentRelays.delete(id);
            return;
        }
        const usage = mapUsageUpdate(update);
        if (usage) {
            this.lastUsage = usage;
            handlers.onUsage?.(usage.used, usage.size);
            return;
        }
        const config = mapConfigUpdate(update);
        if (config) {
            handlers.onConfigUpdate?.(config);
            return;
        }
        const chunk = mapSessionUpdate(update, this.profile);
        if (chunk) {
            // WorkBuddy 的 ReplaySubject(0) 实际保留一项，新轮会重发旧 assistant，且不标 history。
            // 按已结束轮的稳定 messageId 过滤，当前轮同 ID 的多个 delta 和无 ID 正文不变。
            if (chunk.type === 'text' && messageId) {
                if (this.completedMessageIds.has(messageId)) return;
                this.turnMessageIds.add(messageId);
            }
            if (chunk.type === 'tool' && typeof update.toolCallId === 'string') {
                this.toolNames.set(update.toolCallId, chunk.toolName ?? 'tool');
                this.toolInputs.set(update.toolCallId,
                    this.profile.normalizeToolCall(update).rawInput ?? update.rawInput ?? {});
                if (chunk.toolName === 'Agent') this.agentRelays.set(update.toolCallId, '');
            }
            if (chunk.type === 'text' && this.agentRelays.size > 0) {
                // Agent 调用窗口内的文本是子代理中继：不入正文主流（主代理完成后会自行总结，两遍都进正文即 WB-RT-007 的重复），
                // 按事件自带的父调用归到对应 Agent 行；没带时归最近启动的那个
                const parent = meta?.['codebuddy.ai/parentToolCallId'];
                const owner = typeof parent === 'string' && this.agentRelays.has(parent)
                    ? parent : [...this.agentRelays.keys()].pop()!;
                this.agentRelays.set(owner, appendTextChunk(this.agentRelays.get(owner)!, chunk.content));
                return;
            }
            handlers.onChunk(chunk);
        }
    }

    private rememberCompletedMessage(id: string): void {
        this.completedMessageIds.delete(id);
        this.completedMessageIds.add(id);
        if (this.completedMessageIds.size > 512) {
            this.completedMessageIds.delete(this.completedMessageIds.values().next().value!);
        }
    }

    /** 标准 ACP 的批准请求可以只带变化的字段：缺的用同一次工具调用之前的原始字段补上，不能用整理过的 */
    private withKnownFields(params: unknown): unknown {
        const p = params as { toolCall?: Record<string, unknown> } | undefined;
        if (!this.profile.standard || !p?.toolCall) return params;
        const sent = Object.fromEntries(Object.entries(p.toolCall).filter(([, value]) => value !== undefined && value !== null
            && JSON.stringify(value) !== '{}')); // 空参数等于没带
        return { ...p, toolCall: { ...this.rawToolCalls.get(String(p.toolCall.toolCallId)), ...sent } };
    }

    handlePermissionRequest(requestId: number, params: unknown): void {
        const data = mapPermissionRequest(requestId, this.withKnownFields(params), this.profile);
        // 批准卡是 default 模式下 rawInput 最可靠的来源：按 toolCallId 水合快照与工具名，
        // completed 事件（常不带 rawInput）据此出 diff/撤销（WB-003）
        const toolCall = (params as { toolCall?: unknown } | undefined)?.toolCall;
        const tc = toolCall && typeof toolCall === 'object' && !Array.isArray(toolCall)
            ? toolCall as Record<string, unknown> : {};
        const toolCallId = typeof tc.toolCallId === 'string' ? tc.toolCallId : '';
        if (toolCallId) {
            if (tc.rawInput !== undefined) {
                this.toolInputs.set(toolCallId, this.profile.normalizeToolCall(tc).rawInput ?? tc.rawInput);
            }
            this.toolNames.set(toolCallId, data.toolName);
        }
        const handlers = this.handlers;
        // 提问必须先于下面的统一拒绝和完全访问自动放行处理：只放行不给答案会让 CLI 一直等（2026-11-30 实测）
        if (data.detail.kind === 'question') {
            if (!handlers?.onPermissionRequest || !data.detail.questions.length) {
                void this.settleQuestion(data, null); // 没有界面可答或题目读不出来：跳过，让模型继续
                return;
            }
            this.pendingPermissions.set(requestId, data);
            this.status = 'awaitingPermission';
            handlers.onPermissionRequest(data);
            return;
        }
        if (!handlers?.onPermissionRequest) {
            // 未注册批准回调（含 sendText 之外的调用方）：安全兜底统一拒绝，不悬挂
            this.client.respond(requestId, this.permissionResult(pickOptionId(data.options, 'reject') ?? 'reject', data.options));
            this.stopAfterReject();
            return;
        }
        // 完全访问（bypassPermissions）：CLI 侧 mode 虽已生效，但部分工具链仍会发权限请求
        // （历史 WB-R2-001：完全访问仍弹 Write/Edit 批准卡）。这里兜底自动选 allow_always，
        // 不再弹卡；rawInput 快照已在上方采集，diff/撤销数据不受影响。
        // 按本会话实际生效的权限判断：全局是完全访问、会话选了默认或计划模式时，必须照常询问
        if ((this.configOverride.mode ?? this.config.mode) === 'bypassPermissions'
            && (this.profile.standard?.canBypass(this.acpSessionId ?? '') ?? true)) {
            // 通用智能体可能把“总是允许”写成永久规则，只在没有“允许一次”时才用
            const allowAlways = this.profile.standard && pickOptionId(data.options, 'allow_once')
                ? undefined : pickOptionId(data.options, 'allow_always');
            if (allowAlways) {
                this.client.respond(requestId, buildPermissionResult(allowAlways));
                return;
            }
            const allowOnce = pickOptionId(data.options, 'allow_once');
            if (allowOnce) {
                this.client.respond(requestId, buildPermissionResult(allowOnce));
                return;
            }
        }
        this.pendingPermissions.set(requestId, data);
        this.status = 'awaitingPermission';
        handlers.onPermissionRequest(data);
    }

    /** 标准 ACP 只能回智能体给过的选项；没有拒绝选项时按协议回 cancelled */
    private permissionResult(optionId: string, options: PermissionOptionData[]): unknown {
        return this.profile.standard && !options.some((o) => o.optionId === optionId)
            ? { outcome: { outcome: 'cancelled' } } : buildPermissionResult(optionId);
    }

    hasPendingPermission(requestId: number): boolean { return this.pendingPermissions.has(requestId); }

    respondPermission(requestId: number, optionId: string): boolean {
        const data = this.pendingPermissions.get(requestId);
        if (!data) return false;
        this.pendingPermissions.delete(requestId);
        this.client.respond(requestId, this.permissionResult(optionId, data.options));
        if (this.status === 'awaitingPermission') this.status = 'prompting';
        const answered = data.options.find((o) => o.optionId === optionId);
        if (!answered?.kind.startsWith('allow')) this.stopAfterReject();
        return true;
    }

    /**
     * Hermes 收到拒绝后会换别的工具继续：实测拒绝 write_file 后，它改用终端命令写出了同一个文件，不再询问。
     * 所以拒绝后由插件停止本轮；CodeBuddy 被拒绝后会自己结束，不需要。
     */
    private stopAfterReject(): void {
        if (this.profile.cancelAfterReject) void this.cancelTurn();
    }

    /** 回答 agent 的提问；answers 为 null 表示跳过。返回 false 表示没送达（已答过，或 CLI 没接收） */
    async answerQuestion(requestId: number, answers: AskAnswers | null): Promise<boolean> {
        const data = this.pendingPermissions.get(requestId);
        if (data?.detail.kind !== 'question') return false;
        this.pendingPermissions.delete(requestId);
        if (this.status === 'awaitingPermission') this.status = 'prompting';
        return this.settleQuestion(data, answers);
    }

    /**
     * 答案经 resolveInterruption 回传，再应答原权限请求。
     * 跳过也应答允许：普通拒绝会取消整轮；回传失败则应答拒绝，避免 CLI 一直等答案。
     */
    private async settleQuestion(data: PermissionCardData, answers: AskAnswers | null): Promise<boolean> {
        if (data.detail.kind !== 'question') return false;
        let resolved = false;
        try {
            const result = await this.client.request<{ resolved?: unknown }>('_codebuddy.ai/resolveInterruption', {
                sessionId: data.sessionId,
                toolCallId: data.detail.toolCallId,
                ...(answers ? { decision: 'allow', answers } : { decision: 'deny' }),
            });
            resolved = result?.resolved === true;
        } catch (e) { bbLog('[WB] 提问答案回传失败:', e); }
        const optionId = resolved
            ? pickOptionId(data.options, 'allow_once') ?? 'allow'
            : pickOptionId(data.options, 'reject') ?? 'reject';
        this.client.respond(data.requestId, buildPermissionResult(optionId));
        return resolved;
    }

    rejectPendingPermissions(): void {
        for (const [requestId, data] of this.pendingPermissions) {
            this.client.respond(requestId, this.permissionResult(pickOptionId(data.options, 'reject') ?? 'reject', data.options));
        }
        this.pendingPermissions.clear();
        if (this.status === 'awaitingPermission') this.status = 'prompting';
    }

    /** 会话级分叉：branch-prompt 方言发 /branch 捕获回报；native-rpc 方言直接 session/fork RPC（hermes） */
    async fork(name: string): Promise<string> {
        if (this.status !== 'idle') throw new Error('session busy');
        if (!this.acpSessionId) throw new Error('session not loaded');
        if (this.profile.forkMode === 'native-rpc') {
            bbLog('[WB] fork 开始(native-rpc):', this.acpSessionId, name);
            const result = await this.client.request<{ sessionId?: unknown }>(
                'session/fork', { sessionId: this.acpSessionId, cwd: this.lastVaultPath ?? '' });
            const newId = typeof result?.sessionId === 'string' ? result.sessionId : '';
            if (!newId) throw new Error('fork failed: empty sessionId in session/fork result');
            bbLog('[WB] fork 成功:', this.acpSessionId, '→', newId);
            return newId;
        }
        this.lastForkedSessionId = null;
        const sink: TurnHandlers = { onChunk: () => {}, onError: () => {} };
        let timer: number;
        const timeout = new Promise<never>((_, reject) => {
            timer = window.setTimeout(() => reject(new Error('fork timeout (60s)')), 60_000);
        });
        this.forkPending = true; // 回报事件可能挂在新会话 id 下，provider 据此归给本会话
        bbLog('[WB] fork 开始:', this.acpSessionId, name);
        try {
            await Promise.race([this.prompt(`/branch ${name}`, sink), timeout]);
        } catch (e) {
            // 保留底层原因（超时 / prompt 自身报错），不再压成无差别的 fork failed
            bbLog('[WB] fork 失败:', e);
            throw new Error(`fork failed: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
            this.forkPending = false;
            window.clearTimeout(timer!);
        }
        if (!this.lastForkedSessionId) {
            bbLog('[WB] fork 失败: prompt 完成但未收到 session_info_update 回报');
            throw new Error('fork failed: no session_info_update');
        }
        bbLog('[WB] fork 成功:', this.acpSessionId, '→', this.lastForkedSessionId);
        return this.lastForkedSessionId;
    }

    async cancelTurn(): Promise<void> {
        if (this.status !== 'prompting' && this.status !== 'awaitingPermission') return;
        this.rejectPendingPermissions();
        this.cancelPending = true; // 还在排队的轮次到队首直接作废（prompt 的 finally 统一清旗标）
        if (this.acpSessionId) this.client.notify('session/cancel', { sessionId: this.acpSessionId });
        // status 归 idle 由 prompt() 的 finally 在 cancelled 响应落账时完成——这里不抢跑（spike 瑕疵⑤）
    }

    /** 点了停止、CLI 还在收尾时等它落账，紧接着的下一条才不会误报「正在响应」；超时交给 prompt 的 busy 护栏 */
    async settleCancelledTurn(timeoutMs = 10_000): Promise<void> {
        if (!this.cancelPending || !this.turnDone) return;
        let timer: number | undefined;
        await Promise.race([this.turnDone, new Promise<void>((resolve) => { timer = window.setTimeout(resolve, timeoutMs); })]);
        window.clearTimeout(timer);
    }

    failTurn(message: string): void {
        this.handlers?.onError(message);
    }
}

export class SessionRegistry {
    private sessions = new Map<string, AcpSession>();
    /** 全注册表共享的"CLI 当前活动会话"指针：任何 new/load 都会切换它（探针实证） */
    private readonly activation = { current: null as string | null };

    constructor(
        private readonly client: AcpClientFacade,
        private readonly lookup: ConversationLookup,
        private readonly config: SessionConfig,
        private readonly profile: AcpBackendProfile = ACP_DEFAULT_PROFILE,
    ) {}

    get(key: string): AcpSession {
        let s = this.sessions.get(key);
        if (!s) {
            s = new AcpSession(key, this.client, this.lookup, this.config, this.profile, this.activation);
            this.sessions.set(key, s);
        }
        return s;
    }

    find(key: string): AcpSession | undefined { return this.sessions.get(key); }

    byAcpId(acpSessionId: string): AcpSession | undefined {
        for (const s of this.sessions.values()) {
            if (s.acpSessionId === acpSessionId || s.loadingAcpSessionId === acpSessionId) return s;
        }
        return undefined;
    }

    all(): AcpSession[] { return [...this.sessions.values()]; }
}
