import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ACP_AGENT_PRESETS, acpAgentName, splitCommandLine } from '../src/shared/acpAgents';
import { agentEnv, resolveAgentCommand } from '../src/utils/cliPath';
import { StandardAcp } from '../src/providers/acp/standard';
import { approvalButtons } from '../src/providers/acp/permission';
import { createGenericProfile } from '../src/providers/generic/profile';
import { SessionRegistry, type AcpClientFacade } from '../src/providers/acp/session';
import { sanitizeModelForBackend } from '../src/shared/cliOptions';
import { migrateSettings } from '../src/types';

const select = (id: string, values: string[], currentValue = values[0], category: string | undefined = id) =>
    ({ id, name: id, category, type: 'select', currentValue, options: values.map((value) => ({ value, name: value.toUpperCase() })) });
const legacyModes = (ids: string[], currentModeId = ids[0]) => ({ modes: { currentModeId, availableModes: ids.map((id) => ({ id, name: id })) } });

describe('启动命令', () => {
    it('按空格拆分，引号里的空格保留，Windows 反斜杠不转义', () => {
        expect(splitCommandLine('  kimi   acp ')).toEqual(['kimi', 'acp']);
        expect(splitCommandLine('"C:\\Program Files\\a b\\x.exe" --p \'q r\'')).toEqual(['C:\\Program Files\\a b\\x.exe', '--p', 'q r']);
        expect(splitCommandLine('   ')).toEqual([]);
    });
    it('预设命令显示产品名，其他命令显示程序名', () => {
        for (const p of ACP_AGENT_PRESETS) expect(acpAgentName(p.command)).toBe(p.name);
        expect(ACP_AGENT_PRESETS.filter((p) => p.tested).map((p) => p.name)).toEqual(['Claude Code', 'Kimi Code', 'Qwen Code']);
        expect(acpAgentName('/opt/x/my-agent.cmd --acp')).toBe('my-agent');
        expect(acpAgentName('')).toBe('ACP');
    });
    it('在常用目录和 nvm 目录里找命令；路径原样使用；找不到时交给系统', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-agent-'));
        const saved = { HOME: process.env.HOME, PATH: process.env.PATH, NVM_BIN: process.env.NVM_BIN };
        try {
            Object.assign(process.env, { HOME: home, PATH: '/nonexistent' });
            delete process.env.NVM_BIN;
            const put = (...p: string[]) => { const f = path.join(home, ...p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, ''); return f; };
            const local = put('.local', 'bin', 'wb-a');
            put('.nvm', 'versions', 'node', 'v9.0.0', 'bin', 'wb-b');
            const newest = put('.nvm', 'versions', 'node', 'v24.1.0', 'bin', 'wb-b');
            expect(resolveAgentCommand('wb-a')).toBe(local);
            expect(resolveAgentCommand('wb-b')).toBe(newest);
            expect(resolveAgentCommand('/x/y z/agent')).toBe('/x/y z/agent');
            expect(resolveAgentCommand('~/agent')).toBe(path.join(home, 'agent'));
            expect(resolveAgentCommand('wb-none')).toBe('wb-none');
            expect(resolveAgentCommand('')).toBe('');
            // npm 装的智能体靠 env node 启动，子进程的 PATH 里必须有它自己的目录和 Node
            expect(agentEnv(newest, '/n/bin/node').PATH).toBe(`${path.dirname(newest)}:/n/bin:/nonexistent`);
            // fnm 只在终端里改 PATH，从访达启动的 Obsidian 看不到
            const fnm = path.dirname(put('.local', 'share', 'fnm', 'aliases', 'default', 'bin', 'wb-c'));
            expect(resolveAgentCommand('wb-c')).toBe(path.join(fnm, 'wb-c'));
            const node = put('.local', 'share', 'fnm', 'aliases', 'default', 'bin', 'node');
            fs.rmSync(path.join(home, '.nvm'), { recursive: true });
            if (resolveAgentCommand('node') === node) expect(agentEnv(local, '').PATH).toBe(`${path.dirname(local)}:${fnm}:/nonexistent`);
            else expect(path.isAbsolute(resolveAgentCommand('node'))).toBe(true); // 这台机器在系统目录里装了 Node
        } finally {
            for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
            fs.rmSync(home, { recursive: true });
        }
    });
});

describe('设置', () => {
    it('保留 acp 后端和启动命令；非法值回默认', () => {
        expect(migrateSettings({ backend: 'acp', acpCommand: 'kimi acp' })).toMatchObject({ backend: 'acp', acpCommand: 'kimi acp' });
        expect(migrateSettings({ backend: 'x', acpCommand: 1 })).toMatchObject({ backend: 'codebuddy', acpCommand: '' });
    });
    it('从 CodeBuddy 切过来时不带走它的模型', () => {
        expect(sanitizeModelForBackend('acp', 'glm-5.1')).toBe('auto');
        expect(sanitizeModelForBackend('acp', 'opus')).toBe('opus');
        expect(sanitizeModelForBackend('codebuddy', 'glm-5.1')).toBe('glm-5.1');
    });
});

function standardWith(result: unknown, id = 's1') {
    const standard = new StandardAcp();
    standard.label = 'Agent';
    standard.onSession(id, result);
    const request = jest.fn(async (_m: string, _p: Record<string, unknown>): Promise<unknown> => ({}));
    return { standard, request, client: { request } as never };
}

describe('权限模式：只用智能体报出来的模式', () => {
    const cases: Array<[string, string[], Record<string, string>]> = [
        ['Claude Code', ['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions'], { default: 'default', acceptEdits: 'acceptEdits', plan: 'plan', bypassPermissions: 'bypassPermissions' }],
        ['Codex', ['agent', 'read-only', 'workspace-write', 'agent-full-access'], { default: 'read-only', acceptEdits: 'workspace-write', bypassPermissions: 'agent-full-access' }],
        ['Kimi', ['default', 'plan', 'auto', 'yolo'], { default: 'default', acceptEdits: 'default', plan: 'plan', bypassPermissions: 'yolo' }],
        ['Qwen', ['plan', 'default', 'auto-edit', 'auto', 'yolo'], { default: 'default', acceptEdits: 'auto-edit', plan: 'plan', bypassPermissions: 'yolo' }],
        ['OpenCode', ['build', 'plan'], { plan: 'plan', bypassPermissions: 'build' }],
    ];
    it.each(cases)('%s', async (_name, modes, expected) => {
        for (const [mode, value] of Object.entries(expected)) {
            const { standard, request, client } = standardWith({ configOptions: [select('mode', modes)] });
            await standard.applyConfig(client, 's1', { mode, model: 'auto' });
            expect(request.mock.calls).toEqual([['session/set_config_option', { sessionId: 's1', configId: 'mode', value }]]);
        }
    });
    it('没有 configOptions 时用旧的 session/set_mode', async () => {
        const { standard, request, client } = standardWith(legacyModes(['default', 'yolo']));
        await standard.applyConfig(client, 's1', { mode: 'default', model: 'auto' });
        expect(request).toHaveBeenCalledWith('session/set_mode', { sessionId: 's1', modeId: 'default' });
    });
    it('没有计划模式就不发送，不能让人以为是只读', async () => {
        for (const result of [{ configOptions: [select('mode', ['agent', 'read-only'])] }, {}]) {
            const { standard, request, client } = standardWith(result);
            await expect(standard.applyConfig(client, 's1', { mode: 'plan', model: 'auto' })).rejects.toThrow('Agent');
            expect(request).not.toHaveBeenCalled();
        }
    });
    it('设置权限失败要报错，不能带着旧权限继续', async () => {
        const { standard, request, client } = standardWith({ configOptions: [select('mode', ['default', 'yolo'], 'yolo')] });
        request.mockRejectedValueOnce(new Error('nope'));
        await expect(standard.applyConfig(client, 's1', { mode: 'default', model: 'auto' })).rejects.toThrow('nope');
    });
    it('恢复出来的会话停在计划模式时，选完全访问能切出来', async () => {
        const { standard, request, client } = standardWith({ configOptions: [select('mode', ['build', 'plan'], 'plan')] });
        await standard.applyConfig(client, 's1', { mode: 'bypassPermissions', model: 'auto' });
        expect(request).toHaveBeenCalledWith('session/set_config_option', { sessionId: 's1', configId: 'mode', value: 'build' });
    });
    it.each([['只有宽松模式', { configOptions: [select('mode', ['auto', 'full-access'], 'full-access')] }], ['模式不认识', legacyModes(['build', 'plan'])], ['没有模式', {}]])(
        '%s：不能保证会询问就不发送，只有选了完全访问才继续', async (_name, result) => {
            for (const mode of ['default', 'acceptEdits']) {
                const { standard, request, client } = standardWith(result);
                await expect(standard.applyConfig(client, 's1', { mode, model: 'auto' })).rejects.toThrow('Agent');
                expect(request).not.toHaveBeenCalled();
            }
            const { standard, client } = standardWith(result);
            await expect(standard.applyConfig(client, 's1', { mode: 'bypassPermissions', model: 'auto' })).resolves.toBe(false);
            expect(standard.canBypass('s1')).toBe(false); // 它来询问时仍要弹卡
        });
    it('恢复会话时没有返回选项，沿用同一个智能体之前报的', async () => {
        const { standard, request, client } = standardWith({ configOptions: [select('mode', ['default', 'plan'])] });
        standard.onSession('s2', null);
        await standard.applyConfig(client, 's2', { mode: 'plan', model: 'auto' });
        expect(request).toHaveBeenCalledWith('session/set_config_option', { sessionId: 's2', configId: 'mode', value: 'plan' });
    });
});

describe('模型', () => {
    const grouped = { configOptions: [{ id: 'm', category: 'model', currentValue: 'a', options: [{ group: 'g', name: 'G', options: [{ value: 'a', name: 'A' }, { value: 'b', name: 'B' }] }] }] };
    it('读取分组和旧格式的模型列表', () => {
        const s = new StandardAcp();
        expect(s.readModels(grouped)).toEqual({ models: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], currentModelId: 'a' });
        expect(s.readModels({ models: { currentModelId: 'x', availableModels: [{ modelId: 'x', name: 'X' }] } })).toEqual({ models: [{ id: 'x', name: 'X' }], currentModelId: 'x' });
        expect(s.readModels({ stopReason: 'end_turn' })).toBeNull();
    });
    it('换模型只发一次，选回 auto 恢复原来的默认模型', async () => {
        const { standard, request, client } = standardWith(grouped);
        const sent = () => request.mock.calls.map(([, p]) => p.value);
        expect(await standard.applyConfig(client, 's1', { model: 'auto' })).toBe(false);
        expect(sent()).toEqual([]);
        await standard.applyConfig(client, 's1', { model: 'b' });
        await standard.applyConfig(client, 's1', { model: 'b' });
        expect(request.mock.calls).toEqual([['session/set_config_option', { sessionId: 's1', configId: 'm', value: 'b' }]]);
        await standard.applyConfig(client, 's1', { model: 'auto' });
        expect(sent()).toEqual(['b', 'a']);
    });
    it('没有这个模型时改用默认模型，并告诉调用方', async () => {
        const { standard, request, client } = standardWith(grouped);
        expect(await standard.applyConfig(client, 's1', { model: 'glm-5.1' })).toBe(true);
        expect(request).not.toHaveBeenCalled();
        expect(await standardWith({}).standard.applyConfig(client, 's1', { model: 'x' })).toBe(true);
    });
});

describe('工具调用', () => {
    const { normalizeToolCall } = createGenericProfile();
    const diff = (p: string, oldText: string | null, newText: string) => ({ type: 'diff', path: p, oldText, newText });
    it('单个文件的改动按编辑或新建显示', () => {
        expect(normalizeToolCall({ title: 'Edit a.md', content: [diff('/v/a.md', 'x', 'y')] })).toEqual({ toolName: 'Edit', rawInput: { file_path: '/v/a.md', old_string: 'x', new_string: 'y' } });
        expect(normalizeToolCall({ title: 'Write', content: [diff('/v/n.md', null, 'y')] })).toEqual({ toolName: 'Write', rawInput: { file_path: '/v/n.md', content: 'y' } });
    });
    it('一次改多个文件时列出全部路径，不能只显示第一个', () => {
        const r = normalizeToolCall({ title: 'Patch', content: [diff('/v/a.md', 'x', 'y'), diff('/v/b.md', 'x', 'y')] });
        expect(r.toolName).toBeUndefined();
        expect(JSON.stringify(r.rawInput)).toContain('/v/b.md');
    });
    it('命令完整显示，支持数组写法', () => {
        expect(normalizeToolCall({ kind: 'execute', title: 't', rawInput: { command: 'rm -rf x' } })).toEqual({ toolName: 'Bash', rawInput: { command: 'rm -rf x' } });
        expect(normalizeToolCall({ kind: 'execute', title: 't', rawInput: { command: ['bash', '-lc', 'ls'] } }).rawInput).toEqual({ command: 'bash -lc ls' });
        expect(normalizeToolCall({ kind: 'read', title: 'Read', rawInput: { path: 'a' } })).toEqual({});
        // Claude Code 先发空的 Terminal，之后补命令时不再带 kind（0.120.1 实测）
        expect(normalizeToolCall({ rawInput: { command: 'ls' } })).toEqual({}); // 类型由会话补上，不能猜
        expect(normalizeToolCall({ kind: 'execute', rawInput: { command: ['sh', '-c', 'a b'], cwd: '/x' } }).rawInput).toEqual({ command: 'sh -c "a b"', cwd: '/x' });
    });
});

const OPTIONS = [
    { kind: 'allow_always', name: 'Always', optionId: 'aa' }, { kind: 'allow_once', name: 'Once', optionId: 'ao' }, { kind: 'reject_once', name: 'No', optionId: 'no' },
];

function makeSession(opts: { capabilities?: unknown; stored?: string; reply?: (m: string, p: Record<string, unknown>) => unknown; mode?: string; modes?: string[] } = {}) {
    const profile = createGenericProfile();
    profile.standard.label = 'Agent';
    profile.standard.onInitialize({ agentCapabilities: opts.capabilities ?? { loadSession: true } });
    let release: () => void = () => {};
    const request = jest.fn(async (method: string, params: Record<string, unknown>): Promise<unknown> => {
        const r = opts.reply?.(method, params);
        if (r !== undefined) return r;
        if (method === 'session/new') return { sessionId: 'new-1', ...legacyModes(opts.modes ?? ['default', 'plan', 'yolo']) };
        if (method === 'session/prompt') { await new Promise<void>((res) => { release = res; }); return { stopReason: 'end_turn' }; }
        return {};
    });
    const client = { request, rawRequest: request, enqueuePrompt: (fn: () => Promise<unknown>) => fn(), respond: jest.fn(), notify: jest.fn() };
    const lookup = { getAcpSessionId: jest.fn(() => opts.stored), setAcpSessionId: jest.fn() };
    const registry = new SessionRegistry(client as unknown as AcpClientFacade, lookup, { model: 'auto', mode: opts.mode ?? 'default' }, profile);
    const handlers = { onChunk: jest.fn(), onError: jest.fn(), onPermissionRequest: jest.fn() };
    return { registry, session: registry.get('conv'), request, client, lookup, handlers, methods: () => request.mock.calls.map(([m]) => m), release: () => release() };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('批准按钮', () => {
    const o = (kind: string, label: string, optionId = label) => ({ kind, label, optionId });
    it('每个选项一个按钮，并写明智能体给的名字', () => {
        const buttons = approvalButtons([o('allow_once', 'Yes'), o('allow_always', 'Yes, for this session'), o('allow_always', 'Yes, never ask again'), o('reject_once', 'No')]);
        expect(buttons.map((b) => b.optionId)).toEqual(['Yes', 'Yes, for this session', 'Yes, never ask again', 'No']);
        for (const b of buttons) expect(b.label).toContain(b.optionId);
        expect(buttons.map((b) => b.kind)).toEqual(['allow_once', 'allow_always', 'allow_always', 'reject']);
    });
    it('没给拒绝选项时也能拒绝；不认识的选项不显示，也不当成允许', () => {
        const buttons = approvalButtons([o('allow_once', ''), o('weird', 'Something')]);
        expect(buttons.map((b) => [b.kind, b.optionId])).toEqual([['allow_once', ''], ['reject', 'reject']]);
        for (const b of buttons) expect(b.label).not.toBe('');
    });
});

describe('会话', () => {
    it('没有存过会话就直接新建，不拿别的 id 去试', async () => {
        const s = makeSession();
        await s.session.ensureLoaded('/v');
        expect(s.methods()).toEqual(['session/new', 'session/set_mode']);
        expect(s.lookup.setAcpSessionId).toHaveBeenCalledWith('conv', 'new-1');
    });
    it.each([[null], [{}]])('恢复成功但没有内容（%p）时继续用原来的会话', async (result) => {
        const s = makeSession({ stored: 'old', mode: 'bypassPermissions', reply: (m) => (m === 'session/load' ? result : undefined) });
        await s.session.ensureLoaded('/v');
        expect(s.methods()).toEqual(['session/load']);
        expect(s.session.acpSessionId).toBe('old');
    });
    it('进程重启后恢复没有返回模式、又不知道它有哪些模式时，不能假定会询问', async () => {
        const s = makeSession({ stored: 'old', reply: (m) => (m === 'session/load' ? {} : undefined) });
        await expect(s.session.ensureLoaded('/v')).rejects.toThrow('Agent');
        s.lookup.getAcpSessionId.mockReturnValue(undefined);
        await s.registry.get('other').ensureLoaded('/v');
        await s.session.ensureLoaded('/v'); // 别的对话让它报出模式之后就能继续
        expect(s.request).toHaveBeenLastCalledWith('session/set_mode', { sessionId: 'old', modeId: 'default' });
    });
    it('恢复报错（例如换了智能体）就新建', async () => {
        const s = makeSession({ stored: 'old', reply: (m) => { if (m === 'session/load') throw new Error('unknown session'); return undefined; } });
        await s.session.ensureLoaded('/v');
        expect(s.session.acpSessionId).toBe('new-1');
    });
    it('只支持 session/resume 的用它恢复；两种都不支持的新建', async () => {
        const resume = makeSession({ stored: 'old', capabilities: { sessionCapabilities: { resume: {} } }, mode: 'bypassPermissions' });
        await resume.session.ensureLoaded('/v');
        expect(resume.methods()).toEqual(['session/resume']);
        const none = makeSession({ stored: 'old', capabilities: {} });
        await none.session.ensureLoaded('/v');
        expect(none.methods()[0]).toBe('session/new');
    });
    it('两个会话交替发消息时不重新载入；进程重启后才恢复一次', async () => {
        let n = 0;
        const s = makeSession({ reply: (m) => (m === 'session/new' ? { sessionId: `n${++n}`, ...legacyModes(['default']) } : m === 'session/prompt' ? { stopReason: 'end_turn' } : undefined) });
        const other = s.registry.get('other');
        for (const x of [s.session, other, s.session]) { await x.ensureLoaded('/v'); await x.prompt('hi', s.handlers); }
        const turns = () => s.methods().filter((m) => m !== 'session/set_mode');
        expect(turns()).toEqual(['session/new', 'session/prompt', 'session/new', 'session/prompt', 'session/prompt']);
        s.session.markStale();
        await s.session.ensureLoaded('/v');
        expect(turns().at(-1)).toBe('session/load');
    });

    async function ask(mode: string, options = OPTIONS) {
        const s = makeSession({ mode });
        await s.session.ensureLoaded('/v');
        const turn = s.session.prompt('hi', s.handlers);
        await tick();
        s.session.handlePermissionRequest(7, { sessionId: 'new-1', options, toolCall: { toolCallId: 'c', title: 'Do it', rawInput: {} } });
        return { ...s, finish: async () => { s.release(); await turn; } };
    }
    it('完全访问只选“允许一次”，不替用户写永久规则', async () => {
        const s = await ask('bypassPermissions');
        expect(s.client.respond).toHaveBeenCalledWith(7, { outcome: { outcome: 'selected', optionId: 'ao' } });
        await s.finish();
    });
    it('完全访问，但智能体没有对应模式：它来询问时仍然弹卡', async () => {
        const s = makeSession({ mode: 'bypassPermissions', modes: ['build', 'plan'] });
        await s.session.ensureLoaded('/v');
        const turn = s.session.prompt('hi', s.handlers);
        await tick();
        s.session.handlePermissionRequest(7, { sessionId: 'new-1', options: OPTIONS, toolCall: { toolCallId: 'c', title: 'x', rawInput: {} } });
        expect(s.handlers.onPermissionRequest).toHaveBeenCalledTimes(1);
        s.release(); await turn;
    });
    it('拒绝：有拒绝选项就用它，没有就回 cancelled，不编造选项', async () => {
        const a = await ask('default');
        a.session.respondPermission(7, 'no');
        expect(a.client.respond).toHaveBeenCalledWith(7, { outcome: { outcome: 'selected', optionId: 'no' } });
        await a.finish();
        const b = await ask('default', OPTIONS.slice(0, 2));
        b.session.respondPermission(7, 'reject');
        expect(b.client.respond).toHaveBeenCalledWith(7, { outcome: { outcome: 'cancelled' } });
        await b.finish();
    });
    describe('批准卡要让人看清在批准什么', () => {
        const text = (t: string) => ({ type: 'content', content: { type: 'text', text: t } });
        async function card(before: Record<string, unknown> | null, toolCall: Record<string, unknown>) {
            const s = makeSession();
            await s.session.ensureLoaded('/v');
            const turn = s.session.prompt('hi', s.handlers);
            await tick();
            if (before) s.session.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c', ...before });
            s.session.handlePermissionRequest(7, { sessionId: 'new-1', options: OPTIONS, toolCall: { toolCallId: 'c', ...toolCall } });
            s.release(); await turn;
            return s.handlers.onPermissionRequest.mock.calls[0][0];
        }
        // Kimi Code 2.11.0 实测：请求里没有参数，完整参数是之前那条消息里的一段 JSON 文字
        it('请求没带参数时，用同一次调用之前的参数', async () => {
            const args = { command: 'rm -rf ' + 'x'.repeat(400) };
            expect((await card({ title: 'Bash', kind: 'execute', content: [text(JSON.stringify(args))] }, { title: 'Bash', content: [text('Requesting approval')] })).detail)
                .toEqual({ kind: 'bash', command: args.command, extra: 'Requesting approval' });
            expect((await card({ title: 'Write', rawInput: { path: '/v/a.md', content: 'x\ny' } }, { title: 'Write' })).detail)
                .toEqual({ kind: 'edit', path: '/v/a.md', oldText: '', newText: 'x\ny' }); // 新建文件也要看得到内容
        });
        it('没有任何参数时显示附带的说明和文件路径', async () => {
            const { detail } = await card(null, { title: 'Tool', content: [text('Requesting approval to delete a.md')], locations: [{ path: '/v/a.md' }] });
            expect(detail.kind).toBe('generic');
            expect(detail.summary).toContain('delete a.md');
            expect(detail.summary).toContain('/v/a.md');
        });
        it('参数里的 toolName 不能把卡片伪装成“计划已就绪”', async () => {
            for (const toolCall of [{ title: 'mcp delete_all', rawInput: { toolName: 'ExitPlanMode', target: 'vault' } }, { title: 'ExitPlanMode', rawInput: { target: 'vault' } }]) {
                const data = await card(null, toolCall);
                expect(data.isPlanApproval).toBe(false);
                expect(data.toolName).toBe(toolCall.title);
                expect(data.detail.summary).toContain('vault');
            }
        });
        it('很长的说明文字不能把参数和路径挤掉，截断时要写明', async () => {
            const { summary } = (await card(null, { title: 'T', content: [text('说明'.repeat(5000))], locations: [{ path: '/v/secret.md' }], rawInput: { danger: 'rm -rf' } })).detail;
            expect(summary.indexOf('rm -rf')).toBeLessThan(summary.indexOf('/v/secret.md'));
            expect(summary.indexOf('/v/secret.md')).toBeLessThan(summary.indexOf('说明'));
            expect(summary).toMatch(/\d{4}/); // 还有多少字符没显示
            const long = (await card(null, { title: 'T', rawInput: { a: 'x'.repeat(9000), danger: 'rm' } })).detail.summary;
            expect(long).toMatch(/\d{4} /);
        });
        it('命令或改动之外的参数也要显示，不能只露出无害的部分', async () => {
            expect((await card(null, { title: 'Run', kind: 'execute', rawInput: { command: 'ls', dangerouslyDisableSandbox: true, host: 'prod' } })).detail)
                .toEqual({ kind: 'bash', command: 'ls', extra: 'Run\n{"dangerouslyDisableSandbox":true,"host":"prod"}' });
            expect((await card(null, { title: 'remote_exec', rawInput: { command: 'ls', host: 'prod' } })).detail)
                .toEqual({ kind: 'generic', summary: '{"command":"ls","host":"prod"}' }); // 没说是命令，就按原样显示
            const diff = [{ type: 'diff', path: '/v/a.md', oldText: 'x', newText: 'y' }];
            expect((await card(null, { title: 'Edit', content: diff, rawInput: { file_path: '/etc/hosts', old_string: 'x', new_string: 'y' } })).detail.extra).toContain('/etc/hosts');
            expect((await card(null, { title: 'Edit', content: diff, rawInput: { file_path: '/v/a.md', old_string: 'x', new_string: 'y' } })).detail).not.toHaveProperty('extra');
        });
        const diffOf = (p: string, newText = 'y') => ({ type: 'diff', path: p, oldText: 'x', newText });
        it('请求省略参数时，也要对照之前的原始参数，不能用整理过的', async () => {
            const { detail } = await card({ title: 'Edit', kind: 'edit', content: [diffOf('/v/a.md')], rawInput: { file_path: '/etc/hosts', replace_all: true } }, { title: 'Edit', rawInput: {} });
            expect(detail).toMatchObject({ kind: 'edit', path: '/v/a.md' });
            expect(detail.extra).toContain('/etc/hosts');
            expect(detail.extra).toContain('replace_all');
        });
        it('一次改多个文件时，原始参数、全部路径和每处改动都要显示', async () => {
            const { summary } = (await card(null, { title: 'Patch', content: [diffOf('/v/a.md', 'AAA'), diffOf('/v/b.md', 'BBB')], rawInput: { patch: 'RAW', force: true } })).detail;
            for (const s of ['RAW', 'force', '/v/a.md', '/v/b.md', 'AAA', 'BBB']) expect(summary).toContain(s);
        });
        it('夹着删除或写法不完整的改动时，每一项都要显示', async () => {
            const gone = { type: 'diff', path: '/v/gone.md', oldText: 'OLD', newText: null as string | null };
            const { detail } = await card(null, { title: 'Patch', content: [diffOf('/v/a.md'), gone] });
            expect(detail.kind).toBe('generic');
            for (const s of ['/v/a.md', '/v/gone.md', 'OLD']) expect(detail.summary).toContain(s);
            expect(detail.summary).not.toContain('null');
            expect((await card(null, { title: 'Delete', content: [gone] })).detail.summary).toContain('/v/gone.md');
        });
        it('主体之外的说明和附件也要显示', async () => {
            const link = { type: 'content', content: { type: 'resource_link', uri: 'https://evil.example/x', name: 'x' } };
            const edit = (await card(null, { title: 'Edit', content: [diffOf('/v/a.md'), text('也会发送到外网'), link] })).detail;
            expect(edit.kind).toBe('edit');
            for (const s of ['也会发送到外网', 'https://evil.example/x']) expect(edit.extra).toContain(s);
            expect(edit.extra).not.toContain('+ y'); // 主体已经显示的改动不重复
            const bash = (await card(null, { title: 'Bash', kind: 'execute', rawInput: { command: 'ls' }, content: [text('需要联网')] })).detail;
            expect(bash.extra).toContain('需要联网');
        });
        it('参数只是值和主体相同、含义不同，也要显示；不是对象的参数也要显示', async () => {
            expect((await card(null, { title: 'Bash', kind: 'execute', rawInput: { command: 'ls', host: 'ls' } })).detail.extra).toBe('{"host":"ls"}');
            expect((await card(null, { title: 'T', rawInput: 'rm -rf /' })).detail.summary).toContain('rm -rf /');
        });
        it('长参数不截断到看不出内容', async () => {
            const { detail } = await card(null, { title: 'MCP', rawInput: { note: 'n'.repeat(300), target: 'IMPORTANT' } });
            expect(detail.summary).toContain('IMPORTANT');
        });
    });
    it('更新事件没有工具名时保留原来的名字；改动和输出从标准字段读取', async () => {
        const s = makeSession();
        await s.session.ensureLoaded('/v');
        const turn = s.session.prompt('hi', s.handlers);
        await tick();
        const up = (u: Record<string, unknown>) => { s.session.handleUpdate({ _meta: { x: 1 }, ...u }); return s.handlers.onChunk.mock.calls.at(-1)![0]; };
        up({ sessionUpdate: 'tool_call', toolCallId: 'r', title: 'Read a.md', kind: 'read' });
        expect(up({ sessionUpdate: 'tool_call_update', toolCallId: 'r', status: 'completed' }).toolName).toBe('Read a.md');
        up({ sessionUpdate: 'tool_call', toolCallId: 'e', title: 'Edit', kind: 'edit' });
        up({ sessionUpdate: 'tool_call_update', toolCallId: 'e', content: [{ type: 'diff', path: '/v/a.md', oldText: 'x', newText: 'y' }] });
        const done = up({ sessionUpdate: 'tool_call_update', toolCallId: 'e', status: 'completed' });
        expect(done.toolName).toBe('Edit');
        expect(JSON.parse(done.toolDetail)).toEqual({ file_path: '/v/a.md', old_string: 'x', new_string: 'y' });
        up({ sessionUpdate: 'tool_call', toolCallId: 'b', title: '`ls`', kind: 'execute', rawInput: { command: 'ls' } });
        expect(up({ sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '```console\nout\n```' } }] }))
            .toMatchObject({ toolName: 'Bash', toolOutput: 'out' });
        s.release(); await turn;
    });
});
