import { discoverHermes, gatewaySetting, hermesGatewayRunning, localGatewayUrl } from '../src/shared/hermesDiscover';
import { mkdtempSync, writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

function makeHermesDir(config: string, env = ''): string {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-test-'));
    if (config) writeFileSync(join(dir, 'config.yaml'), config);
    if (env) writeFileSync(join(dir, '.env'), env);
    return dir;
}

const CONFIG = `
model:
  default: kimi-k2.7-code
platforms:
  api_server:
    enabled: true
    extra:
      host: 127.0.0.1
      port: 8642
      key: hms-testkey123
`;

describe('discoverHermes', () => {
    it('reads api_server config from config.yaml', () => {
        const d = discoverHermes(makeHermesDir(CONFIG));
        expect(d).not.toBeNull();
        expect(d!.gatewayUrl).toBe('http://127.0.0.1:8642');
        expect(d!.apiKey).toBe('hms-testkey123');
        expect(d!.enabled).toBe(true);
    });

    it('falls back to .env for key/port', () => {
        const cfg = CONFIG.replace('      key: hms-testkey123\n', '').replace('      port: 8642\n', '');
        const d = discoverHermes(makeHermesDir(cfg, 'API_SERVER_PORT=9000\nAPI_SERVER_KEY=env-key\n'));
        expect(d!.gatewayUrl).toBe('http://127.0.0.1:9000');
        expect(d!.apiKey).toBe('env-key');
    });

    it('.env 优先于 config.yaml（gateway 实际读进程环境）', () => {
        const d = discoverHermes(makeHermesDir(CONFIG,
            'API_SERVER_HOST=localhost\nAPI_SERVER_PORT=9001\nAPI_SERVER_KEY="env-wins"\n'));
        expect(d!.gatewayUrl).toBe('http://localhost:9001');
        expect(d!.apiKey).toBe('env-wins');
    });

    it('.env 单独开启 api_server 也算 enabled', () => {
        const d = discoverHermes(makeHermesDir('model:\n  default: x\n',
            'API_SERVER_ENABLED=true\nAPI_SERVER_KEY=k\n'));
        expect(d!.enabled).toBe(true);
    });

    it('HERMES_HOME 优先于 ~/.hermes', () => {
        const dir = makeHermesDir(CONFIG);
        const previous = process.env.HERMES_HOME;
        process.env.HERMES_HOME = dir;
        try {
            const d = discoverHermes();
            expect(d!.gatewayUrl).toBe('http://127.0.0.1:8642');
            expect(d!.apiKey).toBe('hms-testkey123');
        } finally {
            if (previous === undefined) delete process.env.HERMES_HOME; else process.env.HERMES_HOME = previous;
        }
    });

    it('Windows %LOCALAPPDATA%/hermes 作为回退目录', () => {
        const parent = mkdtempSync(join(tmpdir(), 'hermes-localappdata-'));
        const home = join(parent, 'hermes');
        mkdirSync(home);
        writeFileSync(join(home, 'config.yaml'), CONFIG);
        const previousHermesHome = process.env.HERMES_HOME;
        const previousLocalAppData = process.env.LOCALAPPDATA;
        delete process.env.HERMES_HOME;
        process.env.LOCALAPPDATA = parent;
        try {
            const d = discoverHermes();
            expect(d!.apiKey).toBe('hms-testkey123');
            expect(d!.gatewayUrl).toBe('http://127.0.0.1:8642');
        } finally {
            if (previousHermesHome === undefined) delete process.env.HERMES_HOME; else process.env.HERMES_HOME = previousHermesHome;
            if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = previousLocalAppData;
        }
    });

    it('defaults port to 8642 when unset', () => {
        const cfg = CONFIG.replace('      port: 8642\n', '');
        const d = discoverHermes(makeHermesDir(cfg));
        expect(d!.gatewayUrl).toBe('http://127.0.0.1:8642');
    });

    it('enabled=false when api_server not enabled', () => {
        const d = discoverHermes(makeHermesDir('model:\n  default: x\n'));
        expect(d!.enabled).toBe(false);
    });

    it('returns null when nothing exists', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hermes-empty-'));
        mkdirSync(dir, { recursive: true });
        expect(discoverHermes(dir)).toBeNull();
    });
});

describe('Gateway 地址留空 = 本机自动发现（WB-43）', () => {
    const withHost = (host: string) => makeHermesDir(CONFIG.replace('host: 127.0.0.1', `host: ${host}`));

    it.each([
        ['127.0.0.1', 'http://127.0.0.1:8642'],
        ['0.0.0.0', 'http://127.0.0.1:8642'], // Windows 连不上 0.0.0.0
        ['::', 'http://[::1]:8642'],
        ['::1', 'http://[::1]:8642'],
        ['[::1]', 'http://[::1]:8642'],
        ['192.168.1.5', 'http://192.168.1.5:8642'],
    ])('监听 %s 时连接 %s', (host, expected) => {
        expect(discoverHermes(withHost(host))!.connectUrl).toBe(expected);
    });

    it('留空时连接本机 Hermes 配置里的地址和端口', () => {
        const previous = process.env.HERMES_HOME;
        process.env.HERMES_HOME = makeHermesDir(CONFIG.replace('port: 8642', 'port: 9100'));
        try {
            expect(localGatewayUrl()).toBe('http://127.0.0.1:9100');
        } finally {
            if (previous === undefined) delete process.env.HERMES_HOME; else process.env.HERMES_HOME = previous;
        }
    });

    it.each(['127.0.0.1', '0.0.0.0', '::1', '192.168.1.5'])('旧版存下的自动发现地址（%s）恢复为留空', (host) => {
        const discovered = discoverHermes(withHost(host));
        expect(gatewaySetting(`http://${host}:8642`, discovered)).toBe('');
    });

    it('用户填的其他地址原样保留', () => {
        const discovered = discoverHermes(withHost('192.168.1.5'));
        expect(gatewaySetting(' http://10.100.0.1:8642 ', discovered)).toBe('http://10.100.0.1:8642');
        expect(gatewaySetting('http://192.168.1.5:9000', discovered)).toBe('http://192.168.1.5:9000');
        expect(gatewaySetting('http://192.168.1.5:8642', null)).toBe('http://192.168.1.5:8642');
        expect(gatewaySetting('', discovered)).toBe('');
    });
});

describe('hermesGatewayRunning (#15)', () => {
    const home = (pidFile?: string) => {
        const dir = mkdtempSync(join(tmpdir(), 'hermes-gw-'));
        if (pidFile !== undefined) writeFileSync(join(dir, 'gateway.pid'), pidFile);
        return dir;
    };
    // 已退出的子进程 pid：确定不存活（不依赖“极大 pid 不存在”的假设）
    const deadPid = (): number => {
        const { spawnSync } = require('child_process') as typeof import('child_process');
        return spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' }).pid as number;
    };

    it('gateway.pid 记录的 Hermes gateway 进程存活 → true（不依赖 api_server 端口）', () => {
        expect(hermesGatewayRunning(home(JSON.stringify({ pid: process.pid, kind: 'hermes-gateway' })))).toBe(true);
    });
    it('兼容纯数字 pid 文件', () => {
        expect(hermesGatewayRunning(home(`${process.pid}\n`))).toBe(true);
    });
    it('进程已退出 / 文件缺失 / kind 不符 / 内容无效 → false', () => {
        expect(hermesGatewayRunning(home(JSON.stringify({ pid: deadPid(), kind: 'hermes-gateway' })))).toBe(false);
        expect(hermesGatewayRunning(home())).toBe(false);
        expect(hermesGatewayRunning(home(JSON.stringify({ pid: process.pid, kind: 'something-else' })))).toBe(false);
        expect(hermesGatewayRunning(home('not a pid'))).toBe(false);
        expect(hermesGatewayRunning(home(JSON.stringify({ pid: -1, kind: 'hermes-gateway' })))).toBe(false);
    });
});
