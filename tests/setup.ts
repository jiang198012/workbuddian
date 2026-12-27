// 源码按 Obsidian 的要求用 window.setTimeout；node 里没有 window，直接指向全局对象，假计时器照样生效
(globalThis as { window?: unknown }).window = globalThis;
