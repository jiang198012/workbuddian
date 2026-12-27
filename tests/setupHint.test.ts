import { codebuddySetupIssue, SetupHint, type SetupHintOptions } from '../src/shared/setupHint';
import type { ConnectionState } from '../src/providers/acp/provider';

describe('codebuddySetupIssue', () => {
    it.each([
        ['cli-not-found', 'missing', 'missing'],
        ['auth-required', 'official', 'codebuddy'],
        ['workbuddy-blocked', 'workbuddy', 'workbuddy'],
        ['credential-unavailable', 'workbuddy', 'workbuddy'],
        ['auth-required', 'workbuddy', 'workbuddy'],
        ['handshake-failed', 'workbuddy', 'workbuddy'],
        [undefined, 'workbuddy', 'workbuddy'], // 账号代理没就绪等错误没有分类
    ] as const)('%s + %s CLI → %s', (tier, cli, issue) => {
        expect(codebuddySetupIssue(tier, cli)).toBe(issue);
    });

    it.each([
        ['cli-not-found', 'official'], // CLI 在，缺的是 Node
        ['cli-not-found', 'workbuddy'],
        ['acp-unsupported', 'workbuddy'], // 版本太旧，不是登录问题
        ['handshake-failed', 'official'],
        [undefined, 'official'],
        ['handshake-failed', 'missing'], // 自定义路径，说不清原因
        ['auth-required', 'missing'],
        [undefined, 'missing'],
    ] as const)('cannot tell from %s + %s CLI, so no hint', (tier, cli) => {
        expect(codebuddySetupIssue(tier, cli)).toBeNull();
    });
});

describe('SetupHint', () => {
    function setup(over: Partial<SetupHintOptions> = {}, data: Record<string, string> = {}) {
        const env = { connection: { status: 'unknown' } as ConnectionState };
        const storage = {
            getItem: (k: string) => data[k] ?? null,
            setItem: (k: string, v: string) => { data[k] = v; },
        };
        const options: SetupHintOptions = {
            version: '2.8.0', backend: 'codebuddy', storage,
            connection: () => env.connection, cli: () => 'official', recheck: async () => {}, ...over,
        };
        const hint = new SetupHint(options);
        const set = (connection: ConnectionState) => { env.connection = connection; hint.update(); };
        return { hint, set, data, options };
    }
    const signedOut: ConnectionState = { status: 'failed', tier: 'auth-required' };

    it('stays hidden until the connection is known to have failed', () => {
        const { hint, set } = setup();
        expect(hint.issue).toBeNull();
        set(signedOut);
        expect(hint.issue).toBe('codebuddy');
    });

    it('stays hidden when the cause is unclear', () => {
        const { hint, set } = setup();
        set({ status: 'failed', tier: 'handshake-failed' });
        expect(hint.issue).toBeNull();
    });

    it('any Hermes failure leads to the Hermes guide', () => {
        const { hint, set } = setup({ backend: 'hermes', cli: () => { throw new Error('not used'); } });
        set({ status: 'failed' });
        expect(hint.issue).toBe('hermes');
    });

    it('disappears once connected and does not come back in this version', () => {
        const { hint, set, options } = setup();
        set(signedOut);
        set({ status: 'ok' });
        expect(hint.issue).toBeNull();
        set(signedOut);
        expect(hint.issue).toBeNull();
        expect(new SetupHint({ ...options, connection: () => signedOut }).issue).toBeNull();
    });

    it('closing it lasts for this version only', () => {
        const { hint, set, options } = setup();
        set(signedOut);
        hint.dismiss();
        expect(hint.issue).toBeNull();
        expect(new SetupHint({ ...options, connection: () => signedOut }).issue).toBeNull();
        expect(new SetupHint({ ...options, version: '2.8.1', connection: () => signedOut }).issue).toBe('codebuddy');
    });

    it('keeps a separate record for each backend', () => {
        const { hint, set, options } = setup();
        set({ status: 'ok' });
        expect(hint.issue).toBeNull();
        expect(new SetupHint({ ...options, backend: 'hermes', connection: () => ({ status: 'failed' }) }).issue).toBe('hermes');
    });

    it('still works for this run when storage is unavailable', () => {
        const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
        for (const storage of [broken, undefined]) {
            const { hint, set } = setup({ storage });
            set(signedOut);
            expect(hint.issue).toBe('codebuddy');
            hint.dismiss();
            expect(hint.issue).toBeNull();
        }
    });

    it('tells every panel about changes until it unsubscribes', () => {
        const { hint, set } = setup();
        const panel = jest.fn();
        const off = hint.onChange(panel);
        set(signedOut);
        hint.dismiss();
        expect(panel).toHaveBeenCalledTimes(2);
        off();
        set({ status: 'ok' });
        expect(panel).toHaveBeenCalledTimes(2);
    });

    describe('recheck', () => {
        /** 重新检测期间连接状态会先变成 unknown，再变成结果 */
        function rechecking(result: ConnectionState, cli: SetupHintOptions['cli'] = () => 'official', onStart = () => {}) {
            let finish!: () => void;
            const ctx: ReturnType<typeof setup> = setup({
                cli,
                recheck: async () => {
                    onStart();
                    ctx.set({ status: 'unknown' });
                    await new Promise<void>((resolve) => { finish = resolve; });
                    ctx.set(result);
                    if (result.status !== 'ok') throw new Error('failed');
                },
            });
            ctx.set(signedOut);
            return { ...ctx, done: () => finish() };
        }

        it('keeps the steps in place while checking, then reports success', async () => {
            const { hint, done } = rechecking({ status: 'ok' });
            const run = hint.recheck();
            expect(hint.checking).toBe(true);
            expect(hint.issue).toBe('codebuddy');
            done();
            await expect(run).resolves.toBe('ok');
            expect(hint.checking).toBe(false);
            expect(hint.issue).toBeNull();
        });

        it('marks the steps when the same problem remains', async () => {
            const { hint, set, done } = rechecking(signedOut);
            const run = hint.recheck();
            done();
            await expect(run).resolves.toBe('failed');
            expect(hint.issue).toBe('codebuddy');
            expect(hint.stillFailing).toBe(true);
            set({ status: 'failed', tier: 'handshake-failed' });
            expect(hint.stillFailing).toBe(false);
        });

        it('shows the new steps without the note when the problem changed', async () => {
            let cli: 'missing' | 'official' = 'missing';
            // 重新检测时才会重新查找 CLI 路径
            const { hint, set, done } = rechecking(signedOut, () => cli, () => { cli = 'official'; });
            set({ status: 'failed', tier: 'cli-not-found' });
            expect(hint.issue).toBe('missing');
            const run = hint.recheck();
            expect(hint.issue).toBe('missing');
            done();
            await expect(run).resolves.toBe('failed');
            expect(hint.issue).toBe('codebuddy');
            expect(hint.stillFailing).toBe(false);
        });

        it('says so when it still fails for an unclear reason', async () => {
            const { hint, done } = rechecking({ status: 'failed', tier: 'handshake-failed' });
            const run = hint.recheck();
            done();
            await expect(run).resolves.toBe('unclear');
            expect(hint.issue).toBeNull();
        });

        it('ignores a second click while checking', async () => {
            const { hint, done } = rechecking({ status: 'ok' });
            const run = hint.recheck();
            await expect(hint.recheck()).resolves.toBeNull();
            done();
            await run;
        });

        it('stays closed when it is closed while checking', async () => {
            const { hint, done } = rechecking(signedOut);
            const run = hint.recheck();
            hint.dismiss();
            expect(hint.issue).toBeNull();
            done();
            await run;
            expect(hint.issue).toBeNull();
        });
    });
});
