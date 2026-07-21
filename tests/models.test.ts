import { spawn } from 'child_process';
import { fetchModels, parseModelList } from '../src/providers/codebuddy/models';

jest.mock('child_process');
const mockedSpawn = spawn as jest.MockedFunction<typeof spawn>;

function createFakeProc() {
    const handlers: Record<string, Function[]> = {};
    const proc = {
        stdout: {
            on: (event: string, cb: Function) => {
                handlers[`stdout:${event}`] = handlers[`stdout:${event}`] || [];
                handlers[`stdout:${event}`].push(cb);
            }
        },
        stderr: {
            on: (event: string, cb: Function) => {
                handlers[`stderr:${event}`] = handlers[`stderr:${event}`] || [];
                handlers[`stderr:${event}`].push(cb);
            }
        },
        on: (event: string, cb: Function) => {
            handlers[event] = handlers[event] || [];
            handlers[event].push(cb);
        },
        kill: jest.fn()
    };
    const emit = (source: string, event: string, ...args: unknown[]) => {
        const key = source ? `${source}:${event}` : event;
        handlers[key]?.forEach(cb => cb(...args));
    };
    return { proc, emit };
}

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

describe('fetchModels', () => {
    beforeEach(() => {
        mockedSpawn.mockClear();
    });

    it('resolves with CLI models when the process exits quickly', async () => {
        const { proc, emit } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);

        const help = '--model <model> Currently supported: (auto, hy3, glm-5.2)';
        const promise = fetchModels('/fake/codebuddy', 50);

        emit('stdout', 'data', Buffer.from(help));
        emit('', 'close', 0, null);

        await expect(promise).resolves.toEqual({
            models: ['hy3', 'glm-5.2'],
            source: 'cli',
        });
    });

    it('resolves to fallback when the process hangs', async () => {
        const { proc, emit } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);

        const promise = fetchModels('/fake/codebuddy', 50);
        // intentionally never emit 'close'

        const result = await promise;
        expect(result.source).toBe('fallback');
        expect(result.models.length).toBeGreaterThan(0);
        expect(proc.kill).toHaveBeenCalled();
    });

    it('resolves to fallback on non-zero exit code', async () => {
        const { proc, emit } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);

        const promise = fetchModels('/fake/codebuddy', 50);
        emit('', 'close', 1, null);

        const result = await promise;
        expect(result.source).toBe('fallback');
    });
});
