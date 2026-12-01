import { HermesProvider } from '../src/providers/hermes';
import { HermesAcpProvider } from '../src/providers/hermes/acpProvider';

// mock 两个内部 provider 与 CLI 探测
jest.mock('../src/providers/hermes/acpProvider', () => ({
    HermesAcpProvider: jest.fn().mockImplementation(() => ({ kind: 'acp', ...contractStub() })),
}));
jest.mock('../src/providers/hermes/httpProvider', () => ({
    HermesHttpProvider: jest.fn().mockImplementation(() => ({ kind: 'http', ...contractStub() })),
}));
jest.mock('child_process', () => ({ execFile: jest.fn(), spawn: jest.fn(() => ({ on: jest.fn(), unref: jest.fn() })) }));
jest.mock('../src/utils/cliPath', () => ({
    ...jest.requireActual('../src/utils/cliPath'),
    resolveHermesPath: jest.fn(() => '/fake/hermes'),
    needsWindowsShell: jest.fn(() => false),
}));
jest.mock('../src/shared/hermesDiscover', () => ({
    ...jest.requireActual('../src/shared/hermesDiscover'),
    hermesGatewayRunning: jest.fn(() => false),
    localGatewayUrl: jest.fn(),
}));
import { execFile, spawn } from 'child_process';
import { needsWindowsShell, resolveHermesPath } from '../src/utils/cliPath';
import { hermesGatewayRunning, localGatewayUrl } from '../src/shared/hermesDiscover';
import { HermesHttpProvider } from '../src/providers/hermes/httpProvider';
import { AcpStartFailure } from '../src/providers/acp/provider';
const execFileMock = execFile as unknown as jest.Mock;
const spawnMock = spawn as unknown as jest.Mock;
const resolveHermesMock = resolveHermesPath as unknown as jest.Mock;
const windowsShellMock = needsWindowsShell as unknown as jest.Mock;
const gatewayRunningMock = hermesGatewayRunning as unknown as jest.Mock;
const localGatewayMock = localGatewayUrl as unknown as jest.Mock;
const lastInstance = (ctor: unknown) => {
    const results = (ctor as jest.Mock).mock.results;
    return results[results.length - 1].value;
};

function contractStub() {
    return {
        setGateway: jest.fn(), setModel: jest.fn(), setTimeout: jest.fn(), setCliPath: jest.fn(),
        setPermissionMode: jest.fn(), setThoughtLevel: jest.fn(), setMcpServersJson: jest.fn(),
        setCustomAgentsJson: jest.fn(), setConversationLookup: jest.fn(), setAvailableModels: jest.fn(),
        onPermissionRequest: jest.fn(), onUsage: jest.fn(), onConfigUpdate: jest.fn(),
        respondPermission: jest.fn(), rejectPendingPermissions: jest.fn(),
        cancel: jest.fn(), dispose: jest.fn(), getAvailableModels: jest.fn(() => []),
        refreshAvailableModels: jest.fn(async () => {}), refreshModels: jest.fn(async () => {}),
        getScriptPath: jest.fn(() => ''), generateId: jest.fn(() => 'id'),
        forkSession: jest.fn(async () => 'forked'), testConnection: jest.fn(async () => ({ ok: true })),
    };
}

describe('HermesProvider 路由器', () => {
    const realFetch = (globalThis as unknown as { fetch?: unknown }).fetch;
    beforeEach(() => {
        execFileMock.mockReset();
        spawnMock.mockClear();
        resolveHermesMock.mockReturnValue('/fake/hermes');
        windowsShellMock.mockReturnValue(false);
        gatewayRunningMock.mockReset().mockReturnValue(false);
        localGatewayMock.mockReset().mockReturnValue('http://127.0.0.1:8642');
        // 默认 gateway 已在监听：把探测从测试里摘掉，只测路由决策
        (globalThis as unknown as { fetch: unknown }).fetch = jest.fn(async () => ({}));
    });
    afterEach(() => {
        (globalThis as unknown as { fetch?: unknown }).fetch = realFetch;
    });
    it('远程 gateway 地址 → http 模式，不探测 CLI', async () => {
        const p = new HermesProvider();
        p.setGateway('http://10.100.0.1:8642', 'key');
        await p.init();
        expect(p.mode).toBe('http');
        expect(execFileMock).not.toHaveBeenCalled();
    });
    it('本机 CLI --check 通过 → acp 模式', async () => {
        execFileMock.mockImplementation((_c: string, _a: string[], _o: object, cb: Function) => cb(null, 'ok', ''));
        const p = new HermesProvider();
        p.setGateway('', '');
        await p.init();
        expect(p.mode).toBe('acp');
    });
    describe('轻量版要用户确认才启用（WB-42）', () => {
        const drain = async (gen: AsyncGenerator<unknown>) => { for await (const _ of gen) { /* consume */ } };
        const send = (p: HermesProvider) => drain(p.sendMessage('conv-1', 'hi', '/vault') as AsyncGenerator<unknown>);
        /** 本机 CLI 自检失败的路由器 */
        async function failedCheck(httpUsable = true) {
            execFileMock.mockImplementation((_c: string, _a: string[], _o: object, cb: Function) => cb(new Error('exit 1'), '', 'fail'));
            const p = new HermesProvider();
            const acp = lastInstance(HermesAcpProvider);
            const http = lastInstance(HermesHttpProvider);
            acp.sendMessage = jest.fn(async function* () { throw new AcpStartFailure('hermes CLI not found'); });
            http.sendMessage = jest.fn(async function* () { yield { type: 'done' }; });
            http.testConnection = jest.fn(async () => (httpUsable ? { ok: true } : { ok: false, error: 'Failed to fetch' }));
            p.setGateway('', '');
            await p.init();
            return { p, acp, http };
        }

        it('自检失败只提示，确认前发送不会到 gateway', async () => {
            const { p, http } = await failedCheck();
            expect(p.mode).toBe('acp');
            expect(p.acpUnavailable).toBe(true);
            expect(p.liteOffered).toBe(true);
            expect(p.liteConfirmed).toBe(false);
            await expect(send(p)).rejects.toThrow('hermes CLI not found');
            await expect(send(p)).rejects.toThrow('hermes CLI not found');
            expect(http.sendMessage).not.toHaveBeenCalled();
        });

        it('轻量版连不上时不提示切换，但仍报告 CLI 不可用', async () => {
            const { p } = await failedCheck(false);
            expect(p.acpUnavailable).toBe(true);
            expect(p.liteOffered).toBe(false);
        });

        it('检测过程出错也不会自动切换', async () => {
            execFileMock.mockImplementation(() => { throw new Error('spawn EINVAL'); });
            const p = new HermesProvider();
            p.setGateway('', '');
            await p.init();
            expect(p.mode).toBe('acp');
            expect(p.acpUnavailable).toBe(true);
            expect(p.modeSettled).toBe(true);
        });

        it('确认后改用轻量版，并通知界面', async () => {
            const { p, acp, http } = await failedCheck();
            const seen: string[] = [];
            p.onModeChange((m) => seen.push(m));
            p.acceptLite();
            expect(seen).toEqual(['http']);
            expect(p.liteConfirmed).toBe(true);
            expect(p.liteOffered).toBe(false);
            await send(p);
            expect(http.sendMessage).toHaveBeenCalledTimes(1);
            expect(acp.sendMessage).not.toHaveBeenCalled();
        });

        it('改 CLI 路径或 gateway 地址后，之前的确认立即失效', async () => {
            const { p } = await failedCheck();
            p.acceptLite();
            p.setHermesCliPath('/other/hermes');
            expect(p.mode).toBe('acp');
            await p.init();
            expect(p.liteOffered).toBe(true); // 仍不可用：重新请用户确认
            p.acceptLite();
            p.setGateway('http://127.0.0.1:9000', '');
            expect(p.mode).toBe('acp');
        });

        it('只改 API key 不影响已有的确认', async () => {
            const { p } = await failedCheck();
            p.acceptLite();
            p.setGateway('', 'new-key');
            expect(p.mode).toBe('http');
            expect(lastInstance(HermesHttpProvider).setGateway).toHaveBeenLastCalledWith('', 'new-key');
        });

        it('从远程地址改回本机后，不等检测完成也不再走 HTTP', async () => {
            const p = new HermesProvider();
            p.setGateway('http://10.100.0.1:8642', 'key');
            await p.init();
            expect(p.mode).toBe('http');
            expect(p.liteOffered).toBe(false); // 远程地址是用户自己填的，不再询问
            p.setGateway('', '');
            expect(p.mode).toBe('acp');
        });

        it('留空时即使本机 Hermes 监听局域网地址，也要先确认（WB-43）', async () => {
            localGatewayMock.mockReturnValue('http://192.168.1.5:9000');
            const { p, http } = await failedCheck();
            // 探测 gateway 用的是自动发现的地址，不是写死的 8642
            expect((globalThis as unknown as { fetch: jest.Mock }).fetch)
                .toHaveBeenCalledWith('http://192.168.1.5:9000/v1/models', expect.anything());
            expect(p.mode).toBe('acp');
            expect(p.liteOffered).toBe(true);
            await expect(send(p)).rejects.toThrow('hermes CLI not found');
            expect(http.sendMessage).not.toHaveBeenCalled();
        });

        it.each(['http://0.0.0.0:8642', 'http://[::]:8642', 'http://[::1]:8642'])('%s 只可能是本机，不算远程（WB-43）', (url) => {
            const p = new HermesProvider();
            p.setGateway(url, '');
            expect(p.mode).toBe('acp');
        });

        it('ACP 回合进行中改用轻量版，停止仍能停掉这一轮', async () => {
            const { p, acp, http } = await failedCheck();
            p.acceptLite();
            p.cancel('conv-1');
            expect(acp.cancel).toHaveBeenCalledWith('conv-1');
            expect(http.cancel).toHaveBeenCalledWith('conv-1');
        });
    });
    it('init 探测未落定时不算轻量模式，落定为 ACP 后也不算（#15 顶条误报）', async () => {
        let finishCheck: Function = () => {};
        execFileMock.mockImplementation((_c: string, _a: string[], _o: object, cb: Function) => { finishCheck = () => cb(null, 'ok', ''); });
        const p = new HermesProvider();
        p.setGateway('', '');
        expect(p.mode).toBe('acp'); // 本机地址在确认前不会是 http
        expect(p.liteConfirmed).toBe(false); // 尚未探测
        const pending = p.init();
        await new Promise((r) => setImmediate(r));
        expect(p.liteConfirmed).toBe(false); // 探测进行中
        expect(p.modeSettled).toBe(false); // 设置页据此显示「正在检测」而非「HTTP 轻量 · 未检测到 CLI」
        finishCheck();
        await pending;
        expect(p.mode).toBe('acp');
        expect(p.liteConfirmed).toBe(false);
        expect(p.modeSettled).toBe(true);
    });
    it('远程地址落定后确认轻量模式，并通知视图刷新（mode 值未变也通知）', async () => {
        const p = new HermesProvider();
        p.setGateway('http://10.100.0.1:8642', 'key');
        const seen: boolean[] = [];
        p.onModeChange(() => seen.push(p.liteConfirmed));
        await p.init();
        expect(p.mode).toBe('http');
        expect(p.liteConfirmed).toBe(true);
        expect(seen[seen.length - 1]).toBe(true);
    });
    it('空 gateway = 本机自动发现，会探测 CLI', async () => {
        execFileMock.mockImplementation((_c: string, _a: string[], _o: object, cb: Function) => cb(null, 'ok', ''));
        const p = new HermesProvider();
        await p.init();
        expect(execFileMock).toHaveBeenCalled();
        expect(p.mode).toBe('acp');
    });
    it('refreshAvailableModels 在 ACP 模式刷新真实目录', async () => {
        execFileMock.mockImplementation((_c: string, _a: string[], _o: object, cb: Function) => cb(null, 'ok', ''));
        const p = new HermesProvider();
        p.setGateway('http://127.0.0.1:8642', 'key');
        await p.init();
        await p.refreshAvailableModels('/vault');
        const instances = (HermesAcpProvider as unknown as jest.Mock).mock.results;
        const acp = instances[instances.length - 1].value;
        expect(acp.refreshAvailableModels).toHaveBeenCalledWith('/vault');
    });

    describe('登录引导用的连接状态', () => {
        const check = (error: Error | null) => execFileMock.mockImplementation(
            (_c: string, _a: string[], _o: object, cb: Function) => cb(error, '', ''));

        it('远程 gateway 不检测本机 Hermes，状态未知', async () => {
            const p = new HermesProvider();
            p.setGateway('http://10.100.0.1:8642', 'key');
            await p.init();
            expect(p.connection).toEqual({ status: 'unknown' });
        });

        it('自检没结束时未知，失败后才算失败', async () => {
            let finish!: (e: Error | null) => void;
            execFileMock.mockImplementation((_c: string, _a: string[], _o: object, cb: Function) => { finish = (e) => cb(e, '', ''); });
            const p = new HermesProvider();
            p.setGateway('', '');
            const init = p.init();
            while (!finish) await new Promise((r) => setTimeout(r, 0));
            expect(p.connection).toEqual({ status: 'unknown' });
            finish(new Error('exit 1'));
            await init;
            expect(p.connection).toEqual({ status: 'failed' });
        });

        it('自检通过后，看 ACP 有没有真正连上', async () => {
            check(null);
            const p = new HermesProvider();
            const acp = lastInstance(HermesAcpProvider);
            acp.connection = { status: 'unknown' };
            p.setGateway('', '');
            await p.init();
            expect(p.connection).toEqual({ status: 'unknown' });
            acp.connection = { status: 'ok' };
            expect(p.connection).toEqual({ status: 'ok' });
        });

        it('自检和 ACP 的变化都会通知，取消后不再通知', async () => {
            check(null);
            const p = new HermesProvider();
            const acp = lastInstance(HermesAcpProvider);
            let acpChanged!: () => void;
            const acpOff = jest.fn();
            acp.onConnectionChange = jest.fn((cb: () => void) => { acpChanged = cb; return acpOff; });
            const cb = jest.fn();
            const off = p.onConnectionChange(cb);
            p.setGateway('', '');
            await p.init();
            expect(cb).toHaveBeenCalled();
            cb.mockClear();
            acpChanged();
            expect(cb).toHaveBeenCalledTimes(1);
            off();
            expect(acpOff).toHaveBeenCalled();
            p.acceptLite();
            expect(cb).toHaveBeenCalledTimes(1);
        });

        it('重新检测会再跑一次自检，再连接 ACP', async () => {
            check(new Error('exit 1'));
            const p = new HermesProvider();
            const acp = lastInstance(HermesAcpProvider);
            acp.connection = { status: 'ok' };
            p.setGateway('', '');
            await p.init();
            expect(p.connection).toEqual({ status: 'failed' });
            check(null);
            await p.recheckConnection('/vault');
            expect(execFileMock).toHaveBeenCalledTimes(2);
            expect(acp.refreshAvailableModels).toHaveBeenCalledWith('/vault');
            expect(p.connection).toEqual({ status: 'ok' });
        });
    });

    it('Windows .cmd 自检使用 shell、给路径加引号并放宽超时', async () => {
        resolveHermesMock.mockReturnValue('C:\\Users\\A B\\hermes.cmd');
        windowsShellMock.mockReturnValue(true);
        execFileMock.mockImplementation((_c: string, _a: string[], _o: object, cb: Function) => cb(null, 'Hermes ACP check OK', ''));
        const p = new HermesProvider();
        p.setGateway('http://127.0.0.1:8642', 'key');
        await p.init();
        expect(execFileMock).toHaveBeenCalledWith('"C:\\Users\\A B\\hermes.cmd"', ['acp', '--check'],
            expect.objectContaining({ shell: true, timeout: 40_000 }), expect.any(Function));
        expect(p.mode).toBe('acp');
    });

    it('本机 gateway 未监听 → 先拉起 hermes gateway run 再探测', async () => {
        let probes = 0;
        (globalThis as unknown as { fetch: jest.Mock }).fetch = jest.fn(async () => {
            probes += 1;
            if (probes === 1) throw new Error('ECONNREFUSED');
            return {};
        });
        execFileMock.mockImplementation((_c: string, _a: string[], _o: object, cb: Function) => cb(null, 'ok', ''));
        const p = new HermesProvider();
        p.setGateway('http://127.0.0.1:8642', 'key');
        await p.init();
        expect(spawnMock).toHaveBeenCalledWith(expect.stringContaining('hermes'), ['gateway', 'run'],
            expect.objectContaining({ detached: true }));
        expect(p.mode).toBe('acp');
    });

    it('经 cmd.exe 拉起 gateway 时给路径加引号', async () => {
        resolveHermesMock.mockReturnValue('/A B/hermes.cmd');
        windowsShellMock.mockReturnValue(true);
        gatewayRunningMock.mockReturnValueOnce(false).mockReturnValue(true);
        (globalThis as unknown as { fetch: jest.Mock }).fetch = jest.fn(async () => { throw new TypeError('Failed to fetch'); });
        execFileMock.mockImplementation((_c: string, _a: string[], _o: object, cb: Function) => cb(null, 'ok', ''));
        const p = new HermesProvider();
        p.setGateway('', '');
        await p.init();
        // 只取这几项比较：选项里有整个环境变量，断言失败时会连同密钥一起打印出来
        const [command, args, options] = spawnMock.mock.calls[0];
        expect([command, args, options.shell]).toEqual(['"/A B/hermes.cmd"', ['gateway', 'run'], true]);
    });

    it('#15：gateway 进程在运行但 api_server 未开 → 不探测端口、不重复拉起', async () => {
        gatewayRunningMock.mockReturnValue(true);
        const fetchMock = jest.fn(async () => { throw new TypeError('Failed to fetch'); });
        (globalThis as unknown as { fetch: jest.Mock }).fetch = fetchMock;
        execFileMock.mockImplementation((_c: string, _a: string[], _o: object, cb: Function) => cb(null, 'ok', ''));
        const p = new HermesProvider();
        p.setGateway('', '');
        await p.init();
        expect(spawnMock).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(p.mode).toBe('acp');
    });

    it('#15：拉起 gateway 后以进程存活判定就绪，不必等 api_server 端口（不白等 20s）', async () => {
        gatewayRunningMock.mockReturnValueOnce(false).mockReturnValue(true);
        (globalThis as unknown as { fetch: jest.Mock }).fetch = jest.fn(async () => { throw new TypeError('Failed to fetch'); });
        execFileMock.mockImplementation((_c: string, _a: string[], _o: object, cb: Function) => cb(null, 'ok', ''));
        const p = new HermesProvider();
        p.setGateway('', '');
        const started = Date.now();
        await p.init();
        expect(spawnMock).toHaveBeenCalledTimes(1);
        expect(Date.now() - started).toBeLessThan(3_000);
        expect(p.mode).toBe('acp');
    });

    describe('#15：ACP 启动失败后的降级', () => {
        async function acpRouter(httpUsable: boolean) {
            execFileMock.mockImplementation((_c: string, _a: string[], _o: object, cb: Function) => cb(null, 'ok', ''));
            const p = new HermesProvider();
            p.setGateway('', '');
            await p.init();
            const acp = lastInstance(HermesAcpProvider);
            const http = lastInstance(HermesHttpProvider);
            let attempts = 0;
            acp.sendMessage = jest.fn(async function* () {
                attempts += 1;
                if (attempts === 1) throw new AcpStartFailure('gateway restarting');
                yield { type: 'done' };
            });
            http.sendMessage = jest.fn(async function* () { yield { type: 'done' }; });
            http.testConnection = jest.fn(async () => (httpUsable ? { ok: true } : { ok: false, error: 'Failed to fetch' }));
            return { p, acp, http };
        }
        const drain = async (gen: AsyncGenerator<unknown>) => { for await (const _ of gen) { /* consume */ } };
        const send = (p: HermesProvider) => drain(p.sendMessage('conv-1', 'hi', '/vault') as AsyncGenerator<unknown>);

        it('HTTP 轻量版不可用 → 不降级，重试时重新启动 ACP', async () => {
            const { p, acp, http } = await acpRouter(false);
            await expect(send(p)).rejects.toThrow('gateway restarting');
            expect(p.mode).toBe('acp');
            expect(p.liteOffered).toBe(false);
            await send(p);
            expect(acp.sendMessage).toHaveBeenCalledTimes(2);
            expect(http.sendMessage).not.toHaveBeenCalled();
        });

        it('HTTP 轻量版可用 → 只提示；重试仍走 ACP，成功后撤下提示（WB-42）', async () => {
            const { p, acp, http } = await acpRouter(true);
            const seen: boolean[] = [];
            p.onModeChange(() => seen.push(p.liteOffered));
            await expect(send(p)).rejects.toThrow('gateway restarting');
            expect(p.mode).toBe('acp');
            expect(p.liteOffered).toBe(true);
            await send(p);
            expect(acp.sendMessage).toHaveBeenCalledTimes(2);
            expect(http.sendMessage).not.toHaveBeenCalled();
            expect(p.acpUnavailable).toBe(false);
            expect(seen).toEqual([true, false]);
        });

        it('检查轻量版期间改了设置 → 旧的失败结果作废', async () => {
            const { p, http } = await acpRouter(true);
            http.testConnection = jest.fn(async () => { p.setHermesCliPath('/other/hermes'); return { ok: true }; });
            await expect(send(p)).rejects.toThrow('gateway restarting');
            expect(p.acpUnavailable).toBe(false);
        });
    });

    it('ignores a stale probe that finishes after the configuration changed (WB-25)', async () => {
        const cbs: Function[] = [];
        execFileMock.mockImplementation((_c: string, _a: string[], _o: object, cb: Function) => { cbs.push(cb); });
        const p = new HermesProvider();
        p.setGateway('', '');
        const stale = p.init();
        await new Promise((r) => setTimeout(r, 0));
        p.setHermesCliPath('/other/hermes');
        const fresh = p.init();
        await new Promise((r) => setTimeout(r, 0));
        expect(cbs).toHaveLength(2);
        cbs[1](null, 'ok', '');
        await fresh;
        cbs[0](new Error('exit 1'), '', '');
        await stale;
        expect(p.acpUnavailable).toBe(false); // 旧探测的结果不能生效
    });
});
