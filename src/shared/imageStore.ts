import * as fs from 'fs';
import * as path from 'path';

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']);

const MIME_EXT: Record<string, string> = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/bmp': '.bmp',
    'image/svg+xml': '.svg',
};

/** MIME → 扩展名，未知回退 .png */
export function extForMime(mime: string): string {
    return MIME_EXT[mime.toLowerCase()] || '.png';
}

const EXT_MIME: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.svg': 'image/svg+xml',
};

/** 扩展名 → MIME，未知回退 image/png（与 extForMime 的兜底策略对称） */
export function mimeForExt(ext: string): string {
    const normalized = ext.startsWith('.') ? ext : `.${ext}`;
    return EXT_MIME[normalized.toLowerCase()] || 'image/png';
}

/** 粘贴图基名；seq 由调用方传入保证唯一，本函数纯格式化便于测试 */
export function pastedImageName(seq: number | string, ext = '.png'): string {
    return `paste-${seq}${ext}`;
}

/**
 * 剪贴板里同时有纯文本和 HTML：来自表格或文档，附带的图片只是预览，应按文字粘贴。
 * 浏览器「复制图片」没有纯文本，Finder 复制文件没有 HTML，都不受影响。
 */
export function isRichTextPaste(plain: string, html: string): boolean {
    return plain.trim() !== '' && html.trim() !== '';
}

/** 按扩展名判断是否图片（决定缩略图 / 文字 chip） */
export function isImagePath(p: string): boolean {
    return IMAGE_EXTS.has(path.extname(p).toLowerCase());
}

/** 确保 dir 存在、写文件、返回绝对路径 */
export function writeImageFile(dir: string, bytes: Uint8Array, name: string): string {
    fs.mkdirSync(dir, { recursive: true });
    const full = path.join(dir, name);
    fs.writeFileSync(full, bytes);
    return full;
}

/** 按 mtime 保留最近 keepN 个、删除更旧的（仅作用于 dir 内文件）；keepN <= 0 表示不限制 */
export function pruneImages(dir: string, keepN: number): void {
    if (!(keepN > 0)) return; // 0 / NaN / undefined = 不限制，永不清理
    let names: string[];
    try {
        names = fs.readdirSync(dir);
    } catch {
        return; // 目录不存在 → no-op
    }
    const files = names
        .map((n) => path.join(dir, n))
        .filter((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } })
        .map((p) => ({ p, mtime: fs.statSync(p).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime); // 新 → 旧
    for (const { p } of files.slice(keepN)) {
        try { fs.unlinkSync(p); } catch { /* 忽略 */ }
    }
}
