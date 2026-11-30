import {
    AcpSession, SessionRegistry,
    type AcpClientFacade, type ConversationLookup, type TurnHandlers,
} from '../src/providers/acp/session';
import type { PermissionCardData } from '../src/providers/acp/permission';
import { ACP_DEFAULT_PROFILE } from '../src/providers/acp/profile';
import { HERMES_PROFILE } from '../src/providers/hermes/profile';
import type { AcpUpdate } from '../src/providers/acp/events';

type FakeClient = AcpClientFacade & {
    request: jest.Mock; notify: jest.Mock; respond: jest.Mock; enqueuePrompt: jest.Mock; rawRequest: jest.Mock;
};

function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

function makeFakeClient(overrides?: (method: string, params: Record<string, unknown>) => unknown): FakeClient {
    const fake = {
        request: jest.fn(async (method: string, params: Record<string, unknown>) => {
            if (overrides) {
                const r = overrides(method, params);
                if (r !== undefined) return r;
            }
            if (method === 'session/new') return { sessionId: 'acp-new-1' };
            if (method === 'session/load') throw new Error('session not found');
            return {};
        }),
        // 串行队列的测试替身：立即执行（不经队列），rawRequest 转发到 request mock 以套用同一套 stub
        enqueuePrompt: jest.fn(async (fn: () => Promise<unknown>) => fn()),
        rawRequest: jest.fn(),
        notify: jest.fn(),
        respond: jest.fn(),
    };
    fake.rawRequest.mockImplementation((method: string, params: Record<string, unknown>) => fake.request(method, params));
    return fake as unknown as FakeClient;
}

function makeLookup(): ConversationLookup & { getAcpSessionId: jest.Mock; setAcpSessionId: jest.Mock } {
    return { getAcpSessionId: jest.fn(() => undefined), setAcpSessionId: jest.fn() };
}

function makeHandlers(): TurnHandlers & {
    onChunk: jest.Mock; onError: jest.Mock; onPermissionRequest: jest.Mock; onUsage: jest.Mock; onConfigUpdate: jest.Mock;
} {
    return {
        onChunk: jest.fn(), onError: jest.fn(), onPermissionRequest: jest.fn(),
        onUsage: jest.fn(), onConfigUpdate: jest.fn(),
    };
}

const PERMISSION_PARAMS = {
    sessionId: 'acp-stored',
    options: [
        { kind: 'allow_always', name: 'Always Allow', optionId: 'allow_always' },
        { kind: 'allow_once', name: 'Allow', optionId: 'allow' },
        { kind: 'reject_once', name: 'Reject', optionId: 'reject' },
    ],
    toolCall: { toolCallId: 'c1', rawInput: { file_path: 'a.md', content: 'x' }, _meta: { 'codebuddy.ai/toolName': 'Write' } },
};

/** 双端活探针实证：load 成功响应必带 models/modes 键；{} 会被引擎判为 miss（hermes 方言） */
const LOAD_OK: { models: { availableModels: unknown[] }; modes: { availableModes: unknown[] } } =
    { models: { availableModels: [] }, modes: { availableModes: [] } };

describe('AcpSession.ensureLoaded', () => {
    it('creates new session and writes back acpSessionId when nothing stored and old-uuid load fails', async () => {
        const client = makeFakeClient();
        const lookup = makeLookup();
        const s = new AcpSession('v1-uuid', client, lookup, { model: '', mode: '' });
        await s.ensureLoaded('/vault');
        expect(client.request).toHaveBeenCalledWith('session/load', expect.objectContaining({ sessionId: 'v1-uuid', cwd: '/vault' }));
        expect(client.request).toHaveBeenCalledWith('session/new', expect.objectContaining({ cwd: '/vault', mcpServers: [] }));
        expect(s.acpSessionId).toBe('acp-new-1');
        expect(lookup.setAcpSessionId).toHaveBeenCalledWith('v1-uuid', 'acp-new-1');
    });

    it('treats empty-object load result as miss and falls back to session/new (hermes 方言 {})', async () => {
        // hermes load-miss 返回 {} 不抛错（探针实证）：无 models/modes 键 → miss → session/new 回写新 id
        const client = makeFakeClient((m) => m === 'session/load' ? {} : undefined);
        const lookup = makeLookup();
        const s = new AcpSession('conv-1', client, lookup, { model: '', mode: '' });
        await s.ensureLoaded('/vault');
        expect(client.request).toHaveBeenCalledWith('session/load', expect.objectContaining({ sessionId: 'conv-1' }));
        expect(client.request).toHaveBeenCalledWith('session/new', expect.objectContaining({ cwd: '/vault', mcpServers: [] }));
        expect(s.acpSessionId).toBe('acp-new-1');
        expect(lookup.setAcpSessionId).toHaveBeenCalledWith('conv-1', 'acp-new-1');
    });

    it('loads stored acpSessionId directly', async () => {
        const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK : undefined);
        const lookup = makeLookup();
        lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('v1-uuid', client, lookup, { model: '', mode: '' });
        await s.ensureLoaded('/vault');
        expect(client.request).toHaveBeenCalledWith('session/load', expect.objectContaining({ sessionId: 'acp-stored' }));
        expect(client.request).not.toHaveBeenCalledWith('session/new', expect.anything());
        expect(s.acpSessionId).toBe('acp-stored');
    });

    it('keeps v1 uuid as acpSessionId when CLI still has that session (v1 --session-id 兼容)', async () => {
        const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK : undefined);
        const lookup = makeLookup();
        const s = new AcpSession('v1-uuid', client, lookup, { model: '', mode: '' });
        await s.ensureLoaded('/vault');
        expect(s.acpSessionId).toBe('v1-uuid');
        expect(client.request).not.toHaveBeenCalledWith('session/new', expect.anything());
    });

    it('applies mode/model config after load (set_config_option for model, set_mode for mode)', async () => {
        const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK : undefined);
        const lookup = makeLookup();
        lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: 'glm-5.2', mode: 'plan' });
        await s.ensureLoaded('/vault');
        expect(client.request).toHaveBeenCalledWith('session/set_config_option',
            expect.objectContaining({ sessionId: 'acp-stored', configId: 'model', value: 'glm-5.2' }));
        expect(client.request).toHaveBeenCalledWith('session/set_mode',
            expect.objectContaining({ sessionId: 'acp-stored', modeId: 'plan' }));
    });

    it('skips model reconfiguration when the selected model is already current (#Hermes admitted_turn_failed)', async () => {
        const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK : undefined);
        const lookup = makeLookup();
        lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, {
            model: 'deepseek-hermes:deepseek-flash', mode: '',
            currentModel: 'deepseek-hermes:deepseek-flash',
        });
        await s.ensureLoaded('/vault');
        expect(client.request).not.toHaveBeenCalledWith('session/set_model', expect.anything());
        expect(client.request).not.toHaveBeenCalledWith('session/set_config_option',
            expect.objectContaining({ configId: 'model' }));
    });

    it('falls back to set_config_option when set_mode is rejected', async () => {
        const client = makeFakeClient((m) => {
            if (m === 'session/load') return LOAD_OK;
            if (m === 'session/set_mode') throw new Error('method not found');
            return undefined;
        });
        const lookup = makeLookup();
        lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: '', mode: 'plan' });
        await s.ensureLoaded('/vault');
        expect(client.request).toHaveBeenCalledWith('session/set_config_option',
            expect.objectContaining({ configId: 'mode', value: 'plan' }));
    });

    it('skips second load once loaded, but reloads after markStale (进程死亡恢复)', async () => {
        const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK : undefined);
        const lookup = makeLookup();
        lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: '', mode: '' });
        await s.ensureLoaded('/vault');
        const loadCalls = () => client.request.mock.calls.filter((c) => c[0] === 'session/load').length;
        expect(loadCalls()).toBe(1);
        await s.ensureLoaded('/vault');
        expect(loadCalls()).toBe(1);
        s.markStale();
        await s.ensureLoaded('/vault');
        expect(loadCalls()).toBe(2);
        expect(client.request).toHaveBeenLastCalledWith('session/load',
            expect.objectContaining({ sessionId: 'acp-stored' }));
    });

    it('applies a per-call workspace override to an already loaded session', async () => {
        const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK : undefined);
        const lookup = makeLookup();
        lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: 'auto', mode: 'default' });
        await s.ensureLoaded('/vault');
        client.request.mockClear();
        await s.ensureLoaded('/vault', undefined, {
            model: 'deepseek-v4-pro', mode: 'bypassPermissions', thoughtLevel: 'high',
        });
        expect(client.request).toHaveBeenCalledWith('session/set_config_option',
            expect.objectContaining({ sessionId: 'acp-stored', configId: 'model', value: 'deepseek-v4-pro' }));
        expect(client.request).toHaveBeenCalledWith('session/set_mode',
            expect.objectContaining({ sessionId: 'acp-stored', modeId: 'bypassPermissions' }));
        expect(client.request).toHaveBeenCalledWith('session/set_config_option',
            expect.objectContaining({ sessionId: 'acp-stored', configId: 'thought_level', value: 'high' }));
    });
});

describe('AcpSession.prompt + updates', () => {
    async function loadedSession(client: FakeClient) {
        const lookup = makeLookup();
        lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: '', mode: '' });
        await s.ensureLoaded('/v');
        return s;
    }

    describe('CodeBuddy cross-turn assistant replay', () => {
        const textUpdate = (text: string, identity: Record<string, unknown> = {}): AcpUpdate => ({
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, ...identity,
        });
        async function twoTurns(first: AcpUpdate[], second: AcpUpdate[], provider: 'codebuddy' | 'hermes' = 'codebuddy') {
            const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK
                : m === 'session/prompt' ? { stopReason: 'end_turn' } : undefined);
            const s = new AcpSession('k', client, makeLookup(), { model: '', mode: '' },
                { ...ACP_DEFAULT_PROFILE, id: provider });
            await s.ensureLoaded('/v');
            const outputs: unknown[][] = [];
            for (const updates of [first, second]) {
                const chunks: unknown[] = [];
                const done = s.prompt('next', { onChunk: (chunk) => chunks.push(chunk), onError: () => {} });
                for (const update of updates) s.handleUpdate(update);
                await done;
                outputs.push(chunks);
            }
            return outputs;
        }

        it.each([
            ['top-level', { messageId: 'assistant-old' }],
            ['metadata', { _meta: { 'codebuddy.ai/messageId': 'assistant-old' } }],
        ])('drops a prior completed turn message via %s ID but keeps all current deltas', async (_source, identity) => {
            const outputs = await twoTurns(
                [textUpdate('old', identity as Record<string, unknown>)],
                [textUpdate('old', identity as Record<string, unknown>),
                    textUpdate('new ', { messageId: 'assistant-new' }),
                    textUpdate('answer', { messageId: 'assistant-new' })],
            );
            expect(outputs).toEqual([
                [{ type: 'text', content: 'old' }],
                [{ type: 'text', content: 'new ' }, { type: 'text', content: 'answer' }],
            ]);
        });

        it('keeps ID-less and empty-ID text, and identical text with a fresh message ID', async () => {
            const outputs = await twoTurns(
                [textUpdate('same', { messageId: 'old' })],
                [textUpdate('same'), textUpdate('same', { messageId: '' }), textUpdate('same', { messageId: 'new' })],
            );
            expect(outputs[1]).toEqual(Array(3).fill({ type: 'text', content: 'same' }));
        });

        it('does not deduplicate by requestId or suppress thinking and tools', async () => {
            const meta = { 'codebuddy.ai/requestId': 'shared-request' };
            const outputs = await twoTurns(
                [textUpdate('old', { messageId: 'old', _meta: meta })],
                [textUpdate('new', { messageId: 'new', _meta: meta }),
                    { sessionUpdate: 'agent_thought_chunk', messageId: 'old', content: { type: 'text', text: 'thinking' } },
                    { sessionUpdate: 'tool_call', messageId: 'old', toolCallId: 'tool-1', title: 'Read', rawInput: {} }],
            );
            expect(outputs[1]).toEqual([
                { type: 'text', content: 'new' }, { type: 'thinking', content: 'thinking' },
                expect.objectContaining({ type: 'tool', toolCallId: 'tool-1' }),
            ]);
        });

        it('leaves non-CodeBuddy providers unchanged', async () => {
            const update = textUpdate('same', { messageId: 'provider-reused-id' });
            const outputs = await twoTurns([update], [update], 'hermes');
            expect(outputs[1]).toEqual([{ type: 'text', content: 'same' }]);
        });

        it.each([false, true])('records replay IDs routed during first load (history marker: %s)', async (marked) => {
            let registry: SessionRegistry;
            const client = makeFakeClient((m) => {
                if (m === 'session/load') {
                    registry.byAcpId('acp-stored')?.handleUpdate(textUpdate('old history', {
                        messageId: 'history-message',
                        ...(marked ? { _meta: { 'codebuddy.ai': { mode: 'history' } } } : {}),
                    }));
                    return LOAD_OK;
                }
                if (m === 'session/prompt') return { stopReason: 'end_turn' };
                return undefined;
            });
            const lookup = makeLookup();
            lookup.getAcpSessionId.mockReturnValue('acp-stored');
            registry = new SessionRegistry(client, lookup, { model: '', mode: '' });
            const s = registry.get('conversation');
            await s.ensureLoaded('/v');
            const chunks: unknown[] = [];
            const done = s.prompt('new', { onChunk: (chunk) => chunks.push(chunk), onError: () => {} });
            s.handleUpdate(textUpdate('old history', { messageId: 'history-message' }));
            s.handleUpdate(textUpdate('new answer', { messageId: 'fresh-message' }));
            await done;
            expect(chunks).toEqual([{ type: 'text', content: 'new answer' }]);
        });

        it('bounds remembered IDs while retaining the latest completed messages', async () => {
            const outputs = await twoTurns(
                Array.from({ length: 513 }, (_, i) => textUpdate('old', { messageId: `old-${i}` })),
                [textUpdate('evicted', { messageId: 'old-0' }), textUpdate('old', { messageId: 'old-512' }),
                    textUpdate('new', { messageId: 'fresh' })],
            );
            expect(outputs[1]).toEqual([{ type: 'text', content: 'evicted' }, { type: 'text', content: 'new' }]);
        });
    });

    it('maps updates to chunks during prompting and resolves on end_turn', async () => {
        const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK : m === 'session/prompt' ? { stopReason: 'end_turn' } : undefined);
        const s = await loadedSession(client);
        const handlers = makeHandlers();
        const done = s.prompt('hi', handlers);
        s.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好' } });
        s.handleUpdate({ sessionUpdate: 'usage_update', used: 100, size: 168000 });
        await expect(done).resolves.toEqual({ stopReason: 'end_turn' });
        expect(handlers.onChunk).toHaveBeenCalledWith({ type: 'text', content: '你好' });
        expect(handlers.onUsage).toHaveBeenCalledWith(100, 168000);
        expect(s.lastUsage).toEqual({ used: 100, size: 168000 });
        expect(s.status).toBe('idle');
    });

    it('forwards config updates to onConfigUpdate', async () => {
        const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK : m === 'session/prompt' ? { stopReason: 'end_turn' } : undefined);
        const s = await loadedSession(client);
        const handlers = makeHandlers();
        const done = s.prompt('hi', handlers);
        s.handleUpdate({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' });
        await done;
        expect(handlers.onConfigUpdate).toHaveBeenCalledWith({ mode: 'plan' });
    });

    it('replaces rawInput snapshot and emits streaming + completed chunks', async () => {
        const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK : m === 'session/prompt' ? { stopReason: 'end_turn' } : undefined);
        const s = await loadedSession(client);
        const handlers = makeHandlers();
        const done = s.prompt('hi', handlers);
        s.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Write', rawInput: {}, _meta: { 'codebuddy.ai/toolName': 'Write' } });
        s.handleUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', rawInput: { file_path: 'a.md', content: 'l1' } });
        // 快照语义：后到的更短快照直接替换，不做合并
        s.handleUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', rawInput: { file_path: 'a.md', content: '' } });
        s.handleUpdate({
            sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed',
            rawInput: { file_path: 'a.md', content: 'final' }, _meta: { 'codebuddy.ai/toolName': 'Write' },
        });
        await done;
        const chunks = handlers.onChunk.mock.calls.map((c) => c[0]);
        expect(chunks).toHaveLength(4); // tool_call + 2 流式 + 1 completed
        expect(chunks[0]).toMatchObject({ type: 'tool', toolCallId: 'c1', toolName: 'Write' });
        expect(chunks[1]).toMatchObject({ type: 'tool', toolCallId: 'c1', toolDetail: 'a.md' });
        expect(chunks[3]).toMatchObject({
            type: 'tool', toolCallId: 'c1', toolStatus: 'completed',
            toolDetail: JSON.stringify({ file_path: 'a.md', content: 'final' }),
        });
    });

    it('falls back to cached toolName when update lacks _meta', async () => {
        const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK : m === 'session/prompt' ? { stopReason: 'end_turn' } : undefined);
        const s = await loadedSession(client);
        const handlers = makeHandlers();
        const done = s.prompt('hi', handlers);
        s.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Write', rawInput: {}, _meta: { 'codebuddy.ai/toolName': 'Write' } });
        s.handleUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', rawInput: { file_path: 'a.md' } }); // 无 _meta
        await done;
        expect(handlers.onChunk).toHaveBeenLastCalledWith(
            expect.objectContaining({ toolCallId: 'c1', toolName: 'Write' }),
        );
    });

    it('keeps the accumulated rawInput snapshot when a later update carries none (WB-003)', async () => {
        const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK : m === 'session/prompt' ? { stopReason: 'end_turn' } : undefined);
        const s = await loadedSession(client);
        const handlers = makeHandlers();
        const done = s.prompt('hi', handlers);
        s.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Write', rawInput: { file_path: 'a.md', content: 'l1' }, _meta: { 'codebuddy.ai/toolName': 'Write' } });
        // completed 不带 rawInput（CLI 常见形态）：不得冲掉快照，完成态仍要有 diff 数据源
        s.handleUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', _meta: { 'codebuddy.ai/toolName': 'Write' } });
        await done;
        expect(handlers.onChunk).toHaveBeenLastCalledWith(expect.objectContaining({
            toolCallId: 'c1', toolStatus: 'completed',
            toolDetail: JSON.stringify({ file_path: 'a.md', content: 'l1' }),
        }));
    });

    it('hydrates rawInput from the permission request so a rawInput-less completed still diffs (WB-003)', async () => {
        const gate = deferred<{ stopReason: string }>();
        const client = makeFakeClient((m) => {
            if (m === 'session/load') return LOAD_OK;
            if (m === 'session/prompt') return gate.promise as unknown as { stopReason: string };
            return undefined;
        });
        const s = await loadedSession(client);
        const handlers = makeHandlers();
        const done = s.prompt('write a file', handlers);
        // default 模式下批准卡是 rawInput 唯一可靠来源：水合进快照
        s.handlePermissionRequest(0, PERMISSION_PARAMS);
        s.respondPermission(0, 'allow');
        s.handleUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' }); // 无 rawInput、无 _meta
        gate.resolve({ stopReason: 'end_turn' });
        await done;
        expect(handlers.onChunk).toHaveBeenCalledWith(expect.objectContaining({
            toolCallId: 'c1', toolName: 'Write', toolStatus: 'completed',
            toolDetail: JSON.stringify({ file_path: 'a.md', content: 'x' }),
        }));
    });

    it('handles the exact CLI Write event sequence (in_progress→pending→perm→completed) with full diff data', async () => {
        // acp-probe write-perm 实测序列：两个 tool_call（空→全量）+ 批准 + 无 rawInput 的 completed
        const gate = deferred<{ stopReason: string }>();
        const client = makeFakeClient((m) => {
            if (m === 'session/load') return LOAD_OK;
            if (m === 'session/prompt') return gate.promise as unknown as { stopReason: string };
            return undefined;
        });
        const s = await loadedSession(client);
        const handlers = makeHandlers();
        const done = s.prompt('write', handlers);
        const full = { content: 'ok\n', file_path: '/v/probe-write.md' };
        s.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'call_1', status: 'in_progress', rawInput: {}, _meta: { 'codebuddy.ai/toolName': 'Write' } });
        s.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'call_1', status: 'pending', rawInput: full, _meta: { 'codebuddy.ai/toolName': 'Write' } });
        s.handlePermissionRequest(0, {
            sessionId: 'acp-stored', options: [{ kind: 'allow_once', name: 'Allow', optionId: 'allow' }],
            toolCall: { toolCallId: 'call_1', rawInput: full, _meta: { 'codebuddy.ai/toolName': 'Write' } },
        });
        s.respondPermission(0, 'allow');
        s.handleUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'completed' });
        gate.resolve({ stopReason: 'end_turn' });
        await done;
        const chunks = handlers.onChunk.mock.calls.map((c) => c[0]);
        const completed = chunks.find((c) => c.toolStatus === 'completed');
        expect(completed).toMatchObject({ toolName: 'Write', toolDetail: JSON.stringify(full) });
    });

    it('routes text chunks during an Agent call window into the row output, not the main stream (WB-RT-007)', async () => {
        const gate = deferred<{ stopReason: string }>();
        const client = makeFakeClient((m) => {
            if (m === 'session/load') return LOAD_OK;
            if (m === 'session/prompt') return gate.promise as unknown as { stopReason: string };
            return undefined;
        });
        const s = await loadedSession(client);
        const handlers = makeHandlers();
        const done = s.prompt('use reviewer', handlers);
        s.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'a1', title: 'Agent', rawInput: {}, _meta: { 'codebuddy.ai/toolName': 'Agent' } });
        // 窗口内：子代理中继增量 + 全量重复（后者应被 appendTextChunk 去重）
        s.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '审查结论：这段代码存在三个需要修复的问题，分别是空指针、越界与资源泄漏。' } });
        s.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '审查结论：这段代码存在三个需要修复的问题，分别是空指针、越界与资源泄漏。' } });
        s.handleUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'a1', status: 'completed' });
        // 窗口外：主代理总结正常进正文
        s.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reviewer 的审查结果：…' } });
        gate.resolve({ stopReason: 'end_turn' });
        await done;
        const chunks = handlers.onChunk.mock.calls.map((c) => c[0]);
        const textChunks = chunks.filter((c) => c.type === 'text');
        expect(textChunks).toHaveLength(1); // 中继两口都没进正文
        expect(textChunks[0].content).toBe('reviewer 的审查结果：…');
        const completed = chunks.find((c) => c.toolStatus === 'completed');
        expect(completed.toolOutput).toBe('审查结论：这段代码存在三个需要修复的问题，分别是空指针、越界与资源泄漏。');
    });

    it('resends a prompt the CLI dropped right after a cancel, without repeating one that ran (WB-11c)', async () => {
        const results = [{ stopReason: 'cancelled' }, { stopReason: 'cancelled' }, { stopReason: 'end_turn' }];
        let prompts = 0;
        const client = makeFakeClient((m) => {
            if (m === 'session/load') return LOAD_OK;
            if (m === 'session/prompt') return results[prompts++];
            return undefined;
        });
        const s = await loadedSession(client);
        await expect(s.prompt('next', makeHandlers())).resolves.toEqual({ stopReason: 'end_turn' });
        expect(prompts).toBe(3);
    });

    it('keeps a cancelled result when the turn produced content (WB-11c)', async () => {
        let prompts = 0;
        const client = makeFakeClient((m) => {
            if (m === 'session/load') return LOAD_OK;
            if (m === 'session/prompt') {
                prompts++;
                s.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已执行' } });
                return { stopReason: 'cancelled' };
            }
            return undefined;
        });
        const s = await loadedSession(client);
        await expect(s.prompt('run', makeHandlers())).resolves.toEqual({ stopReason: 'cancelled' });
        expect(prompts).toBe(1);
    });

    const agentTurn = async () => {
        const gate = deferred<{ stopReason: string }>();
        const client = makeFakeClient((m) => {
            if (m === 'session/load') return LOAD_OK;
            if (m === 'session/prompt') return gate.promise as unknown as { stopReason: string };
            return undefined;
        });
        const s = await loadedSession(client);
        const handlers = makeHandlers();
        const done = s.prompt('use agents', handlers);
        const start = (id: string) => s.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: id, title: 'Agent', rawInput: {}, _meta: { 'codebuddy.ai/toolName': 'Agent' } });
        const say = (text: string, parent?: string) => s.handleUpdate({
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text },
            ...(parent ? { _meta: { 'codebuddy.ai/parentToolCallId': parent } } : {}),
        });
        const end = (id: string, status: string) => s.handleUpdate({ sessionUpdate: 'tool_call_update', toolCallId: id, status });
        const finish = async () => { gate.resolve({ stopReason: 'end_turn' }); await done; return handlers.onChunk.mock.calls.map((c) => c[0]); };
        return { start, say, end, finish };
    };

    it('keeps the output of concurrent Agent calls on their own rows (WB-21)', async () => {
        const turn = await agentTurn();
        turn.start('a1'); turn.start('a2');
        turn.say('甲的结论', 'a1'); turn.say('乙的结论', 'a2');
        turn.end('a1', 'completed'); turn.end('a2', 'completed');
        const rows = (await turn.finish()).filter((c) => c.toolStatus === 'completed');
        expect(rows.map((c) => [c.toolCallId, c.toolOutput])).toEqual([['a1', '甲的结论'], ['a2', '乙的结论']]);
    });

    it('returns to the main reply after an Agent call fails (WB-32)', async () => {
        const turn = await agentTurn();
        turn.start('a1'); turn.say('子代理说到一半', 'a1'); turn.end('a1', 'failed');
        turn.say('子代理失败了，我直接回答。');
        const text = (await turn.finish()).filter((c) => c.type === 'text').map((c) => c.content);
        expect(text).toEqual(['子代理失败了，我直接回答。']);
    });

    it('drops replay-flagged updates during prompting', async () => {
        const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK : m === 'session/prompt' ? { stopReason: 'end_turn' } : undefined);
        const s = await loadedSession(client);
        const handlers = makeHandlers();
        const done = s.prompt('hi', handlers);
        s.handleUpdate({
            sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old' },
            _meta: { 'codebuddy.ai': { mode: 'history', offset: 0 } },
        });
        await done;
        expect(handlers.onChunk).not.toHaveBeenCalled();
    });

    it('rejects a second prompt while busy', async () => {
        const gate = deferred<{ stopReason: string }>();
        const client = makeFakeClient((m) => {
            if (m === 'session/load') return LOAD_OK;
            if (m === 'session/prompt') return gate.promise as unknown as { stopReason: string };
            return undefined;
        });
        const s = await loadedSession(client);
        const handlers = makeHandlers();
        const first = s.prompt('hi', handlers);
        await expect(s.prompt('again', handlers)).rejects.toThrow('session busy');
        gate.resolve({ stopReason: 'end_turn' });
        await first;
    });

    it('re-activates via session/load before prompt when another session was loaded since (WB-RT-001/005)', async () => {
        let newCount = 0;
        const client = makeFakeClient((m, params) => {
            if (m === 'session/new') return { sessionId: `acp-${++newCount}` };
            // 幽灵 uuid 首次 load 失败走 new；已分配 id 的再激活 load 成功
            if (m === 'session/load' && String(params.sessionId).startsWith('acp-')) return {};
            if (m === 'session/load') throw new Error('not found');
            if (m === 'session/prompt') return { stopReason: 'end_turn' };
            return undefined;
        });
        const registry = new SessionRegistry(client, makeLookup(), { model: '', mode: '' });
        const a = registry.get('a');
        const b = registry.get('b');
        await a.ensureLoaded('/v'); // acp-1，activation=acp-1
        await b.ensureLoaded('/v'); // acp-2，activation=acp-2（CLI 活动会话切走）
        await a.prompt('hi', makeHandlers()); // 活动会话不是 a：须先重发 session/load(acp-1)
        const calls = () => client.request.mock.calls.map((c) => `${c[0]}:${String((c[1] as { sessionId?: unknown }).sessionId)}`);
        const reactivateIdx = calls().lastIndexOf('session/load:acp-1');
        const promptIdx = calls().findIndex((c) => c === 'session/prompt:acp-1');
        expect(reactivateIdx).toBeGreaterThan(-1);
        expect(reactivateIdx).toBeLessThan(promptIdx);
        await b.prompt('hi', makeHandlers()); // 又切回 b
        expect(calls().lastIndexOf('session/load:acp-2')).toBeGreaterThan(calls().findIndex((c) => c === 'session/prompt:acp-1'));
    });

    it('does not re-load when the session is still the active one', async () => {
        const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK : m === 'session/prompt' ? { stopReason: 'end_turn' } : undefined);
        const s = await loadedSession(client);
        await s.prompt('one', makeHandlers());
        await s.prompt('two', makeHandlers());
        expect(client.request.mock.calls.filter((c) => c[0] === 'session/load')).toHaveLength(1); // 仅 ensureLoaded 那次
    });
});

describe('AcpSession replay swallow (loading guard)', () => {
    it('swallows updates while status is loading', async () => {
        const gate = deferred<Record<string, never>>();
        const client = makeFakeClient((m) => {
            if (m === 'session/load') return gate.promise as unknown as Record<string, never>;
            return undefined;
        });
        const lookup = makeLookup();
        lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: '', mode: '' });
        const handlers = makeHandlers();
        const loading = s.ensureLoaded('/v');
        expect(s.status).toBe('loading');
        // 强行挂 handlers 以隔离验证 status 守卫本身（正常流程 loading 时无 handlers）
        (s as unknown as { handlers: TurnHandlers }).handlers = handlers;
        s.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replay' } });
        expect(handlers.onChunk).not.toHaveBeenCalled();
        gate.resolve({});
        await loading;
        expect(s.status).toBe('idle');
    });
});

describe('AcpSession permission', () => {
    async function promptingSession(client: FakeClient, gate: ReturnType<typeof deferred<{ stopReason: string }>>) {
        const lookup = makeLookup();
        lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: '', mode: '' });
        await s.ensureLoaded('/v');
        return s;
    }

    it('parks permission request, forwards card data, responds on respondPermission', async () => {
        const gate = deferred<{ stopReason: string }>();
        const client = makeFakeClient((m) => {
            if (m === 'session/load') return LOAD_OK;
            if (m === 'session/prompt') return gate.promise as unknown as { stopReason: string };
            return undefined;
        });
        const s = await promptingSession(client, gate);
        const handlers = makeHandlers();
        const turn = s.prompt('write a file', handlers);
        s.handlePermissionRequest(0, PERMISSION_PARAMS);
        expect(s.status).toBe('awaitingPermission');
        const data = handlers.onPermissionRequest.mock.calls[0][0] as PermissionCardData;
        expect(data).toMatchObject({ requestId: 0, toolName: 'Write', isPlanApproval: false });
        expect(s.hasPendingPermission(0)).toBe(true);

        expect(s.respondPermission(0, 'allow')).toBe(true);
        expect(client.respond).toHaveBeenCalledWith(0, { outcome: { outcome: 'selected', optionId: 'allow' } });
        expect(s.status).toBe('prompting');
        expect(s.respondPermission(0, 'allow')).toBe(false); // 重复应答无效

        gate.resolve({ stopReason: 'end_turn' });
        await turn;
    });

    it('auto-rejects when no handler registered', async () => {
        const gate = deferred<{ stopReason: string }>();
        const client = makeFakeClient((m) => {
            if (m === 'session/load') return LOAD_OK;
            if (m === 'session/prompt') return gate.promise as unknown as { stopReason: string };
            return undefined;
        });
        const s = await promptingSession(client, gate);
        const turn = s.prompt('write', { onChunk: jest.fn(), onError: jest.fn() });
        s.handlePermissionRequest(0, PERMISSION_PARAMS);
        expect(client.respond).toHaveBeenCalledWith(0, { outcome: { outcome: 'selected', optionId: 'reject' } });
        expect(s.hasPendingPermission(0)).toBe(false);
        gate.resolve({ stopReason: 'end_turn' });
        await turn;
    });

    it('rejectPendingPermissions answers reject for all parked requests', async () => {
        const gate = deferred<{ stopReason: string }>();
        const client = makeFakeClient((m) => {
            if (m === 'session/load') return LOAD_OK;
            if (m === 'session/prompt') return gate.promise as unknown as { stopReason: string };
            return undefined;
        });
        const s = await promptingSession(client, gate);
        const handlers = makeHandlers();
        const turn = s.prompt('write', handlers);
        s.handlePermissionRequest(0, PERMISSION_PARAMS);
        s.handlePermissionRequest(1, { ...PERMISSION_PARAMS, toolCall: { ...PERMISSION_PARAMS.toolCall, toolCallId: 'c2' } });
        s.rejectPendingPermissions();
        expect(client.respond).toHaveBeenCalledWith(0, { outcome: { outcome: 'selected', optionId: 'reject' } });
        expect(client.respond).toHaveBeenCalledWith(1, { outcome: { outcome: 'selected', optionId: 'reject' } });
        expect(s.hasPendingPermission(0)).toBe(false);
        gate.resolve({ stopReason: 'end_turn' });
        await turn;
    });
});

describe('AcpSession cancel & failure', () => {
    it('cancelTurn notifies session/cancel and status stays prompting until cancelled result lands (spike 瑕疵⑤)', async () => {
        const gate = deferred<{ stopReason: string }>();
        const client = makeFakeClient((m) => {
            if (m === 'session/load') return LOAD_OK;
            if (m === 'session/prompt') return gate.promise as unknown as { stopReason: string };
            return undefined;
        });
        const lookup = makeLookup();
        lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: '', mode: '' });
        await s.ensureLoaded('/v');
        const handlers = makeHandlers();
        const turn = s.prompt('long work', handlers);
        await s.cancelTurn();
        expect(client.notify).toHaveBeenCalledWith('session/cancel', { sessionId: 'acp-stored' });
        expect(s.status).toBe('prompting'); // 未落账不回 idle
        gate.resolve({ stopReason: 'cancelled' });
        await expect(turn).resolves.toEqual({ stopReason: 'cancelled' });
        expect(s.status).toBe('idle');
    });

    // 2026-11-30 活探针（CLI 2.177.1）：拒绝一次批准后，下一轮正常答完也会带着残留的 cancelled 返回
    it.each([
        ['正常答完但残留取消标记', { 'codebuddy.ai/finishReason': 'stop' }, false, 'end_turn'],
        ['被拒绝的那一轮', { 'codebuddy.ai/finishReason': 'tool_calls' }, false, 'cancelled'],
        ['没有 finishReason', undefined, false, 'cancelled'],
        ['用户点了停止', { 'codebuddy.ai/finishReason': 'stop' }, true, 'cancelled'],
    ])('a cancelled result is settled correctly: %s', async (_label, meta, userCancelled, expected) => {
        const gate = deferred<{ stopReason: string; _meta?: Record<string, unknown> }>();
        const client = makeFakeClient((m) => {
            if (m === 'session/load') return LOAD_OK;
            if (m === 'session/prompt') return gate.promise;
            return undefined;
        });
        const lookup = makeLookup();
        lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: '', mode: '' });
        await s.ensureLoaded('/v');
        const turn = s.prompt('hi', makeHandlers());
        if (userCancelled) await s.cancelTurn();
        gate.resolve({ stopReason: 'cancelled', _meta: meta });
        await expect(turn).resolves.toEqual({ stopReason: expected });
    });

    it('prompt rejection while cancel pending resolves as cancelled (hermes 取消竞争 -32603)', async () => {
        // hermes 取消与模型调用竞争时 prompt RPC 以 "Internal error" 收尾（源码主路径是
        // stop_reason=cancelled）：用户取消语义不变，引擎按 cancelled 落账而非错误卡
        const gate = deferred<{ stopReason: string }>();
        const client = makeFakeClient((m) => {
            if (m === 'session/load') return LOAD_OK;
            if (m === 'session/prompt') return gate.promise as unknown as { stopReason: string };
            return undefined;
        });
        const lookup = makeLookup();
        lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: '', mode: '' });
        await s.ensureLoaded('/v');
        const handlers = makeHandlers();
        const turn = s.prompt('long work', handlers);
        await s.cancelTurn();
        gate.reject(new Error('Internal error'));
        await expect(turn).resolves.toEqual({ stopReason: 'cancelled' });
        expect(s.status).toBe('idle');
        expect(handlers.onError).not.toHaveBeenCalled();
    });

    it('prompt rejection without cancel propagates (非取消竞争不掩盖真错误)', async () => {
        const gate = deferred<{ stopReason: string }>();
        const client = makeFakeClient((m) => {
            if (m === 'session/load') return LOAD_OK;
            if (m === 'session/prompt') return gate.promise as unknown as { stopReason: string };
            return undefined;
        });
        const lookup = makeLookup();
        lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: '', mode: '' });
        await s.ensureLoaded('/v');
        const turn = s.prompt('work', makeHandlers());
        gate.reject(new Error('model 500'));
        await expect(turn).rejects.toThrow('model 500');
        expect(s.status).toBe('idle');
    });

    it('cancelTurn rejects parked permission before notifying', async () => {
        const gate = deferred<{ stopReason: string }>();
        const client = makeFakeClient((m) => {
            if (m === 'session/load') return LOAD_OK;
            if (m === 'session/prompt') return gate.promise as unknown as { stopReason: string };
            return undefined;
        });
        const lookup = makeLookup();
        lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: '', mode: '' });
        await s.ensureLoaded('/v');
        const handlers = makeHandlers();
        const turn = s.prompt('work', handlers);
        s.handlePermissionRequest(0, PERMISSION_PARAMS);
        await s.cancelTurn();
        expect(client.respond).toHaveBeenCalledWith(0, { outcome: { outcome: 'selected', optionId: 'reject' } });
        gate.resolve({ stopReason: 'cancelled' });
        await turn;
    });

    it('skips a prompt cancelled while still queued, freeing the slot immediately (标题轮被用户消息抢占)', async () => {
        const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK : undefined);
        // enqueuePrompt 挂起闭包，模拟"还在排队"
        let release!: () => void;
        const hold = new Promise<void>((r) => { release = r; });
        client.enqueuePrompt.mockImplementation(async (fn: () => Promise<unknown>) => { await hold; return fn(); });
        const lookup = makeLookup();
        lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: '', mode: '' });
        await s.ensureLoaded('/v');
        const turn = s.prompt('title task', makeHandlers());
        await s.cancelTurn();
        expect(client.notify).toHaveBeenCalledWith('session/cancel', { sessionId: 'acp-stored' });
        release();
        await expect(turn).resolves.toEqual({ stopReason: 'cancelled' });
        expect(client.rawRequest).not.toHaveBeenCalled(); // 到队首直接作废，未占 CLI
        expect(s.status).toBe('idle');
        // 旗标已在 finally 清除：下一轮正常执行
        await s.prompt('next', makeHandlers());
        expect(client.rawRequest).toHaveBeenCalledWith('session/prompt', expect.objectContaining({ sessionId: 'acp-stored' }));
    });

    it('failTurn pushes error to the active turn', async () => {
        const gate = deferred<{ stopReason: string }>();
        const client = makeFakeClient((m) => {
            if (m === 'session/load') return LOAD_OK;
            if (m === 'session/prompt') return gate.promise as unknown as { stopReason: string };
            return undefined;
        });
        const lookup = makeLookup();
        lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: '', mode: '' });
        await s.ensureLoaded('/v');
        const handlers = makeHandlers();
        const turn = s.prompt('work', handlers);
        s.failTurn('process died');
        expect(handlers.onError).toHaveBeenCalledWith('process died');
        gate.resolve({ stopReason: 'cancelled' });
        await turn;
    });
});

describe('SessionRegistry', () => {
    it('get creates once, find/byAcpId route correctly, all lists sessions', async () => {
        const client = makeFakeClient();
        const lookup = makeLookup();
        const registry = new SessionRegistry(client, lookup, { model: '', mode: '' });
        const a1 = registry.get('a');
        expect(registry.get('a')).toBe(a1);
        expect(registry.find('a')).toBe(a1);
        expect(registry.find('missing')).toBeUndefined();
        expect(registry.byAcpId('acp-new-1')).toBeUndefined();
        await a1.ensureLoaded('/v');
        expect(registry.byAcpId('acp-new-1')).toBe(a1);
        expect(registry.all()).toEqual([a1]);
    });
});

describe('AcpSession.fork', () => {
    it('sends /branch prompt and returns the captured newSessionId', async () => {
        const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK : m === 'session/prompt' ? { stopReason: 'end_turn' } : undefined);
        const lookup = makeLookup(); lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: '', mode: '' });
        await s.ensureLoaded('/v');
        const forked = s.fork('分叉 - 测试');
        // fork 轮期间到达的 newSessionId（handlers 丢弃 chunks，但 fork id 必须捕获）
        s.handleUpdate({ sessionUpdate: 'session_info_update', _meta: { 'codebuddy.ai/sessionReset': true, 'codebuddy.ai/newSessionId': 'acp-forked-1' } });
        // fork 轮的普通 chunk 不得外泄
        s.handleUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'branch ok' } });
        await expect(forked).resolves.toBe('acp-forked-1');
        const promptCall = client.request.mock.calls.find((c) => c[0] === 'session/prompt');
        expect(promptCall![1]).toMatchObject({ sessionId: 'acp-stored', prompt: [{ type: 'text', text: '/branch 分叉 - 测试' }] });
        expect(s.status).toBe('idle');
    });

    it('rejects when not loaded', async () => {
        const client = makeFakeClient();
        const s = new AcpSession('k', client, makeLookup(), { model: '', mode: '' });
        await expect(s.fork('x')).rejects.toThrow('session not loaded');
    });

    it('throws fork failed when no newSessionId arrives', async () => {
        const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK : m === 'session/prompt' ? { stopReason: 'end_turn' } : undefined);
        const lookup = makeLookup(); lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: '', mode: '' });
        await s.ensureLoaded('/v');
        await expect(s.fork('x')).rejects.toThrow('fork failed: no session_info_update');
    });

    it('distinguishes timeout from missing report and resets forkPending (WB-004)', async () => {
        jest.useFakeTimers();
        try {
            const gate = deferred<{ stopReason: string }>();
            const client = makeFakeClient((m) => {
                if (m === 'session/load') return LOAD_OK;
                if (m === 'session/prompt') return gate.promise as unknown as { stopReason: string };
                return undefined;
            });
            const lookup = makeLookup(); lookup.getAcpSessionId.mockReturnValue('acp-stored');
            const s = new AcpSession('k', client, lookup, { model: '', mode: '' });
            await s.ensureLoaded('/v');
            const forked = s.fork('x');
            expect(s.forkPending).toBe(true);
            const assertion = expect(forked).rejects.toThrow('fork failed: fork timeout');
            await jest.advanceTimersByTimeAsync(60_000);
            await assertion;
            expect(s.forkPending).toBe(false);
            gate.resolve({ stopReason: 'end_turn' }); // 收尾，防悬挂 promise 告警
        } finally {
            jest.useRealTimers();
        }
    });
});

describe('AcpSession mcpServers injection', () => {
    it('passes config.mcpServers to session/new and session/load', async () => {
        const servers = [{ name: 'fake', command: 'node', args: ['s.mjs'] }];
        const client = makeFakeClient();
        const lookup = makeLookup();
        const s = new AcpSession('k', client, lookup, { model: '', mode: '', mcpServers: servers });
        await s.ensureLoaded('/vault');
        expect(client.request).toHaveBeenCalledWith('session/load', expect.objectContaining({ mcpServers: servers }));
        expect(client.request).toHaveBeenCalledWith('session/new', expect.objectContaining({ mcpServers: servers }));
    });
    it('defaults to empty array when config omits mcpServers', async () => {
        const client = makeFakeClient();
        const s = new AcpSession('k', client, makeLookup(), { model: '', mode: '' });
        await s.ensureLoaded('/vault');
        expect(client.request).toHaveBeenCalledWith('session/new', expect.objectContaining({ mcpServers: [] }));
    });
});

describe('AcpSession.prompt images', () => {
    it('prepends image blocks before the text block', async () => {
        const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK : m === 'session/prompt' ? { stopReason: 'end_turn' } : undefined);
        const lookup = makeLookup(); lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: '', mode: '' });
        await s.ensureLoaded('/v');
        await s.prompt('看图说话', { onChunk: jest.fn(), onError: jest.fn() }, [{ data: 'YmFzZTY0', mimeType: 'image/png' }]);
        const call = client.request.mock.calls.find((c) => c[0] === 'session/prompt');
        expect(call![1].prompt).toEqual([
            { type: 'image', data: 'YmFzZTY0', mimeType: 'image/png' },
            { type: 'text', text: '看图说话' },
        ]);
    });
    it('omits image blocks when no images given', async () => {
        const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK : m === 'session/prompt' ? { stopReason: 'end_turn' } : undefined);
        const lookup = makeLookup(); lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: '', mode: '' });
        await s.ensureLoaded('/v');
        await s.prompt('纯文本', { onChunk: jest.fn(), onError: jest.fn() });
        const call = client.request.mock.calls.find((c) => c[0] === 'session/prompt');
        expect(call![1].prompt).toEqual([{ type: 'text', text: '纯文本' }]);
    });

    it('bypassPermissions auto-approves permission requests (allow_always, no card)', async () => {
        // WB-R2-001：完全访问仍弹 Write/Edit 批准卡。bypass 模式应自动 allow_always，不弹卡。
        const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK : m === 'session/prompt' ? { stopReason: 'end_turn' } : undefined);
        const lookup = makeLookup(); lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: '', mode: 'bypassPermissions' });
        await s.ensureLoaded('/v');
        const handlers = makeHandlers();
        const done = s.prompt('write file', handlers);
        s.handlePermissionRequest(0, {
            sessionId: 'acp-stored',
            options: [
                { kind: 'allow_always', name: 'Always Allow', optionId: 'allow_always' },
                { kind: 'reject', name: 'Reject', optionId: 'reject' },
            ],
            toolCall: { toolCallId: 'c1', rawInput: { file_path: 'a.md', content: 'x' } },
        });
        // 不弹卡:onPermissionRequest 不被调用
        expect(handlers.onPermissionRequest).not.toHaveBeenCalled();
        // 自动应答 allow_always
        const respond = client.respond.mock.calls.find((c) => c[0] === 0);
        expect(respond).toBeTruthy();
        expect(respond![1]).toEqual({ outcome: { outcome: 'selected', optionId: 'allow_always' } });
        // 状态不进入 awaitingPermission
        expect(s.status).not.toBe('awaitingPermission');
        // rawInput 快照仍采集(diff 数据不丢)
        await done; // prompt 正常结束
    });

    it.each(['default', 'plan'])('asks in a conversation set to %s even when the global setting is full access (WB-40)', async (mode) => {
        const gate = deferred<{ stopReason: string }>();
        const client = makeFakeClient((m) => {
            if (m === 'session/load') return LOAD_OK;
            if (m === 'session/prompt') return gate.promise as unknown as { stopReason: string };
            return undefined;
        });
        const lookup = makeLookup();
        lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: '', mode: 'bypassPermissions' });
        await s.ensureLoaded('/v', undefined, { mode });
        const handlers = makeHandlers();
        const done = s.prompt('go', handlers);
        s.handlePermissionRequest(0, PERMISSION_PARAMS);
        expect(handlers.onPermissionRequest).toHaveBeenCalledTimes(1);
        expect(client.respond).not.toHaveBeenCalled();
        s.respondPermission(0, 'reject');
        gate.resolve({ stopReason: 'cancelled' });
        await done;
    });

    it.each([
        ['hermes', 'reject', 1], ['hermes', 'allow', 0], ['codebuddy', 'reject', 0],
    ] as const)('%s: answering %s stops the turn %i time(s) (WB-41)', async (id, optionId, cancels) => {
        const gate = deferred<{ stopReason: string }>();
        const client = makeFakeClient((m) => {
            if (m === 'session/load') return LOAD_OK;
            if (m === 'session/prompt') return gate.promise as unknown as { stopReason: string };
            return undefined;
        });
        const lookup = makeLookup();
        lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const profile = id === 'hermes' ? HERMES_PROFILE : ACP_DEFAULT_PROFILE;
        const s = new AcpSession('k', client, lookup, { model: '', mode: 'default' }, profile);
        await s.ensureLoaded('/v');
        const done = s.prompt('write', makeHandlers());
        s.handlePermissionRequest(0, PERMISSION_PARAMS);
        s.respondPermission(0, optionId);
        const sent = client.notify.mock.calls.filter(([method]) => method === 'session/cancel');
        expect(sent).toHaveLength(cancels);
        gate.resolve({ stopReason: cancels ? 'cancelled' : 'end_turn' });
        await done;
    });

    it('bypassPermissions falls back to allow_once when no allow_always option', async () => {
        const client = makeFakeClient((m) => m === 'session/load' ? LOAD_OK : m === 'session/prompt' ? { stopReason: 'end_turn' } : undefined);
        const lookup = makeLookup(); lookup.getAcpSessionId.mockReturnValue('acp-stored');
        const s = new AcpSession('k', client, lookup, { model: '', mode: 'bypassPermissions' });
        await s.ensureLoaded('/v');
        const handlers = makeHandlers();
        void s.prompt('bash', handlers);
        s.handlePermissionRequest(0, {
            sessionId: 'acp-stored',
            options: [{ kind: 'allow_once', name: 'Allow', optionId: 'allow' }, { kind: 'reject', name: 'Reject', optionId: 'reject' }],
        });
        expect(handlers.onPermissionRequest).not.toHaveBeenCalled();
        const respond = client.respond.mock.calls.find((c) => c[0] === 0);
        expect(respond![1]).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
    });
});
