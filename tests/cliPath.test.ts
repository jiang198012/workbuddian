import {
    agentsTooLong, cliPackageVersion, isCliFileMissing, isOfficialCodebuddyCli, resolveCodebuddyPath, resolveHermesPath, shellJson,
} from '../src/utils/cliPath';
import * as fs from 'fs';
import * as path from 'path';

jest.mock('fs');
const existsSync = fs.existsSync as jest.Mock;

/** 构造"脚本路径 → product.json 产品名"的读取 mock（product.json 位于脚本的上一级目录） */
function productReader(entries: Array<[script: string, productName: string]>): (p: string) => string {
    return (p: string) => {
        for (const [script, productName] of entries) {
            if (p === path.join(path.dirname(script), '..', 'product.json')) return JSON.stringify({ productName });
        }
        throw new Error('not a known CLI');
    };
}

/** Windows 上 npm 全局安装的真实结构：codebuddy.cmd 不是链接，脚本和 product.json 在旁边的包目录里 */
const npmScript = (shim: string) => path.join(path.dirname(shim), 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy');

describe('CodeBuddy CLI discovery', () => {
    const originalEnv = process.env;
    const originalPlatform = process.platform;
    beforeEach(() => jest.resetAllMocks());
    afterEach(() => {
        process.env = originalEnv;
        Object.defineProperty(process, 'platform', { value: originalPlatform });
    });

    it.each(['darwin', 'win32'])('prefers official CodeBuddy CLI and keeps explicit paths on %s', (platform) => {
        Object.defineProperty(process, 'platform', { value: platform });
        process.env = { HOME: '/fake', APPDATA: '/fake/appdata', LOCALAPPDATA: '/fake/local', PATH: '' };
        const standalone = platform === 'win32' ? '/fake/appdata/npm/codebuddy.cmd' : '/fake/.local/bin/codebuddy';
        const script = platform === 'win32' ? npmScript(standalone) : standalone;
        const bundled = platform === 'win32'
            ? '/fake/local/Programs/WorkBuddy/Resources/app.asar.unpacked/cli/bin/codebuddy.exe'
            : '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy';
        (fs.realpathSync as unknown as jest.Mock).mockImplementation((p) => p);
        (fs.readFileSync as unknown as jest.Mock).mockImplementation(productReader([
            [script, 'CodeBuddy'],
            [bundled, 'WorkBuddy'],
        ]));
        existsSync.mockImplementation((p) => p === standalone || p === script || p === bundled);
        // 官方 CLI 优先；显式路径永远原样返回
        expect(resolveCodebuddyPath('')).toBe(script);
        expect(resolveCodebuddyPath(standalone)).toBe(standalone);
        expect(resolveCodebuddyPath(bundled)).toBe(bundled);
        // 官方 CLI 不存在时回退 WorkBuddy 内置 CLI
        existsSync.mockImplementation((p) => p === bundled);
        expect(resolveCodebuddyPath('')).toBe(bundled);
        // CODEBUDDY_PATH 显式指定时优先于自动发现
        process.env.CODEBUDDY_PATH = bundled;
        expect(resolveCodebuddyPath('')).toBe(bundled);
    });

    it.each(['darwin', 'win32'])('finds official CLI on PATH before the bundled one on %s', (platform) => {
        Object.defineProperty(process, 'platform', { value: platform });
        const executable = platform === 'win32' ? 'codebuddy.cmd' : 'codebuddy';
        const official = path.join('/custom/npm/bin', executable);
        const script = platform === 'win32' ? npmScript(official) : official;
        const bundled = path.join('/custom/workbuddy/bin', executable);
        process.env = {
            HOME: '/fake',
            PATH: ['/custom/npm/bin', '/custom/workbuddy/bin'].join(platform === 'win32' ? ';' : ':'),
        };
        existsSync.mockImplementation((p) => p === official || p === script || p === bundled);
        (fs.statSync as jest.Mock).mockImplementation((p) => ({ isFile: () => p === official || p === bundled }));
        (fs.realpathSync as unknown as jest.Mock).mockImplementation((p) => p);
        (fs.readFileSync as unknown as jest.Mock).mockImplementation(productReader([
            [script, 'CodeBuddy'],
            [bundled, 'WorkBuddy'],
        ]));
        expect(resolveCodebuddyPath('')).toBe(script);
        // 官方的 product.json 不可识别时回退 bundled
        (fs.readFileSync as unknown as jest.Mock).mockImplementation(productReader([[bundled, 'WorkBuddy']]));
        expect(resolveCodebuddyPath('')).toBe(bundled);
    });

    it.each([
        { productName: 'CodeBuddy' },
        { productName: 'WorkBuddy' },
        { productName: 'WorkBuddy AI' },
        { authentication: { id: 'workbuddy-desktop' } },
        { authentication: { id: 'workbuddy-desktop-ai' } },
        { authentication: { id: 'Tencent-Cloud.coding-copilot' } },
    ].flatMap((product) => ['custom install', 'PATH'].map((source) => [source, product] as const)))('discovers a known CLI product from %s using %j', (source, product) => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        const script = path.join('/custom/vendor', 'bin', 'codebuddy.cmd');
        process.env = {
            HOME: '/fake',
            PATH: source === 'PATH' ? '/custom/vendor/bin' : '',
            npm_config_prefix: source === 'custom install' ? '/custom/vendor' : '',
        };
        existsSync.mockImplementation((p) => p === script);
        (fs.statSync as jest.Mock).mockImplementation((p) => ({ isFile: () => p === script }));
        (fs.realpathSync as unknown as jest.Mock).mockImplementation((p) => p);
        (fs.readFileSync as unknown as jest.Mock).mockImplementation((p) => {
            if (p === path.join('/custom/vendor', 'product.json')) return JSON.stringify(product);
            throw new Error('not a known CLI');
        });
        // 自动候选中的 npm 前缀采用无扩展名入口；PATH 则优先 Windows 包装器。
        if (source === 'custom install') {
            const entry = path.join('/custom/vendor', 'bin', 'codebuddy');
            existsSync.mockImplementation((p) => p === entry);
            expect(resolveCodebuddyPath('')).toBe(entry);
        } else expect(resolveCodebuddyPath('')).toBe(script);
    });

    it.each([
        { productName: 'WorkBuddy AI beta' },
        { productName: 'workbuddy' },
        { authentication: { id: 'workbuddy-desktop-ai-other' } },
    ])('does not automatically select unrelated or prefix-only metadata %j', (product) => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        process.env = { HOME: '/fake', PATH: '/custom/vendor/bin' };
        const bundled = path.join('/custom/vendor', 'bin', 'codebuddy.cmd');
        existsSync.mockImplementation((p) => p === bundled);
        (fs.statSync as jest.Mock).mockImplementation((p) => ({ isFile: () => p === bundled }));
        (fs.realpathSync as unknown as jest.Mock).mockImplementation((p) => p);
        (fs.readFileSync as unknown as jest.Mock).mockReturnValue(JSON.stringify(product));
        expect(resolveCodebuddyPath('')).toBe('');
    });

    it.each(['/Applications', '/fake/Applications'])('finds the international edition in %s on macOS', (folder) => {
        Object.defineProperty(process, 'platform', { value: 'darwin' });
        process.env = { HOME: '/fake', PATH: '' };
        const script = path.join(folder, 'WorkBuddy AI.app', 'Contents', 'Resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy');
        existsSync.mockImplementation((p) => p === script);
        (fs.realpathSync as unknown as jest.Mock).mockImplementation((p) => p);
        (fs.readFileSync as unknown as jest.Mock).mockImplementation(productReader([[script, 'WorkBuddy AI']]));
        expect(resolveCodebuddyPath('')).toBe(script);
    });

    // 国际版的目录叫 WorkBuddyAI；5.12 起 CLI 在 versions\\<版本>\\ 里（5.12.4 实测）
    it.each([
        ['WorkBuddy', 'WorkBuddy'],
        ['WorkBuddyAI', 'WorkBuddy AI'],
    ])('finds the newest version inside the %s folder on Windows', (folder, productName) => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        process.env = { HOME: '/fake', ProgramFiles: '/Program Files', PATH: '' };
        const versions = path.join('/Program Files', folder, 'versions');
        const cli = (v: string) => path.join(versions, v, 'Resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy');
        const installed = ['5.9.3', '5.12.4', '5.12.10'].map(cli);
        (fs.readdirSync as unknown as jest.Mock).mockImplementation((p) => {
            if (p === versions) return ['5.9.3', '5.12.10', '5.12.4'];
            throw new Error('ENOENT');
        });
        existsSync.mockImplementation((p) => installed.includes(String(p)));
        (fs.realpathSync as unknown as jest.Mock).mockImplementation((p) => p);
        (fs.readFileSync as unknown as jest.Mock).mockImplementation(productReader(installed.map((script) => [script, productName])));
        expect(resolveCodebuddyPath('')).toBe(cli('5.12.10'));
    });

    describe('official CLI installed with npm on Windows', () => {
        /** 只有给出的文件存在；product.json 只在 npm 的包目录里 */
        function install(files: string[], script: string): void {
            existsSync.mockImplementation((p) => files.includes(String(p)));
            (fs.realpathSync as unknown as jest.Mock).mockImplementation((p) => p);
            (fs.readFileSync as unknown as jest.Mock).mockImplementation(productReader([[script, 'CodeBuddy']]));
        }
        beforeEach(() => {
            Object.defineProperty(process, 'platform', { value: 'win32' });
            process.env = { HOME: '/fake', APPDATA: '/fake/appdata', ProgramFiles: '/Program Files', PATH: '' };
        });

        it('runs the package script directly, so a path with spaces does not go through cmd.exe', () => {
            const shim = path.join('/Program Files', 'nodejs', 'codebuddy.cmd');
            install([shim, npmScript(shim)], npmScript(shim));
            expect(resolveCodebuddyPath('')).toBe(npmScript(shim));
        });

        it('recognizes the shim in a local node_modules/.bin folder', () => {
            const shim = path.join('/Program Files', 'nodejs', 'node_modules', '.bin', 'codebuddy.cmd');
            const script = path.join('/Program Files', 'nodejs', 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy');
            install([shim, script], script);
            expect(resolveCodebuddyPath('')).toBe(script);
        });

        it('recognizes an explicit shim but keeps the path as entered', () => {
            const shim = path.join('/fake/appdata', 'npm', 'codebuddy.cmd');
            install([shim, npmScript(shim)], npmScript(shim));
            expect(isOfficialCodebuddyCli(shim)).toBe(true);
            expect(resolveCodebuddyPath(shim)).toBe(shim);
        });

        it('ignores other commands, leftover packages and other platforms', () => {
            const shim = path.join('/fake/appdata', 'npm', 'codebuddy.cmd');
            const other = path.join('/fake/appdata', 'npm', 'other.cmd');
            install([shim, other, npmScript(shim)], npmScript(shim));
            expect(isOfficialCodebuddyCli(other)).toBe(false);
            Object.defineProperty(process, 'platform', { value: 'darwin' });
            expect(isOfficialCodebuddyCli(shim)).toBe(false);
            Object.defineProperty(process, 'platform', { value: 'win32' });
            install([npmScript(shim)], npmScript(shim)); // 命令已删除，只剩包目录
            expect(isOfficialCodebuddyCli(shim)).toBe(false);
        });
    });

    it('only checks whether full paths exist', () => {
        existsSync.mockImplementation((p) => p === '/installed/codebuddy');
        expect(isCliFileMissing('/installed/codebuddy')).toBe(false);
        expect(isCliFileMissing('/removed/codebuddy.cmd')).toBe(true);
        expect(isCliFileMissing('codebuddy')).toBe(false); // 裸命令由系统在 PATH 里找
    });

    it('detects WorkBuddy installed in Program Files (x86) on another drive', () => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        process.env = { USERPROFILE: 'C:\\Users\\fake', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', PATH: '' };
        const bundled = path.join('D:\\Program Files (x86)', 'WorkBuddy', 'Resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy');
        existsSync.mockImplementation((p) => p === bundled);
        (fs.realpathSync as unknown as jest.Mock).mockImplementation((p) => p);
        expect(resolveCodebuddyPath('')).toBe(bundled);
    });

    it('detects the WorkBuddy 5.11.3 desktop-only layout in Program Files (#19)', () => {
        // 2026-11-22 Windows 实机布局：小写 resources、入口无扩展名，无官方 CLI；NTFS 路径不区分大小写。
        Object.defineProperty(process, 'platform', { value: 'win32' });
        process.env = {
            USERPROFILE: 'C:\\Users\\admin', APPDATA: 'C:\\Users\\admin\\AppData\\Roaming',
            LOCALAPPDATA: 'C:\\Users\\admin\\AppData\\Local', ProgramFiles: 'C:\\Program Files',
            'ProgramFiles(x86)': 'C:\\Program Files (x86)', PATH: 'C:\\Program Files\\nodejs',
        };
        const onDisk = 'C:\\Program Files\\WorkBuddy\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy';
        const norm = (p: string) => p.replace(/[\\/]+/g, '\\').toLowerCase();
        existsSync.mockImplementation((p) => norm(p) === norm(onDisk));
        (fs.statSync as jest.Mock).mockImplementation(() => ({ isFile: () => false }));
        (fs.realpathSync as unknown as jest.Mock).mockImplementation((p) => p);
        (fs.readFileSync as unknown as jest.Mock).mockImplementation(() => { throw new Error('ENOENT'); });
        expect(norm(resolveCodebuddyPath(''))).toBe(norm(onDisk));
    });
});

describe('resolveHermesPath', () => {
    const HOME = process.platform === 'win32' ? 'C:\\Users\\fake' : '/home/fake';
    let savedHome: string | undefined;
    let savedUserProfile: string | undefined;

    beforeEach(() => {
        existsSync.mockReset().mockReturnValue(false);
        savedHome = process.env.HOME;
        savedUserProfile = process.env.USERPROFILE;
        process.env.HOME = HOME;
        delete process.env.USERPROFILE;
    });
    afterEach(() => {
        if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
        if (savedUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedUserProfile;
    });

    it('自定义覆盖原样返回（trim，不校验存在性）', () => {
        expect(resolveHermesPath('  /opt/hermes/bin/hermes ')).toBe('/opt/hermes/bin/hermes');
    });
    it('命中 ~/.local/bin/hermes', () => {
        const hit = path.join(HOME, '.local', 'bin', process.platform === 'win32' ? 'hermes.exe' : 'hermes');
        existsSync.mockImplementation((p) => p === hit);
        expect(resolveHermesPath('')).toBe(hit);
    });
    it('~/.local/bin 未命中时命中 ~/.hermes/bin/hermes', () => {
        const hit = path.join(HOME, '.hermes', 'bin', process.platform === 'win32' ? 'hermes.exe' : 'hermes');
        existsSync.mockImplementation((p) => p === hit);
        expect(resolveHermesPath('')).toBe(hit);
    });
    it('全部未命中 → bare fallback hermes（交 PATH 解析）', () => {
        // statSync 被 jest.mock 打成 undefined：isFile 走 catch → PATH 探测安全落空
        expect(resolveHermesPath('')).toBe('hermes');
    });
});

describe('shellJson', () => {
    const ascii = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i)).join('');
    const agent = (prompt: string) => JSON.stringify({ reviewer: { description: 'd', prompt } });
    /** 按 Windows 程序读取命令行的规则还原：去掉外层引号，\" 还原成 " */
    const restore = (arg: string) => JSON.parse(arg.slice(1, -1).replace(/\\"/g, '"'));

    it.each([
        ['全部 ASCII 字符', agent(ascii)],
        ['全部 ASCII 字符倒序', agent([...ascii].reverse().join(''))],
        ['连续的引号和反斜杠，并以反斜杠结尾', agent(String.raw`\"\\"\\\""" \ `.trim())],
        ['中文、全角符号和表情', agent('审查代码：“引号”、＆｜＂ 😀')],
        ['键名里有特殊字符', JSON.stringify({ 'x" & calc': { prompt: 'p' } })],
        ['多行排版和其他类型', JSON.stringify({ a: { tools: ['Read', 'Bash(git *)'], n: -1.5e+30, t: true, z: null, o: {} } }, null, 2)],
    ])('内容不变，且不含 cmd.exe 会处理的字符：%s', (_name, json) => {
        const arg = shellJson(json) ?? '';
        expect(restore(arg)).toEqual(JSON.parse(json));
        expect(arg).not.toMatch(/[&|<>^%!()\x00-\x1f\x7f]/);
        expect(arg.slice(1, -1)).not.toMatch(/(^|[^\\])"|\\\\/); // 引号都写成 \"，前面没有多余的反斜杠
    });

    it('超过 7500 个字符时返回 null', () => {
        const overhead = (shellJson(agent('')) ?? '').length;
        expect(shellJson(agent('x'.repeat(7500 - overhead)))).toHaveLength(7500);
        expect(shellJson(agent('x'.repeat(7501 - overhead)))).toBeNull();
    });
});

describe('agentsTooLong', () => {
    const originalPlatform = process.platform;
    const long = JSON.stringify({ reviewer: { prompt: 'x'.repeat(8000) } });
    beforeEach(() => Object.defineProperty(process, 'platform', { value: 'win32' }));
    afterEach(() => Object.defineProperty(process, 'platform', { value: originalPlatform }));

    it('只有经 cmd.exe 启动、又放不下时才算太长', () => {
        expect(agentsTooLong(long, 'C:\\npm\\codebuddy.cmd')).toBe(true);
        expect(agentsTooLong('{"a":{"prompt":"短"}}', 'C:\\npm\\codebuddy.cmd')).toBe(false);
        expect(agentsTooLong(long, 'C:\\npm\\codebuddy')).toBe(false); // 用 node 启动，没有这个限制
        Object.defineProperty(process, 'platform', { value: 'darwin' });
        expect(agentsTooLong(long, '/npm/codebuddy.cmd')).toBe(false);
    });

    it('没有填写或 JSON 无效时不提示', () => {
        expect(agentsTooLong('', 'C:\\npm\\codebuddy.cmd')).toBe(false);
        expect(agentsTooLong('{invalid', 'C:\\npm\\codebuddy.cmd')).toBe(false);
    });
});

describe('cliPackageVersion', () => {
    const originalPlatform = process.platform;
    beforeEach(() => {
        jest.resetAllMocks();
        (fs.realpathSync as unknown as jest.Mock).mockImplementation((p) => p);
    });
    afterEach(() => Object.defineProperty(process, 'platform', { value: originalPlatform }));
    const packageAt = (script: string) => (fs.readFileSync as unknown as jest.Mock).mockImplementation((p) => {
        if (p === path.join(path.dirname(script), '..', 'package.json')) return '{"version":"2.189.0"}';
        throw new Error('ENOENT');
    });

    it('读取 CLI 包的版本，npm 的 .cmd 会找到旁边的包', () => {
        packageAt('/opt/cli/bin/codebuddy');
        expect(cliPackageVersion('/opt/cli/bin/codebuddy')).toBe('2.189.0');
        Object.defineProperty(process, 'platform', { value: 'win32' });
        existsSync.mockReturnValue(true);
        packageAt(npmScript('/npm/codebuddy.cmd'));
        expect(cliPackageVersion('/npm/codebuddy.cmd')).toBe('2.189.0');
    });

    it('读不到时返回空', () => {
        packageAt('/opt/cli/bin/codebuddy');
        expect(cliPackageVersion('/usr/local/bin/hermes')).toBe('');
        expect(cliPackageVersion('')).toBe('');
    });
});
