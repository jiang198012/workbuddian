/**
 * Hermes 路由器：本机 → ACP 完整版；远程 gateway，或本机 ACP 不可用且用户已确认 → HTTP 轻量版。
 * 对 view 层公共契约与 CodebuddyProvider 一致；mode 只读外露（轻量版顶条/设置页状态行用）。
 */
import { execFile, spawn } from 'child_process';
import { isAbsolute } from 'path';
import { bbLog, bbError } from '../../shared/logBuffer';
import { needsWindowsShell, resolveHermesPath, shellCommand } from '../../utils/cliPath';
import { hermesGatewayRunning, localGatewayUrl } from '../../shared/hermesDiscover';
import { AcpStartFailure, type ConnectionState } from '../acp/provider';
import { HermesAcpProvider } from './acpProvider';
import { HermesHttpProvider } from './httpProvider';
import type { StreamChunk } from '../acp/events';

export type { StreamChunk } from '../acp/events';
export type HermesMode = 'acp' | 'http';

// URL.hostname 里的 IPv6 带方括号；0.0.0.0 和 [::] 是通配监听地址，只可能是本机
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '[::]', '']);
// Hermes 冷启动（Python launcher）实测 11~13s；15s 余量过小，按 Windows 实机反馈放宽到 40s
const ACP_CHECK_TIMEOUT_MS = 40_000;
/** gateway 冷启动窗口：Hermes 0.22 起 ACP 会话依赖 gateway，必须等它真正监听 */
const GATEWAY_START_TIMEOUT_MS = 20_000;

function isLocalGateway(url: string): boolean {
    if (!url.trim()) return true; // 空 = 本机自动发现
    try { return LOCAL_HOSTS.has(new URL(url).hostname); } catch { return false; }
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function fetchTimeout(ms: number): AbortSignal {
    const c = new AbortController();
    const timer = window.setTimeout(() => c.abort(), ms);
    (timer as unknown as { unref?: () => void }).unref?.();
    return c.signal;
}

/** gateway 是否已在监听：任何 HTTP 响应（含 401）都算在线，无需先有正确 key */
async function gatewayListening(baseUrl: string): Promise<boolean> {
    try {
        await fetch(`${baseUrl.replace(/\/$/, '')}/v1/models`, { signal: fetchTimeout(2_000) });
        return true;
    } catch { return false; }
}

/**
 * 本机 gateway 是否在运行：先看 gateway.pid 的进程（瞬时，api_server 未开也成立），
 * 再退回 HTTP 端口探测（自定义 HERMES_HOME 等找不到 pid 文件的情况）。#15
 */
async function gatewayAlive(baseUrl: string): Promise<boolean> {
    return hermesGatewayRunning() || await gatewayListening(baseUrl);
}

/** 设置页/视图层复用：填了非本机 gateway 地址即远程场景（路由器同口径） */
export function isLocalHermesGateway(url: string): boolean { return isLocalGateway(url); }

export class HermesProvider {
    private readonly acp = new HermesAcpProvider();
    private readonly http = new HermesHttpProvider();
    private liteAccepted = false; // 用户已确认改用轻量版：本次插件生命周期内有效，改 CLI 路径或 gateway 地址后失效
    /** 本机 ACP 自检或启动失败时，记下轻量版是否连得上；正常时为 null */
    private acpFailure: { liteUsable: boolean } | null = null;
    private cliPath = '';
    private gatewayUrl = '';
    private modeCbs: Array<(m: HermesMode) => void> = [];
    private initPromise: Promise<void> | null = null;
    private gatewayStarting: Promise<void> | null = null;
    private settled = false; // init 探测是否已落定
    private probeGen = 0;

    /** 轻量版不弹批准卡，所以只有远程 gateway 或用户已确认时才走 HTTP，不能自动切换（WB-42） */
    get mode(): HermesMode { return this.liteAccepted || !isLocalGateway(this.gatewayUrl) ? 'http' : 'acp'; }
    /** 已确认运行在 HTTP 轻量模式：探测进行中不算，避免初始化期间误报顶条（#15） */
    get liteConfirmed(): boolean { return this.settled && this.mode === 'http'; }
    /** 本机 ACP 最近一次自检或启动失败（下次发送仍会重试） */
    get acpUnavailable(): boolean { return this.mode === 'acp' && this.acpFailure !== null; }
    /** 等用户确认是否改用轻量版；连不上时不问，切过去每条消息都会 Failed to fetch（#15） */
    get liteOffered(): boolean { return this.acpUnavailable && !!this.acpFailure?.liteUsable; }
    /** init 探测是否已落定（设置页探测期间显示「正在检测」） */
    get modeSettled(): boolean { return this.settled; }
    onModeChange(cb: (m: HermesMode) => void): void { this.modeCbs.push(cb); }
    /** 登录引导用：自检通过只说明程序能启动，还要看 ACP 有没有连上；轻量版和远程 gateway 不判断 */
    get connection(): ConnectionState {
        if (!this.settled || this.mode === 'http') return { status: 'unknown' };
        return this.acpFailure ? { status: 'failed' } : this.acp.connection;
    }
    onConnectionChange(cb: () => void): () => void {
        const onMode = () => cb();
        this.modeCbs.push(onMode);
        const off = this.acp.onConnectionChange(cb);
        return () => {
            this.modeCbs = this.modeCbs.filter((x) => x !== onMode);
            off();
        };
    }
    /** 用户点「重新检测」：重跑自检，再连接一次 */
    recheckConnection(vaultPath = ''): Promise<void> {
        this.resetInit();
        return this.refreshAvailableModels(vaultPath);
    }

    /**
     * main.ts onload/设置变更后调用：拉起本机 gateway 并自检一次 CLI。
     * 并发调用共享同一 Promise；sendMessage 也会 await 它，避免"插件刚加载就发消息"
     * 时 gateway 还没启动。
     */
    init(): Promise<void> {
        if (!this.initPromise) {
            const gen = ++this.probeGen;
            this.setSettled(false);
            this.initPromise = this.doInit(gen).catch((e) => {
                // 探测本身失败不能阻塞聊天：发送时仍会尝试 ACP，原因留在日志里
                bbError('[WB] hermes 初始化失败:', e);
                return this.reportAcpFailure(gen);
            }).finally(() => {
                // 配置变更后可能已开始新一轮探测：只有最新一轮落定才算落定
                if (gen === this.probeGen) this.setSettled(true);
            });
        }
        return this.initPromise;
    }

    private notify(): void {
        for (const cb of this.modeCbs) cb(this.mode);
    }

    private setSettled(v: boolean): void {
        if (v === this.settled) return;
        this.settled = v;
        this.notify();
    }

    private setAcpFailure(v: { liteUsable: boolean } | null): void {
        if (v === this.acpFailure) return;
        this.acpFailure = v;
        this.notify();
    }

    /** 记下本机 ACP 不可用；轻量版连得上时界面会请用户确认。期间改过设置则作废 */
    private async reportAcpFailure(gen: number): Promise<void> {
        const http = await this.http.testConnection();
        if (gen === this.probeGen) this.setAcpFailure({ liteUsable: http.ok });
    }

    /** 用户确认改用轻量版：本次插件生命周期内不再尝试 ACP */
    acceptLite(): void {
        this.liteAccepted = true;
        bbLog('[WB] 用户已确认改用 hermes HTTP 轻量版');
        this.notify();
    }

    private async doInit(gen: number): Promise<void> {
        if (!isLocalGateway(this.gatewayUrl)) return; // 远程只用 http，不需要 CLI
        // Hermes 0.22+ 的 ACP 只是 gateway 的视图：gateway 不在时 session/new 会直接报
        // "Gateway inaccessible: service_start_failed"。先确保它活着（launchd 不可用的机器
        // 上由插件拉起 `hermes gateway run`），再自检 CLI。
        await this.ensureLocalGateway();
        const cli = resolveHermesPath(this.cliPath);
        const shell = needsWindowsShell(cli);
        const ok = await new Promise<boolean>((resolve) => {
            execFile(shellCommand(cli, shell), ['acp', '--check'], {
                timeout: ACP_CHECK_TIMEOUT_MS,
                // Windows 的 hermes.cmd 在 shell:false 下会被 Node ≥18.20.2 以 EINVAL 拒绝；
                // 与真正启动 ACP / gateway 的 spawn 保持一致，按 .cmd 包装器加 shell。
                shell,
                windowsHide: true,
            }, (err) => {
                // 失败详情必须进日志：设置页只显示"未检测到 CLI"，无详情无法排查（v2.6.0 教训）
                if (err) bbLog('[WB] hermes CLI 自检失败:', cli, err.message);
                resolve(!err);
            });
        });
        bbLog('[WB] hermes CLI 自检:', ok ? '通过' : '失败', `(${cli})`);
        if (!ok) await this.reportAcpFailure(gen);
    }

    /** 本机 gateway 没运行时后台拉起 `hermes gateway run`；失败只记日志，不抛给 UI */
    private ensureLocalGateway(): Promise<void> {
        if (this.gatewayStarting) return this.gatewayStarting;
        const base = this.gatewayUrl.trim() || localGatewayUrl();
        this.gatewayStarting = (async () => {
            if (await gatewayAlive(base)) return;
            const cli = resolveHermesPath(this.cliPath);
            // 未安装时 resolveHermesPath 回落裸命令；此时拉起必然 ENOENT，别白等 20s
            if (!isAbsolute(cli)) { bbLog('[WB] 未找到 hermes CLI，跳过 gateway 自启动:', cli); return; }
            bbLog('[WB] hermes gateway 未运行，尝试后台启动:', cli);
            const shell = needsWindowsShell(cli);
            try {
                const child = spawn(shellCommand(cli, shell), ['gateway', 'run'], {
                    detached: true,
                    stdio: 'ignore',
                    env: { ...process.env },
                    shell,
                    windowsHide: true,
                });
                child.on('error', (e) => bbError('[WB] hermes gateway 启动失败:', e));
                child.unref(); // 不随 Obsidian 退出；下次启动由端口探测复用
            } catch (e) {
                bbError('[WB] hermes gateway 无法启动:', e);
                return;
            }
            const deadline = Date.now() + GATEWAY_START_TIMEOUT_MS;
            while (Date.now() < deadline) {
                await delay(500);
                if (await gatewayAlive(base)) { bbLog('[WB] hermes gateway 已就绪:', base); return; }
            }
            bbError('[WB] hermes gateway 启动超时，请手动运行 `hermes gateway run`:', base);
        })().finally(() => { this.gatewayStarting = null; });
        return this.gatewayStarting;
    }

    /** 配置变更后重新探测：旧的探测结果和轻量版确认都作废，下一次 init/sendMessage 重新检测 */
    private resetInit(): void {
        this.initPromise = null;
        this.probeGen++;
        this.liteAccepted = false;
        this.acpFailure = null;
    }

    private active(): HermesAcpProvider | HermesHttpProvider { return this.mode === 'acp' ? this.acp : this.http; }

    // ---- 契约转发（双 inner 都灌，模式翻转不丢注册）----
    setHermesCliPath(p: string): void {
        this.cliPath = p.trim();
        this.acp.setCliPath(p);
        this.resetInit();
    }
    setGateway(url: string, key: string): void {
        this.http.setGateway(url, key);
        if (url === this.gatewayUrl) return; // 只改 key：检测结果和用户的确认都还有效
        this.gatewayUrl = url;
        this.resetInit();
    }
    setModel(m: string): void { this.acp.setModel(m); this.http.setModel(m); }
    setTimeout(ms: number): void { this.acp.setTimeout(ms); this.http.setTimeout(ms); }
    setPermissionMode(m: Parameters<HermesAcpProvider['setPermissionMode']>[0]): void {
        this.acp.setPermissionMode(m); this.http.setPermissionMode(m);
    }
    setThoughtLevel(l: string): void { this.acp.setThoughtLevel(l); this.http.setThoughtLevel(l); }
    setMcpServersJson(j: string): void { this.acp.setMcpServersJson(j); this.http.setMcpServersJson(j); }
    setCustomAgentsJson(j: string): void { this.acp.setCustomAgentsJson(j); this.http.setCustomAgentsJson(j); }
    setCodebuddyPath(_p: string): void {}
    setNodePath(_p: string): void {}
    setAvailableModels(m: string[]): void { this.acp.setAvailableModels(m); this.http.setAvailableModels(m); }
    getAvailableModels(): string[] { return this.active().getAvailableModels(); }
    /** 模型显示名（ACP 握手 name 字段）：HTTP 模式或无 name 时回落 id */
    getAvailableModelLabels(): Array<{ id: string; label: string }> {
        if (this.mode === 'acp') return this.acp.getAvailableModelLabels();
        return this.http.getAvailableModels().map((id) => ({ id, label: id }));
    }
    getScriptPath(): string { return this.active().getScriptPath(); }
    setConversationLookup(l: Parameters<HermesAcpProvider['setConversationLookup']>[0]): void {
        this.acp.setConversationLookup(l); this.http.setConversationLookup(l);
    }
    generateId(): string { return this.active().generateId(); }
    onPermissionRequest(k: string, cb: Parameters<HermesAcpProvider['onPermissionRequest']>[1]): void {
        this.acp.onPermissionRequest(k, cb); this.http.onPermissionRequest(k, cb);
    }
    onUsage(k: string, cb: Parameters<HermesAcpProvider['onUsage']>[1]): void {
        this.acp.onUsage(k, cb); this.http.onUsage(k, cb);
    }
    onConfigUpdate(k: string, cb: Parameters<HermesAcpProvider['onConfigUpdate']>[1]): void {
        this.acp.onConfigUpdate(k, cb); this.http.onConfigUpdate(k, cb);
    }
    respondPermission(id: number, o: string): void { this.acp.respondPermission(id, o); this.http.respondPermission(id, o); }
    answerQuestion(id: number, a: Parameters<HermesAcpProvider['answerQuestion']>[1]): Promise<boolean> { return this.acp.answerQuestion(id, a); }
    rejectPendingPermissions(k?: string): void { this.acp.rejectPendingPermissions(k); this.http.rejectPendingPermissions(k); }
    /** 两边都停：回合进行中可能刚切换过模式 */
    cancel(k?: string): void { this.acp.cancel(k); this.http.cancel(k); }
    forkSession(k: string, n: string, v?: string): Promise<string> { return this.active().forkSession(k, n, v); }
    /** 主动刷新模型目录：ACP 用 session/new 的真实目录，HTTP 用 gateway 当前 provider 的 models。 */
    async refreshAvailableModels(vaultPath = ''): Promise<void> {
        await this.init();
        if (this.mode === 'acp') await this.acp.refreshAvailableModels(vaultPath);
        else await this.http.refreshModels();
    }

    async testConnection(): Promise<{ ok: boolean; error?: string }> {
        await this.init();
        return this.http.testConnection();
    }

    async *sendMessage(...args: Parameters<HermesAcpProvider['sendMessage']>): AsyncGenerator<StreamChunk> {
        // 插件刚加载时 init() 还在探测：此处等它落定，避免 gateway 还没启动就发首条消息
        await this.init();
        if (this.mode === 'acp') {
            const gen = this.probeGen;
            try {
                for await (const chunk of this.acp.sendMessage(...args)) {
                    this.setAcpFailure(null); // 已经启动成功，撤下提示
                    yield chunk;
                }
                return;
            } catch (e) {
                // 启动失败 → 请用户确认是否改用轻量版，再重抛（view 出错误卡），下次发送重试 ACP；轮中错误不问
                if (e instanceof AcpStartFailure) {
                    bbError('[WB] hermes ACP 启动失败，下次发送重试:', e);
                    await this.reportAcpFailure(gen);
                }
                throw e;
            }
        }
        yield* this.http.sendMessage(...args);
    }

    dispose(): void { this.acp.dispose(); this.http.dispose(); }
}
