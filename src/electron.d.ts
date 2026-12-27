/** electron 没有类型声明，也不进依赖；这里只声明用到的部分 */
declare module 'electron' {
    export const clipboard: {
        readImage(): { isEmpty(): boolean; toPNG(): Buffer };
        read(format: string): string;
    } | undefined;
    export const nativeImage: { createFromBuffer(buffer: Buffer): { toPNG(): Buffer } };
    export const shell: { openExternal(url: string): Promise<void> } | undefined;
    /** Electron 32 之前没有 */
    export const webUtils: { getPathForFile(file: File): string } | undefined;
}
