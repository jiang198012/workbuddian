import { createSerialUpdater } from '../src/core/session/serialDataWriter';

describe('createSerialUpdater', () => {
    it('does not lose either change when settings and conversations are saved together (WB-18)', async () => {
        let disk: Record<string, unknown> = { settings: { n: 0 }, conversations: [] };
        const tick = () => new Promise((r) => setTimeout(r, 1));
        const update = createSerialUpdater(
            async () => { await tick(); return JSON.parse(JSON.stringify(disk)); },
            async (data) => { await tick(); disk = JSON.parse(JSON.stringify(data)); },
        );
        await Promise.all([
            update((d) => ({ ...(d as object), settings: { n: 1 } })),
            update((d) => ({ ...(d as object), conversations: ['c1'] })),
        ]);
        expect(disk).toEqual({ settings: { n: 1 }, conversations: ['c1'] });
    });

    it('keeps saving after one write fails, and still reports the failure', async () => {
        let fail = true;
        const saved: unknown[] = [];
        const update = createSerialUpdater(async () => ({}), async (d) => { if (fail) throw new Error('disk full'); saved.push(d); });
        await expect(update(() => ({ a: 1 }))).rejects.toThrow('disk full');
        fail = false;
        await update(() => ({ a: 2 }));
        expect(saved).toEqual([{ a: 2 }]);
    });
});
