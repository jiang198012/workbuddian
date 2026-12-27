import * as path from 'path';
import * as fs from 'fs';
import { spawn, type SpawnOptions } from 'child_process';
import { bbLog } from '../shared/logBuffer';

/** 本模块只做一件事：在不同安装方式（WorkBuddy 桌面版 / npm 全局 / nvm / volta / 手工目录）下找到 node 与 codebuddy 的真实路径 */

// 注意：platform/HOME 必须调用期读取——测试会在运行时 mock process.platform 与 process.env
const isWin = () => process.platform === 'win32';
const home = () => process.env.HOME || process.env.USERPROFILE || '';
const nodeBinName = () => (isWin() ? 'node.exe' : 'node');

function env(name: string): string {
    return process.env[name] || '';
}

function isFile(p: string): boolean {
    try {
        return fs.statSync(p).isFile();
    } catch {
        return false;
    }
}

/** 候选列表里第一个真实存在的文件；都不存在返回 null */
function firstHit(candidates: string[]): string | null {
    for (const p of candidates) {
        if (p && fs.existsSync(p)) return p;
    }
    return null;
}

/** 在系统 PATH 里找可执行文件（Windows 依次试 .exe/.cmd/无扩展名） */
function findOnPath(names: string[], accept: (p: string) => boolean = () => true): string | null {
    const sep = isWin() ? ';' : ':';
    for (const dir of (env('PATH')).split(sep)) {
        if (!dir) continue;
        for (const name of names) {
            const p = path.join(dir, name);
            if (isFile(p) && accept(p)) return p;
        }
    }
    return null;
}

// ===== Node.js 可执行文件查找 =====

function nodeCandidates(): string[] {
    if (!isWin()) {
        return [
            path.join(home(), '.local', 'bin'),
            path.join(home(), '.npm-global', 'bin'),
            path.join(home(), '.volta', 'bin'),
            path.join(home(), 'bin'),
            '/usr/local/bin',
            '/opt/homebrew/bin',
            env('NVM_BIN'),
        ].map((dir) => dir && path.join(dir, nodeBinName()));
    }

    const dirs = [path.dirname(process.execPath)];
    const appData = env('APPDATA');
    if (appData) dirs.push(appData, path.join(appData, 'npm'));
    const pf = env('ProgramFiles') || 'C:\\Program Files';
    const pf86 = env('ProgramFiles(x86)') || 'C:\\Program Files (x86)';
    dirs.push(path.join(pf, 'nodejs'), path.join(pf86, 'nodejs'));
    const lad = env('LOCALAPPDATA');
    if (lad) dirs.push(path.join(lad, 'Programs', 'nodejs'));
    if (env('NVM_SYMLINK')) dirs.push(env('NVM_SYMLINK'));

    // WorkBuddy 自带 Node（按版本目录扫描）
    if (home()) {
        const versionsDir = path.join(home(), '.workbuddy', 'binaries', 'node', 'versions');
        try {
            for (const v of fs.readdirSync(versionsDir)) dirs.push(path.join(versionsDir, v));
        } catch { /* 目录不存在属正常 */ }
    }
    // 非 C 盘安装（跳过与 ProgramFiles 同根的盘）
    for (const drive of ['C:', 'D:', 'E:']) {
        if (`${drive}\\` !== path.parse(pf).root.toUpperCase()) {
            dirs.push(path.join(`${drive}\\Program Files`, 'nodejs'));
        }
    }
    return dirs.map((dir) => dir && path.join(dir, nodeBinName()));
}

export function findNodeExecutable(): string | null {
    const hit = firstHit(nodeCandidates().filter(isFile));
    if (hit) {
        bbLog('[WB] found node at:', hit);
        return hit;
    }
    bbLog("[WB] WARNING: node not found in any search path, falling back to 'node'");
    return 'node';
}

// ===== CodeBuddy CLI 路径查找 =====

const WB_CLI_REL = ['Resources', 'app.asar.unpacked', 'cli', 'bin'] as const;

/**
 * Windows 上 parent 目录里 WorkBuddy 的 CLI 候选。国际版的目录叫 WorkBuddyAI；
 * 5.12 起程序在 versions\\<版本>\\ 里（5.12.4 实测），更新后可能有多个，从新到旧排。
 */
function workbuddyWindowsCandidates(parent: string): string[] {
    return ['WorkBuddy', 'WorkBuddyAI'].flatMap((name) => {
        const root = path.join(parent, name);
        let versions: string[] = [];
        try {
            versions = fs.readdirSync(path.join(root, 'versions')).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        } catch { /* 旧版没有 versions 目录 */ }
        // 优先可直接执行的 .exe / .cmd，避免选中无扩展名的 npm shell shim
        return [...versions.map((version) => path.join(root, 'versions', version)), root].flatMap((dir) =>
            ['codebuddy.exe', 'codebuddy.cmd', 'codebuddy'].map((file) => path.join(dir, ...WB_CLI_REL, file)));
    });
}

function codebuddyCandidates(): string[] {
    if (!isWin()) {
        return [
            // 官方 CodeBuddy CLI（npm 全局 / 常见用户目录）优先
            path.join(home(), '.local', 'bin', 'codebuddy'),
            path.join(home(), '.npm-global', 'bin', 'codebuddy'),
            path.join(home(), '.volta', 'bin', 'codebuddy'),
            path.join(home(), 'bin', 'codebuddy'),
            '/usr/local/bin/codebuddy',
            '/opt/homebrew/bin/codebuddy',
            // WorkBuddy 桌面版内置 CLI 作为兼容回退
            ...['WorkBuddy.app', 'WorkBuddy AI.app'].flatMap((app) => ['/Applications', path.join(home(), 'Applications')]
                .map((dir) => path.join(dir, app, 'Contents', ...WB_CLI_REL, 'codebuddy'))),
        ];
    }

    const lad = env('LOCALAPPDATA');
    const appData = env('APPDATA');
    const pf = env('ProgramFiles') || 'C:\\Program Files';
    const pf86 = env('ProgramFiles(x86)') || 'C:\\Program Files (x86)';
    const list: string[] = [];

    // 官方 CodeBuddy CLI（npm / node 全局）优先
    if (appData) list.push(path.join(appData, 'npm', 'codebuddy.cmd'), path.join(appData, 'npm', 'codebuddy'));
    list.push(
        path.join(pf, 'nodejs', 'codebuddy.cmd'),
        path.join(pf, 'nodejs', 'node_modules', '.bin', 'codebuddy.cmd'),
        path.join(pf86, 'nodejs', 'node_modules', '.bin', 'codebuddy.cmd'),
    );
    // WorkBuddy 桌面版内置 CLI 作为兼容回退
    if (lad) list.push(...workbuddyWindowsCandidates(path.join(lad, 'Programs')));
    list.push(...workbuddyWindowsCandidates(pf), ...workbuddyWindowsCandidates(pf86));
    for (const drive of ['C:', 'D:', 'E:']) {
        for (const dir of ['Program Files', 'Program Files (x86)']) {
            list.push(...workbuddyWindowsCandidates(`${drive}\\${dir}`));
        }
    }
    return list;
}

export function resolveCodebuddyPath(customPath: string): string {
    // 显式路径保持原样；自动发现优先官方 CodeBuddy CLI，再回退 WorkBuddy 桌面版内置 CLI。
    // 官方 CLI 走公开的 `--acp`，不依赖 WorkBuddy 桌面端内部通道（WBIPC/sidecar/扩展）。
    if (customPath) return customPath;
    const fromEnv = env('CODEBUDDY_PATH');
    if (fromEnv) return fromEnv;

    const extra = [
        env('NVM_BIN') && path.join(env('NVM_BIN'), 'codebuddy'),
        env('npm_config_prefix') && path.join(env('npm_config_prefix'), 'bin', 'codebuddy'),
    ];
    const candidates = [...codebuddyCandidates(), ...extra];
    const names = isWin() ? ['codebuddy.exe', 'codebuddy.cmd', 'codebuddy'] : ['codebuddy'];
    // 1) 官方 CodeBuddy CLI：候选目录 → PATH
    const official = firstHit(candidates.filter(isOfficialCodebuddyCli))
        ?? findOnPath(names, isOfficialCodebuddyCli);
    if (official) {
        // 直接用 node 运行包里的脚本：经过 .cmd 时，参数里的引号会丢失（实测），自定义代理的 JSON 会失效
        const script = npmPackageScript(official);
        bbLog('[WB] resolved official codebuddy path:', script);
        return script;
    }
    // 2) 兼容回退：WorkBuddy 桌面版内置 CLI
    const bundled = firstHit(candidates.filter(isWorkbuddyBundledCli))
        ?? findOnPath(names, isWorkbuddyBundledCli);
    if (bundled) {
        bbLog('[WB] resolved WorkBuddy bundled codebuddy path:', bundled);
        return bundled;
    }

    return '';
}

/** 完整路径指向的文件不存在；裸命令由系统在 PATH 里找，这里不判断 */
export function isCliFileMissing(scriptPath: string): boolean {
    return path.isAbsolute(scriptPath) && !fs.existsSync(scriptPath);
}

/**
 * Windows 上 npm 生成的 codebuddy.cmd 不是链接，脚本和 product.json 在旁边的包目录里：返回那个脚本。
 * 其他情况原样返回。
 */
function npmPackageScript(scriptPath: string): string {
    if (!isWin() || !/^(codebuddy|codebuddy-code|cbc)\.cmd$/i.test(path.basename(scriptPath))) return scriptPath;
    const dir = path.dirname(scriptPath);
    const modules = path.basename(dir) === '.bin' ? path.dirname(dir) : path.join(dir, 'node_modules');
    const script = path.join(modules, '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy');
    return fs.existsSync(scriptPath) && fs.existsSync(script) ? script : scriptPath;
}

/** 官方 CodeBuddy CLI（npm 全局安装）：product.json 的 productName / authentication.id 精确匹配 */
export function isOfficialCodebuddyCli(scriptPath: string): boolean {
    let realPath = npmPackageScript(scriptPath);
    try { realPath = fs.realpathSync(realPath); } catch { /* 尚未安装或 PATH 裸命令 */ }
    try {
        const product = JSON.parse(fs.readFileSync(path.join(path.dirname(realPath), '..', 'product.json'), 'utf8')) as { productName?: string; authentication?: { id?: string } } | null;
        return product?.productName === 'CodeBuddy'
            || product?.authentication?.id === 'Tencent-Cloud.coding-copilot';
    } catch { return false; }
}

/** CLI 包的版本；读不到（如 Hermes）时返回空 */
export function cliPackageVersion(scriptPath: string): string {
    let realPath = npmPackageScript(scriptPath);
    try { realPath = fs.realpathSync(realPath); } catch { /* 尚未安装或 PATH 裸命令 */ }
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(realPath), '..', 'package.json'), 'utf8')) as { version?: string };
        return String(pkg.version ?? '');
    } catch { return ''; }
}

/** 识别 WorkBuddy 内置 CLI，兼容符号链接和带产品标识的自定义安装目录。 */
export function isWorkbuddyBundledCli(scriptPath: string): boolean {
    let realPath = scriptPath;
    try { realPath = fs.realpathSync(scriptPath); } catch { /* 尚未安装或 PATH 裸命令 */ }
    if (/[\\/]WorkBuddy(?:\.app[\\/]Contents)?[\\/]Resources[\\/]app\.asar\.unpacked[\\/]cli[\\/]/i.test(realPath)) return true;
    try {
        const product = JSON.parse(fs.readFileSync(path.join(path.dirname(realPath), '..', 'product.json'), 'utf8')) as { productName?: string; authentication?: { id?: string } } | null;
        return ['WorkBuddy', 'WorkBuddy AI'].includes(product?.productName)
            || ['workbuddy-desktop', 'workbuddy-desktop-ai'].includes(product?.authentication?.id);
    } catch { return false; }
}

/** Hermes CLI 发现：自定义覆盖（原样，不校验存在性）→ 常见安装位 → PATH → bare fallback（'hermes' 交 OS 解析） */
export function resolveHermesPath(customPath: string): string {
    const custom = customPath.trim();
    if (custom) return custom;
    const candidates = isWin()
        ? [path.join(home(), '.local', 'bin', 'hermes.exe'), path.join(home(), '.hermes', 'bin', 'hermes.exe')]
        : [
            path.join(home(), '.local', 'bin', 'hermes'),
            path.join(home(), '.hermes', 'bin', 'hermes'),
            '/usr/local/bin/hermes',
            '/opt/homebrew/bin/hermes',
        ];
    const hit = firstHit(candidates);
    if (hit) {
        bbLog('[WB] resolved hermes path:', hit);
        return hit;
    }
    const onPath = findOnPath(isWin() ? ['hermes.exe', 'hermes.cmd', 'hermes'] : ['hermes']);
    return onPath ?? 'hermes';
}

/**
 * 通用 ACP 智能体的命令：写了路径就原样使用，只写名字就去 PATH 和常见安装目录里找。
 * nvm 和 fnm 只在终端里改 PATH，从访达启动的 Obsidian 看不到，所以自己找（nvm 按版本从新到旧，fnm 用默认版本）。
 */
export function resolveAgentCommand(command: string): string {
    const name = command.trim().replace(/^~(?=[\\/])/, home());
    if (!name || /[\\/]/.test(name)) return name;
    const files = isWin() && !path.extname(name) ? [`${name}.exe`, `${name}.cmd`] : [name];
    const nvm = path.join(home(), '.nvm', 'versions', 'node');
    let versions: string[] = [];
    try {
        versions = fs.readdirSync(nvm).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    } catch { /* 没装 nvm */ }
    const dirs = [
        ...nodeCandidates().filter(Boolean).map((p) => path.dirname(p)),
        ...versions.map((v) => path.join(nvm, v, 'bin')),
        ...[path.join(home(), '.local', 'share', 'fnm'), path.join(home(), 'Library', 'Application Support', 'fnm')]
            .map((dir) => path.join(dir, 'aliases', 'default', 'bin')),
        path.join(env('APPDATA'), 'fnm', 'aliases', 'default'),
        path.join(home(), '.bun', 'bin'),
        path.join(home(), '.opencode', 'bin'),
    ];
    return findOnPath(files) ?? firstHit(dirs.flatMap((dir) => files.map((file) => path.join(dir, file)))) ?? name;
}

/** npm 装的智能体靠 `env node` 启动，而从访达启动的 Obsidian 的 PATH 里没有 node */
export function agentEnv(scriptPath: string, nodePath: string): NodeJS.ProcessEnv {
    const dirs = [scriptPath, nodePath || resolveAgentCommand('node')].filter((p) => path.isAbsolute(p)).map((p) => path.dirname(p));
    return { ...process.env, PATH: [...new Set(dirs), env('PATH')].join(isWin() ? ';' : ':') };
}

// ===== 跨平台 spawn 策略辅助函数 =====

const WRAPPER_EXTS = new Set(['.cmd', '.exe', '.bat']);

export function isWindowsWrapper(scriptPath: string): boolean {
    return WRAPPER_EXTS.has(path.extname(scriptPath).toLowerCase());
}

export function isBareFallback(scriptPath: string): boolean {
    // 兜底值 'codebuddy' 不是真实文件路径，让 OS 在 PATH 里找
    return scriptPath === 'codebuddy' || !path.isAbsolute(scriptPath);
}

export function needsWindowsShell(scriptPath: string): boolean {
    const ext = path.extname(scriptPath).toLowerCase();
    return isWin() && (ext === '.cmd' || ext === '.bat');
}

/**
 * 经 cmd.exe 启动时，Node 不给命令加引号，路径有空格、括号等就会断开，所以在真正启动的地方加上。
 * 两种情况不能加（实测）：不经过 shell 时会找不到文件；不带目录的命令名加了以后，.cmd 里的 %~dp0 会指向当前目录。
 */
export function shellCommand(command: string, shell: boolean): string {
    return shell && /[\\/]/.test(command) ? `"${command}"` : command;
}

/** cmd.exe 的命令最长 8191 个字符，还要给路径和 .cmd 里的内容留出空间 */
const MAX_SHELL_JSON = 7_500;

/**
 * JSON 参数经 cmd.exe 时的安全写法，太长时返回 null。
 * Node 不转义参数：JSON 的引号会丢，其中的 & | 等还可能被当成命令执行（实测）。
 * 所以把字符串里的特殊字符写成 \uXXXX，内容不变；剩下的引号都是 JSON 结构用的，写成 \" 由 CLI 还原。
 * 这样没有 cmd.exe 会处理的符号，.cmd 用 %* 或 call 再解析几次都一样。
 */
export function shellJson(json: string): string | null {
    const unicode = (c: string) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0');
    const arg = '"' + JSON.stringify(JSON.parse(json))
        .replace(/\\["\\]/g, (pair) => unicode(pair[1]))
        .replace(/[^\w {}[\]:,"\\.+\-\u0080-\uffff]/g, unicode)
        .replace(/"/g, '\\"') + '"';
    return arg.length > MAX_SHELL_JSON ? null : arg;
}

/** 自定义代理经 .cmd 启动时是否放不下（放不下就不会传给 CLI） */
export function agentsTooLong(json: string, scriptPath: string): boolean {
    if (!json || !needsWindowsShell(scriptPath)) return false;
    try { return shellJson(json) === null; } catch { return false; } // JSON 无效时另有提示
}

/**
 * 根据脚本路径类型选择正确的 spawn 方式：
 * - Windows 包装器（.cmd/.exe/.bat）或裸命令直接 spawn
 * - 纯脚本通过 node 可执行文件运行
 */
export function spawnCli(
    scriptPath: string,
    args: string[],
    options: SpawnOptions,
    nodeBin?: string
): ReturnType<typeof spawn> {
    if (isWindowsWrapper(scriptPath) || isBareFallback(scriptPath)) {
        return spawn(scriptPath, args, options);
    }
    return spawn(nodeBin || findNodeExecutable() || 'node', [scriptPath, ...args], options);
}
