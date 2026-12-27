import { AcpClient } from '../src/providers/acp/client';
import { GenericAcpProvider } from '../src/providers/generic';
import { consume, flush, makeFakeClient } from './helpers/fakeAcpClient';
import { t } from '../src/i18n';

jest.mock('../src/providers/acp/client', () => ({ ...jest.requireActual('../src/providers/acp/client'), AcpClient: jest.fn() }));

const MODES = { modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } };
function setup(session: Record<string, unknown> = MODES) {
    const kit = makeFakeClient(AcpClient as jest.MockedClass<typeof AcpClient>);
    const restart = jest.fn();
    Object.assign(kit.fake, { restart });
    const api = new GenericAcpProvider();
    api.setAgentCommand('my-agent acp');
    const profile = (AcpClient as jest.Mock).mock.calls.at(-1)![1];
    const base = kit.fake.request.getMockImplementation()!;
    kit.fake.request.mockImplementation(async (m, p) => (m === 'session/new' ? { ...(await base(m, p) as object), ...session } : base(m, p)));
    return { ...kit, api, profile, restart, methods: () => kit.fake.request.mock.calls.map(([m]) => m) };
}

describe('GenericAcpProvider', () => {
    it('命令交给 client；只改参数也会重启', () => {
        const s = setup();
        expect(s.fake.setCliPath).toHaveBeenLastCalledWith('my-agent');
        expect(s.profile.acpArgs).toEqual(['acp']);
        s.restart.mockClear();
        s.api.setAgentCommand('my-agent acp');
        expect(s.restart).not.toHaveBeenCalled();
        s.api.setAgentCommand('my-agent --acp');
        expect(s.restart).toHaveBeenCalledTimes(1);
        expect(s.profile.acpArgs).toEqual(['--acp']);
    });
    it('读模型列表不影响已有会话；支持关闭时关掉临时会话', async () => {
        const s = setup();
        s.profile.standard.onInitialize({ agentCapabilities: { sessionCapabilities: { close: {} } } });
        await consume(s.api.sendMessage('c1', 'hi', '/v'));
        await s.api.refreshAvailableModels('/v');
        expect(s.fake.request).toHaveBeenCalledWith('session/close', { sessionId: 'acp-2' });
        await consume(s.api.sendMessage('c1', 'again', '/v'));
        expect(s.methods().filter((m) => m === 'session/new' || m === 'session/load')).toEqual(['session/new', 'session/new']);
    });
    it('智能体不提供模型列表时只有 auto，不算失败', async () => {
        const s = setup();
        await s.api.refreshAvailableModels('/v');
        expect(s.api.getAvailableModels()).toEqual(['auto']);
        expect(s.api.connection.status).toBe('ok');
    });
    it('旧对话里的模型不存在时，工具栏改回 auto', async () => {
        const s = setup();
        const onConfig = jest.fn();
        s.api.onConfigUpdate('c1', onConfig);
        await consume(s.api.sendMessage('c1', 'hi', '/v', [], undefined, undefined, undefined, { model: 'glm-5.1' }));
        expect(onConfig).toHaveBeenCalledWith({ model: 'auto' });
    });
    it('别的会话的内容不会混进正在回复的对话；未知会话的授权请求回 cancelled', async () => {
        const s = setup();
        let release!: () => void;
        const base = s.fake.request.getMockImplementation()!;
        s.fake.request.mockImplementation(async (m, p) => {
            if (m === 'session/prompt') { await new Promise<void>((r) => { release = r; }); return { stopReason: 'end_turn' }; }
            return base(m, p);
        });
        const chunks = consume(s.api.sendMessage('c1', 'hi', '/v'));
        await flush();
        const say = (sessionId: string, text: string) => s.events().onSessionUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
        say('child-session', 'leak'); say('acp-1', 'mine');
        s.events().onPermissionRequest(3, { sessionId: 'child-session', options: [] });
        expect(s.fake.respond).toHaveBeenCalledWith(3, { outcome: { outcome: 'cancelled' } });
        release();
        expect((await chunks).filter((c) => c.type === 'text').map((c) => c.content)).toEqual(['mine']);
    });
    it('还没填启动命令时直接说明', async () => {
        const { AcpStartError } = jest.requireActual('../src/providers/acp/client');
        const s = setup();
        s.api.setAgentCommand('');
        s.fake.getScriptPath.mockReturnValue('');
        s.fake.ensureStarted.mockRejectedValue(new AcpStartError('cli-not-found', 'x'));
        await expect(consume(s.api.sendMessage('c1', 'hi', '/v'))).rejects.toThrow(t('provider.agentNotSet'));
    });
    it('启动失败的提示写的是这个智能体，不提 CodeBuddy', async () => {
        const { AcpStartError } = jest.requireActual('../src/providers/acp/client');
        for (const tier of ['cli-not-found', 'auth-required', 'acp-unsupported', 'handshake-failed']) {
            const s = setup();
            s.fake.ensureStarted.mockRejectedValue(new AcpStartError(tier, 'why'));
            const error: Error = await consume(s.api.sendMessage('c1', 'hi', '/v')).then(() => { throw new Error('no error'); }, (e) => e);
            expect(error.message).toContain('my-agent');
            expect(error.message).not.toMatch(/codebuddy|workbuddy/i);
            await expect(s.api.refreshAvailableModels('/v')).rejects.toThrow('my-agent');
        }
    });
});
