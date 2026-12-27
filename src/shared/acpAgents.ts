export interface AcpAgentPreset {
    name: string;
    /** 启动命令：用户要先自己安装，插件不会替用户下载 */
    command: string;
    install: string;
    /** 首次使用前在终端里运行，完成登录或配置 */
    login: string;
    /** 用真实程序跑通过全部流程（模型服务是本机模拟的，没有用真实账号） */
    tested?: boolean;
    /** 只针对这个智能体的提醒（i18n 键） */
    note?: string;
}

/** 命令名和参数以各项目当前的官方说明为准（2026-12-26 核对） */
export const ACP_AGENT_PRESETS: readonly AcpAgentPreset[] = [
    { name: 'Claude Code', command: 'claude-agent-acp', install: 'npm i -g @agentclientprotocol/claude-agent-acp', login: 'claude', tested: true, note: 'acp.claudeNote' },
    { name: 'Codex', command: 'codex-acp', install: 'npm i -g @agentclientprotocol/codex-acp', login: 'codex login' },
    { name: 'Kimi Code', command: 'kimi acp', install: 'npm i -g @moonshot-ai/kimi-code', login: 'kimi', tested: true },
    { name: 'Qwen Code', command: 'qwen --acp', install: 'npm i -g @qwen-code/qwen-code', login: 'qwen', tested: true },
    { name: 'OpenCode', command: 'opencode acp', install: 'npm i -g opencode-ai', login: 'opencode auth login' },
    { name: 'DeepSeek Harness', command: 'dsh --profile acp', install: 'npm i -g @deepseek-ai/dsh', login: 'dsh web' },
];

/** 拆成命令和参数：引号里的空格保留；反斜杠是 Windows 路径的一部分，不当转义 */
export function splitCommandLine(line: string): string[] {
    return (line.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((part) => part.replace(/^(["'])(.*)\1$/, '$2'));
}

/** 提示里显示的名字：预设用产品名，其他用程序名 */
export function acpAgentName(line: string): string {
    const preset = ACP_AGENT_PRESETS.find((p) => p.command === line.trim());
    if (preset) return preset.name;
    const command = splitCommandLine(line)[0] ?? '';
    return command.split(/[\\/]/).pop()!.replace(/\.(exe|cmd|bat)$/i, '') || 'ACP';
}
