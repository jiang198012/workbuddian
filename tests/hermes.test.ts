import { HermesHttpProvider } from '../src/providers/hermes/httpProvider';
import { setLang } from '../src/i18n';
import { mkdtempSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

// fetch mock:模拟 OpenAI SSE 流式响应
function sseResponse(chunks: string[]): Response {
    const lines = chunks.map((c) => `data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`).join('');
    const body = `${lines}data: [DONE]\n\n`;
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

describe('HermesHttpProvider (MVP)', () => {
    it('parses SSE stream into text chunks', async () => {
        const p = new HermesHttpProvider();
        p.setGateway('http://127.0.0.1:8642', 'test-key');
        globalThis.fetch = jest.fn().mockResolvedValue(sseResponse(['你好', '，世界'])) as unknown as typeof fetch;
        const out: string[] = [];
        for await (const chunk of p.sendMessage('k', 'hi')) {
            if (chunk.type === 'text') out.push(chunk.content);
        }
        expect(out).toEqual(['你好', '，世界']);
    });

    it('uses the per-conversation model override for a request', async () => {
        const p = new HermesHttpProvider();
        globalThis.fetch = jest.fn().mockResolvedValue(sseResponse(['ok'])) as unknown as typeof fetch;
        for await (const _ of p.sendMessage('k', 'hi', undefined, undefined, undefined, undefined, undefined, { model: 'custom-model' })) { /* drain */ }
        const init = (globalThis.fetch as jest.Mock).mock.calls[0][1] as { body: string };
        expect(JSON.parse(init.body).model).toBe('custom-model');
    });

    it('Gateway 地址留空时，连接本机 Hermes 配置里的地址', async () => {
        const home = mkdtempSync(join(tmpdir(), 'hermes-http-'));
        writeFileSync(join(home, '.env'), 'API_SERVER_HOST=0.0.0.0\nAPI_SERVER_PORT=9100\n');
        const previous = process.env.HERMES_HOME;
        process.env.HERMES_HOME = home;
        try {
            const p = new HermesHttpProvider();
            const fetchMock = jest.fn().mockImplementation(async () => new Response('{}', { status: 200 }));
            globalThis.fetch = fetchMock as unknown as typeof fetch;
            p.setGateway('', '');
            expect(await p.testConnection()).toEqual({ ok: true });
            expect(fetchMock.mock.calls.map((c) => c[0] as string)).toContain('http://127.0.0.1:9100/v1/models');
            expect(fetchMock.mock.calls.every((c) => (c[0] as string).startsWith('http://127.0.0.1:9100/'))).toBe(true);
        } finally {
            if (previous === undefined) delete process.env.HERMES_HOME; else process.env.HERMES_HOME = previous;
        }
    });

    it('throws on HTTP error', async () => {
        const p = new HermesHttpProvider();
        globalThis.fetch = jest.fn().mockResolvedValue(new Response('unauthorized', { status: 401 })) as unknown as typeof fetch;
        await expect((async () => { for await (const _ of p.sendMessage('k', 'x')) { /* drain */ } })()).rejects.toThrow('401');
    });

    it('cancel aborts in-flight request', async () => {
        const p = new HermesHttpProvider();
        // mock fetch 尊重 abort 信号:signal abort 时 reject
        globalThis.fetch = jest.fn().mockImplementation((_url: string, init?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        })) as unknown as typeof fetch;
        const gen = p.sendMessage('k', 'x');
        const first = gen.next();
        p.cancel();
        const r = await first;
        expect(r.value?.type).toBe('done'); // abort 后 yield done chunk 收尾
        expect((await gen.next()).done).toBe(true); // 完成生成器，执行 finally 清除超时器
    });

    it('cancel(key) aborts only that conversation while another panel is also streaming', async () => {
        const p = new HermesHttpProvider();
        const signals: AbortSignal[] = [];
        const endAll: Array<() => void> = [];
        globalThis.fetch = jest.fn().mockImplementation((_url: string, init: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
            const end = () => reject(new DOMException('Aborted', 'AbortError'));
            signals.push(init.signal);
            endAll.push(end);
            init.signal.addEventListener('abort', end);
        })) as unknown as typeof fetch;
        const sidebar = p.sendMessage('sidebar', 'x');
        const main = p.sendMessage('main', 'y');
        const turns = [sidebar.next(), main.next()];
        const aborted = () => signals.map((s) => s.aborted);
        try {
            p.cancel('idle');
            expect(aborted()).toEqual([false, false]);
            p.cancel('sidebar');
            expect(aborted()).toEqual([true, false]);
            await turns[0];
            await sidebar.next(); // 侧边栏收尾后，主面板仍然能停止
            p.cancel('main');
            expect(aborted()).toEqual([true, true]);
        } finally {
            endAll.forEach((end) => end()); // 断言失败时也要结束请求并清掉超时器
            await sidebar.return(undefined);
            await main.return(undefined);
        }
    });

    it('cancel(key) aborts every request of the same conversation', async () => {
        const p = new HermesHttpProvider();
        const signals: AbortSignal[] = [];
        const endAll: Array<() => void> = [];
        globalThis.fetch = jest.fn().mockImplementation((_url: string, init: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
            const end = () => reject(new DOMException('Aborted', 'AbortError'));
            signals.push(init.signal);
            endAll.push(end);
            init.signal.addEventListener('abort', end);
        })) as unknown as typeof fetch;
        const first = p.sendMessage('same', 'x');
        const second = p.sendMessage('same', 'y');
        const turns = [first.next(), second.next()];
        p.cancel('same');
        const aborted = signals.map((s) => s.aborted);
        endAll.forEach((end) => end()); // 先收尾再断言，失败时也不留下超时器
        await Promise.all(turns);
        await first.return(undefined);
        await second.return(undefined);
        expect(aborted).toEqual([true, true]);
    });

    it('lists models from the current provider instead of the first provider with models', async () => {
        const p = new HermesHttpProvider();
        globalThis.fetch = jest.fn().mockResolvedValue(new Response(JSON.stringify({
            model: 'deepseek-flash', provider: 'deepseek-hermes',
            providers: [
                { slug: 'copilot', is_current: false, authenticated: true, models: ['gpt-5.6-sol', 'claude-opus-5'] },
                { slug: 'deepseek', is_current: false, authenticated: true, models: ['deepseek-flash', 'deepseek-v4-pro'] },
                { slug: 'kimi-for-coding', is_current: false, authenticated: true, models: ['kimi-k3'] },
            ],
        }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
        await expect(p.listModels()).resolves.toEqual(['deepseek-flash', 'deepseek-v4-pro']);
    });

    it('prefers is_current provider when the gateway exposes it', async () => {
        const p = new HermesHttpProvider();
        globalThis.fetch = jest.fn().mockResolvedValue(new Response(JSON.stringify({
            model: 'x', provider: '',
            providers: [
                { slug: 'copilot', is_current: false, models: ['gpt-5.6-sol'] },
                { slug: 'deepseek', is_current: true, models: ['deepseek-flash'] },
            ],
        }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
        await expect(p.listModels()).resolves.toEqual(['deepseek-flash']);
    });

    it('falls back to the top-level current model when no provider entry matches', async () => {
        const p = new HermesHttpProvider();
        globalThis.fetch = jest.fn().mockResolvedValue(new Response(JSON.stringify({
            model: 'deepseek-flash', provider: 'custom-profile',
            providers: [{ slug: 'copilot', is_current: false, models: ['gpt-5.6-sol'] }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
        await expect(p.listModels()).resolves.toEqual(['deepseek-flash']);
    });

    it('testConnection ok on 200', async () => {
        const p = new HermesHttpProvider();
        globalThis.fetch = jest.fn().mockResolvedValue(new Response('{"data":[]}', { status: 200 })) as unknown as typeof fetch;
        expect((await p.testConnection()).ok).toBe(true);
    });

    it('testConnection 401 reports key mismatch', async () => {
        const p = new HermesHttpProvider();
        globalThis.fetch = jest.fn().mockResolvedValue(new Response('{}', { status: 401 })) as unknown as typeof fetch;
        const r = await p.testConnection();
        expect(r.ok).toBe(false);
        expect(r.error).toContain('401');
    });

    it('finishes as soon as [DONE] arrives even if the connection stays open (WB-22)', async () => {
        const p = new HermesHttpProvider();
        let reads = 0;
        globalThis.fetch = jest.fn().mockResolvedValue({
            ok: true,
            body: { getReader: () => ({
                cancel: async () => {},
                read: async () => {
                    reads++;
                    if (reads > 1) return new Promise(() => { /* 连接一直不关 */ });
                    return { done: false, value: new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n') };
                },
            }) },
        }) as unknown as typeof fetch;
        const out: string[] = [];
        const drained = (async () => { for await (const c of p.sendMessage('k', 'x')) out.push(c.type); return 'finished'; })();
        await expect(Promise.race([drained, new Promise((r) => setTimeout(() => r('hung'), 200))])).resolves.toBe('finished');
        expect(out).toEqual(['text', 'done']);
    });

    it('cancel only stops the named conversation, and a finished request does not disable it (WB-26)', async () => {
        const p = new HermesHttpProvider();
        const signals: AbortSignal[] = [];
        globalThis.fetch = jest.fn().mockImplementation((_url: string, init?: { signal?: AbortSignal }) => new Promise((resolve, reject) => {
            signals.push(init!.signal!);
            if (signals.length === 3) { resolve(sseResponse(['标题'])); return; }
            init!.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        })) as unknown as typeof fetch;
        const a = p.sendMessage('a', 'x'); const firstA = a.next();
        const b = p.sendMessage('b', 'x'); const firstB = b.next();
        for await (const _ of p.sendMessage('title', 'x')) { /* 自动标题先结束 */ }
        p.cancel('a');
        expect(signals.map((s) => s.aborted)).toEqual([true, false, false]);
        p.cancel('b');
        expect(signals[1].aborted).toBe(true);
        await Promise.all([firstA, firstB]); await a.next(); await b.next();
    });

    it('localizes the unsupported fork message (WB-24)', async () => {
        setLang('en');
        try { await expect(new HermesHttpProvider().forkSession('k', 'n')).rejects.toThrow(/not support/i); }
        finally { setLang('zh'); }
    });
});
