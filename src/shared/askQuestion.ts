/** agent 通过 AskUserQuestion 提的一道题 */
export interface AskQuestion {
    question: string;
    header: string;
    multiSelect: boolean;
    options: Array<{ label: string; description: string }>;
}

/** 用户在提问卡上对一道题的作答：勾选的选项 + 自己填写的内容 */
export interface AskDraft { picked: string[]; other: string }

/** 回传给 CLI 的答案：键为 q_<题序>，单选是字符串，多选是数组 */
export type AskAnswers = Record<string, string | string[]>;

function asRecord(v: unknown): Record<string, unknown> {
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

/** 解析 AskUserQuestion 的入参。任一题缺题面就整体返回空：答案按题序回传，漏掉一题会错位 */
export function parseAskQuestions(rawInput: unknown): AskQuestion[] {
    const raw = asRecord(rawInput).questions;
    if (!Array.isArray(raw)) return [];
    const questions: AskQuestion[] = [];
    for (const item of raw) {
        const q = asRecord(item);
        if (typeof q.question !== 'string' || !q.question) return [];
        questions.push({
            question: q.question,
            header: typeof q.header === 'string' ? q.header : '',
            multiSelect: q.multiSelect === true,
            options: (Array.isArray(q.options) ? q.options : []).map(asRecord)
                .filter((o) => typeof o.label === 'string' && o.label)
                .map((o) => ({
                    label: o.label as string,
                    description: typeof o.description === 'string' ? o.description : '',
                })),
        });
    }
    return questions;
}

/** 组装答案；还有题没答时返回 null。单选时自己填写的内容优先于选项 */
export function buildAskAnswers(questions: AskQuestion[], drafts: AskDraft[]): AskAnswers | null {
    const answers: AskAnswers = {};
    for (let i = 0; i < questions.length; i++) {
        const other = drafts[i].other.trim();
        const all = other ? [...drafts[i].picked, other] : drafts[i].picked;
        if (!all.length) return null;
        answers[`q_${i}`] = questions[i].multiSelect ? all : all[all.length - 1];
    }
    return answers;
}
