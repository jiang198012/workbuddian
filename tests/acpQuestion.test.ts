import { AcpSession, type AcpClientFacade, type TurnHandlers } from '../src/providers/acp/session';
import { mapPermissionRequest, type PermissionCardData } from '../src/providers/acp/permission';
import { HERMES_PROFILE } from '../src/providers/hermes/profile';

/** 2026-11-30 活探针实录：声明 question 能力后，提问以 session/request_permission 到达 */
const ASK_PARAMS = {
    sessionId: 'acp-stored',
    options: [
        { kind: 'allow_always', name: 'Always Allow', optionId: 'allow_always' },
        { kind: 'allow_once', name: 'Allow', optionId: 'allow' },
        { kind: 'reject_once', name: 'Reject', optionId: 'reject' },
    ],
    toolCall: {
        toolCallId: 'ask-1',
        rawInput: { questions: [{ question: '喜欢哪种颜色？', header: '颜色', options: [{ label: '红色', description: '' }, { label: '蓝色', description: '' }] }] },
        _meta: { 'codebuddy.ai/toolName': 'AskUserQuestion' },
    },
};
const ALLOW = { outcome: { outcome: 'selected', optionId: 'allow' } };
const REJECT = { outcome: { outcome: 'selected', optionId: 'reject' } };
const RESOLVE = '_codebuddy.ai/resolveInterruption';

type Turn = { stopReason: string; _meta?: Record<string, unknown> };

async function startTurn(opts: {
    mode?: string; withCallback?: boolean; resolve?: () => Promise<unknown>;
} = {}) {
    let finish!: (t: Turn) => void;
    const result = new Promise<Turn>((r) => { finish = r; });
    const request = jest.fn(async (method: string, _params: Record<string, unknown>): Promise<unknown> => {
        if (method === 'session/load') return { models: {}, modes: {} };
        if (method === 'session/prompt') return result;
        if (method === RESOLVE) return opts.resolve ? opts.resolve() : { resolved: true, queued: false };
        return {};
    });
    const client = {
        request, rawRequest: request, notify: jest.fn(), respond: jest.fn(),
        enqueuePrompt: <T>(fn: () => Promise<T>) => fn(),
    };
    const session = new AcpSession('k', client as unknown as AcpClientFacade,
        { getAcpSessionId: () => 'acp-stored', setAcpSessionId: () => {} }, { model: '', mode: opts.mode ?? 'default' });
    await session.ensureLoaded('/v');
    const cards: PermissionCardData[] = [];
    const handlers: TurnHandlers = {
        onChunk: () => {}, onError: () => {},
        onPermissionRequest: opts.withCallback === false ? undefined : (d) => { cards.push(d); },
    };
    const turn = session.prompt('hi', handlers);
    await Promise.resolve();
    const resolveCalls = () => request.mock.calls.filter(([m]) => m === RESOLVE).map(([, p]) => p);
    return { session, client, cards, finish, turn, resolveCalls };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('AskUserQuestion mapping', () => {
    it('becomes a question card carrying the tool call id', () => {
        expect(mapPermissionRequest(7, ASK_PARAMS).detail).toEqual({
            kind: 'question', toolCallId: 'ask-1',
            questions: [{ question: '喜欢哪种颜色？', header: '颜色', multiSelect: false,
                options: [{ label: '红色', description: '' }, { label: '蓝色', description: '' }] }],
        });
    });

    it('stays an ordinary approval on backends without question support', () => {
        const params = { ...ASK_PARAMS, toolCall: { ...ASK_PARAMS.toolCall, title: 'AskUserQuestion' } };
        expect(mapPermissionRequest(7, params, HERMES_PROFILE).detail.kind).toBe('generic');
    });
});

describe('AcpSession questions', () => {
    it('sends the answers first, then releases the permission request', async () => {
        const t = await startTurn();
        t.session.handlePermissionRequest(5, ASK_PARAMS);
        expect(t.cards).toHaveLength(1);
        expect(t.session.status).toBe('awaitingPermission');

        await expect(t.session.answerQuestion(5, { q_0: '蓝色' })).resolves.toBe(true);
        expect(t.resolveCalls()).toEqual([
            { sessionId: 'acp-stored', toolCallId: 'ask-1', decision: 'allow', answers: { q_0: '蓝色' } },
        ]);
        expect(t.client.respond.mock.calls).toEqual([[5, ALLOW]]);
        expect(t.session.status).toBe('prompting');
        t.finish({ stopReason: 'end_turn' });
        await t.turn;
    });

    it('skips with a deny decision and lets the turn continue', async () => {
        const t = await startTurn();
        t.session.handlePermissionRequest(5, ASK_PARAMS);
        await expect(t.session.answerQuestion(5, null)).resolves.toBe(true);
        expect(t.resolveCalls()).toEqual([{ sessionId: 'acp-stored', toolCallId: 'ask-1', decision: 'deny' }]);
        expect(t.client.respond.mock.calls).toEqual([[5, ALLOW]]);
        t.finish({ stopReason: 'end_turn' });
        await t.turn;
    });

    it('still asks in full-access mode instead of auto-allowing (an allow without answers hangs the CLI)', async () => {
        const t = await startTurn({ mode: 'bypassPermissions' });
        t.session.handlePermissionRequest(5, ASK_PARAMS);
        expect(t.client.respond).not.toHaveBeenCalled();
        expect(t.cards).toHaveLength(1);
        t.finish({ stopReason: 'end_turn' });
        await t.turn;
    });

    it('skips automatically when no panel can show the question', async () => {
        const t = await startTurn({ withCallback: false });
        t.session.handlePermissionRequest(5, ASK_PARAMS);
        await settle();
        expect(t.resolveCalls()).toEqual([{ sessionId: 'acp-stored', toolCallId: 'ask-1', decision: 'deny' }]);
        expect(t.client.respond.mock.calls).toEqual([[5, ALLOW]]);
        t.finish({ stopReason: 'end_turn' });
        await t.turn;
    });

    it('skips automatically when the questions cannot be read', async () => {
        const t = await startTurn();
        t.session.handlePermissionRequest(5, { ...ASK_PARAMS, toolCall: { ...ASK_PARAMS.toolCall, rawInput: {} } });
        await settle();
        expect(t.cards).toHaveLength(0);
        expect(t.resolveCalls()).toEqual([{ sessionId: 'acp-stored', toolCallId: 'ask-1', decision: 'deny' }]);
        t.finish({ stopReason: 'end_turn' });
        await t.turn;
    });

    it.each([
        ['the CLI reports it unresolved', async () => ({ resolved: false, queued: false })],
        ['the method fails', async () => { throw new Error('Method not found'); }],
    ])('rejects instead of hanging when %s', async (_label, resolve) => {
        const t = await startTurn({ resolve });
        t.session.handlePermissionRequest(5, ASK_PARAMS);
        await expect(t.session.answerQuestion(5, { q_0: '蓝色' })).resolves.toBe(false);
        expect(t.client.respond.mock.calls).toEqual([[5, REJECT]]);
        t.finish({ stopReason: 'cancelled' });
        await t.turn;
    });

    it('ignores a second answer to the same question', async () => {
        const t = await startTurn();
        t.session.handlePermissionRequest(5, ASK_PARAMS);
        await t.session.answerQuestion(5, { q_0: '蓝色' });
        await expect(t.session.answerQuestion(5, { q_0: '红色' })).resolves.toBe(false);
        expect(t.resolveCalls()).toHaveLength(1);
        t.finish({ stopReason: 'end_turn' });
        await t.turn;
    });
});
