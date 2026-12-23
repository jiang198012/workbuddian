/** 诊断信息：版本、CLI 状态和运行日志，供用户贴到 issue 里。纯函数，无 Obsidian 依赖 */

const HIDDEN = '<hidden>';

/** 密钥的值：带引号的取到配对的引号（日志可能截断，没有配对就到行尾），不带引号的取到空白 */
const VALUE = String.raw`(?:\\"(?:(?!\\").)*(?:\\"|$)|"(?:\\.|[^"\\\n])*(?:"|$)|'[^'\n]*(?:'|$)|[^\s"']+)`;
const SECRET_FIELD = new RegExp(
    String.raw`((?:password|passwd|secret|token|credential|(?:api|access|private|client|auth)[_-]?key)\\?["']?\s*[:=]\s*)` + VALUE, 'gim');
const SECRET_FLAG = new RegExp(String.raw`(--[\w-]*(?:password|secret|token|key)\s+)` + VALUE, 'gim');

/** 用户目录 → 正则：正反斜杠、JSON 里的双反斜杠都认；后面还有字符的是别的目录（/Users/ice 不匹配 /Users/icecream） */
function homePattern(home: string): RegExp | null {
    const parts = home.split(/[\\/]+/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (!parts.some(Boolean)) return null;
    return new RegExp(parts.join('[\\\\/]+') + '(?![\\p{L}\\p{N}_.-])', 'giu');
}

/** 去掉用户目录、密钥和邮箱。只能认出常见写法，所以复制后仍要提醒用户自己看一遍 */
export function redact(text: string, home: string): string {
    const pattern = homePattern(home);
    return (pattern ? text.replace(pattern, '~') : text)
        // MCP 配置里的环境变量和请求头常有密钥；日志会截断，JSON 可能不完整，所以整段去掉
        .replace(/"mcpServers":\[(?!\]).*/g, `"mcpServers":${HIDDEN}`)
        // 整个请求头的值都去掉：Basic、Token 等写法的凭据在空格后面
        .replace(/((?:authorization|cookie)\\?["']?\s*[:=]\s*\\?["']?)[^"'\r\n]+/gi, `$1${HIDDEN}`)
        .replace(/\bBearer\s+[^\s"',]+/gi, `Bearer ${HIDDEN}`)
        .replace(SECRET_FIELD, `$1${HIDDEN}`)
        .replace(SECRET_FLAG, `$1${HIDDEN}`)
        .replace(/\/\/[^\s/@]+@/g, `//${HIDDEN}@`)
        .replace(/\bsk-[\w-]{8,}/g, HIDDEN)
        .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, HIDDEN)
        .replace(/[\w.+-]+@(?:[\w-]+\.)+[a-z]{2,}\b/gi, '<email>');
}

export function formatDiagnostics(environment: Record<string, string>, logs: string[], home: string): string {
    const lines = Object.entries(environment).map(([name, value]) => `${name}: ${value}`);
    return redact([...lines, '', ...(logs.length ? logs : ['(no logs)'])].join('\n'), home);
}
