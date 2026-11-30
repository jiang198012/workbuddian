import { replaceOriginalRange } from '../src/shared/editRange';

const from = { line: 1, ch: 0 };
const to = { line: 1, ch: 3 };

describe('replaceOriginalRange', () => {
    it('writes to the range captured when the edit started (WB-17)', () => {
        const editor = { getRange: jest.fn(() => '原文字'), replaceRange: jest.fn() };
        expect(replaceOriginalRange(editor, from, to, '原文字', '新文字')).toBe(true);
        expect(editor.replaceRange).toHaveBeenCalledWith('新文字', from, to);
    });

    it('refuses to write when the text there has changed or another note is open', () => {
        const editor = { getRange: jest.fn(() => '别的内容'), replaceRange: jest.fn() };
        expect(replaceOriginalRange(editor, from, to, '原文字', '新文字')).toBe(false);
        expect(editor.replaceRange).not.toHaveBeenCalled();
    });
});
