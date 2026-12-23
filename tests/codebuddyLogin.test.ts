import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { spawn } from 'child_process';
import {
    codebuddyLoginSupport, exchangeLoginToken, parseLoginServerOutput, signOutCodebuddy, startCodebuddyLoginServer,
    waitForCodebuddyLogin,
} from '../src/shared/codebuddyLogin';

jest.mock('child_process', () => ({ ...jest.requireActual('child_process'), spawn: jest.fn() }));

describe('CodeBuddy 一键登录', () => {
    it('从 CLI 输出解析 endpoint / Web UI（容忍 ANSI 颜色）', () => {
        const output = [
            '\x1b[36m',
            '  CodeBuddy Code HTTP Server',
            '',
            '  Endpoint    http://127.0.0.1:59995',
            '  Web UI      http://127.0.0.1:59995/?password=abc123',
            '',
            '  Password    abc123',
            '\x1b[0m',
        ].join('\n');
        expect(parseLoginServerOutput(output)).toEqual({
            endpoint: 'http://127.0.0.1:59995',
            webUiUrl: 'http://127.0.0.1:59995/?password=abc123',
        });
    });

    it('没有 Web UI（WorkBuddy 精简 CLI）时只返回 endpoint', () => {
        expect(parseLoginServerOutput('Endpoint http://127.0.0.1:58837\n')).toEqual({
            endpoint: 'http://127.0.0.1:58837',
        });
    });

    it('拒绝非回环地址，避免打开任意 URL', () => {
        expect(parseLoginServerOutput(
            'Endpoint http://evil.example:8080\nWeb UI http://evil.example:8080/?password=x\n',
        )).toEqual({});
    });

    it('轮询到登录成功即返回', async () => {
        let calls = 0;
        await waitForCodebuddyLogin('http://127.0.0.1:1', '/tmp', {
            intervalMs: 1,
            timeoutMs: 2_000,
            probe: async () => {
                calls += 1;
                return calls < 3 ? 'auth-required' : 'authenticated';
            },
        });
        expect(calls).toBe(3);
    });

    it('超时后报错', async () => {
        await expect(waitForCodebuddyLogin('http://127.0.0.1:1', '/tmp', {
            intervalMs: 1,
            timeoutMs: 10,
            probe: async () => 'auth-required',
        })).rejects.toThrow(/超时/);
    });

    it('取消后立即停止轮询', async () => {
        const controller = new AbortController();
        const pending = waitForCodebuddyLogin('http://127.0.0.1:1', '/tmp', {
            intervalMs: 50,
            timeoutMs: 10_000,
            signal: controller.signal,
            probe: async () => { controller.abort(); return 'auth-required'; },
        });
        await expect(pending).rejects.toThrow(/cancelled/);
    });
});

describe('exchangeLoginToken', () => {
    let server: Server;
    let endpoint = '';
    let received: { path?: string; headers?: Record<string, string | string[] | undefined>; body?: string } = {};
    let status = 200;
    let response: { success: boolean; token?: string } = { success: true, token: 'tok' };

    beforeEach(async () => {
        received = {};
        status = 200;
        response = { success: true, token: 'tok' };
        server = createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', (chunk: Buffer) => chunks.push(chunk));
            req.on('end', () => {
                received = { path: req.url ?? undefined, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
                res.writeHead(status, { 'content-type': 'application/json' });
                res.end(JSON.stringify(response));
            });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('用 Web UI 密码换取网关 Bearer token', async () => {
        await expect(exchangeLoginToken(endpoint, `${endpoint}/?password=p`)).resolves.toBe('tok');
        expect(received.path).toBe('/api/v1/auth/login');
        expect(received.headers?.['x-codebuddy-web-ui']).toBe('1');
        expect(JSON.parse(received.body ?? '{}')).toEqual({ password: 'p' });
    });

    it('Web UI 没有 password 参数时返回空 token（auth none 场景）', async () => {
        await expect(exchangeLoginToken(endpoint, `${endpoint}/`)).resolves.toBe('');
    });

    it('密码错误时报错', async () => {
        status = 401;
        response = { success: false };
        await expect(exchangeLoginToken(endpoint, `${endpoint}/?password=bad`))
            .rejects.toThrow(/鉴权失败/);
    });
});

describe('signOutCodebuddy (#21)', () => {
    let server: Server;
    let endpoint = '';
    let received: { method?: string; path?: string; auth?: string; client?: unknown } = {};
    let status = 200;

    beforeEach(async () => {
        status = 200;
        server = createServer((req, res) => {
            received = {
                method: req.method, path: req.url, auth: req.headers.authorization, client: req.headers['x-codebuddy-request'],
            };
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end('{"data":{"success":true}}');
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('用网关 token 调用 CLI 的账号退出接口', async () => {
        await signOutCodebuddy({ endpoint, authToken: 'tok' });
        expect(received).toEqual({
            method: 'POST', path: '/api/v1/auth/account/logout', auth: 'Bearer tok', client: '1',
        });
    });

    it('退出失败时报错，并给出终端里的办法', async () => {
        status = 404; // 旧版 CLI 没有这个接口
        await expect(signOutCodebuddy({ endpoint, authToken: 'tok' })).rejects.toThrow(/HTTP 404.*\/login/);
    });

    it('登录服务没有响应时报错，不会一直等', async () => {
        server.removeAllListeners('request');
        await expect(signOutCodebuddy({ endpoint, authToken: 'tok' }, 50)).rejects.toThrow(/\/login/);
    });
});

describe('codebuddyLoginSupport (#17)', () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = require('fs') as typeof import('fs');
    const { join } = require('path') as typeof import('path');
    const { tmpdir } = require('os') as typeof import('os');
    // 模拟 <安装目录>/bin/codebuddy + <安装目录>/product.json 的 CLI 布局
    const cliWithProduct = (product: object | null): string => {
        const root = mkdtempSync(join(tmpdir(), 'cb-login-'));
        mkdirSync(join(root, 'bin'));
        writeFileSync(join(root, 'bin', 'codebuddy'), '');
        if (product) writeFileSync(join(root, 'product.json'), JSON.stringify(product));
        return join(root, 'bin', 'codebuddy');
    };

    it('官方 CLI（自带 Web UI）→ official，可以一键登录', () => {
        expect(codebuddyLoginSupport(cliWithProduct({ productName: 'CodeBuddy' }))).toBe('official');
    });
    it('WorkBuddy 内置 CLI → workbuddy：复用桌面端账号，不走一键登录', () => {
        expect(codebuddyLoginSupport(cliWithProduct({ productName: 'WorkBuddy' }))).toBe('workbuddy');
        expect(codebuddyLoginSupport(cliWithProduct({ authentication: { id: 'workbuddy-desktop' } }))).toBe('workbuddy');
    });
    it('未检测到 CLI 或无法识别的 CLI → missing', () => {
        expect(codebuddyLoginSupport('')).toBe('missing');
        expect(codebuddyLoginSupport(cliWithProduct(null))).toBe('missing');
        expect(codebuddyLoginSupport(cliWithProduct({ productName: 'Other' }))).toBe('missing');
    });
    it('填写的 CLI 已不存在 → missing，即使路径看起来是 WorkBuddy', () => {
        const removed = join(mkdtempSync(join(tmpdir(), 'cb-login-')), 'WorkBuddy', 'Resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy');
        expect(codebuddyLoginSupport(removed)).toBe('missing');
    });
});

describe('startCodebuddyLoginServer', () => {
    const originalPlatform = process.platform;
    afterEach(() => { Object.defineProperty(process, 'platform', { value: originalPlatform }); });

    it('Windows 上经 cmd.exe 启动 .cmd 时给路径加引号', async () => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        (spawn as unknown as jest.Mock).mockImplementation(() => { throw new Error('stop'); });
        await expect(startCodebuddyLoginServer({ cliPath: 'C:\\Users\\A B\\npm\\codebuddy.cmd', cwd: __dirname })).rejects.toThrow('stop');
        // 只取这两项比较：选项里有整个环境变量，断言失败时会连同密钥一起打印出来
        const [command, , options] = (spawn as unknown as jest.Mock).mock.calls[0];
        expect([command, options.shell]).toEqual(['"C:\\Users\\A B\\npm\\codebuddy.cmd"', true]);
    });
});
