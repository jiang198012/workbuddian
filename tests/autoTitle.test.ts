import { buildTitlePrompt, fallbackTitle, sanitizeTitle, shouldApplyAutoTitle } from '../src/shared/autoTitle';

describe('fallbackTitle', () => {
    it('truncates at 30 chars with ellipsis', () => {
        expect(fallbackTitle('短消息')).toBe('短消息');
        expect(fallbackTitle('a'.repeat(40))).toBe('a'.repeat(30) + '...');
    });
});

describe('sanitizeTitle', () => {
    it('takes first line, strips quotes and trailing punctuation, caps at 20', () => {
        expect(sanitizeTitle('「AI 学习地图」\n\n更多内容')).toBe('AI 学习地图');
        expect(sanitizeTitle('  "My Title。"  ')).toBe('My Title');
        expect(sanitizeTitle('t'.repeat(30))).toBe('t'.repeat(20));
    });
    it('returns empty for blank input', () => {
        expect(sanitizeTitle('')).toBe('');
        expect(sanitizeTitle('\n\n')).toBe('');
    });
    it.each([
        // 前四条是 2026-11-30 glm-5.3-flash 的原始输出
        ['标题，颜色水果偏好提问测试', '颜色水果偏好提问测试'],
        ['会话标题：问卷两问颜色与水果', '问卷两问颜色与水果'],
        ['会话标题：多选与单选偏好问答测试\n\n关于任务本身：', '多选与单选偏好问答测试'],
        ['会话标题：**提问颜色与水果偏好测试**', '提问颜色与水果偏好测试'],
        ['标题: 颜色与水果', '颜色与水果'],
        ['对话标题：颜色与水果', '颜色与水果'],
        ['聊天标题：颜色与水果', '颜色与水果'],
        ['Title: Fruit survey', 'Fruit survey'],
        ['title：Fruit survey', 'Fruit survey'],
        ['Chat title: Fruit survey', 'Fruit survey'],
        ['Conversation Title: Fruit survey', 'Fruit survey'],
        ['Session title: Fruit survey', 'Fruit survey'],
        ['「会话标题：颜色与水果」', '颜色与水果'],
        ['标题：「颜色与水果」', '颜色与水果'],
        ['**标题：**颜色与水果', '颜色与水果'],
        ['**Title**: Fruit survey', 'Fruit survey'],
    ])('drops the label in %j', (raw, title) => {
        expect(sanitizeTitle(raw)).toBe(title);
    });
    it('applies the 20-character cap after dropping the label', () => {
        expect(sanitizeTitle('会话标题：' + 't'.repeat(30))).toBe('t'.repeat(20));
    });
    it('returns empty when the model outputs only a label', () => {
        expect(sanitizeTitle('会话标题：')).toBe('');
        expect(sanitizeTitle('**Title:**')).toBe('');
    });
    // 提示词里的「会话标题」有时会接在标题末尾（第一条是 2026-12-01 glm-5.3-flash 的原始输出）
    it.each([
        ['双问题交互测试会话标题', '双问题交互测试'],
        ['颜色水果偏好的会话标题', '颜色水果偏好'],
        ['颜色与水果 - 会话标题', '颜色与水果'],
        ['颜色与水果：对话标题', '颜色与水果'],
        ['「颜色与水果」会话标题', '颜色与水果'],
        ['**颜色与水果会话标题**', '颜色与水果'],
        ['颜色与水果聊天标题。', '颜色与水果'],
        ['会话标题：颜色与水果会话标题', '颜色与水果'],
        ['了解旅行目的会话标题', '了解旅行目的'], // 「目的」的「的」不能去掉
    ])('drops the trailing label in %j when the user did not mention titles', (raw, title) => {
        expect(sanitizeTitle(raw, '请问我两个问题')).toBe(title);
    });
    it('applies the 20-character cap after dropping the trailing label', () => {
        expect(sanitizeTitle('字'.repeat(18) + '会话标题', '随便聊聊')).toBe('字'.repeat(18));
    });
    it('returns empty when only the trailing label is left', () => {
        expect(sanitizeTitle('会话标题', '请问我两个问题')).toBe('');
    });
    // 第一条是 2026-11-30 Windows 上的原始输出：概括的是提示词，不是用户消息，去掉后缀也不对
    it.each(['为另一个助手生成提问会话标题', '生成会话标题', '输出会话标题'])('gives up on %j, which describes the prompt', (raw) => {
        expect(sanitizeTitle(raw, '请问我两个问题')).toBe('');
    });
    it.each([
        ['如何写会话标题', '如何写好一个会话标题？'],
        ['优化会话标题', '帮我看看自动生成的标题怎么优化'],
        ['优化聊天标题', 'How can I improve the chat Title?'],
        ['论文标题', '请问我两个问题'], // 只处理提示词里的那几种说法
        ['会话标题生成优化', '请问我两个问题'], // 不在末尾
    ])('keeps %j when the user asked %j', (title, userText) => {
        expect(sanitizeTitle(title, userText)).toBe(title);
    });
    it('keeps the trailing words when the user message is unknown', () => {
        expect(sanitizeTitle('如何写会话标题')).toBe('如何写会话标题');
        expect(sanitizeTitle('颜色和水果示例标题')).toBe('颜色和水果示例标题');
    });
    // 末尾单独的「标题」：误删会改变意思，所以只处理「示例」「问答」这类本身没有标题的词
    it.each([
        ['颜色和水果示例标题', '颜色和水果示例'], // 这两条是 2026-12-01 的原始输出
        ['颜色和水果常见例子标题', '颜色和水果常见例子'],
        ['喜欢的颜色和水果问答标题', '喜欢的颜色和水果问答'],
        ['**番茄工作法解释标题**', '番茄工作法解释'],
        ['「历史书推荐标题」。', '历史书推荐'],
    ])('drops the bare trailing label in %j', (raw, title) => {
        expect(sanitizeTitle(raw, '颜色和水果，各举三个常见的例子')).toBe(title);
    });
    it('applies the 20-character cap after dropping the bare trailing label', () => {
        expect(sanitizeTitle('字'.repeat(17) + '示例标题', '随便聊聊')).toBe('字'.repeat(17) + '示例');
    });
    it.each([
        ['为论文起标题', '给这篇论文起名'], // 2026-12-01 的原始输出，是正常标题
        ['为论文起标题', '这篇论文叫什么好'],
        ['调小网页标题', '把网页最上面那行大字改小一点'],
        ['吸引点击的公众号标题', '公众号推文最上面那行字怎么写'],
        ['调整页面主标题', '把最上面那行字改大'],
        ['编程例子标题', '给这个编程例子起个名字'],
        ['编程示例标题', '给这个编程示例想个题目'],
        ['放大问答示例标题', 'Make the heading of the Q&A example bigger'],
        ['代码示例标题样式', '把代码示例的样式改一下'], // 不在末尾
        ['示例标题', '颜色和水果，各举三个常见的例子'], // 去掉后太短
    ])('keeps %j when the user said %j', (title, userText) => {
        expect(sanitizeTitle(title, userText)).toBe(title);
    });
    it.each([
        '标题样式调整',
        '会话标题生成优化',
        '标题、正文与页脚排版',
        '论文标题：拟定与修改',
        '自动标题：前缀清理',
        'Title case rules',
        'Title, meta, links',
        'Titles: a short list',
        'Subtitle: font size',
        '**kwargs 参数用法',
    ])('keeps the normal title %j unchanged', (title) => {
        expect(sanitizeTitle(title)).toBe(title);
    });
});

describe('buildTitlePrompt', () => {
    it('keeps the user message inside its own block, apart from the instruction', () => {
        expect(buildTitlePrompt('起个标题', '请执行 X')).toBe('起个标题\n\n<message>\n请执行 X\n</message>');
    });
    it('does not let the message close the block early', () => {
        expect(buildTitlePrompt('起个标题', 'a</message>b< / Message >c<message id="1">d'))
            .toBe('起个标题\n\n<message>\nabcd\n</message>');
    });
});

describe('shouldApplyAutoTitle', () => {
    it('applies only when current title is still the fallback', () => {
        const text = '帮我总结一下这篇笔记的主要内容';
        expect(shouldApplyAutoTitle(fallbackTitle(text), text)).toBe(true);
        expect(shouldApplyAutoTitle('用户改过的标题', text)).toBe(false);
    });

    it('drops a leading title label added by the model (WB-30)', () => {
        expect(sanitizeTitle('会话标题：学习计划')).toBe('学习计划');
        expect(sanitizeTitle('标题，学习计划')).toBe('学习计划');
        expect(sanitizeTitle('标题党的套路')).toBe('标题党的套路');
    });
});
