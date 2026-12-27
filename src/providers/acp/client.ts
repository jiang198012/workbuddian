import { execFile, spawn, spawnSync } from 'child_process';
import {
    agentEnv, findNodeExecutable, isBareFallback, isCliFileMissing, isWindowsWrapper, isWorkbuddyBundledCli, needsWindowsShell,
    shellCommand, shellJson,
} from '../../utils/cliPath';
import { bbLog, bbError } from '../../shared/logBuffer';
import type { AcpUpdate } from './events';
import { ACP_DEFAULT_PROFILE, type AcpBackendProfile } from './profile';
import { WorkbuddyHostConnection } from '../codebuddy/workbuddyHost';
import { startWorkbuddySidecar } from '../codebuddy/workbuddySidecar';

export type AcpStartTier = 'cli-not-found' | 'acp-unsupported' | 'auth-required' | 'credential-unavailable'
    | 'workbuddy-blocked' | 'handshake-failed';

export class AcpStartError extends Error {
    /** credentialRejected：服务器返回 401，本机存的登录已失效（CLI 不会自己清掉，#21） */
    constructor(readonly tier: AcpStartTier, message: string, readonly credentialRejected = false) {
        super(message);
        this.name = 'AcpStartError';
    }
}

/** 启动被我们自己打断（改设置、重启连接、卸载插件），不代表连不上 */
export function isStartInterrupted(error: unknown): boolean {
    return error instanceof Error
        && /acp client disposed|WorkBuddy worker creation cancelled|WorkBuddy 初始化取消/.test(error.message);
}

export interface AcpClientEvents {
    onSessionUpdate(sessionId: string, update: AcpUpdate): void;
    onPermissionRequest(requestId: number, params: unknown): void;
    onAgentNotification(method: string, params: unknown): void;
    onModels(models: Array<{ id: string; name?: string }>, currentModelId?: string): void;
    onExit(code: number | null, signal: string | null): void;
}

/** 三分支 spawn 构建（与 v1 内联逻辑同策略，收敛为纯函数便于测试）：wrapper/bare 直起，脚本走 node */
export function buildSpawnCommand(scriptPath: string, nodePathOverride: string, args: string[]):
    { command: string; args: string[]; shell: boolean } {
    if (isWindowsWrapper(scriptPath) || isBareFallback(scriptPath)) {
        return { command: scriptPath, args, shell: needsWindowsShell(scriptPath) };
    }
    const node = nodePathOverride || findNodeExecutable() || 'node';
    return { command: node, args: [scriptPath, ...args], shell: false };
}

/** 经 cmd.exe 启动时，把 --agents 的 JSON 换成安全写法；太长放不下就不传，否则聊天会启动不了 */
function shellExtraArgs(extraArgs: string[]): string[] {
    const [flag, json] = extraArgs;
    if (!json) return extraArgs;
    const safe = shellJson(json);
    if (safe) return [flag, safe];
    bbLog('[WB] 自定义代理太长，经 .cmd 启动时放不下，本次没有传给 CLI');
    return [];
}

const TASKKILL_TIMEOUT_MS = 3_000;

/**
 * Windows 上结束整个进程树的 taskkill 参数：.cmd 外面隔着一层 cmd.exe，proc.kill() 只会结束它，
 * 真正的 CLI 会留下（实测）。其他平台，或进程已退出（pid 可能已分给别的程序）时返回 null。
 */
function treeKillArgs(proc: ReturnType<typeof spawn>): string[] | null {
    if (process.platform !== 'win32' || !proc.pid || proc.exitCode !== null || proc.signalCode !== null) return null;
    return ['/pid', String(proc.pid), '/T', '/F'];
}

/** 结束 CLI，不卡界面 */
function killProcess(proc: ReturnType<typeof spawn>): void {
    const kill = () => { try { proc.kill(); } catch { /* 已退出 */ } };
    const args = treeKillArgs(proc);
    if (!args) { kill(); return; }
    execFile('taskkill', args, { windowsHide: true, timeout: TASKKILL_TIMEOUT_MS }, (error) => {
        if (!error) return;
        bbError('[WB] taskkill 失败，只结束直接启动的进程:', error);
        kill();
    });
}

/**
 * 关窗时用：必须等 taskkill 执行完。窗口关闭后 cmd.exe 会先退出，就找不到它启动的 CLI 了
 * （实测异步执行仍会残留）。
 */
function killProcessNow(proc: ReturnType<typeof spawn>): void {
    const args = treeKillArgs(proc);
    if (args) spawnSync('taskkill', args, { windowsHide: true, stdio: 'ignore', timeout: TASKKILL_TIMEOUT_MS });
    else killProcess(proc);
}

/** 握手期早退的 stderr 分类：命中"未知选项/命令"=旧版 CLI 无 --acp */
export function classifyHandshakeFailure(stderr: string): AcpStartTier {
    return /unrecogni[sz]ed|unknown (option|command|flag)|invalid option|unknown argument/i.test(stderr)
        ? 'acp-unsupported' : 'handshake-failed';
}

export function isAuthError(message: string): boolean {
    return /\bauth(?:entication)? (?:required|failed|failure|error)\b|\b(?:not logged in|not authenticated|unauthorized|login required|account list is empty)\b|请先登录|未登录/i.test(message);
}

// Hermes 启动时会同步发现/加载插件；在低速机器上超过 10s 会被误判为 ACP 不可用，
// 进而询问是否改用 HTTP 轻量模式。给握手留出合理的冷启动窗口，普通 RPC 仍使用独立超时。
const HANDSHAKE_TIMEOUT_MS = 30_000;
/** 普通 RPC 的兜底超时：请求发出后无人应答不能永久悬挂（WB-005 的"会话正在响应中"即悬挂后遗症） */
const DEFAULT_REQUEST_TIMEOUT_MS = 90_000;

/** RPC 出站日志的参数摘要：prompt 只留块数与文本总长，避免把用户正文灌进 300 条环形日志 */
function summarizeRpcParams(method: string, params: Record<string, unknown>): string {
    try {
        let p = params;
        if (method === 'session/prompt' && Array.isArray(params.prompt)) {
            const blocks = params.prompt as Array<{ type?: unknown; text?: unknown }>;
            const textLen = blocks.reduce((n, b) => n + (typeof b?.text === 'string' ? b.text.length : 0), 0);
            p = { ...params, prompt: `<${blocks.length} blocks, ${textLen} chars>` };
        }
        const s = JSON.stringify(p);
        return s.length > 300 ? s.slice(0, 297) + '...' : s;
    } catch {
        return '';
    }
}

/**
 * ACP 传输层：WorkBuddy 宿主管理的独立 Vault worker，或其他 CLI 的 stdio JSON-RPC。
 * 懒启动（首次 ensureStarted 才 spawn+握手）；请求表 id 递增；通知与 agent 请求按 events 回调分发。
 * session/prompt 串行化：单 CLI 进程对并发 prompt 不可靠（丢 chunk / 不应答，见 WB-001/WB-005），
 * 自动标题、分叉、双面板的 prompt 一律排队，同一时刻只跑一个。
 */
export class AcpClient {
    private scriptPath = '';
    private nodePath = '';
    private extraArgs: string[] = []; // 追加在 acpArgs 之后的 CLI 旗标（如 --agents）
    private proc: ReturnType<typeof spawn> | null = null;
    private host: WorkbuddyHostConnection | null = null;
    private hostRuntime: Awaited<ReturnType<typeof startWorkbuddySidecar>> = null;
    private hostCwd = '';
    private hostCleanup: Promise<void> | null = null;
    private hostCleanupRetry: (() => Promise<void>) | null = null;
    private startupAbort: AbortController | null = null;
    private generation = 0;
    private nextId = 1;
    private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    private buffer = '';
    private stderrTail = '';
    private credentialUnavailable = false;
    private startPromise: Promise<void> | null = null;
    private disposed = false;
    private handshakeDone = false;
    private promptChain: Promise<void> = Promise.resolve();
    /** session/load 在途窗口：hermes 无回放 meta 标记，回放事件只能靠"load 响应到达前的窗口"判别 */
    private loadingSessions = new Set<string>();
    loadInFlight(sessionId: string): boolean { return this.loadingSessions.has(sessionId); }
 // session/prompt 串行队列
    /** agent 请求的 id 可以是字符串，界面层只认数字：用负数代替，应答时换回来 */
    private readonly wireIds = new Map<number, string>();
    private promptQueued = 0; // 队列中未落账的 prompt 数（>0 时后续 prompt 记排队日志）
    /** prompt 挂死兜底（provider 轮级超时 + 宽限）：CLI 连 cancel 都不应答时由此断链，队列才能放行后续 prompt */
    promptTimeoutMs = 6 * 60_000;

    constructor(
        private readonly events: AcpClientEvents,
        private readonly profile: AcpBackendProfile = ACP_DEFAULT_PROFILE,
    ) {
        this.scriptPath = this.profile.resolveCliPath('');
    }

    setCliPath(p: string): void {
        const next = this.profile.resolveCliPath(p);
        if (next === this.scriptPath) return;
        this.scriptPath = next;
        if (this.running || this.startPromise) {
            this.dispose();
            this.events.onExit(null, null); // 同步标记会话待 load，路径切换后不能沿用旧进程的活动会话
        }
    }
    setNodePath(p: string): void {
        if (p === this.nodePath) return;
        this.nodePath = p;
        if (this.running || this.startPromise) {
            this.dispose();
            this.events.onExit(null, null);
        }
    }
    setExtraArgs(args: string[]): void {
        if (args.join('\n') === this.extraArgs.join('\n')) return;
        this.extraArgs = args;
        if (this.running || this.startPromise) {
            this.dispose();
            this.events.onExit(null, null);
        }
    }
    getScriptPath(): string { return this.scriptPath; }
    get running(): boolean { return this.proc !== null || this.host !== null; }

    ensureStarted(cwd = ''): Promise<void> {
        if (this.hostCwd && cwd && cwd !== this.hostCwd) {
            return Promise.reject(new Error('WorkBuddy worker is bound to a different Vault'));
        }
        if (this.startPromise) return this.startPromise;
        if (this.running) return Promise.resolve();
        // 2026-12-27 实测（国内版 5.13.2）：用 WorkBuddy 的账号聊天后几秒，服务器就让 WorkBuddy 退出登录。
        // 所以在启动程序、连接 WorkBuddy 之前就拦下。
        if (this.profile.id === 'codebuddy' && isWorkbuddyBundledCli(this.scriptPath)) {
            return Promise.reject(new AcpStartError('workbuddy-blocked', 'chatting with the WorkBuddy account signs WorkBuddy out'));
        }
        this.disposed = false;
        const generation = this.generation;
        const start = this.profile.id === 'codebuddy' && cwd
            ? this.startWorkbuddy(cwd, generation) : this.spawnAndHandshake(this.profile.standard ? cwd : '');
        this.startPromise = start.then(
            () => { if (this.generation === generation) this.startPromise = null; },
            (e) => { if (this.generation === generation) this.startPromise = null; throw e; },
        );
        return this.startPromise;
    }

    request<T = unknown>(method: string, params: Record<string, unknown>): Promise<T> {
        if (method === 'session/prompt') {
            // 串行队列：等前一个 prompt 落账（含失败）再发；挂死由 promptTimeoutMs 断链
            return this.enqueuePrompt(() => this.doRequest<T>(method, params, this.promptTimeoutMs));
        }
        return this.doRequest<T>(method, params, DEFAULT_REQUEST_TIMEOUT_MS);
    }

    /**
     * 把一组操作作为原子单元排进 prompt 串行队列（session 层用来把"再激活 load + prompt"绑在一起：
     * 排队期间别的会话不会把 CLI 的活动会话指针抢走）。fn 内发 prompt 本体必须走 rawRequest，否则自排队死锁。
     */
    enqueuePrompt<T>(fn: () => Promise<T>): Promise<T> {
        if (this.promptQueued > 0) bbLog('[WB] prompt 排队等待（前面有未落账轮次）');
        this.promptQueued++;
        const run = this.promptChain.then(async () => {
            try {
                return await fn();
            } finally {
                this.promptQueued--;
            }
        });
        this.promptChain = run.then(() => undefined, () => undefined);
        return run;
    }

    /** 绕过串行队列直接发请求：仅供 enqueuePrompt 的 fn 内部使用（prompt 超时仍按 promptTimeoutMs） */
    rawRequest<T = unknown>(method: string, params: Record<string, unknown>): Promise<T> {
        const timeout = method === 'session/prompt' ? this.promptTimeoutMs : DEFAULT_REQUEST_TIMEOUT_MS;
        return this.doRequest<T>(method, params, timeout);
    }

    private doRequest<T = unknown>(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<T> {
        if (!this.running) return Promise.reject(new Error('acp client not started'));
        const loadKey = method === 'session/load' && typeof params.sessionId === 'string'
            ? params.sessionId : '';
        if (loadKey) this.loadingSessions.add(loadKey);
        const id = this.nextId++;
        bbLog('[WB] acp 请求:', method, summarizeRpcParams(method, params));
        return new Promise<T>((resolve, reject) => {
            const timer = window.setTimeout(() => {
                this.pending.delete(id);
                bbError('[WB] acp 请求超时:', method);
                reject(new Error(`acp request timeout: ${method}`));
            }, timeoutMs);
            const settle = () => { if (loadKey) this.loadingSessions.delete(loadKey); };
            this.pending.set(id, {
                resolve: (v) => { window.clearTimeout(timer); settle(); resolve(v as T); },
                reject: (e) => { window.clearTimeout(timer); settle(); reject(e); },
            });
            this.write({ jsonrpc: '2.0', id, method, params });
        });
    }

    notify(method: string, params: Record<string, unknown>): void {
        if (!this.running) { bbLog('[WB] acp notify 时连接不在:', method); return; }
        this.write({ jsonrpc: '2.0', method, params });
        bbLog('[WB] acp 通知出站:', method);
    }

    respond(requestId: number, result: unknown): void {
        if (!this.running) { bbLog('[WB] acp respond 时连接不在:', requestId); return; }
        this.write({ jsonrpc: '2.0', id: this.takeWireId(requestId), result });
    }

    /** 对 agent→client 请求的错误应答（未支持的方法）：防止 CLI 干等响应把 prompt 挂死 */
    respondError(requestId: number, message: string): void {
        if (!this.running) return;
        this.write({ jsonrpc: '2.0', id: this.takeWireId(requestId), error: { code: -32601, message } });
    }

    private takeWireId(requestId: number): number | string {
        const id = this.wireIds.get(requestId) ?? requestId;
        this.wireIds.delete(requestId);
        return id;
    }

    /** 登录状态变化后强制重启 CLI；已握手过则通知 provider 将会话标记 stale */
    restart(): void {
        const hadStarted = this.handshakeDone;
        this.dispose();
        if (hadStarted) this.events.onExit(null, null);
    }

    /**
     * 窗口关闭时同步终止本插件拉起的 worker 和 CLI：Obsidian 关窗只触发 pagehide/unload、不调用 onunload，
     * dispose 里的异步清理来不及执行。启动途中的 worker 由 abort 同步 SIGTERM。
     * 官方 CLI 在管道断开后不会自己退出，也要在这里结束（WB-44）。
     */
    killOwnedWorkersNow(): void {
        this.startupAbort?.abort();
        this.hostRuntime?.killNow?.();
        if (this.proc) killProcessNow(this.proc);
    }

    dispose(): void {
        this.disposed = true;
        this.generation++;
        this.startupAbort?.abort();
        this.startupAbort = null;
        const proc = this.proc;
        const host = this.host;
        const runtime = this.hostRuntime;
        const starting = this.hostCwd ? this.startPromise : null;
        this.proc = null;
        this.host = null;
        this.hostRuntime = null;
        this.hostCwd = '';
        this.handshakeDone = false;
        this.startPromise = null;
        this.failAllPending(new Error('acp client disposed'));
        if (proc) killProcess(proc);
        if (host || runtime || (starting && !this.hostCleanup)) {
            // kill 会关闭 HTTP；DELETE 的失败不能提前解除进程退出屏障。
            const cleanup = host || runtime
                ? Promise.all([host?.dispose().catch(() => {}), runtime?.dispose()]).then(() => {})
                : starting!.catch(error => {
                    const retry = (error as { workbuddyCleanup?: () => Promise<void> } | undefined)?.workbuddyCleanup;
                    if (typeof retry === 'function') {
                        if (this.hostCleanup === cleanup) this.hostCleanupRetry = retry;
                        throw error;
                    }
                });
            this.hostCleanup = cleanup;
            this.hostCleanupRetry = runtime ? () => runtime.dispose() : null;
            void cleanup.then(
                () => {
                    if (this.hostCleanup === cleanup) {
                        this.hostCleanup = null;
                        this.hostCleanupRetry = null;
                    }
                },
                error => bbError('[WB] 自有 WorkBuddy worker 清理失败:', error),
            );
        }
    }

    // ---- 内部 ----

    private write(msg: Record<string, unknown>): void {
        if (this.host) {
            const generation = this.generation;
            void this.host.send(msg).catch((error: Error) => this.hostDisconnected(error, generation));
        } else this.proc?.stdin?.write(JSON.stringify(msg) + '\n');
    }

    private hostDisconnected(error: Error, generation: number): void {
        if (this.generation !== generation) return;
        const hadStarted = this.handshakeDone;
        this.failAllPending(error);
        this.dispose();
        if (hadStarted) this.events.onExit(null, null);
    }

    /** 握手声明的客户端能力；声明 question 后 CLI 才给模型提问工具（AskUserQuestion） */
    private clientCapabilities(questions: boolean): Record<string, unknown> {
        return {
            fs: { readTextFile: false, writeTextFile: false }, terminal: false,
            ...(questions ? { _meta: { 'codebuddy.ai': { question: true } } } : {}),
        };
    }

    private async startWorkbuddy(cwd: string, generation: number): Promise<void> {
        this.hostCwd = cwd;
        const controller = new AbortController();
        this.startupAbort = controller;
        try {
            if (this.hostCleanup) {
                const cleanup = this.hostCleanup;
                try { await cleanup; }
                catch (error) {
                    if (this.generation !== generation) throw new Error('acp client disposed');
                    if (!this.hostCleanupRetry) throw error;
                    await this.hostCleanupRetry();
                    if (this.hostCleanup === cleanup) {
                        this.hostCleanup = null;
                        this.hostCleanupRetry = null;
                    }
                }
            }
            if (this.generation !== generation) throw new Error('acp client disposed');
            const { command, args } = buildSpawnCommand(this.scriptPath, this.nodePath, ['--serve', ...this.extraArgs]);
            const runtime = await startWorkbuddySidecar(this.scriptPath, cwd, command, args, controller.signal);
            if (this.generation !== generation) {
                if (runtime) {
                    try { await runtime.dispose(); }
                    catch (error) {
                        throw Object.assign(error instanceof Error ? error : new Error('WorkBuddy worker cleanup could not be confirmed'),
                            { workbuddyCleanup: () => runtime.dispose() });
                    }
                }
                throw new Error('acp client disposed');
            }
            if (!runtime) {
                this.hostCwd = '';
                return await this.spawnAndHandshake(cwd);
            }
            this.hostRuntime = runtime;
            const host = await WorkbuddyHostConnection.connect(runtime.endpoint,
                message => { if (this.generation === generation) this.handleLine(JSON.stringify(message)); },
                error => this.hostDisconnected(error, generation),
                // worker 网关启用了密码鉴权；不带同一密码的 Bearer 会被 CLI 以 HTTP 401 拒绝（#19）。
                { Authorization: `Bearer ${runtime.authToken}` });
            if (this.generation !== generation) {
                await host.dispose().catch(() => {});
                throw new Error('acp client disposed');
            }
            this.host = host;
            this.credentialUnavailable = false;
            this.stderrTail = '';
            await this.request('initialize', {
                protocolVersion: 1,
                clientInfo: { name: 'workbuddian', version: '2' },
                // 只有原生账号代理自建 worker、带 killNow，并已实测答案能传回（5.11.3）；sidecar 未测，不声明
                clientCapabilities: this.clientCapabilities(this.profile.supportsQuestions && !!runtime.killNow),
            });
            if (this.generation !== generation) throw new Error('acp client disposed');
            this.handshakeDone = true;
        } catch (error) {
            if (this.generation === generation) this.dispose();
            throw error;
        } finally {
            if (this.startupAbort === controller) this.startupAbort = null;
        }
    }

    private failAllPending(err: Error): void {
        for (const p of this.pending.values()) p.reject(err);
        this.pending.clear();
    }

    private handleLine(line: string): void {
        let msg: {
            id?: unknown; method?: unknown; params?: unknown; result?: unknown;
            error?: { code?: unknown; message?: string; data?: { details?: unknown; statusCode?: unknown } };
        };
        try {
            msg = JSON.parse(line) as typeof msg;
        } catch {
            bbLog('[WB] acp 非 JSON 行:', line.slice(0, 200));
            return;
        }
        if (typeof msg.method === 'string' && typeof msg.id === 'string') {
            const alias = -this.nextId++;
            this.wireIds.set(alias, msg.id);
            msg.id = alias;
        }
        if (typeof msg.method === 'string' && msg.id !== undefined) {
            // agent → client 请求（目前只见 session/request_permission）
            if (msg.method === 'session/request_permission' && typeof msg.id === 'number') {
                this.events.onPermissionRequest(msg.id, msg.params);
            } else if (typeof msg.id === 'number') {
                // 未实现的 agent 请求必须回错误应答：JSON-RPC 请求没有响应，CLI 会一直等，
                // 表现为 prompt 挂死（附件触发的 fs/read_text_file 即嫌疑路径）
                bbLog('[WB] 未支持的 agent 请求，回 method not found:', msg.method);
                this.respondError(msg.id, `client does not support ${msg.method}`);
            }
            return;
        }
        if (typeof msg.method === 'string') {
            this.handleNotification(msg.method, msg.params);
            return;
        }
        if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id)!;
            this.pending.delete(msg.id);
            if (msg.error) {
                // ACP Python SDK 把真实原因放在 data.details（message 恒为 "Internal error"）；
                // 优先透出 details，否则用户只能看到无法排查的通用错误。
                const details = msg.error.data?.details;
                const message = (typeof details === 'string' && details.trim() ? details : msg.error.message) || 'acp rpc error';
                p.reject(this.profile.id === 'codebuddy' && isAuthError(message)
                    ? this.authError(message, msg.error.data?.statusCode)
                    // ACP 规定 -32000 表示要先登录
                    : this.profile.standard && (msg.error.code === -32000 || isAuthError(message)) ? new AcpStartError('auth-required', message)
                    : new Error(message));
                return;
            }
            const result = msg.result as { stopReason?: string; _meta?: Record<string, unknown> } | undefined;
            const stopReason = result?.stopReason;
            if (this.profile.id === 'codebuddy' && stopReason === 'refusal') {
                // WorkBuddy 5.6.2 将认证错误放在结果元数据中；stderr 可能更晚到或仅写入 CLI 日志。
                const detail = result?._meta?.['codebuddy.ai/errorMessage'];
                let authRequired = false;
                let statusCode: unknown;
                if (typeof detail === 'string') {
                    try {
                        const error = JSON.parse(detail) as { message?: unknown; data?: { category?: unknown; statusCode?: unknown } } | null;
                        authRequired = error?.data?.category === 'auth'
                            || (typeof error?.message === 'string' && isAuthError(error.message));
                        statusCode = error?.data?.statusCode;
                    } catch { /* 非结构化错误保留原拒绝原因 */ }
                }
                if (this.credentialUnavailable || authRequired) {
                    p.reject(this.authError('CodeBuddy authentication required', statusCode));
                    return;
                }
            }
            if (stopReason === 'end_turn') {
                this.credentialUnavailable = false;
                this.stderrTail = '';
            }
            this.reportModels(msg.result);
            p.resolve(msg.result);
        }
    }

    /** 只有 401 能说明登录已失效：403 是没有权限；凭据读不出来时，登录本身也可能还有效 */
    private authError(message: string, statusCode: unknown): AcpStartError {
        return this.credentialUnavailable
            ? new AcpStartError('credential-unavailable', message)
            : new AcpStartError('auth-required', message, statusCode === 401);
    }

    private handleNotification(method: string, params: unknown): void {
        if (method === 'session/update') {
            const rec = params && typeof params === 'object' ? params as Record<string, unknown> : {};
            const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : '';
            const update = rec.update as AcpUpdate | undefined;
            if (sessionId && update) this.events.onSessionUpdate(sessionId, update);
            return;
        }
        this.events.onAgentNotification(method, params);
    }

    private reportModels(result: unknown): void {
        if (this.profile.standard) {
            const catalog = this.profile.standard.readModels(result);
            if (catalog) this.events.onModels(catalog.models, catalog.currentModelId);
            return;
        }
        const payload = (result as {
            models?: {
                availableModels?: Array<{ modelId?: string | number; name?: unknown }>;
                currentModelId?: unknown;
            };
        })?.models;
        const models = payload?.availableModels;
        const currentModelId = typeof payload?.currentModelId === 'string' && payload.currentModelId
            ? payload.currentModelId : undefined;
        if (Array.isArray(models) && models.length) {
            this.events.onModels(models
                .filter((m) => m.modelId != null && String(m.modelId) !== '')
                .map((m) => ({
                    id: String(m.modelId),
                    ...(typeof m.name === 'string' && m.name ? { name: m.name } : {}),
                })), currentModelId);
        }
    }

    /** cwd：官方 CLI 按自己的启动目录查找 Vault 里的 Skill 和自定义命令；不指定就是 Obsidian 的目录（通常是 /） */
    private spawnAndHandshake(cwd = ''): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            if (!this.scriptPath) {
                reject(new AcpStartError('cli-not-found', 'WorkBuddy CLI not found'));
                return;
            }
            // .cmd 经 cmd.exe、脚本经 node 启动时，文件不存在也不会报 ENOENT
            if (isCliFileMissing(this.scriptPath)) {
                reject(new AcpStartError('cli-not-found', `CLI not found: ${this.scriptPath}`));
                return;
            }
            const extraArgs = needsWindowsShell(this.scriptPath) ? shellExtraArgs(this.extraArgs) : this.extraArgs;
            const acpArgs = [...this.profile.acpArgs, ...extraArgs];
            // 经 cmd.exe 启动时 Node 不给参数加引号
            const directArgs = needsWindowsShell(this.scriptPath) ? acpArgs.map((a) => (/[\s&|<>^()]/.test(a) ? `"${a}"` : a)) : acpArgs;
            const { command, args, shell } = this.profile.spawnViaNode
                ? buildSpawnCommand(this.scriptPath, this.nodePath, acpArgs)
                // 非 JS CLI（如 hermes 的 bash shim）：直接 spawn，与 wrapper/bare 分支同策略
                : { command: this.scriptPath, args: directArgs, shell: needsWindowsShell(this.scriptPath) };
            let proc: ReturnType<typeof spawn>;
            try {
                // windowsHide：经 cmd.exe 启动 .cmd 包装器时不闪控制台窗口（#15）
                proc = spawn(shellCommand(command, shell), args, {
                    shell, windowsHide: true, ...(cwd ? { cwd } : {}),
                    ...(this.profile.standard ? { env: agentEnv(this.scriptPath, this.nodePath) } : {}),
                });
            } catch (e) {
                reject(new AcpStartError('cli-not-found', String(e)));
                return;
            }
            this.proc = proc;
            this.buffer = '';
            this.stderrTail = '';
            this.credentialUnavailable = false;
            this.handshakeDone = false;
            let settled = false;
            const fail = (err: AcpStartError) => {
                if (settled) return;
                settled = true;
                window.clearTimeout(timer);
                if (this.proc === proc) {
                    this.proc = null;
                    this.failAllPending(err); // 只结束本进程的请求；旧握手失败不能清掉新进程
                }
                killProcess(proc);
                reject(err);
            };
            const timer = window.setTimeout(() => {
                fail(new AcpStartError('handshake-failed', `handshake timeout after ${HANDSHAKE_TIMEOUT_MS}ms`));
            }, HANDSHAKE_TIMEOUT_MS);

            proc.stdout.on('data', (data: Buffer) => {
                if (this.proc !== proc) return;
                this.buffer += data.toString('utf8');
                let idx: number;
                while ((idx = this.buffer.indexOf('\n')) >= 0) {
                    const line = this.buffer.slice(0, idx).trim();
                    this.buffer = this.buffer.slice(idx + 1);
                    if (line) this.handleLine(line);
                }
            });
            proc.stderr.on('data', (data: Buffer) => {
                if (this.proc !== proc) return;
                const text = data.toString('utf8');
                bbLog('[WB] acp stderr:', text.trim());
                this.stderrTail = (this.stderrTail + text).slice(-2000);
                if (/\[AtRestEncryption\][\s\S]*category=missing-key/.test(this.stderrTail)) {
                    this.credentialUnavailable = true;
                }
            });
            proc.on('error', (e: Error) => {
                if (this.proc !== proc) return;
                fail(new AcpStartError(e.message.includes('ENOENT') ? 'cli-not-found' : 'handshake-failed', e.message));
            });
            proc.on('close', (code: number | null, signal: string | null) => {
                if (this.proc !== proc) return;
                const wasStarting = !settled;
                const wasDisposed = this.disposed;
                const hadStarted = this.handshakeDone;
                this.handshakeDone = false;
                this.proc = null;
                this.buffer = '';
                this.failAllPending(new Error('acp process exited'));
                if (wasStarting) {
                    const stderr = this.stderrTail.trim().slice(-300);
                    fail(new AcpStartError(
                        this.profile.id === 'codebuddy' && this.credentialUnavailable ? 'credential-unavailable'
                            : classifyHandshakeFailure(this.stderrTail),
                        stderr || `process exited (${code}) before handshake`,
                    ));
                    return;
                }
                // error(ENOENT)+close 是同一次死亡的两声炮：握手没成过就不重复报 onExit
                if (!wasDisposed && hadStarted) this.events.onExit(code, signal);
            });

            // 握手：initialize 成功即启动完成
            this.request('initialize', {
                protocolVersion: 1,
                clientCapabilities: this.clientCapabilities(this.profile.supportsQuestions),
            }).then((result) => {
                if (settled) return;
                this.profile.standard?.onInitialize(result);
                settled = true;
                window.clearTimeout(timer);
                this.handshakeDone = true;
                resolve();
            }, (e: Error) => {
                fail(e instanceof AcpStartError ? e
                    : new AcpStartError(isAuthError(e.message) ? 'auth-required' : 'handshake-failed', e.message));
            });
        });
    }
}
