import { parseAskQuestions, buildAskAnswers, type AskQuestion } from '../src/shared/askQuestion';

describe('parseAskQuestions', () => {
    it('reads single and multi-select questions from the tool input', () => {
        // 2026-11-30 活探针实录（CLI 2.177.1）：单选题不带 multiSelect 字段
        expect(parseAskQuestions({ questions: [
            { question: '喜欢哪种颜色？', header: '颜色', options: [{ label: '红色', description: '选择红色' }, { label: '蓝色' }] },
            { question: '喜欢哪些水果？', header: '水果', multiSelect: true, options: [{ label: '苹果', description: '' }] },
        ] })).toEqual([
            { question: '喜欢哪种颜色？', header: '颜色', multiSelect: false,
                options: [{ label: '红色', description: '选择红色' }, { label: '蓝色', description: '' }] },
            { question: '喜欢哪些水果？', header: '水果', multiSelect: true, options: [{ label: '苹果', description: '' }] },
        ]);
    });

    it('drops options without a label but keeps the question (free text still works)', () => {
        expect(parseAskQuestions({ questions: [{ question: 'Q', options: [{ description: 'x' }, 'bad'] }] }))
            .toEqual([{ question: 'Q', header: '', multiSelect: false, options: [] }]);
    });

    it('returns nothing when any question is malformed, so answer indexes never shift', () => {
        expect(parseAskQuestions({ questions: [{ header: '缺题面' }, { question: 'Q2', options: [] }] })).toEqual([]);
    });

    it.each([[undefined], [null], ['x'], [{}], [{ questions: 'x' }]])('returns nothing for %p', (input) => {
        expect(parseAskQuestions(input)).toEqual([]);
    });
});

describe('buildAskAnswers', () => {
    const single: AskQuestion = { question: 'A', header: '', multiSelect: false, options: [{ label: '红色', description: '' }] };
    const multi: AskQuestion = { question: 'B', header: '', multiSelect: true, options: [{ label: '苹果', description: '' }] };

    it('keys answers by question index: a string for single, an array for multi-select', () => {
        expect(buildAskAnswers([single, multi], [
            { picked: ['红色'], other: '' }, { picked: ['苹果', '香蕉'], other: '' },
        ])).toEqual({ q_0: '红色', q_1: ['苹果', '香蕉'] });
    });

    it('uses trimmed free text for single and appends it for multi-select', () => {
        expect(buildAskAnswers([single, multi], [
            { picked: [], other: ' 紫色 ' }, { picked: ['苹果'], other: ' 榴莲 ' },
        ])).toEqual({ q_0: '紫色', q_1: ['苹果', '榴莲'] });
    });

    it('returns null while any question is unanswered', () => {
        expect(buildAskAnswers([single, multi], [{ picked: ['红色'], other: '' }, { picked: [], other: '   ' }])).toBeNull();
    });
});
