import { parseModelList } from '../src/providers/codebuddy/models';

describe('parseModelList', () => {
    it('returns an empty array for empty help text', () => {
        expect(parseModelList('')).toEqual([]);
    });

    it('returns an empty array when no --model line is present', () => {
        expect(parseModelList('Some unrelated help text\n')).toEqual([]);
    });

    it('parses comma-separated models from the --model help line', () => {
        const help = '      --model <model>  Model to use. Currently supported: (auto, hy3, glm-5.2, deepseek-v4-pro)\n';
        expect(parseModelList(help)).toEqual(['hy3', 'glm-5.2', 'deepseek-v4-pro']);
    });

    it('filters out the auto placeholder', () => {
        const help = '--model <model> Currently supported: (auto, kimi-k2.7)\n';
        expect(parseModelList(help)).toEqual(['kimi-k2.7']);
    });

    it('trims whitespace around model names', () => {
        const help = '--model <model> Currently supported: ( hy3 , glm-5.2 , minimax-m3 )\n';
        expect(parseModelList(help)).toEqual(['hy3', 'glm-5.2', 'minimax-m3']);
    });

    it('is case-insensitive for the --model help line', () => {
        const help = '--model <model> CURRENTLY SUPPORTED: (hy3, GLM-5.2)\n';
        expect(parseModelList(help)).toEqual(['hy3', 'GLM-5.2']);
    });

    it('returns an empty array for malformed parentheses', () => {
        expect(parseModelList('--model <model> Currently supported: (hy3')).toEqual([]);
    });
});
