import { AcpProvider } from '../src/providers/acp/provider';
import { AcpClient } from '../src/providers/acp/client';
import { stopStreamingTurn, type StopPanel } from '../src/shared/stopTarget';
import { makeFakeClient, deferred, flush } from './helpers/fakeAcpClient';

jest.mock('../src/providers/acp/client', () => {
    const actual = jest.requireActual('../src/providers/acp/client');
    return { ...actual, AcpClient: jest.fn() };
});
const MockAcpClient = AcpClient as jest.MockedClass<typeof AcpClient>;

beforeEach(() => { MockAcpClient.mockReset(); });

describe('stopStreamingTurn', () => {
    // 侧边栏和主面板共用一个 provider，各有一轮回复；侧边栏中途切换标签后点停止
    it.each<[string, { sessionId: string } | null]>([
        ['仍显示正在回复的会话', { sessionId: 'sidebar' }],
        ['切到空闲的会话', { sessionId: 'idle' }],
        ['切到还没有 sessionId 的新会话', { sessionId: '' }],
        ['切到另一个面板正在回复的会话', { sessionId: 'main' }],
        ['正在回复的会话已删除，没有显示任何会话', null],
    ])('stops only the turn this panel started: %s', async (_label, displayed) => {
        const { fake } = makeFakeClient(MockAcpClient);
        const gate = deferred<{ stopReason: string }>();
        let created = 0;
        fake.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
            if (method === 'session/prompt') return gate.promise;
            if (method === 'session/new') return { sessionId: `acp-${++created}` };
            if (method === 'session/load' && !String(params.sessionId).startsWith('acp-')) throw new Error('not found');
            return {};
        });
        const api = new AcpProvider();
        const ended: string[] = [];
        const turns: Array<Promise<unknown>> = [];
        for (const key of ['sidebar', 'main']) { // 依次分到 acp-1、acp-2
            turns.push(api.sendMessage(key, 'hi', '/v').next().then(() => ended.push(key)));
            await flush();
        }

        const sidebar = { api, streamingSessionKey: 'sidebar', stopRequested: false, getActiveConversation: () => displayed };
        stopStreamingTurn(sidebar);
        await flush();
        const endedAfterStop = [...ended];
        gate.resolve({ stopReason: 'cancelled' }); // 先收尾再断言，失败时也不留下轮次计时器
        await Promise.all(turns);

        expect(endedAfterStop).toEqual(['sidebar']);
        expect(fake.notify.mock.calls).toEqual([['session/cancel', { sessionId: 'acp-1' }]]);
    });

    it('does nothing without a streaming turn, because an empty key would cancel every session', () => {
        const cancel = jest.fn();
        const panel: StopPanel = { api: { cancel }, streamingSessionKey: null, stopRequested: false };
        stopStreamingTurn(panel);
        expect(cancel).not.toHaveBeenCalled();
        expect(panel.stopRequested).toBe(false);
    });

    it('records the stop before cancelling, because the turn may end right away', () => {
        const seen: boolean[] = [];
        const panel: StopPanel = { api: { cancel: () => { seen.push(panel.stopRequested); } }, streamingSessionKey: 'k', stopRequested: false };
        stopStreamingTurn(panel);
        expect(seen).toEqual([true]);
    });
});
