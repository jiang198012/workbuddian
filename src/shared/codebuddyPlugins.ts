/** CodeBuddy 插件发现的纯逻辑（R7）：扫描 marketplaces 目录读插件清单。纯 Node(fs/path),无 obsidian import */

import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { buildSpawnCommand } from '../providers/acp/client';
import { shellCommand } from '../utils/cliPath';

export interface CodebuddyPluginInfo {
    name: string;
    description: string;
    marketplace: string;
    /** 插件 manifest 所在目录（供 CLI 命令引用） */
    dir: string;
}

/** 从 plugin.json 里安全读字符串字段 */
function str(d: Record<string, unknown>, key: string): string {
    const v = d[key];
    return typeof v === 'string' ? v : '';
}

/**
 * 扫描 CodeBuddy 插件市场的所有插件。
 * 目录结构: <pluginsRoot>/marketplaces/<市场名>/plugins/<插件名>/.codebuddy-plugin/plugin.json
 * 返回按市场分组的插件列表;目录缺失返回 []。
 */
export function discoverPlugins(pluginsRoot: string = codebuddyPluginsRoot()): CodebuddyPluginInfo[] {
    const out: CodebuddyPluginInfo[] = [];
    const marketsDir = join(pluginsRoot, 'marketplaces');
    let markets: string[];
    try {
        markets = readdirSync(marketsDir, { withFileTypes: true })
            .filter((e) => e.isDirectory() && !e.name.endsWith('.zip'))
            .map((e) => e.name);
    } catch {
        return [];
    }
    for (const market of markets) {
        const pluginsDir = join(marketsDir, market, 'plugins');
        let pluginDirs: string[];
        try {
            pluginDirs = readdirSync(pluginsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
        } catch {
            continue; // 该市场无 plugins 目录，跳过
        }
        for (const pdir of pluginDirs) {
            const manifestPath = join(pluginsDir, pdir, '.codebuddy-plugin', 'plugin.json');
            let raw: unknown;
            try {
                raw = JSON.parse(readFileSync(manifestPath, 'utf-8'));
            } catch {
                continue; // 无合法 manifest，跳过
            }
            if (!raw || typeof raw !== 'object') continue;
            const rec = raw as Record<string, unknown>;
            const name = str(rec, 'name') || pdir;
            out.push({
                name,
                description: str(rec, 'description'),
                marketplace: market,
                dir: join(pluginsDir, pdir),
            });
        }
    }
    return out;
}

/** 启用、禁用或更新插件的启动命令；插件名不能安全地经过 cmd.exe 时返回 null */
export function pluginCommand(cliPath: string, nodePath: string, args: string[], name: string):
    { command: string; args: string[]; shell: boolean } | null {
    // 从访达 / 程序坞打开时 PATH 里没有 node，Windows 的 .cmd 又必须经 shell：与聊天走同一套启动方式
    const cli = buildSpawnCommand(cliPath, nodePath, ['plugin', ...args, name]);
    // 经 cmd.exe 时参数不会转义，而插件名来自市场里的文件：名称含 & 就会多执行一条命令（实测）。
    // .cmd 还会用 %* 把参数再解析一次，转义很容易漏，所以只放行安全字符
    if (cli.shell && !/^[\w.@-]+$/.test(name)) return null;
    return { ...cli, command: shellCommand(cli.command, cli.shell) };
}

/** CodeBuddy 插件根目录(默认 ~/.codebuddy/plugins) */
export function codebuddyPluginsRoot(): string {
    return join(homeDir(), '.codebuddy', 'plugins');
}

function homeDir(): string {
    return process.env.HOME ?? process.env.USERPROFILE ?? '';
}
