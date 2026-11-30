/**
 * data.json 里设置和会话各存一段，保存时都要先读出整份再写回。
 * 两次保存交错时，后写的会用旧内容覆盖先写的；这里让每次「读出→修改→写回」排队执行。
 */
export function createSerialUpdater<T>(
    load: () => Promise<unknown>,
    save: (data: T) => Promise<void>,
): (patch: (current: unknown) => T) => Promise<void> {
    let tail: Promise<void> = Promise.resolve();
    return (patch) => {
        const run = tail.then(async () => save(patch(await load())));
        tail = run.catch(() => { /* 失败由本次调用方处理，不能卡住后面的保存 */ });
        return run;
    };
}
