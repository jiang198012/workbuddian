import { CodebuddyProvider } from '../src/providers/codebuddy';
import { AcpClient } from '../src/providers/acp/client';
import { requestTitle } from '../src/shared/autoTitle';
import { makeFakeClient, deferred, flush, PERMISSION_PARAMS } from './helpers/fakeAcpClient';

jest.mock('../src/providers/acp/client', () => {
    const actual = jest.requireActual('../src/providers/acp/client');
    return { ...actual, AcpClient: jest.fn() };
});
const MockAcpClient = AcpClient as jest.MockedClass<typeof AcpClient>;

beforeEach(() => { MockAcpClient.mockReset(); });

// 断言失败时也要结束挂起的轮次，否则 provider 的轮次超时计时器会让 jest 一直不退出
let endTurn: (() => Promise<unknown>) | null = null;
afterEach(async () => {
    await endTurn?.();
    endTurn = null;
});

/** 用真实 provider 发一次标题请求，只替换最底层的 CLI 连接；prompt 由测试决定何时结束 */
async function startTitle(globalMode: 'default' | 'bypassPermissions') {
    const kit = makeFakeClient(MockAcpClient);
    const gate = deferred<{ stopReason: string }>();
    kit.fake.request.mockImplementation(async (method: string) => {
        if (method === 'session/prompt') return gate.promise;
        if (method === 'session/new') return { sessionId: 'acp-1' };
        if (method === 'session/load') throw new Error('not found');
        return {};
    });
    const api = new CodebuddyProvider();
    api.setPermissionMode(globalMode);
    const title = requestTitle(api, 'title-1', '起个标题', '/v');
    endTurn = () => {
        gate.resolve({ stopReason: 'cancelled' });
        return title.catch(() => '');
    };
    await flush();
    const text = (t: string) => kit.events().onSessionUpdate('acp-1',
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });
    const modes = () => kit.fake.request.mock.calls
        .filter(([method]) => method === 'session/set_mode').map(([, params]) => params.modeId);
    return { kit, gate, title, text, modes };
}

describe('requestTitle', () => {
    it('returns the cleaned title of a normal reply', async () => {
        const t = await startTitle('default');
        t.text('「颜色与水果');
        t.text('偏好」');
        t.gate.resolve({ stopReason: 'end_turn' });
        await expect(t.title).resolves.toBe('颜色与水果偏好');
        expect(t.kit.fake.notify).not.toHaveBeenCalled();
    });

    it('uses the user message to tell a leaked label from a real title', async () => {
        const api = {
            sendMessage: async function* () { yield { type: 'text', content: '双问题交互测试会话标题' }; },
            cancel: jest.fn(),
        };
        await expect(requestTitle(api, 'k', 'prompt', '/v', '请问我两个问题')).resolves.toBe('双问题交互测试');
        await expect(requestTitle(api, 'k', 'prompt', '/v', '测试会话标题怎么写')).resolves.toBe('双问题交互测试会话标题');
    });

    it('asks before every action even when full access is the global setting', async () => {
        const t = await startTitle('bypassPermissions');
        expect(t.modes()).toEqual(['default']);
        t.kit.events().onPermissionRequest(0, PERMISSION_PARAMS);
        expect(t.kit.fake.respond.mock.calls).toEqual([[0, { outcome: { outcome: 'selected', optionId: 'reject' } }]]);
        t.gate.resolve({ stopReason: 'end_turn' });
        await t.title;
    });

    it('stops and gives up the title as soon as a tool is used', async () => {
        // 2026-11-30 demo-vault 实录：先输出半句，再执行用户消息里的工具，最后才给标题
        const t = await startTitle('default');
        t.text('生成会话标题（≤20字，无标点结尾）：');
        t.kit.events().onSessionUpdate('acp-1', {
            sessionUpdate: 'tool_call', toolCallId: 'ask-1', rawInput: {}, _meta: { 'codebuddy.ai/toolName': 'AskUserQuestion' },
        });
        t.text('会话标题：**提问颜色与水果偏好测试**');
        await flush();
        const cancelled = t.kit.fake.notify.mock.calls.slice();
        t.gate.resolve({ stopReason: 'cancelled' });
        await expect(t.title).resolves.toBe('');
        expect(cancelled).toEqual([['session/cancel', { sessionId: 'acp-1' }]]);
    });
});
