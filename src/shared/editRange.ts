export interface EditPos { line: number; ch: number }

/** 内联编辑写回所需的最小编辑器能力（Obsidian Editor 天然满足） */
export interface RangeEditor {
    getRange(from: EditPos, to: EditPos): string;
    replaceRange(text: string, from: EditPos, to: EditPos): void;
}

/**
 * 把结果写回发起编辑时选中的那一段。等待期间光标可能移动、文字可能被改、也可能换了笔记，
 * 所以不能替换「当前选区」；那一段已经不是原文时不写入，返回 false。
 */
export function replaceOriginalRange(editor: RangeEditor, from: EditPos, to: EditPos, original: string, edited: string): boolean {
    if (editor.getRange(from, to) !== original) return false;
    editor.replaceRange(edited, from, to);
    return true;
}
