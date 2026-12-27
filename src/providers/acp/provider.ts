import type { PermissionMode } from '../../shared/cliOptions';
import { t } from '../../i18n';
import { bbLog, bbError } from '../../shared/logBuffer';
import { AcpClient, AcpStartError, isStartInterrupted, type AcpStartTier } from './client';
import {
    SessionRegistry, type ConversationLookup, type SessionConfig, type SessionConfigOverride, type TurnHandlers,
} from './session';
import { mapConfigUpdate, type AcpUpdate } from './events';
import { ACP_DEFAULT_PROFILE, type AcpBackendProfile } from './profile';
import type { StreamChunk } from './events';
import type { PermissionCardData } from './permission';
import type { AskAnswers } from '../../shared/askQuestion';
import { activeMcpServers, parseMcpServers } from '../../shared/mcpServers';
import { parseSlashCommand } from '../../shared/slashCommand';

/** 首份命令列表后，等 Skill 和自定义命令载入的上限 */
const COMMANDS_LOAD_MS = 3_000;
const TIMEOUT = 300_000; // 5 分钟

/** 启动阶段（ensureStarted/ensureLoaded）失败标记：hermes 路由器据此询问是否改用轻量版，轮中错误不询问 */
export class AcpStartFailure extends Error {
    constructor(message: string, readonly tier?: AcpStartTier) { super(message); }
}

/** 最近一次连接后端的结果；还没有结果时为 unknown。供登录引导使用 */
export type ConnectionState = { status: 'unknown' | 'ok' } | { status: 'failed'; tier?: AcpStartTier };

interface SessionCallbacks {
    onPermissionRequest?: (data: PermissionCardData) => void;
    onUsage?: (used: number, size: number) => void;
    onConfigUpdate?: (cfg: { mode?: string; model?: string; thoughtLevel?: string }) => void;

}

const NOOP_LOOKUP: ConversationLookup = { getAcpSessionId: () => undefined, setAcpSessionId: () => {} };

/**
 * AcpProvider —— ACP 持久会话架构的后端无关基类：单进程 ACP + 多 session。
 * 对外契约（StreamChunk / 公共方法签名 / 错误 throw）与 v1 保持一致，UI 层零契约改动。
 * 数据流：input.ts → sendMessage → 会话懒加载 → session/prompt → session/update 映射成 chunk 回流；
 * 权限请求/用量/配置走旁路回调。后端方言（spawn/模型下发/fork 等）经 profile 注入（Task 3）。
 */
export class AcpProvider {
    private timeout: number;
    protected readonly client: AcpClient;
    private readonly registry: SessionRegistry;
    private commands = new Set<string>(); // CLI 已载入的命令名（内置、Skill、自定义命令）
    private commandsSince = 0; // 本进程首次报告命令列表的时间，0 = 还没有
    private readonly commandWaiters = new Set<() => void>();
    protected readonly config: SessionConfig = { model: 'auto', mode: 'default', mcpServers: [] };
    private lookup: ConversationLookup = NOOP_LOOKUP;
    private availableModels: string[] = [];
    protected modelPairs: Array<{ id: string; name?: string }> = [];
    private modelRefreshPromise: Promise<void> | null = null;
    private modelDiscoveryComplete = false;
    private connectionState: ConnectionState = { status: 'unknown' };
    /** 服务器拒绝了本机存的登录（401）。CLI 仍会当成已登录，所以重新登录前要先退出（#21） */
    credentialRejected = false;
    private readonly connectionCbs = new Set<() => void>();
    private callbacks = new Map<string, SessionCallbacks>();
    /**
     * 取消回调按会话登记。ACP 的 session/cancel 是通知，旧版/异常 CLI 可能迟迟不回 prompt
     * 响应；先结束对应 async generator，避免 UI 一直停留在“思考中”，实际取消仍交给 session。
     */
    private activeStreams = new Map<string, () => void>();
    private startingTurns = new Map<string, () => void>();

    constructor(
        protected readonly profile: AcpBackendProfile = ACP_DEFAULT_PROFILE,
        timeout: number = TIMEOUT,
    ) {
        this.availableModels = [...profile.fallbackModels]; // 握手前种子按后端方言给（hermes 不泄 codebuddy 列表）
        this.modelPairs = this.availableModels.map((id) => ({ id }));
        this.client = new AcpClient({
            onSessionUpdate: (acpSessionId, update) => this.routeSessionUpdate(acpSessionId, update),
            onPermissionRequest: (requestId, params) => this.routePermissionRequest(requestId, params),
            onAgentNotification: (method) => bbLog('[WB] acp 通知:', method),
            onModels: (models, currentModelId) => this.onModels(models, currentModelId),
            onExit: (code, signal) => this.handleProcessExit(code, signal),
        }, profile);
        this.registry = new SessionRegistry(
            this.client,
            {
                getAcpSessionId: (k) => this.lookup.getAcpSessionId(k),
                setAcpSessionId: (k, id) => this.lookup.setAcpSessionId(k, id),
            },
            this.config,
            profile,
        );
        this.setTimeout(timeout);
    }

    setTimeout(ms: number): void {
        this.timeout = ms;
        // 轮级超时到点会 cancel；CLI 连 cancel 都不应答的挂死由 client 侧兜底断链（宽限 60s）
        this.client.promptTimeoutMs = ms + 60_000;
    }

    setModel(model: string): void {
        this.config.model = model;
        this.applyRemoteConfigs('模型');
    }

    setPermissionMode(mode: PermissionMode): void {
        this.config.mode = mode;
        this.applyRemoteConfigs('权限');
    }

    setThoughtLevel(level: string): void {
        this.config.thoughtLevel = level;
        this.applyRemoteConfigs('思考力度');
    }

    /**
     * session/load、set_mode 等都会切换或作用于 CLI 的活动会话，必须和 prompt 排同一个队列：
     * 插进别的会话正在生成的轮次，会让两边都不结束（双面板实测），权限也可能设到那个会话上
     */
    private applyRemoteConfigs(label: string): void {
        for (const s of this.registry.all()) {
            void this.client.enqueuePrompt(() => s.applyRemoteConfig()).catch(() => bbLog(`[WB] 后台${label}配置失败`));
        }
    }

    setAvailableModels(models: string[]): void {
        const ids = [...new Set(models.filter((id) => typeof id === 'string' && id.length > 0))];
        this.availableModels = ids;
        this.modelPairs = ids.map((id) => ({ id }));
        this.modelDiscoveryComplete = true;
    }
    get connection(): ConnectionState { return this.connectionState; }
    onConnectionChange(cb: () => void): () => void {
        this.connectionCbs.add(cb);
        return () => { this.connectionCbs.delete(cb); };
    }
    protected setConnection(state: ConnectionState): void {
        const old = this.connectionState;
        this.connectionState = state;
        if (old.status === state.status && (old as { tier?: string }).tier === (state as { tier?: string }).tier) return;
        for (const cb of [...this.connectionCbs]) cb();
    }
    private noteStartFailure(e: unknown): void {
        if (isStartInterrupted(e)) return;
        this.setConnection({ status: 'failed', tier: e instanceof AcpStartError ? e.tier : undefined });
    }
    getAvailableModels(): string[] { return [...this.availableModels]; }
    /** ACP 握手/会话返回的展示名；没有 name 时回落模型 id。 */
    getAvailableModelLabels(): Array<{ id: string; label: string }> {
        return this.modelPairs.map((m) => ({ id: m.id, label: m.name ?? m.id }));
    }
    private async startClient(cwd?: string): Promise<void> {
        try { await this.client.ensureStarted(cwd); }
        catch (e) { this.noteStartFailure(e); throw e; }
    }

    /** 在首条消息前发现当前 worker 的目录；发现会话不能抢走聊天的活动指针。 */
    async refreshAvailableModels(cwd = ''): Promise<void> {
        if (this.modelDiscoveryComplete) return;
        if (this.modelRefreshPromise) return this.modelRefreshPromise;
        this.modelRefreshPromise = (async () => {
            try {
                await this.startClient(cwd);
                const result = await this.client.enqueuePrompt(async () => {
                    const discovered = await this.client.request<{
                        models?: {
                            availableModels?: Array<{ modelId?: string | number; name?: unknown }>;
                            currentModelId?: unknown;
                        };
                        sessionId?: unknown;
                    }>('session/new', { cwd, mcpServers: this.config.mcpServers ?? [] });
                    if (!this.profile.standard) for (const session of this.registry.all()) session.markStale();
                    return discovered;
                }).catch((e) => {
                    if (e instanceof AcpStartError) this.noteStartFailure(e); // 其他错误（如超时）说明不了有没有登录
                    throw e;
                });
                this.setConnection({ status: 'ok' }); // 能建会话就说明已登录，模型列表为空也一样
                if (this.profile.standard) {
                    // 模型列表已经在收到应答时读过；没有列表的智能体只显示 auto
                    this.modelDiscoveryComplete = true;
                    if (this.profile.standard.canClose) {
                        void this.client.request('session/close', { sessionId: result.sessionId }).catch(() => { /* 只是清理 */ });
                    }
                    return;
                }
                const raw = result?.models?.availableModels;
                const currentModelId = typeof result?.models?.currentModelId === 'string' && result.models.currentModelId
                    ? result.models.currentModelId : undefined;
                const models = Array.isArray(raw)
                    ? raw.filter((m) => m?.modelId != null && String(m.modelId) !== '').map((m) => ({
                        id: String(m.modelId),
                        ...(typeof m.name === 'string' && m.name ? { name: m.name } : {}),
                    }))
                    : [];
                if (!models.length) throw new Error('Empty model catalog');
                this.onModels(models, currentModelId);
            } catch (e) {
                const explained = this.profile.standard || (e instanceof AcpStartError && e.tier === 'workbuddy-blocked');
                throw new Error(explained ? this.startErrorMessage(e) : t('model.catalogUnavailable'));
            } finally {
                this.modelRefreshPromise = null;
            }
        })();
        return this.modelRefreshPromise;
    }
    /** client onModels 事件入口：子类可覆写以保留更多字段（默认也保留 name） */
    protected onModels(models: Array<{ id: string; name?: string }>, currentModelId?: string): void {
        const valid = models.filter((m) => m.id.length > 0);
        if (!valid.length) return;
        if (currentModelId) this.config.currentModel = currentModelId;
        this.modelPairs = valid;
        this.availableModels = valid.map((m) => m.id);
        this.modelDiscoveryComplete = valid.length > 0;
    }
    getScriptPath(): string { return this.client.getScriptPath(); }

    /** main.ts 注入：Conversation.acpSessionId 的读写桥（懒加载与回写的唯一通道） */
    setConversationLookup(lookup: ConversationLookup): void { this.lookup = lookup; }

    /** MCP 服务器 JSON（数组）：解析失败保留旧值并记日志；空串清空 */
    setMcpServersJson(json: string): void {
        const trimmed = json.trim();
        if (!trimmed) { this.config.mcpServers = []; return; }
        try {
            JSON.parse(trimmed); // 先验 JSON 合法
            this.config.mcpServers = activeMcpServers(parseMcpServers(trimmed));
        } catch (e) {
            bbLog('[WB] mcpServersJson 解析失败，保留旧值:', e);
        }
    }

    /** R10 context-saving MCP：把消息里 @mcp/xxx 命中的服务器过滤出来，供本次会话加载用 */
    private resolveMcpForMessage(mcpNames?: string[]): unknown[] | undefined {
        if (!mcpNames?.length) return undefined; // 无引用 → 回退全局配置（兼容旧行为）
        const all = this.config.mcpServers ?? [];
        const lower = mcpNames.map((n) => n.toLowerCase());
        const matched = (all as Array<Record<string, unknown>>).filter((s) =>
            typeof s.name === 'string' && lower.includes(s.name.toLowerCase()));
        // 显式引用（哪怕名字不存在）→ 传匹配结果（可为空数组 = 不注入任何 MCP）
        return matched;
    }

    generateId(): string {
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
            const r = Math.random() * 16 | 0;
            return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
        });
    }

    // ---- 旁路回调注册（view 在 sendText 时按会话 key 注册） ----

    onPermissionRequest(sessionKey: string, cb: SessionCallbacks['onPermissionRequest']): void {
        this.callbacks.set(sessionKey, { ...this.callbacks.get(sessionKey), onPermissionRequest: cb });
    }

    onUsage(sessionKey: string, cb: SessionCallbacks['onUsage']): void {
        this.callbacks.set(sessionKey, { ...this.callbacks.get(sessionKey), onUsage: cb });
    }

    onConfigUpdate(sessionKey: string, cb: SessionCallbacks['onConfigUpdate']): void {
        this.callbacks.set(sessionKey, { ...this.callbacks.get(sessionKey), onConfigUpdate: cb });
    }

    /** 批准卡按钮应答：requestId 归哪个会话由 pending 持有情况路由 */
    respondPermission(requestId: number, optionId: string): void {
        for (const s of this.registry.all()) {
            if (s.respondPermission(requestId, optionId)) return;
        }
        bbLog('[WB] respondPermission 未找到悬挂请求:', requestId);
    }

    /** 提问卡应答：answers 为 null 表示跳过；返回 false 表示没送达 */
    async answerQuestion(requestId: number, answers: AskAnswers | null): Promise<boolean> {
        const session = this.registry.all().find((s) => s.hasPendingPermission(requestId));
        return session ? session.answerQuestion(requestId, answers) : false;
    }

    /** 悬挂边界：关面板/切会话/卸载前把批准请求统一答 reject，不悬挂到 CLI 侧干等 */
    rejectPendingPermissions(sessionKey?: string): void {
        for (const s of this.registry.all()) {
            if (!sessionKey || s.key === sessionKey) s.rejectPendingPermissions();
        }
    }

    /** 定向 cancel：有参只停该会话在飞轮次（双面板互不影响）；无参停全部（卸载兜底） */
    cancel(sessionId?: string): void {
        const starting = [...this.startingTurns.entries()].filter(([key]) => !sessionId || key === sessionId);
        const cancelStartup = starting.length > 0 && starting.length === this.startingTurns.size
            && this.activeStreams.size === 0 && !this.client.running;
        for (const [, cancel] of starting) cancel();
        if (cancelStartup) this.client.dispose();
        for (const s of this.registry.all()) {
            if (!sessionId || s.key === sessionId) {
                this.activeStreams.get(s.key)?.();
                void s.cancelTurn();
            }
        }
    }

    /** 会话级分叉：懒加载后走 /branch，返回 CLI 分配的新 acpSessionId（启动失败沿用分级文案） */
    async forkSession(sessionKey: string, name: string, vaultPath?: string): Promise<string> {
        const session = this.registry.get(sessionKey);
        try {
            await this.client.ensureStarted(vaultPath);
            await this.client.enqueuePrompt(() => session.ensureLoaded(vaultPath)); // 排队原因见 applyRemoteConfigs
        } catch (e) {
            throw new AcpStartFailure(this.startErrorMessage(e), e instanceof AcpStartError ? e.tier : undefined);
        }
        return session.fork(name);
    }

    /** 卸载：拒悬挂批准 → terminate 进程 */
    /** 登录/账号切换后重启当前 CLI；下一条消息自动重连并 session/load */
    restartProcess(): void {
        this.client.restart();
    }

    /** 窗口关闭时同步终止自有 worker 和 CLI（不做异步清理） */
    killOwnedWorkersNow(): void {
        this.client.killOwnedWorkersNow();
    }

    dispose(): void {
        for (const cancel of this.startingTurns.values()) cancel();
        this.rejectPendingPermissions();
        this.client.dispose();
    }

    async *sendMessage(
        sessionId: string,
        text: string,
        vaultPath?: string,
        addDirs: string[] = [],
        permissionModeOverride?: PermissionMode,
        images?: Array<{ data: string; mimeType: string }>,
        mcpNames?: string[],
        configOverride?: SessionConfigOverride,
    ): AsyncGenerator<StreamChunk> {
        // v2 退役项：addDirs（--add-dir 预授权 hack）与 permissionModeOverride（计划卡重发 workaround）
        // 仅保留签名兼容，不再消费；vault 外附件的读取授权由插件侧确认弹窗把关（WB-002）
        void addDirs; void permissionModeOverride;

        if (this.startingTurns.has(sessionId)) throw new Error(t('provider.busy'));
        const session = this.registry.get(sessionId);
        let preflightCancelled = false;
        let busy = false;
        let cancelPreflight!: () => void;
        const cancellation = new Promise<void>(resolve => {
            cancelPreflight = () => { preflightCancelled = true; resolve(); };
        });
        this.startingTurns.set(sessionId, cancelPreflight);
        try {
            await Promise.race([(async () => {
                await this.startClient(vaultPath);
                if (preflightCancelled) return;
                await session.settleCancelledTurn();
                // 同一会话还在响应时立即报忙，不能悄悄排到它后面
                if (session.status === 'prompting' || session.status === 'awaitingPermission') { busy = true; return; }
                // 排队原因见 applyRemoteConfigs
                await this.client.enqueuePrompt(async () => {
                    if (preflightCancelled) return;
                    const mcpOverride = this.resolveMcpForMessage(mcpNames);
                    await session.ensureLoaded(vaultPath, mcpOverride, configOverride);
                    this.setConnection({ status: 'ok' });
                    if (session.modelDropped) this.callbacks.get(sessionId)?.onConfigUpdate?.({ model: 'auto' });
                }).catch((e) => {
                    if (e instanceof AcpStartError) this.noteStartFailure(e);
                    throw e;
                });
                if (!preflightCancelled) await this.waitForSlashCommand(text);
            })(), cancellation]);
        } catch (e) {
            if (preflightCancelled) return;
            bbLog('[WB] 会话启动失败:', String(e)); // 界面只显示翻译后的提示，原始错误留在日志里
            throw new AcpStartFailure(this.startErrorMessage(e), e instanceof AcpStartError ? e.tier : undefined);
        } finally {
            if (this.startingTurns.get(sessionId) === cancelPreflight) this.startingTurns.delete(sessionId);
        }
        if (preflightCancelled) return;
        if (busy) throw new Error(t('provider.busy'));

        const cbs = this.callbacks.get(sessionId) ?? {};
        type QueueItem = { chunk?: StreamChunk; end?: boolean; error?: string };
        const queue: QueueItem[] = [];
        let waiter: ((item: QueueItem) => void) | null = null;
        let settled = false;
        let cancelledByCaller = false;
        let chunkCount = 0; // 本轮实际到达的 chunk 数：零 chunk 落账是 CLI 状态机卡死的特征
        const push = (item: QueueItem) => {
            if (settled) return;
            if (item.end || item.error) settled = true;
            if (waiter) {
                const w = waiter;
                waiter = null;
                w(item);
            } else {
                queue.push(item);
            }
        };
        const pull = (): Promise<QueueItem> =>
            queue.length ? Promise.resolve(queue.shift()!) : new Promise((r) => { waiter = r; });

        const cancelStream = () => {
            cancelledByCaller = true;
            push({ end: true });
        };
        this.activeStreams.set(sessionId, cancelStream);

        const handlers: TurnHandlers = {
            onChunk: (chunk) => { chunkCount++; push({ chunk }); },
            onError: (message) => push({ error: message }),
            // 未注册批准回调时保持 undefined，session 层自动统一拒绝
            onPermissionRequest: cbs.onPermissionRequest ? (data) => cbs.onPermissionRequest!(data) : undefined,
            onUsage: (used, size) => cbs.onUsage?.(used, size),
            onConfigUpdate: (cfg) => cbs.onConfigUpdate?.(cfg),
        };

        // 单轮总超时照常计时（批准请求悬挂期间也在计）；到点 cancel + 错误卡，进程保活
        const startedAt = Date.now();
        const timer = window.setTimeout(() => {
            void session.cancelTurn();
            push({ error: t('provider.turnTimeout') });
        }, this.timeout);

        let promptPromise: Promise<{ stopReason: string; detail?: string }>;
        try {
            promptPromise = session.prompt(text, handlers, images);
        } catch (e) {
            window.clearTimeout(timer);
            throw e;
        }
        promptPromise.then(({ stopReason, detail }) => {
            window.clearTimeout(timer);
            if (cancelledByCaller) return;
            if (stopReason === 'end_turn') {
                this.credentialRejected = false;
                if (chunkCount === 0) this.restartAfterDeadTurn(sessionId);
                push({
                    chunk: {
                        type: 'done', content: '',
                        usage: session.lastUsage ? { inputTokens: session.lastUsage.used } : undefined,
                    },
                });
                push({ end: true });
            } else if (stopReason === 'cancelled') {
                // 零 chunk 且拖了 >15s 才被取消 = 卡死后被中止（用户秒取消的正常停止不触发重启）
                if (chunkCount === 0 && Date.now() - startedAt > 15_000) this.restartAfterDeadTurn(sessionId);
                push({ end: true }); // 现有停止路径：静默结束（对齐 v1）
            } else {
                bbLog('[WB] 本轮失败:', stopReason, detail ?? '');
                // refusal 带服务端原因时一并显示，便于定位（#14）
                push({ error: detail
                    ? t('provider.turnFailedDetail').replace('{reason}', stopReason).replace('{detail}', detail)
                    : t('provider.turnFailed').replace('{reason}', stopReason) });
            }
        }, (e: Error) => {
            window.clearTimeout(timer);
            bbLog('[WB] 本轮失败:', String(e));
            if (e instanceof AcpStartError && e.credentialRejected) this.credentialRejected = true;
            // session busy 走本地化文案（async 函数的"同步"throw 实际都落到这个拒绝分支）
            push({ error: e.message === 'session busy' ? t('provider.busy') : this.startErrorMessage(e) });
        });

        try {
            while (true) {
                const item = await pull();
                if (item.end) return;
                if (item.error) throw new Error(item.error);
                if (item.chunk) yield item.chunk;
            }
        } finally {
            // 只删除本轮登记的回调，避免旧轮 finally 把新轮的取消句柄删掉。
            if (this.activeStreams.get(sessionId) === cancelStream) {
                this.activeStreams.delete(sessionId);
            }
        }
    }

    private noteCommands(list: unknown): void {
        if (!Array.isArray(list)) return;
        this.commands = new Set(list.map((c) => (c as { name?: unknown } | null)?.name).filter((n): n is string => typeof n === 'string'));
        if (!this.commandsSince) this.commandsSince = Date.now();
        for (const check of [...this.commandWaiters]) check();
    }

    /**
     * CLI 进程的首个会话先报内置命令，约 1 秒后才载入 Skill 和自定义命令；在那之前发送会被当成普通文字
     *（2.177.1 实测）。等到该命令出现再发，最多等到首份列表后 3 秒；之后仍没有的按原样交给 CLI。
     */
    private async waitForSlashCommand(text: string): Promise<void> {
        const name = this.profile.id === 'codebuddy' ? parseSlashCommand(text)?.name : undefined;
        if (!name || this.commands.has(name)) return;
        const left = this.commandsSince ? this.commandsSince + COMMANDS_LOAD_MS - Date.now() : COMMANDS_LOAD_MS;
        if (left <= 0) return;
        await new Promise<void>((resolve) => {
            const finish = () => { window.clearTimeout(timer); this.commandWaiters.delete(check); resolve(); };
            const check = () => { if (this.commands.has(name)) finish(); };
            const timer = window.setTimeout(finish, left);
            this.commandWaiters.add(check);
        });
    }

    /** session/update 路由：按 acpSessionId 归会话；fork 回报可能挂在新 id 下，归给正在 fork 的会话；无归属记日志不再静默丢 */
    private routeSessionUpdate(acpSessionId: string, update: AcpUpdate): void {
        if (update.sessionUpdate === 'available_commands_update') this.noteCommands(update.availableCommands);
        const target = this.registry.byAcpId(acpSessionId);
        // 明确的 load 回放必须归原目标登记消息 ID，不能纠偏进另一会话的在飞轮次。
        if (target && (target.inTurn || target.status === 'loading')) {
            target.handleUpdate(update);
            return;
        }
        if (update.sessionUpdate === 'session_info_update') {
            const forking = this.registry.all().find((s) => s.forkPending);
            if (forking) {
                forking.handleUpdate(update);
                return;
            }
        }
        // CLI 会把流式事件打到"活动会话"名下而非 prompt 的 sessionId（acp-probe reactivate2 实证）：
        // tagged 会话不在轮次内时，文本/工具负载归给唯一在飞会话（prompt 已串行，至多一个），
        // 否则目标会话 handlers 为空、事件被丢，用户看到"无响应"（WB-RT-001/005 的兜底纠偏）
        const kind = update.sessionUpdate;
        const isStreamPayload = kind === 'agent_message_chunk' || kind === 'agent_thought_chunk'
            || kind === 'tool_call' || kind === 'tool_call_update';
        // 标准 ACP 的事件归属是准确的：别的会话（如子智能体）的内容不能混进来
        if (isStreamPayload && !this.profile.standard) {
            const inFlight = this.registry.all().filter((s) => s.inTurn);
            if (inFlight.length === 1 && inFlight[0] !== target) {
                bbLog('[WB] 事件误标纠偏:', kind, acpSessionId, '→', inFlight[0].acpSessionId ?? '?');
                inFlight[0].handleUpdate(update);
                return;
            }
        }
        if (target) {
            // 轮外（无轮次 handlers）的 config 更新会在 session 层被丢弃：provider 旁路直推给注册方，
            // /effort 之类的 CLI 侧变更才能回流到设置（WB-007）；回放事件不直推（与 session 层口径一致）
            if (!this.profile.isReplayUpdate(update) && !this.client.loadInFlight(acpSessionId)) {
                const cfg = mapConfigUpdate(update);
                if (cfg) this.callbacks.get(target.key)?.onConfigUpdate?.(cfg);
            }
            target.handleUpdate(update);
            return;
        }
        // load 回放事件到达时 acpSessionId 可能尚未回写，属预期，不算无归属（WB-RT-008 噪音）
        if (!this.profile.isReplayUpdate(update) && !this.client.loadInFlight(acpSessionId)) {
            bbLog('[WB] acp update 无归属会话，已丢弃:', acpSessionId, update.sessionUpdate ?? '(unknown)');
        }
    }

    /**
     * 零 chunk 落账（end_turn/cancelled 但全程无任何事件到达）是 CLI 会话状态机卡死的特征
     *（GUI 日志实锤：AGENT_ENDED/RUN_PREPARING 被 ignored invalid transition，cancelling 卡死，
     * 后续 prompt 全部进门即丢，进程内无自愈路径）。标记全部会话待重载并重启进程，
     * 下一条消息经 session/load 恢复上下文（CLI 会话持久化在盘上）。
     */
    private restartAfterDeadTurn(sessionKey: string): void {
        if (this.profile.standard) return; // 这是 CodeBuddy 的故障特征；别的智能体可以正常结束而没有输出
        bbError('[WB] 零 chunk 落账，CLI 状态机疑似卡死，重启进程自愈:', sessionKey);
        for (const s of this.registry.all()) s.markStale();
        this.client.dispose();
    }

    private routePermissionRequest(requestId: number, params: unknown): void {
        const sessionId = (params as { sessionId?: unknown } | undefined)?.sessionId;
        const session = typeof sessionId === 'string' ? this.registry.byAcpId(sessionId) : undefined;
        if (session) {
            session.handlePermissionRequest(requestId, params);
        } else {
            // 找不到归属会话：安全兜底统一拒绝
            this.client.respond(requestId, { outcome: this.profile.standard ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: 'reject' } });
        }
    }

    private handleProcessExit(code: number | null, signal: string | null): void {
        bbLog('[WB] acp 进程退出:', code, signal);
        this.modelDiscoveryComplete = false;
        this.commands.clear(); // 新进程要重新载入命令
        this.commandsSince = 0;
        this.config.currentModel = '';
        this.availableModels = [...this.profile.fallbackModels];
        this.modelPairs = this.availableModels.map((id) => ({ id }));
        for (const s of this.registry.all()) {
            s.markStale(); // 下次发送自动重启 + session/load 恢复（CLI 侧上下文不丢）
            s.failTurn(t('provider.processDied').replace('{cli}', this.cliLabel));
        }
    }

    /** 面向用户的后端 CLI 名称（Hermes 后端不能显示成 codebuddy） */
    private get cliLabel(): string {
        return this.profile.standard?.label ?? (this.profile.id === 'hermes' ? 'Hermes CLI' : 'codebuddy CLI');
    }

    private startErrorMessage(e: unknown): string {
        if (e instanceof AcpStartError) {
            const agentText = this.profile.standard && {
                'cli-not-found': 'provider.agentNotFound', 'acp-unsupported': 'provider.agentNoAcp', 'auth-required': 'provider.agentNotLoggedIn',
            }[e.tier as string];
            if (this.profile.standard && !this.client.getScriptPath()) return t('provider.agentNotSet');
            if (agentText) return t(agentText).replace('{cli}', this.cliLabel).replace('{detail}', e.message);
            const byTier: Record<AcpStartTier, string> = {
                'cli-not-found': t(this.profile.id === 'hermes' ? 'provider.cliNotFoundHermes' : 'provider.cliNotFound'),
                'acp-unsupported': t('provider.acpUnsupported'),
                'auth-required': t('provider.notLoggedIn'),
                'credential-unavailable': t('provider.credentialUnavailable'),
                'workbuddy-blocked': t('provider.workbuddyBlocked'),
                'handshake-failed': t('provider.handshakeFailed').replace('{cli}', this.cliLabel).replace('{detail}', e.message),
            };
            return byTier[e.tier];
        }
        return e instanceof Error ? e.message : String(e);
    }
}
