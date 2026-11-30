/** agent 用 TaskCreate / TaskUpdate 维护的一项待办 */
export interface TaskItem { id: string; subject: string; status: 'pending' | 'in_progress' | 'completed' }

function isTaskStatus(v: unknown): v is TaskItem['status'] {
    return v === 'pending' || v === 'in_progress' || v === 'completed';
}

/**
 * 用一次已完成的工具调用更新待办列表；无关、失败或读不懂的调用原样返回同一个数组。
 * CLI 不发 plan 事件（2.177.1 实测），只能从工具参数和输出还原：新任务的编号只出现在输出里，
 * 输出同时用来确认调用成功。子代理与主会话共用编号，不需要区分来源。
 */
export function applyTaskTool(tasks: TaskItem[], toolName: string, detailJson: string, output: string): TaskItem[] {
    if (toolName !== 'TaskCreate' && toolName !== 'TaskUpdate') return tasks;
    let input: Record<string, unknown>;
    try {
        const parsed: unknown = JSON.parse(detailJson);
        if (!parsed || typeof parsed !== 'object') return tasks;
        input = parsed as Record<string, unknown>;
    } catch { return tasks; }
    const subject = typeof input.subject === 'string' && input.subject ? input.subject : undefined;

    if (toolName === 'TaskCreate') {
        const id = /^Task #(\S+) created/.exec(output)?.[1];
        if (!id || !subject) return tasks;
        const existing = tasks.find((x) => x.id === id);
        if (existing?.subject === subject) return tasks; // 重复投递：不能把进度打回待处理
        const created: TaskItem = { id, subject, status: 'pending' };
        return existing ? tasks.map((x) => (x === existing ? created : x)) : [...tasks, created];
    }

    const id = /^Updated task #(\S+)/.exec(output)?.[1];
    if (!id) return tasks;
    if (input.status === 'deleted') return tasks.filter((x) => x.id !== id);
    if (input.status !== undefined && !isTaskStatus(input.status)) return tasks;
    const existing = tasks.find((x) => x.id === id);
    const updated: TaskItem = {
        id,
        subject: subject ?? existing?.subject ?? `#${id}`, // 插件重启前建的任务没有标题，先显示编号
        status: input.status ?? existing?.status ?? 'pending',
    };
    return existing ? tasks.map((x) => (x === existing ? updated : x)) : [...tasks, updated];
}

/** 新一轮开始时沿用没做完的列表；已全部完成的不再带入 */
export function carryOverTasks(tasks: TaskItem[] | undefined): TaskItem[] {
    return tasks?.some((x) => x.status !== 'completed') ? tasks : [];
}
