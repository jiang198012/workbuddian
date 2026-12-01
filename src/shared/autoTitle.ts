/** 自动会话标题的纯逻辑：fallback 公式、生成结果清洗、覆盖保护 */

/** manager 的截断式 fallback 标题（首条 user 消息前 30 字） */
export function fallbackTitle(content: string): string {
    return content.substring(0, 30) + (content.length > 30 ? '...' : '');
}

/**
 * 模型有时会加的标签，如「会话标题：」「标题，」「**Title:**」，后面是标题正文。
 * 必须带分隔符，「标题样式调整」这类正常标题才不会被误删；英文逗号不算，"Title, meta, links" 是正常标题。
 */
const TITLE_LABEL = /^["'「『《<*]*(?:(?:会话|对话|聊天)?标题[\s*]*[：:，]|(?:(?:chat|conversation|session)\s+)?title[\s*]*[：:])(.*)/i;

/** 提示词里的「会话标题」有时会接在标题末尾，如「双问题交互测试会话标题」（连同前面的「的」和分隔符一起去掉，「目的」除外） */
const TITLE_SUFFIX = /[\s:：\-—]*(?:(?<!目)的)?(?:会话|对话|聊天)标题(?=["'」』》>。.!?！？*\s]*$)/;
/**
 * 末尾单独的「标题」，如「颜色和水果示例标题」。误删会改变意思（「调小网页标题」会变成「调小网页」），
 * 所以只处理本身没有标题的词，去掉后至少剩 4 个字，用户消息也不能提到题目、起名之类。
 */
const BARE_SUFFIX = /(?<=.{2}(?:示例|例子|举例|实例|问答|简答|解释|推荐|比较|测试))标题(?=["'」』》>。.!?！？*\s]*$)/;
const NAMING = /题目|[起取命]名|名字|名称|heading|headline|\bh[1-6]\b/i;
/** 去掉后缀后，剩下的是在描述提示词，如「为另一个助手生成提问会话标题」「生成会话标题」 */
const PROMPT_LEAK = /另一个助手|(?:生成|输出)$/;

/**
 * 清洗模型输出的标题：取首行、去标签（连同加粗标记）、去引号句号、限 20 字；空则返回空串（调用方放弃）。
 * 「如何写会话标题」也是正常标题，所以只在用户消息没提到标题时才去后缀；不知道用户消息时不去。
 */
export function sanitizeTitle(raw: string, userText?: string): string {
    let firstLine = (raw.split('\n')[0] ?? '').trim()
        .replace(TITLE_LABEL, (_, title: string) => title.replace(/\*\*/g, '').trim());
    if (userText !== undefined && !/标题|title/i.test(userText)) {
        const suffix = TITLE_SUFFIX.test(firstLine) || NAMING.test(userText) ? TITLE_SUFFIX : BARE_SUFFIX;
        if (suffix.test(firstLine)) {
            firstLine = firstLine.replace(suffix, '').replace(/\*\*/g, '').trim();
            if (PROMPT_LEAK.test(firstLine)) return '';
        }
    }
    const stripped = firstLine.replace(/^["'「『《<]+|["'」』》>。.!?！？]+$/g, '').trim();
    return stripped.slice(0, 20);
}

/** 标题请求对后端的最小依赖（两个 provider 天然满足） */
export interface TitleApi {
    sendMessage(
        key: string, text: string, vaultPath?: string, addDirs?: string[], permissionModeOverride?: undefined,
        images?: undefined, mcpNames?: undefined, configOverride?: { mode?: string },
    ): AsyncIterable<{ type: string; content: string }>;
    cancel(key: string): void;
}

/**
 * 把用户消息单独放进 <message>，并去掉消息里自带的同名标签，防止提前闭合。
 * 直接拼在提示词后面时，模型会把它当成任务执行（2026-11-30 实测 7/15 次调用了工具，隔离后 0/15）。
 */
export function buildTitlePrompt(instruction: string, userText: string): string {
    return `${instruction}\n\n<message>\n${userText.replace(/<\s*\/?\s*message\b[^>]*>/gi, '')}\n</message>`;
}

/**
 * 发一次标题请求并返回清洗后的标题；放弃时返回空串。
 * 提示词隔离不是安全边界，所以还要：固定每步询问（不跟随全局的完全访问；没有批准卡，需要批准的操作会被拒绝），
 * 并在出现工具调用时立即停止、丢弃已收到的内容。
 */
export async function requestTitle(
    api: TitleApi, key: string, prompt: string, vaultPath?: string, userText?: string,
): Promise<string> {
    let out = '';
    const stream = api.sendMessage(key, prompt, vaultPath, [], undefined, undefined, undefined, { mode: 'default' });
    for await (const chunk of stream) {
        if (chunk.type === 'tool') {
            api.cancel(key);
            return '';
        }
        if (chunk.type === 'text') out += chunk.content;
    }
    return sanitizeTitle(out, userText);
}

/** 仅当当前标题仍是 fallback（用户未手动改名）时才允许自动标题覆盖 */
export function shouldApplyAutoTitle(currentTitle: string, userText: string): boolean {
    return currentTitle === fallbackTitle(userText);
}
