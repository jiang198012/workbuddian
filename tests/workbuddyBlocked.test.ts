import * as fs from 'fs';
import * as path from 'path';
import { AcpClient } from '../src/providers/acp/client';
import { connectWorkbuddyBroker } from '../src/providers/codebuddy/workbuddyBroker';

jest.mock('../src/providers/codebuddy/workbuddyBroker', () => ({
    ...jest.requireActual('../src/providers/codebuddy/workbuddyBroker'), connectWorkbuddyBroker: jest.fn(),
}));

/** 只装了 WorkBuddy 时：能找到它自带的 CLI，但不启动程序，也不连接 WorkBuddy */
describe('WorkBuddy as the only installed CLI', () => {
    let root: string;
    const saved = new Map<string, string | undefined>();
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

    beforeEach(() => {
        root = fs.realpathSync(fs.mkdtempSync('/tmp/wbnn-'));
        for (const key of ['HOME', 'LOCALAPPDATA', 'CODEBUDDY_PATH', 'NVM_BIN', 'PATH', 'npm_config_prefix']) saved.set(key, process.env[key]);
        process.env.HOME = process.env.LOCALAPPDATA = path.join(root, 'home');
        // 隔离本机已安装的 CLI：只允许找到 fixture 里的
        process.env.PATH = '';
        for (const key of ['CODEBUDDY_PATH', 'NVM_BIN', 'npm_config_prefix']) delete process.env[key];
        const existsSync = jest.requireActual<typeof fs>('fs').existsSync;
        jest.spyOn(require('fs'), 'existsSync').mockImplementation((file: fs.PathLike) =>
            String(file).startsWith('/Applications/WorkBuddy.app/') ? false : existsSync(file));
    });

    afterEach(() => {
        jest.restoreAllMocks();
        Object.defineProperty(process, 'platform', platform);
        for (const [key, value] of saved) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
        fs.rmSync(root, { recursive: true, force: true });
    });

    it.each([
        { targetPlatform: 'darwin', productName: 'WorkBuddy', linked: false },
        { targetPlatform: 'darwin', productName: 'WorkBuddy', linked: true },
        { targetPlatform: 'darwin', productName: 'WorkBuddy AI', linked: true },
        { targetPlatform: 'win32', productName: 'WorkBuddy', linked: false },
    ])('is found but never started or contacted on $targetPlatform ($productName, linked=$linked)', async ({ targetPlatform, productName, linked }) => {
        Object.defineProperty(process, 'platform', { configurable: true, value: targetPlatform });
        const home = process.env.HOME!;
        // linked：装在自定义目录，只有 product.json 能说明它属于 WorkBuddy
        const appRoot = targetPlatform === 'win32' ? path.join(home, 'Programs', 'WorkBuddy')
            : linked ? path.join(root, 'custom') : path.join(home, 'Applications', 'WorkBuddy.app', 'Contents');
        const cliRoot = path.join(appRoot, 'Resources', 'app.asar.unpacked', 'cli');
        const scriptPath = path.join(cliRoot, 'bin', targetPlatform === 'win32' ? 'codebuddy.cmd' : 'codebuddy');
        const started = path.join(root, 'started');
        fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
        fs.writeFileSync(scriptPath, `#!/bin/sh\ntouch "${started}"\n`, { mode: 0o755 });
        fs.writeFileSync(path.join(cliRoot, 'product.json'), JSON.stringify({ productName }));
        const found = linked ? path.join(home, '.local', 'bin', 'codebuddy') : scriptPath;
        if (linked) {
            fs.mkdirSync(path.dirname(found), { recursive: true });
            fs.symlinkSync(scriptPath, found);
        }
        const createConnection = jest.spyOn(require('net'), 'createConnection');

        const client = new AcpClient({
            onSessionUpdate: jest.fn(), onPermissionRequest: jest.fn(), onAgentNotification: jest.fn(), onModels: jest.fn(), onExit: jest.fn(),
        });
        expect(client.getScriptPath()).toBe(found);
        await expect(client.ensureStarted(root)).rejects.toMatchObject({ tier: 'workbuddy-blocked' });
        expect(connectWorkbuddyBroker).not.toHaveBeenCalled();
        expect(createConnection).not.toHaveBeenCalled();
        expect(client.running).toBe(false);
        expect(fs.existsSync(started)).toBe(false);
    });
});
