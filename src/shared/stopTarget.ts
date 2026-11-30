export interface StopPanel {
    api: { cancel(sessionId?: string): void };
    /** 本面板正在回复的会话 key，发送时记下；没有在回复时为 null */
    streamingSessionKey: string | null;
}

/**
 * 停止本面板发起的回复。回复途中可以切换标签，所以不能按当前显示的会话取目标。
 * 没有 key 时不能调用 cancel：空 key 会停掉所有会话，包括另一个面板的。
 */
export function stopStreamingTurn(panel: StopPanel): void {
    if (panel.streamingSessionKey) panel.api.cancel(panel.streamingSessionKey);
}
