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
