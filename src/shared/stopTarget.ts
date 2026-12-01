export interface StopPanel {
    api: { cancel(sessionId?: string): void };
    /** 本面板正在回复的会话 key，发送时记下；没有在回复时为 null */
    streamingSessionKey: string | null;
    /** 用户停止了本轮回复。不能靠有没有 done 判断：Hermes 轻量版停止后也会发 done */
    stopRequested: boolean;
}

/**
 * 停止本面板发起的回复。回复途中可以切换标签，所以不能按当前显示的会话取目标。
 * 没有 key 时不能调用 cancel：空 key 会停掉所有会话，包括另一个面板的。
 */
export function stopStreamingTurn(panel: StopPanel): void {
    if (!panel.streamingSessionKey) return;
    panel.stopRequested = true; // 先记下再取消：取消后这一轮可能马上结束
    panel.api.cancel(panel.streamingSessionKey);
}
