import { execFile, spawn, spawnSync } from 'child_process';
import { AcpClient, buildSpawnCommand, classifyHandshakeFailure, isAuthError, type AcpClientEvents } from '../src/providers/acp/client';
import { HERMES_PROFILE } from '../src/providers/hermes/profile';
import { createGenericProfile } from '../src/providers/generic/profile';
import { ACP_DEFAULT_PROFILE } from '../src/providers/acp/profile';

jest.mock('child_process');
jest.mock('../src/providers/codebuddy/workbuddySidecar', () => ({ startWorkbuddySidecar: jest.fn() }));
jest.mock('../src/providers/codebuddy/workbuddyHost', () => ({ WorkbuddyHostConnection: { connect: jest.fn() } }));
const mockedSpawn = spawn as jest.MockedFunction<typeof spawn>;
const mockedSpawnSync = spawnSync as jest.MockedFunction<typeof spawnSync>;
const mockedExecFile = execFile as unknown as jest.Mock;

beforeEach(() => { mockedSpawn.mockReset(); });

jest.mock('fs', () => {
    const actualFs = jest.requireActual('fs');
    return { ...actualFs, existsSync: jest.fn(() => true) };
});

function createFakeProc() {
    const handlers: Record<string, Function[]> = {};
    const stdinWrites: string[] = [];
    const proc = {
        stdin: {
            write: (chunk: unknown) => {
                stdinWrites.push(typeof chunk === 'string' ? chunk : String(chunk));
                return true;
            },
            end: () => { /* noop */ },
            on: (event: string, cb: Function) => {
                handlers[`stdin:${event}`] = handlers[`stdin:${event}`] || [];
                handlers[`stdin:${event}`].push(cb);
            }
        },
        stdout: {
            on: (event: string, cb: Function) => {
                handlers[`stdout:${event}`] = handlers[`stdout:${event}`] || [];
                handlers[`stdout:${event}`].push(cb);
            }
        },
        stderr: {
            on: (event: string, cb: Function) => {
                handlers[`stderr:${event}`] = handlers[`stderr:${event}`] || [];
                handlers[`stderr:${event}`].push(cb);
            }
        },
        on: (event: string, cb: Function) => {
            handlers[event] = handlers[event] || [];
            handlers[event].push(cb);
        },
        kill: jest.fn(),
    };
    const emit = (source: string, event: string, ...args: unknown[]) => {
        const key = source ? `${source}:${event}` : event;
        handlers[key]?.forEach(cb => cb(...args));
    };
    const emitJson = (msg: unknown) => emit('stdout', 'data', Buffer.from(JSON.stringify(msg) + '\n'));
    return { proc, emit, emitJson, stdinWrites };
}

function makeClient() {
    const events: AcpClientEvents = {
        onSessionUpdate: jest.fn(),
        onPermissionRequest: jest.fn(),
        onAgentNotification: jest.fn(),
        onModels: jest.fn(),
        onExit: jest.fn(),
    };
    const client = new AcpClient(events);
    client.setCliPath('C:\\fake\\codebuddy.exe'); // isWindowsWrapper 分支：直接 spawn
    return { client, events };
}

async function startClient(client: AcpClient, emitJson: (msg: unknown) => void) {
    const started = client.ensureStarted();
    emitJson({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, agentCapabilities: {} } });
    await started;
}

describe('AcpClient codec & dispatch', () => {
    it('reports missing WorkBuddy without spawning a fallback CLI', async () => {
        const { events } = makeClient();
        const client = new AcpClient(events, { ...ACP_DEFAULT_PROFILE, resolveCliPath: () => '' });
        await expect(client.ensureStarted()).rejects.toMatchObject({ tier: 'cli-not-found' });
        expect(mockedSpawn).not.toHaveBeenCalled();
    });

    it.each(['/removed/codebuddy', '/removed/codebuddy.cmd'])('reports cli-not-found without spawning when %s no longer exists', async (cliPath) => {
        const { client } = makeClient();
        client.setCliPath(cliPath);
        // .cmd 经 cmd.exe、脚本经 node 启动时，文件不存在也不会报 ENOENT
        const existsSync = jest.requireMock('fs').existsSync as jest.Mock;
        existsSync.mockImplementation((p) => p !== cliPath);
        mockedSpawn.mockReturnValue(createFakeProc().proc as any);
        try {
            const started = client.ensureStarted().catch((e) => e);
            client.dispose();
            expect(await started).toMatchObject({ tier: 'cli-not-found' });
            expect(mockedSpawn).not.toHaveBeenCalled();
        } finally { existsSync.mockImplementation(() => true); }
    });

    it('writes newline-delimited JSON-RPC requests with incrementing ids', async () => {
        const { proc, emitJson, stdinWrites } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        await startClient(client, emitJson);

        const req = client.request('session/new', { cwd: '/v', mcpServers: [] });
        emitJson({ jsonrpc: '2.0', id: 2, result: { sessionId: 's1' } });
        await expect(req).resolves.toEqual({ sessionId: 's1' });

        expect(stdinWrites).toHaveLength(2);
        expect(JSON.parse(stdinWrites[0])).toMatchObject({ jsonrpc: '2.0', id: 1, method: 'initialize' });
        expect(JSON.parse(stdinWrites[1])).toMatchObject({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/v', mcpServers: [] } });
        expect(stdinWrites[0].endsWith('\n')).toBe(true);
    });

    it('sends initialize with protocolVersion 1 and client capabilities on start', async () => {
        const { proc, emitJson, stdinWrites } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        await startClient(client, emitJson);
        expect(JSON.parse(stdinWrites[0])).toMatchObject({
            method: 'initialize',
            params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } },
        });
    });

    it('tracks session/load window via loadInFlight until the response lands', async () => {
        // hermes 无回放 meta 标记：回放事件只能靠"load 请求发出到响应到达"的窗口判别
        const { proc, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        await startClient(client, emitJson);

        expect(client.loadInFlight('s1')).toBe(false);
        const req = client.request('session/load', { sessionId: 's1', cwd: '/v', mcpServers: [] });
        expect(client.loadInFlight('s1')).toBe(true);
        expect(client.loadInFlight('other')).toBe(false);
        emitJson({ jsonrpc: '2.0', id: 2, result: {} });
        await req;
        expect(client.loadInFlight('s1')).toBe(false);

        // 失败路径同样清窗口（否则后续事件永久被判成回放）
        const failing = client.request('session/load', { sessionId: 's2', cwd: '/v', mcpServers: [] });
        expect(client.loadInFlight('s2')).toBe(true);
        emitJson({ jsonrpc: '2.0', id: 3, error: { code: -32000, message: 'nope' } });
        await expect(failing).rejects.toThrow('nope');
        expect(client.loadInFlight('s2')).toBe(false);
    });

    it('routes session/update notifications by sessionId', async () => {
        const { proc, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client, events } = makeClient();
        await startClient(client, emitJson);
        const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } };
        emitJson({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update } });
        expect(events.onSessionUpdate).toHaveBeenCalledWith('s1', update);
    });

    it('routes session/request_permission to onPermissionRequest and respond writes the result', async () => {
        const { proc, emitJson, stdinWrites } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client, events } = makeClient();
        await startClient(client, emitJson);
        const params = { sessionId: 's1', options: [] as unknown[], toolCall: { toolCallId: 'c1', rawInput: {} } };
        emitJson({ jsonrpc: '2.0', id: 0, method: 'session/request_permission', params });
        expect(events.onPermissionRequest).toHaveBeenCalledWith(0, params);
        client.respond(0, { outcome: { outcome: 'selected', optionId: 'allow' } });
        expect(JSON.parse(stdinWrites[stdinWrites.length - 1])).toEqual({
            jsonrpc: '2.0', id: 0, result: { outcome: { outcome: 'selected', optionId: 'allow' } },
        });
    });

    it('passes currentModelId from session/new to onModels (#Hermes)', async () => {
        const { proc, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client, events } = makeClient();
        await startClient(client, emitJson);
        const req = client.request('session/new', { cwd: '/v', mcpServers: [] });
        emitJson({ jsonrpc: '2.0', id: 2, result: {
            sessionId: 's1',
            models: { availableModels: [{ modelId: 'deepseek-hermes:deepseek-flash', name: 'flash' }],
                currentModelId: 'deepseek-hermes:deepseek-flash' },
        } });
        await expect(req).resolves.toBeDefined();
        expect(events.onModels).toHaveBeenCalledWith(
            [{ id: 'deepseek-hermes:deepseek-flash', name: 'flash' }],
            'deepseek-hermes:deepseek-flash',
        );
        client.dispose();
    });

    it('rejects pending request on JSON-RPC error response', async () => {
        const { proc, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        await startClient(client, emitJson);
        const req = client.request('session/new', { cwd: '/v', mcpServers: [] });
        emitJson({ jsonrpc: '2.0', id: 2, error: { code: -1, message: 'boom' } });
        await expect(req).rejects.toThrow('boom');
    });

    it('surfaces JSON-RPC error.data.details instead of the generic message', async () => {
        const { proc, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        await startClient(client, emitJson);
        const req = client.request('session/new', { cwd: '/v', mcpServers: [] });
        emitJson({ jsonrpc: '2.0', id: 2, error: {
            code: -32603, message: 'Internal error',
            data: { details: 'Gateway inaccessible: gateway_elevated (stop it)' },
        } });
        await expect(req).rejects.toThrow('Gateway inaccessible');
        client.dispose();
    });

    it('classifies authentication from error.data.details (#13)', async () => {
        const { proc, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        await startClient(client, emitJson);
        const req = client.request('session/new', { cwd: '/v', mcpServers: [] });
        emitJson({ jsonrpc: '2.0', id: 2, error: {
            code: -32603, message: 'Internal error',
            data: { details: 'Authentication required: please run /login' },
        } });
        await expect(req).rejects.toMatchObject({ tier: 'auth-required' });
        client.dispose();
    });

    it.each([
        { code: -32000, message: 'Authentication required', data: { category: 'auth' } },
        { code: -32000, message: 'Request refused', data: { category: 'auth' } },
    ])('classifies WorkBuddy structured refusal without stderr (#10): %j', async (error) => {
        const { proc, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        await startClient(client, emitJson);
        const req = client.rawRequest('session/prompt', { sessionId: 's1', prompt: [] });
        emitJson({ jsonrpc: '2.0', id: 2, result: {
            stopReason: 'refusal', _meta: { 'codebuddy.ai/errorMessage': JSON.stringify(error) },
        } });
        await expect(req).rejects.toMatchObject({ tier: 'auth-required' });
        client.dispose();
    });

    // 401 = 本机存的登录已失效，要先退出才能重新登录；403 是没有权限，登录可能仍有效（#21）
    it.each([
        [401, true],
        [403, false],
        [undefined, false],
    ])('marks the stored sign-in as rejected only for HTTP 401 (#21): %s', async (statusCode, credentialRejected) => {
        const { proc, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        await startClient(client, emitJson);
        const error = { code: -32000, message: 'Authentication required', data: { category: 'auth', statusCode } };
        const direct = client.rawRequest('session/prompt', { sessionId: 's1', prompt: [] });
        emitJson({ jsonrpc: '2.0', id: 2, error });
        await expect(direct).rejects.toMatchObject({ tier: 'auth-required', credentialRejected });
        const refused = client.rawRequest('session/prompt', { sessionId: 's1', prompt: [] });
        emitJson({ jsonrpc: '2.0', id: 3, result: {
            stopReason: 'refusal', _meta: { 'codebuddy.ai/errorMessage': JSON.stringify(error) },
        } });
        await expect(refused).rejects.toMatchObject({ tier: 'auth-required', credentialRejected });
        client.dispose();
    });

    it('does not mark the sign-in as rejected when the credential could not be read', async () => {
        const { proc, emit, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        await startClient(client, emitJson);
        emit('stderr', 'data', Buffer.from('[AtRestEncryption] unavailable category=missing-key\n'));
        const req = client.rawRequest('session/prompt', { sessionId: 's1', prompt: [] });
        emitJson({ jsonrpc: '2.0', id: 2, error: {
            code: -32000, message: 'Authentication required', data: { category: 'auth', statusCode: 401 },
        } });
        await expect(req).rejects.toMatchObject({ tier: 'credential-unavailable', credentialRejected: false });
        client.dispose();
    });

    it.each(['{invalid', 'null', JSON.stringify({ code: -32003, message: 'Quota exceeded', data: { category: 'quota' } })])(
        'does not mistake non-auth or malformed refusal metadata for authentication: %s', async (detail) => {
            const { proc, emitJson } = createFakeProc();
            mockedSpawn.mockReturnValue(proc as any);
            const { client } = makeClient();
            await startClient(client, emitJson);
            const req = client.rawRequest('session/prompt', { sessionId: 's1', prompt: [] });
            const result = { stopReason: 'refusal', _meta: { 'codebuddy.ai/errorMessage': detail } };
            emitJson({ jsonrpc: '2.0', id: 2, result });
            await expect(req).resolves.toEqual(result);
            client.dispose();
        },
    );

    it('reports WorkBuddy missing-key evidence when a prompt is refused (#10)', async () => {
        const { proc, emit, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        await startClient(client, emitJson);
        emit('stderr', 'data', Buffer.from('[AtRestEncryption] unavailable category=missing-'));
        emit('stderr', 'data', Buffer.from('key role=cbc\n'));
        const req = client.rawRequest('session/prompt', { sessionId: 's1', prompt: [] });
        emitJson({ jsonrpc: '2.0', id: 2, result: { stopReason: 'refusal' } });
        await expect(req).rejects.toMatchObject({ tier: 'credential-unavailable' });
        client.dispose();
    });

    it('keeps a refusal without authentication evidence unchanged', async () => {
        const { proc, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        await startClient(client, emitJson);
        const req = client.rawRequest('session/prompt', { sessionId: 's1', prompt: [] });
        emitJson({ jsonrpc: '2.0', id: 2, result: { stopReason: 'refusal' } });
        await expect(req).resolves.toEqual({ stopReason: 'refusal' });
        client.dispose();
    });

    it('classifies authentication errors after initialize, including session/new', async () => {
        const { proc, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        await startClient(client, emitJson);
        const req = client.request('session/new', { cwd: '/v', mcpServers: [] });
        emitJson({ jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'Authentication required' } });
        await expect(req).rejects.toMatchObject({ tier: 'auth-required' });
        client.dispose();
    });

    it('routes _codebuddy.ai/* notifications to onAgentNotification', async () => {
        const { proc, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client, events } = makeClient();
        await startClient(client, emitJson);
        const params = { sessionId: 's1', event: 'created', checkpoint: { id: 'cp1' } };
        emitJson({ jsonrpc: '2.0', method: '_codebuddy.ai/checkpoint', params });
        expect(events.onAgentNotification).toHaveBeenCalledWith('_codebuddy.ai/checkpoint', params);
    });

    it('reports models from session/new result via onModels', async () => {
        const { proc, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client, events } = makeClient();
        await startClient(client, emitJson);
        const req = client.request('session/new', { cwd: '/v', mcpServers: [] });
        emitJson({
            jsonrpc: '2.0', id: 2, result: {
                sessionId: 's1',
                models: { availableModels: [{ modelId: 'auto' }, { modelId: 'hy3', name: 'Hy3' }], currentModelId: 'hy3' },
            },
        });
        await req;
        expect(events.onModels).toHaveBeenCalledWith([{ id: 'auto' }, { id: 'hy3', name: 'Hy3' }], 'hy3');
    });

    it('handles fragmented and batched stdout lines', async () => {
        const { proc, emit, emitJson, stdinWrites } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client, events } = makeClient();
        await startClient(client, emitJson);
        const req = client.request('session/new', { cwd: '/v', mcpServers: [] });
        const line = JSON.stringify({ jsonrpc: '2.0', id: 2, result: { sessionId: 's9' } });
        const update = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's9', update: { sessionUpdate: 'usage_update', used: 1, size: 2 } } });
        // 分两片到达 + 两行拼一个 data 事件
        emit('stdout', 'data', Buffer.from(line.slice(0, 10)));
        emit('stdout', 'data', Buffer.from(line.slice(10) + '\n' + update + '\n'));
        await expect(req).resolves.toEqual({ sessionId: 's9' });
        expect(events.onSessionUpdate).toHaveBeenCalledWith('s9', { sessionUpdate: 'usage_update', used: 1, size: 2 });
        expect(stdinWrites).toHaveLength(2);
    });

    it('ignores non-JSON stdout lines with a log instead of crashing', async () => {
        const { proc, emit, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        await startClient(client, emitJson);
        emit('stdout', 'data', Buffer.from('not json at all\n'));
        expect(client.running).toBe(true);
    });

    it('serializes session/prompt: a second prompt is not written until the first settles (WB-001)', async () => {
        const { proc, emitJson, stdinWrites } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        await startClient(client, emitJson);
        const tick = () => new Promise((r) => setTimeout(r, 0));
        const promptWrites = () => stdinWrites.filter((w) => w.includes('"session/prompt"'));

        const r1 = client.request('session/prompt', { sessionId: 's1', prompt: [{ type: 'text', text: '1' }] });
        const r2 = client.request('session/prompt', { sessionId: 's2', prompt: [{ type: 'text', text: '2' }] });
        await tick(); // 让第一个 prompt 经队列微任务出站
        expect(promptWrites()).toHaveLength(1); // 第二个 prompt 还在队列里，未出站

        emitJson({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } });
        await r1;
        await tick(); // 队列推进，第二个 prompt 出站
        expect(promptWrites()).toHaveLength(2);
        emitJson({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } });
        await expect(r2).resolves.toEqual({ stopReason: 'end_turn' });
    });

    it('does not serialize non-prompt requests behind a prompt', async () => {
        const { proc, emitJson, stdinWrites } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        await startClient(client, emitJson);
        const byMethod = (m: string) => stdinWrites.map((w) => JSON.parse(w)).find((msg) => msg.method === m);
        const prompt = client.request('session/prompt', { sessionId: 's1', prompt: [] }); // 挂起不应答
        const other = client.request('session/new', { cwd: '/v', mcpServers: [] }); // 立即出站
        emitJson({ jsonrpc: '2.0', id: byMethod('session/new').id, result: { sessionId: 's9' } });
        await expect(other).resolves.toEqual({ sessionId: 's9' }); // 不被挂起的 prompt 阻塞
        emitJson({ jsonrpc: '2.0', id: byMethod('session/prompt').id, result: { stopReason: 'end_turn' } });
        await prompt;
    });

    it('rejects a never-answered request after the default timeout (WB-005 悬挂兜底)', async () => {
        jest.useFakeTimers();
        try {
            const { proc, emitJson } = createFakeProc();
            mockedSpawn.mockReturnValue(proc as any);
            const { client } = makeClient();
            const started = client.ensureStarted();
            emitJson({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, agentCapabilities: {} } });
            await started;
            const req = client.request('session/new', { cwd: '/v', mcpServers: [] });
            const assertion = expect(req).rejects.toThrow('acp request timeout: session/new');
            await jest.advanceTimersByTimeAsync(90_000);
            await assertion;
        } finally {
            jest.useRealTimers();
        }
    });

    it('prompt requests are bounded by promptTimeoutMs, not the 90s default (长轮次不被误杀)', async () => {
        jest.useFakeTimers();
        try {
            const { proc, emitJson } = createFakeProc();
            mockedSpawn.mockReturnValue(proc as any);
            const { client } = makeClient();
            const started = client.ensureStarted();
            emitJson({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, agentCapabilities: {} } });
            await started;
            client.promptTimeoutMs = 300_000;
            const req = client.request('session/prompt', { sessionId: 's1', prompt: [] });
            let settled = false;
            void req.then(() => { settled = true; }, () => { settled = true; });
            await jest.advanceTimersByTimeAsync(91_000); // 超过默认 90s 仍未断
            expect(settled).toBe(false);
            const assertion = expect(req).rejects.toThrow('acp request timeout: session/prompt');
            await jest.advanceTimersByTimeAsync(300_000); // 超过兜底断链
            await assertion;
        } finally {
            jest.useRealTimers();
        }
    });
});

describe('buildSpawnCommand / classifyHandshakeFailure / isAuthError', () => {
    it('spawns bare fallback and windows wrapper directly', () => {
        expect(buildSpawnCommand('codebuddy', '', ['--acp'])).toEqual({ command: 'codebuddy', args: ['--acp'], shell: false });
        expect(buildSpawnCommand('C:\\cb\\codebuddy.cmd', '', ['--acp']))
            .toEqual({ command: 'C:\\cb\\codebuddy.cmd', args: ['--acp'], shell: process.platform === 'win32' });
    });
    it('spawns script paths via node', () => {
        expect(buildSpawnCommand('/usr/local/bin/codebuddy', '/fake/node', ['--acp']))
            .toEqual({ command: '/fake/node', args: ['/usr/local/bin/codebuddy', '--acp'], shell: false });
    });
    it('classifies old CLI without --acp', () => {
        expect(classifyHandshakeFailure('error: unrecognized option: --acp')).toBe('acp-unsupported');
        expect(classifyHandshakeFailure('unknown command "--acp"')).toBe('acp-unsupported');
        expect(classifyHandshakeFailure('some other failure')).toBe('handshake-failed');
        expect(classifyHandshakeFailure('')).toBe('handshake-failed');
    });
    it('detects auth errors', () => {
        expect(isAuthError('authentication required')).toBe(true);
        expect(isAuthError('not logged in')).toBe(true);
        expect(isAuthError('请先登录')).toBe(true);
        expect(isAuthError('Failed to authorize tool execution')).toBe(false);
        expect(isAuthError('Cannot edit login.ts')).toBe(false);
        expect(isAuthError('boom')).toBe(false);
    });
});

describe('profile 驱动的 spawn 策略（spawnViaNode）', () => {
    function makeEvents(): AcpClientEvents {
        return {
            onSessionUpdate: jest.fn(),
            onPermissionRequest: jest.fn(),
            onAgentNotification: jest.fn(),
            onModels: jest.fn(),
            onExit: jest.fn(),
        };
    }

    it('hermes profile：纯路径直接 spawn，不经 node（bash shim 由 node 解释会 SyntaxError）', async () => {
        const { proc, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const client = new AcpClient(makeEvents(), HERMES_PROFILE);
        client.setCliPath('/Users/jiang/.local/bin/hermes');
        await startClient(client, emitJson);
        // windowsHide：Windows 上经 cmd.exe 启动 .cmd 包装器时不闪控制台窗口（#15）
        expect(mockedSpawn).toHaveBeenCalledWith('/Users/jiang/.local/bin/hermes', ['acp'], { shell: false, windowsHide: true });
    });

    it('只有支持提问的后端才在握手里声明 question 能力（不声明 CLI 就不给模型提问工具）', async () => {
        const capabilitiesOf = async (client: AcpClient, cli: string) => {
            const { proc, emitJson, stdinWrites } = createFakeProc();
            mockedSpawn.mockReturnValue(proc as any);
            client.setCliPath(cli);
            await startClient(client, emitJson);
            return JSON.parse(stdinWrites[0]).params.clientCapabilities;
        };
        expect(await capabilitiesOf(new AcpClient(makeEvents()), '/usr/local/bin/codebuddy'))
            .toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false, _meta: { 'codebuddy.ai': { question: true } } });
        expect(await capabilitiesOf(new AcpClient(makeEvents(), HERMES_PROFILE), '/usr/local/bin/hermes'))
            .toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    });

    it('starts the official CLI in the vault so it can find vault skills and commands (WB-33)', async () => {
        const { proc, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const client = new AcpClient(makeEvents());
        client.setCliPath('/usr/local/bin/codebuddy');
        client.setNodePath('/fake/node');
        mockedSpawn.mockClear();
        const started = client.ensureStarted('/vault');
        while (!mockedSpawn.mock.calls.length) await new Promise((r) => setImmediate(r)); // 先异步排除 WorkBuddy 内置 CLI
        emitJson({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, agentCapabilities: {} } });
        await started;
        expect(mockedSpawn).toHaveBeenCalledWith('/fake/node', ['/usr/local/bin/codebuddy', '--acp'],
            { shell: false, windowsHide: true, cwd: '/vault' });
    });

    it('codebuddy 默认 profile：纯路径仍走 node 解释（历史行为不变）', async () => {
        const { proc, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const client = new AcpClient(makeEvents());
        client.setCliPath('/usr/local/bin/codebuddy');
        client.setNodePath('/fake/node');
        await startClient(client, emitJson);
        expect(mockedSpawn).toHaveBeenCalledWith('/fake/node', ['/usr/local/bin/codebuddy', '--acp'], { shell: false, windowsHide: true });
    });

    describe('Windows 上经 cmd.exe 启动 .cmd', () => {
        const originalPlatform = process.platform;
        beforeEach(() => { Object.defineProperty(process, 'platform', { value: 'win32' }); });
        afterEach(() => { Object.defineProperty(process, 'platform', { value: originalPlatform }); });
        const launch = async (client: AcpClient, cli: string) => {
            const { proc, emitJson } = createFakeProc();
            mockedSpawn.mockReturnValue(proc as any);
            client.setCliPath(cli);
            await startClient(client, emitJson);
            return mockedSpawn.mock.calls[0];
        };

        it('路径加引号，否则会从空格处断开', async () => {
            expect(await launch(new AcpClient(makeEvents()), 'C:\\Users\\A B\\npm\\codebuddy.cmd'))
                .toEqual(['"C:\\Users\\A B\\npm\\codebuddy.cmd"', ['--acp'], { shell: true, windowsHide: true }]);
            mockedSpawn.mockReset();
            expect(await launch(new AcpClient(makeEvents(), HERMES_PROFILE), 'C:\\Users\\A B\\hermes.cmd'))
                .toEqual(['"C:\\Users\\A B\\hermes.cmd"', ['acp'], { shell: true, windowsHide: true }]);
        });

        it('不带目录的命令名不加引号：加了以后 .cmd 里的 %~dp0 会指向当前目录（实测）', async () => {
            expect((await launch(new AcpClient(makeEvents(), HERMES_PROFILE), 'hermes.cmd'))[0]).toBe('hermes.cmd');
        });

        it('自定义代理的 JSON 换成安全写法，提示词里的符号不会被当成命令', async () => {
            const client = new AcpClient(makeEvents());
            client.setExtraArgs(['--agents', '{"a": {"prompt": "\\" | calc & %PATH%"}}']);
            expect((await launch(client, 'C:\\npm\\codebuddy.cmd'))[1]).toEqual(['--acp', '--agents',
                String.raw`"{\"a\":{\"prompt\":\"\u0022 \u007c calc \u0026 \u0025PATH\u0025\"}}"`]);
        });

        it('自定义代理太长、cmd.exe 放不下时不传，聊天仍能启动', async () => {
            const client = new AcpClient(makeEvents());
            client.setExtraArgs(['--agents', JSON.stringify({ a: { prompt: 'x'.repeat(8000) } })]);
            expect((await launch(client, 'C:\\npm\\codebuddy.cmd'))[1]).toEqual(['--acp']);
        });

        it('buildSpawnCommand 返回原始路径：WorkBuddy 原生连接不经过 shell，加了引号会找不到文件（实测）', () => {
            expect(buildSpawnCommand('C:\\A B\\codebuddy.cmd', '', ['--serve']).command).toBe('C:\\A B\\codebuddy.cmd');
        });
    });
});

describe('AcpClient lifecycle', () => {
    it('rejects ensureStarted with cli-not-found on ENOENT spawn error', async () => {
        const { proc, emit } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        const started = client.ensureStarted();
        const assertion = expect(started).rejects.toMatchObject({ tier: 'cli-not-found' });
        emit('', 'error', new Error('spawn C:\\fake\\codebuddy.exe ENOENT'));
        await assertion;
        expect(client.running).toBe(false);
    });

    it('classifies early exit with unknown-option stderr as acp-unsupported', async () => {
        const { proc, emit } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        const started = client.ensureStarted();
        const assertion = expect(started).rejects.toMatchObject({ tier: 'acp-unsupported' });
        emit('stderr', 'data', Buffer.from('error: unrecognized option: --acp\n'));
        emit('', 'close', 1, null);
        await assertion;
    });

    it('classifies early exit without telling stderr as handshake-failed', async () => {
        const { proc, emit } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        const started = client.ensureStarted();
        const assertion = expect(started).rejects.toMatchObject({ tier: 'handshake-failed' });
        emit('', 'close', 2, null);
        await assertion;
    });

    // #19：内置 CLI 没拿到桌面端登录态时静默退出（退出码 0、stderr 为空），通用握手失败看不出原因。
    const BUNDLED_CLI = 'C:\\Program Files\\WorkBuddy\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy.exe';

    it('classifies a silent early exit of the WorkBuddy bundled CLI as workbuddy-exited', async () => {
        const { proc, emit } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        client.setCliPath(BUNDLED_CLI);
        const started = client.ensureStarted();
        const assertion = expect(started).rejects.toMatchObject({
            tier: 'workbuddy-exited', message: 'process exited (0) before handshake',
        });
        emit('', 'close', 0, null);
        await assertion;
    });

    it('keeps the stderr-based tier when the bundled CLI prints an error before exiting', async () => {
        const { proc, emit } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        client.setCliPath(BUNDLED_CLI);
        const started = client.ensureStarted();
        const assertion = expect(started).rejects.toMatchObject({ tier: 'handshake-failed', message: 'boom' });
        emit('stderr', 'data', Buffer.from('boom\n'));
        emit('', 'close', 1, null);
        await assertion;
    });

    it('times out handshake after 30s', async () => {
        jest.useFakeTimers();
        try {
            const { proc } = createFakeProc();
            mockedSpawn.mockReturnValue(proc as any);
            const { client } = makeClient();
            const started = client.ensureStarted();
            const assertion = expect(started).rejects.toMatchObject({ tier: 'handshake-failed' });
            jest.advanceTimersByTime(30_000);
            await assertion;
        } finally {
            jest.useRealTimers();
        }
    });

    it('rejects in-flight requests and fires onExit when process dies mid-session', async () => {
        const { proc, emit, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client, events } = makeClient();
        await startClient(client, emitJson);
        const req = client.request('session/prompt', { sessionId: 's1', prompt: [] });
        await new Promise((r) => setTimeout(r, 0)); // prompt 经串行队列微任务出站，先让请求落进 pending
        const assertion = expect(req).rejects.toThrow('acp process exited');
        emit('', 'close', 1, null);
        await assertion;
        expect(events.onExit).toHaveBeenCalledWith(1, null);
        expect(client.running).toBe(false);
    });

    it('does not fire onExit when spawn error is followed by close (same death)', async () => {
        const { proc, emit } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client, events } = makeClient();
        const started = client.ensureStarted();
        const assertion = expect(started).rejects.toMatchObject({ tier: 'cli-not-found' });
        emit('', 'error', new Error('spawn codebuddy ENOENT'));
        emit('', 'close', -2, null);
        await assertion;
        expect(events.onExit).not.toHaveBeenCalled();
    });

    it('respawns on next ensureStarted after death', async () => {
        const first = createFakeProc();
        mockedSpawn.mockReturnValueOnce(first.proc as any);
        const { client } = makeClient();
        await startClient(client, first.emitJson);
        first.emit('', 'close', 1, null);
        expect(client.running).toBe(false);

        const second = createFakeProc();
        mockedSpawn.mockReturnValueOnce(second.proc as any);
        const restarted = client.ensureStarted();
        // 第二次 spawn 的 initialize 请求 id 递增，按实际写入行应答
        const initReq = JSON.parse(second.stdinWrites[0]);
        second.emitJson({ jsonrpc: '2.0', id: initReq.id, result: { protocolVersion: 1 } });
        await restarted;
        expect(mockedSpawn).toHaveBeenCalledTimes(2);
        expect(client.running).toBe(true);
    });

    it('ignores late output and close from the previous process after switching CLI paths', async () => {
        const first = createFakeProc();
        mockedSpawn.mockReturnValue(first.proc as any);
        const { client, events } = makeClient();
        await startClient(client, first.emitJson);
        client.setCliPath('/fake/standalone-codebuddy');
        expect(events.onExit).toHaveBeenCalledTimes(1);
        (events.onExit as jest.Mock).mockClear();
        const second = createFakeProc();
        mockedSpawn.mockReturnValue(second.proc as any);
        const restarted = client.ensureStarted();
        const id = JSON.parse(second.stdinWrites[0]).id;
        first.emit('stderr', 'data', Buffer.from('[AtRestEncryption] unavailable category=missing-key role=cbc\n'));
        first.emit('', 'close', null, 'SIGTERM');
        first.emitJson({ jsonrpc: '2.0', method: 'session/update', params: {
            sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'stale' } },
        } });
        second.emitJson({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } });
        await restarted;
        expect(client.running).toBe(true);
        expect(events.onExit).not.toHaveBeenCalled();
        expect(events.onSessionUpdate).not.toHaveBeenCalled();
        const req = client.rawRequest('session/prompt', { sessionId: 's1', prompt: [] });
        second.emitJson({ jsonrpc: '2.0', id: id + 1, result: { stopReason: 'refusal' } });
        await expect(req).resolves.toEqual({ stopReason: 'refusal' });
        client.dispose();
    });

    it('dispose rejects pending, kills proc, and swallows the resulting close', async () => {
        const { proc, emit, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client, events } = makeClient();
        await startClient(client, emitJson);
        const req = client.request('session/prompt', { sessionId: 's1', prompt: [] });
        await new Promise((r) => setTimeout(r, 0)); // prompt 经串行队列微任务出站，先让请求落进 pending
        const assertion = expect(req).rejects.toThrow('acp client disposed');
        client.dispose();
        emit('', 'close', null, 'SIGTERM');
        await assertion;
        expect(proc.kill).toHaveBeenCalled();
        expect(events.onExit).not.toHaveBeenCalled();
        expect(client.running).toBe(false);
    });
});

// 官方 CLI 在管道断开后不会自己退出（2.177.1 实测），必须主动结束
describe('结束官方 CLI（WB-44、WB-45）', () => {
    const realPlatform = process.platform;
    const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { value });
    const TREE = ['/pid', '4321', '/T', '/F'];
    beforeEach(() => { mockedSpawnSync.mockReset(); mockedExecFile.mockReset(); });
    afterEach(() => { setPlatform(realPlatform); });

    /** proc 的 pid 和退出状态与真实 ChildProcess 一致 */
    function fakeCli(exitCode: number | null = null) {
        const fake = createFakeProc();
        Object.assign(fake.proc, { pid: 4321, exitCode, signalCode: null });
        mockedSpawn.mockReturnValue(fake.proc as any);
        return fake;
    }
    async function started(exitCode: number | null = null) {
        const { proc, emitJson } = fakeCli(exitCode);
        const { client } = makeClient();
        await startClient(client, emitJson);
        return { client, proc };
    }

    it.each<[string, (c: AcpClient) => void]>([
        ['停用插件', (c) => c.dispose()],
        ['重启 CLI', (c) => c.restart()],
        ['修改 CLI 路径', (c) => c.setCliPath('C:\\other\\codebuddy.exe')],
    ])('Windows：%s时在后台结束整个进程树，不卡界面', async (_label, act) => {
        setPlatform('win32');
        const { client, proc } = await started();
        act(client);
        expect(mockedExecFile).toHaveBeenCalledTimes(1);
        expect(mockedExecFile).toHaveBeenCalledWith('taskkill', TREE,
            expect.objectContaining({ windowsHide: true, timeout: expect.any(Number) }), expect.any(Function));
        expect(mockedSpawnSync).not.toHaveBeenCalled();
        expect(proc.kill).not.toHaveBeenCalled(); // 先结束 cmd.exe 的话，就找不到它启动的 CLI 了
        expect(client.running).toBe(false);
    });

    it('Windows：握手失败时也结束整个进程树', async () => {
        setPlatform('win32');
        const { proc, emitJson } = fakeCli();
        const { client } = makeClient();
        const start = client.ensureStarted();
        emitJson({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'boom' } });
        await expect(start).rejects.toMatchObject({ tier: 'handshake-failed' });
        expect(mockedExecFile).toHaveBeenCalledWith('taskkill', TREE, expect.anything(), expect.any(Function));
        expect(proc.kill).not.toHaveBeenCalled();
    });

    it('Windows：taskkill 失败时退回 proc.kill()，成功时不重复结束', async () => {
        setPlatform('win32');
        const { client, proc } = await started();
        client.dispose();
        const done = mockedExecFile.mock.calls[0][3] as (error: Error | null) => void;
        done(null);
        expect(proc.kill).not.toHaveBeenCalled();
        done(new Error('spawn taskkill ENOENT'));
        expect(proc.kill).toHaveBeenCalledTimes(1);
    });

    it('Windows：停用时进程已经退出，不按 pid 结束', async () => {
        setPlatform('win32');
        const { client } = await started(0);
        client.dispose();
        expect(mockedExecFile).not.toHaveBeenCalled();
    });

    it('macOS：停用插件时仍直接发送结束信号', async () => {
        setPlatform('darwin');
        const { client, proc } = await started();
        client.dispose();
        expect(proc.kill).toHaveBeenCalledTimes(1);
        expect(mockedExecFile).not.toHaveBeenCalled();
    });

    it('macOS：关窗时同步发送结束信号', async () => {
        setPlatform('darwin');
        const { client, proc } = await started();
        client.killOwnedWorkersNow();
        expect(proc.kill).toHaveBeenCalledTimes(1);
        expect(mockedSpawnSync).not.toHaveBeenCalled();
    });

    it('启动途中（还没握手）关窗也会结束', () => {
        setPlatform('darwin');
        const { proc } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        void client.ensureStarted().catch(() => {});
        client.killOwnedWorkersNow();
        expect(proc.kill).toHaveBeenCalledTimes(1);
        client.dispose();
    });

    it('Windows：关窗时同步结束整个进程树，不能只结束外层的 cmd.exe', async () => {
        setPlatform('win32');
        const { client, proc } = await started();
        client.killOwnedWorkersNow();
        expect(mockedSpawnSync).toHaveBeenCalledTimes(1);
        expect(mockedSpawnSync).toHaveBeenCalledWith('taskkill', TREE,
            expect.objectContaining({ windowsHide: true, timeout: expect.any(Number) }));
        expect(proc.kill).not.toHaveBeenCalled(); // 先结束 cmd.exe 的话，就找不到它启动的 CLI 了
    });

    it('Windows：关窗时进程已经退出，不按 pid 结束（可能已经分给别的程序）', async () => {
        setPlatform('win32');
        const { client } = await started(0);
        client.killOwnedWorkersNow();
        expect(mockedSpawnSync).not.toHaveBeenCalled();
    });

    it('关窗时 CLI 没有启动，什么都不做', () => {
        setPlatform('win32');
        const { client } = makeClient();
        expect(() => client.killOwnedWorkersNow()).not.toThrow();
        expect(mockedSpawnSync).not.toHaveBeenCalled();
    });
});

describe('AcpClient extraArgs & dispose-on-change', () => {
    it('appends extraArgs after --acp', async () => {
        const { proc, emitJson, stdinWrites } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        client.setExtraArgs(['--agents', '{"reviewer":{}}']);
        await startClient(client, emitJson);
        expect(mockedSpawn.mock.calls[0][1]).toEqual(['--acp', '--agents', '{"reviewer":{}}']);
        expect(stdinWrites.length).toBeGreaterThan(0);
    });
    it('disposes a running process when extraArgs change, keeps it when unchanged', async () => {
        const { proc, emitJson } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const { client } = makeClient();
        await startClient(client, emitJson);
        client.setExtraArgs(['--agents', '{}']);
        expect(proc.kill).toHaveBeenCalled();
        expect(client.running).toBe(false);

        const second = createFakeProc();
        mockedSpawn.mockReturnValueOnce(second.proc as any);
        const restarted = client.ensureStarted();
        const initReq = JSON.parse(second.stdinWrites[0]);
        second.emitJson({ jsonrpc: '2.0', id: initReq.id, result: { protocolVersion: 1 } });
        await restarted;
        second.proc.kill.mockClear();
        client.setExtraArgs(['--agents', '{}']); // 同值不变 → 不重启
        expect(second.proc.kill).not.toHaveBeenCalled();
        expect(client.running).toBe(true);
    });
});

describe('AcpClient WorkBuddy hosted transport', () => {
    const startHost = jest.requireMock('../src/providers/codebuddy/workbuddySidecar').startWorkbuddySidecar as jest.Mock;
    const connect = jest.requireMock('../src/providers/codebuddy/workbuddyHost').WorkbuddyHostConnection.connect as jest.Mock;

    beforeEach(() => { startHost.mockReset(); connect.mockReset(); });

    function hostTransport() {
        let receive: (message: Record<string, unknown>) => void;
        let disconnected: (error: Error) => void;
        const runtime = { endpoint: 'http://127.0.0.1:9876', authToken: 'gateway-secret', dispose: jest.fn(async () => {}) };
        const connection = {
            send: jest.fn(async (message: Record<string, unknown>) => {
                if (message.method === 'initialize') receive({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1 } });
            }),
            dispose: jest.fn(async () => {}),
        };
        startHost.mockResolvedValue(runtime);
        connect.mockImplementation(async (_url, onMessage, onDisconnect) => {
            receive = onMessage;
            disconnected = onDisconnect;
            return connection;
        });
        return { runtime, connection, receive: (message: Record<string, unknown>) => receive(message), disconnect: (error: Error) => disconnected(error) };
    }

    // 2026-11-30 实测（WorkBuddy 5.11.3）：原生账号代理能把提问答案传回 CLI；sidecar 没能测到，保持原样。
    // 两者的区别：只有原生代理自建 worker，runtime 才带 killNow。
    it.each([
        ['原生账号代理', { killNow: jest.fn() },
            { fs: { readTextFile: false, writeTextFile: false }, terminal: false, _meta: { 'codebuddy.ai': { question: true } } }],
        ['sidecar', {}, { fs: { readTextFile: false, writeTextFile: false }, terminal: false }],
    ])('声明的客户端能力：%s', async (_label, extra, expected) => {
        const host = hostTransport();
        Object.assign(host.runtime, extra);
        const { client } = makeClient();
        await client.ensureStarted('/vault');
        const initialize = host.connection.send.mock.calls.map(([m]) => m).find((m) => m.method === 'initialize');
        expect((initialize?.params as { clientCapabilities: unknown }).clientCapabilities).toEqual(expected);
        client.dispose();
    });

    it('starts a dedicated Vault worker and uses the original ACP dispatch for replies and permissions', async () => {
        const host = hostTransport();
        const { client, events } = makeClient();
        await client.ensureStarted('/vault');
        expect(startHost).toHaveBeenCalledWith('C:\\fake\\codebuddy.exe', '/vault', 'C:\\fake\\codebuddy.exe', ['--serve'], expect.any(AbortSignal));
        // #19：worker 网关启用密码鉴权，连接必须带同一密码的 Bearer 头。
        expect(connect).toHaveBeenCalledWith('http://127.0.0.1:9876', expect.any(Function), expect.any(Function),
            { Authorization: 'Bearer gateway-secret' });
        expect(mockedSpawn).not.toHaveBeenCalled();
        const request = client.request('session/new', { cwd: '/vault', mcpServers: [] });
        const sent = host.connection.send.mock.calls.at(-1)![0];
        host.receive({ jsonrpc: '2.0', id: sent.id, result: { sessionId: 'own-session' } });
        await expect(request).resolves.toEqual({ sessionId: 'own-session' });
        host.receive({ jsonrpc: '2.0', id: 99, method: 'session/request_permission', params: { sessionId: 'own-session' } });
        expect(events.onPermissionRequest).toHaveBeenCalledWith(99, { sessionId: 'own-session' });
        client.respond(99, { outcome: { outcome: 'cancelled' } });
        expect(host.connection.send).toHaveBeenLastCalledWith({ jsonrpc: '2.0', id: 99, result: { outcome: { outcome: 'cancelled' } } });
        client.dispose();
        await Promise.resolve();
        expect(host.connection.dispose).toHaveBeenCalledTimes(1);
        expect(host.runtime.dispose).toHaveBeenCalledTimes(1);
    });

    it('关窗时同步终止自有 worker，不等待异步清理', async () => {
        const host = hostTransport();
        const killNow = jest.fn();
        Object.assign(host.runtime, { killNow });
        const { client } = makeClient();
        await client.ensureStarted('/vault');
        client.killOwnedWorkersNow();
        expect(killNow).toHaveBeenCalledTimes(1);
        expect(host.runtime.dispose).not.toHaveBeenCalled();
        expect(host.connection.dispose).not.toHaveBeenCalled();
    });

    it('worker 启动途中关窗时同步取消启动', () => {
        let signal: AbortSignal | undefined;
        startHost.mockImplementation((_script: string, _cwd: string, _command: string, _args: string[], s: AbortSignal) => {
            signal = s;
            return new Promise(() => {});
        });
        const { client } = makeClient();
        void client.ensureStarted('/vault').catch(() => {});
        expect(signal?.aborted).toBe(false);
        client.killOwnedWorkersNow();
        expect(signal?.aborted).toBe(true);
    });

    it('marks sessions stale on disconnect and ignores late events from a disposed connection', async () => {
        const host = hostTransport();
        const { client, events } = makeClient();
        await client.ensureStarted('/vault');
        const request = client.request('session/new', { cwd: '/vault' });
        const assertion = expect(request).rejects.toThrow('connection lost');
        host.disconnect(new Error('connection lost'));
        await assertion;
        expect(client.running).toBe(false);
        expect(events.onExit).toHaveBeenCalledTimes(1);
        host.receive({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'old', update: { sessionUpdate: 'agent_message_chunk' } } });
        expect(events.onSessionUpdate).not.toHaveBeenCalled();
        client.dispose();
    });

    it('fails an in-flight prompt without resending it and ignores old events after recovery', async () => {
        const oldHost = hostTransport();
        const { client, events } = makeClient();
        await client.ensureStarted('/vault');
        const prompt = client.request('session/prompt', { sessionId: 'own-session', prompt: [{ type: 'text', text: 'once only' }] });
        const failure = expect(prompt).rejects.toThrow('connection lost');
        await Promise.resolve();
        expect(oldHost.connection.send.mock.calls.filter(([message]) => message.method === 'session/prompt')).toHaveLength(1);
        oldHost.disconnect(new Error('connection lost'));
        await failure;

        const recoveredHost = hostTransport();
        await client.ensureStarted('/vault');
        oldHost.receive({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'own-session', update: { sessionUpdate: 'agent_message_chunk' } } });
        oldHost.receive({ jsonrpc: '2.0', id: 99, method: 'session/request_permission', params: { sessionId: 'own-session' } });
        oldHost.disconnect(new Error('late old disconnect'));
        expect(events.onSessionUpdate).not.toHaveBeenCalled();
        expect(events.onPermissionRequest).not.toHaveBeenCalled();
        expect(events.onExit).toHaveBeenCalledTimes(1);
        expect(client.running).toBe(true);
        expect(recoveredHost.connection.send.mock.calls.filter(([message]) => message.method === 'session/prompt')).toHaveLength(0);
        const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'current' } };
        recoveredHost.receive({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'own-session', update } });
        expect(events.onSessionUpdate).toHaveBeenCalledWith('own-session', update);
        client.dispose();
    });

    it('cleans a worker whose startup completes after disposal', async () => {
        const host = hostTransport();
        let finish!: (value: typeof host.runtime) => void;
        startHost.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
        const { client } = makeClient();
        const starting = client.ensureStarted('/vault');
        const assertion = expect(starting).rejects.toThrow('disposed');
        client.dispose();
        finish(host.runtime);
        await assertion;
        expect(connect).not.toHaveBeenCalled();
        expect(host.runtime.dispose).toHaveBeenCalledTimes(1);
    });

    it('waits for cancelled startup cleanup before creating a replacement worker', async () => {
        const host = hostTransport();
        let finishStartup!: (value: typeof host.runtime) => void;
        let finishCleanup!: () => void;
        startHost.mockImplementationOnce(() => new Promise(resolve => { finishStartup = resolve; }));
        host.runtime.dispose.mockImplementationOnce(() => new Promise<void>(resolve => { finishCleanup = resolve; }));
        const { client } = makeClient();
        const starting = client.ensureStarted('/vault');
        const cancelled = expect(starting).rejects.toThrow('disposed');
        client.dispose();
        const restarting = client.ensureStarted('/vault');
        finishStartup(host.runtime);
        await new Promise(resolve => setImmediate(resolve));
        const creationsBeforeCleanup = startHost.mock.calls.length;
        finishCleanup();
        await cancelled;
        await restarting;
        client.dispose();
        expect(creationsBeforeCleanup).toBe(1);
        expect(startHost).toHaveBeenCalledTimes(2);
    });

    it('retains a failed startup cleanup callback until its old worker is confirmed gone', async () => {
        hostTransport();
        const cleanup = jest.fn(async () => {}).mockRejectedValueOnce(new Error('old worker is still alive'));
        startHost.mockRejectedValueOnce(Object.assign(new Error('startup cleanup failed'), { workbuddyCleanup: cleanup }));
        const { client } = makeClient();
        await expect(client.ensureStarted('/vault')).rejects.toThrow('startup cleanup failed');
        await expect(client.ensureStarted('/vault')).rejects.toThrow('old worker is still alive');
        expect(startHost).toHaveBeenCalledTimes(1);
        await client.ensureStarted('/vault');
        expect(cleanup).toHaveBeenCalledTimes(2);
        expect(startHost).toHaveBeenCalledTimes(2);
        client.dispose();
    });

    it('retains the cleanup barrier when a cancelled startup returns a worker that cannot be cleaned', async () => {
        const host = hostTransport();
        let finish!: (value: typeof host.runtime) => void;
        startHost.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        host.runtime.dispose.mockRejectedValueOnce(new Error('late worker cleanup failed'));
        host.runtime.dispose.mockRejectedValueOnce(new Error('late worker is still alive'));
        const { client } = makeClient();
        const starting = client.ensureStarted('/vault');
        const cancelled = expect(starting).rejects.toThrow('late worker cleanup failed');
        client.dispose();
        finish(host.runtime);
        await cancelled;
        await expect(client.ensureStarted('/vault')).rejects.toThrow('late worker is still alive');
        expect(startHost).toHaveBeenCalledTimes(1);
        await client.ensureStarted('/vault');
        expect(host.runtime.dispose).toHaveBeenCalledTimes(3);
        expect(startHost).toHaveBeenCalledTimes(2);
        client.dispose();
    });

    it('keeps the original pending startup barrier when a waiting restart is cancelled again', async () => {
        const host = hostTransport();
        let finishStartup!: (value: typeof host.runtime) => void;
        let finishCleanup!: () => void;
        startHost.mockImplementationOnce(() => new Promise(resolve => { finishStartup = resolve; }));
        host.runtime.dispose.mockImplementationOnce(() => new Promise<void>(resolve => { finishCleanup = resolve; }));
        const { client } = makeClient();
        const starting = client.ensureStarted('/vault');
        const cancelled = expect(starting).rejects.toThrow('disposed');
        client.dispose();
        const waiting = client.ensureStarted('/vault');
        const waitingCancelled = expect(waiting).rejects.toThrow('disposed');
        client.dispose();
        const restarting = client.ensureStarted('/vault');
        finishStartup(host.runtime);
        await new Promise(resolve => setImmediate(resolve));
        expect(startHost).toHaveBeenCalledTimes(1);
        finishCleanup();
        await cancelled;
        await waitingCancelled;
        await restarting;
        expect(startHost).toHaveBeenCalledTimes(2);
        client.dispose();
    });

    it('waits for the old worker to exit even if HTTP disposal fails first', async () => {
        const host = hostTransport();
        const { client } = makeClient();
        await client.ensureStarted('/vault');
        let finish!: () => void;
        host.connection.dispose.mockRejectedValueOnce(new Error('HTTP already closed'));
        host.runtime.dispose.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
        client.dispose();
        const restart = client.ensureStarted('/vault');
        await Promise.resolve();
        await Promise.resolve();
        expect(startHost).toHaveBeenCalledTimes(1);
        finish();
        await restart;
        expect(startHost).toHaveBeenCalledTimes(2);
        client.dispose();
    });

    it('rechecks the old worker cleanup before restarting after a cleanup failure', async () => {
        const host = hostTransport();
        const { client } = makeClient();
        await client.ensureStarted('/vault');
        host.runtime.dispose.mockRejectedValueOnce(new Error('own worker cleanup could not be confirmed'));
        client.dispose();
        await expect(client.ensureStarted('/vault')).resolves.toBeUndefined();
        expect(host.runtime.dispose).toHaveBeenCalledTimes(2);
        expect(startHost).toHaveBeenCalledTimes(2);
        client.dispose();
    });

    it('keeps the old worker cleanup barrier when repeated rechecks still fail', async () => {
        const host = hostTransport();
        const { client } = makeClient();
        await client.ensureStarted('/vault');
        host.runtime.dispose.mockRejectedValueOnce(new Error('initial cleanup failure'));
        host.runtime.dispose.mockRejectedValueOnce(new Error('old worker is still alive'));
        host.runtime.dispose.mockRejectedValueOnce(new Error('old worker cannot be verified'));
        client.dispose();
        await expect(client.ensureStarted('/vault')).rejects.toThrow('old worker is still alive');
        await expect(client.ensureStarted('/vault')).rejects.toThrow('old worker cannot be verified');
        expect(host.runtime.dispose).toHaveBeenCalledTimes(3);
        expect(startHost).toHaveBeenCalledTimes(1);
        expect(client.running).toBe(false);
    });

    it('waits for a cleanup recheck to complete before a single same-Vault restart', async () => {
        const host = hostTransport();
        const { client } = makeClient();
        await client.ensureStarted('/vault');
        let finish!: () => void;
        host.runtime.dispose.mockRejectedValueOnce(new Error('initial cleanup failure'));
        host.runtime.dispose.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
        client.dispose();
        const restarting = client.ensureStarted('/vault');
        expect(client.ensureStarted('/vault')).toBe(restarting);
        await new Promise(resolve => setImmediate(resolve));
        expect(host.runtime.dispose).toHaveBeenCalledTimes(2);
        expect(startHost).toHaveBeenCalledTimes(1);
        finish();
        await restarting;
        expect(startHost).toHaveBeenCalledTimes(2);
        client.dispose();
    });

    it('deduplicates startup and rejects a different Vault for a bound worker', async () => {
        const host = hostTransport();
        const { client } = makeClient();
        await Promise.all([client.ensureStarted('/vault'), client.ensureStarted('/vault')]);
        expect(startHost).toHaveBeenCalledTimes(1);
        await expect(client.ensureStarted('/another-vault')).rejects.toThrow('different Vault');
        expect(host.runtime.dispose).not.toHaveBeenCalled();
        client.notify('session/cancel', { sessionId: 'own-session' });
        expect(host.connection.send).toHaveBeenLastCalledWith({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'own-session' } });
        client.dispose();
    });

    it('rejects a different Vault while the same-Vault worker startup is still pending', async () => {
        const host = hostTransport();
        let finish!: (value: typeof host.runtime) => void;
        startHost.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const { client } = makeClient();
        const starting = client.ensureStarted('/vault');
        expect(client.ensureStarted('/vault')).toBe(starting);
        const other = client.ensureStarted('/another-vault');
        const assertion = expect(other).rejects.toThrow('different Vault');
        finish(host.runtime);
        await starting;
        await assertion;
        expect(startHost).toHaveBeenCalledTimes(1);
        client.dispose();
    });

    it.each(['node', 'agents'])('marks loaded sessions stale when %s configuration restarts a worker', async (setting) => {
        hostTransport();
        const { client, events } = makeClient();
        await client.ensureStarted('/vault');
        if (setting === 'node') client.setNodePath('/another/node');
        else client.setExtraArgs(['--agents', '{}']);
        expect(events.onExit).toHaveBeenCalledTimes(1);
        expect(client.running).toBe(false);
        await client.ensureStarted('/vault');
        expect(startHost).toHaveBeenCalledTimes(2);
        client.dispose();
    });
});

describe('标准 ACP 智能体（通用后端）', () => {
    async function startGeneric(cwd?: string) {
        const fakeProc = createFakeProc();
        mockedSpawn.mockReturnValue(fakeProc.proc as any);
        const events: AcpClientEvents = {
            onSessionUpdate: jest.fn(), onPermissionRequest: jest.fn(), onAgentNotification: jest.fn(), onModels: jest.fn(), onExit: jest.fn(),
        };
        const profile = createGenericProfile();
        profile.acpArgs = ['acp', '--name', 'a b'];
        const client = new AcpClient(events, profile);
        client.setCliPath('/opt/x/agent');
        client.setNodePath('/n/bin/node');
        const started = client.ensureStarted(cwd);
        fakeProc.emitJson({ jsonrpc: '2.0', id: 1, result: { agentCapabilities: { loadSession: true } } });
        await started;
        return { ...fakeProc, client, events, profile, sent: () => fakeProc.stdinWrites.map((l) => JSON.parse(l)) };
    }

    it('在 Vault 目录启动，PATH 带上智能体和 Node 的目录，并记下握手能力', async () => {
        const s = await startGeneric('/vault');
        const [command, args, options] = mockedSpawn.mock.calls[0] as any;
        expect([command, args, options.cwd, options.shell]).toEqual(['/opt/x/agent', ['acp', '--name', 'a b'], '/vault', false]);
        expect(options.env.PATH.startsWith('/opt/x:/n/bin:')).toBe(true);
        expect(s.profile.standard.restoreMethod).toBe('session/load');
    });

    it('Windows 上经 .cmd 启动时，带空格和特殊符号的参数要加引号', () => {
        const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
        Object.defineProperty(process, 'platform', { value: 'win32' });
        try {
            mockedSpawn.mockReturnValue(createFakeProc().proc as any);
            const profile = createGenericProfile();
            profile.acpArgs = ['acp', 'a b', 'x&y'];
            const client = new AcpClient(makeClient().events, profile);
            client.setCliPath('C:\\Program Files\\n\\kimi.cmd');
            void client.ensureStarted('C:\\vault').catch(() => {});
            const [command, args, options] = mockedSpawn.mock.calls[0] as any;
            expect([command, args, options.shell]).toEqual(['"C:\\Program Files\\n\\kimi.cmd"', ['acp', '"a b"', '"x&y"'], true]);
            client.dispose();
        } finally { Object.defineProperty(process, 'platform', platform); }
    });

    it('权限请求的 id 是字符串时原样应答', async () => {
        const s = await startGeneric();
        s.emitJson({ jsonrpc: '2.0', id: 'req-9', method: 'session/request_permission', params: { sessionId: 'x' } });
        const [localId] = (s.events.onPermissionRequest as jest.Mock).mock.calls[0];
        expect(typeof localId).toBe('number');
        s.client.respond(localId, { ok: 1 });
        s.emitJson({ jsonrpc: '2.0', id: 'req-10', method: 'fs/read_text_file', params: {} });
        expect(s.sent().slice(-2)).toEqual([
            { jsonrpc: '2.0', id: 'req-9', result: { ok: 1 } },
            { jsonrpc: '2.0', id: 'req-10', error: { code: -32601, message: 'client does not support fs/read_text_file' } },
        ]);
    });

    it('错误码 -32000 表示要登录', async () => {
        const s = await startGeneric();
        const p = s.client.request('session/new', {});
        s.emitJson({ jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'Sign in first' } });
        await expect(p).rejects.toMatchObject({ tier: 'auth-required' });
    });

    it('从 configOptions 读取模型列表', async () => {
        const s = await startGeneric();
        const p = s.client.request('session/new', {});
        s.emitJson({ jsonrpc: '2.0', id: 2, result: { sessionId: 'x', models: { availableModels: [{ modelId: 'old' }] },
            configOptions: [{ id: 'model', category: 'model', currentValue: 'a', options: [{ value: 'a', name: 'A' }] }] } });
        await p;
        expect(s.events.onModels).toHaveBeenCalledWith([{ id: 'a', name: 'A' }], 'a');
    });
});
