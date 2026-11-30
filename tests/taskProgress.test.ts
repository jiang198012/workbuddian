import { applyTaskTool, carryOverTasks, type TaskItem } from '../src/shared/taskProgress';

/** 2026-11-30 活探针实录（CLI 2.177.1）的参数与输出 */
const create = (tasks: TaskItem[], id: string, subject: string) => applyTaskTool(tasks, 'TaskCreate',
    JSON.stringify({ subject, description: `任务${subject}`, activeForm: `执行${subject}` }),
    `Task #${id} created successfully: ${subject}`);
const update = (tasks: TaskItem[], input: Record<string, unknown>) => applyTaskTool(tasks, 'TaskUpdate',
    JSON.stringify(input), `Updated task #${String(input.taskId)} status\nProgress: 1 completed, 0 in progress, 2 pending.`);

describe('applyTaskTool', () => {
    it('follows tasks from creation through completion', () => {
        let tasks = create(create([], '1', '甲'), '2', '乙');
        tasks = update(tasks, { taskId: '1', status: 'in_progress' });
        expect(tasks).toEqual([
            { id: '1', subject: '甲', status: 'in_progress' }, { id: '2', subject: '乙', status: 'pending' },
        ]);
        tasks = update(tasks, { taskId: '1', status: 'completed' });
        expect(tasks.map((x) => x.status)).toEqual(['completed', 'pending']);
    });

    it('renames and deletes tasks', () => {
        let tasks = create(create([], '1', '甲'), '2', '乙');
        tasks = update(tasks, { taskId: '2', subject: '乙（改）' });
        tasks = update(tasks, { taskId: '1', status: 'deleted' });
        expect(tasks).toEqual([{ id: '2', subject: '乙（改）', status: 'pending' }]);
    });

    it('does not reset progress when a creation event is delivered twice', () => {
        const tasks = update(create([], '1', '甲'), { taskId: '1', status: 'completed' });
        expect(create(tasks, '1', '甲')).toBe(tasks);
    });

    it('replaces a task when its number is reused for a different subject', () => {
        const tasks = update(create([], '1', '甲'), { taskId: '1', status: 'completed' });
        expect(create(tasks, '1', '新任务')).toEqual([{ id: '1', subject: '新任务', status: 'pending' }]);
    });

    it('shows a task created before the plugin restarted by its number', () => {
        expect(update([], { taskId: '3', status: 'in_progress' })).toEqual([{ id: '3', subject: '#3', status: 'in_progress' }]);
        expect(update([], { taskId: '3', status: 'deleted' })).toEqual([]);
    });

    it.each([
        ['other tools', 'Bash', '{"command":"ls"}', 'Task #1 created successfully: x'],
        ['a failed creation', 'TaskCreate', '{"subject":"甲"}', 'Error: task list is locked'],
        ['a failed update', 'TaskUpdate', '{"taskId":"1","status":"completed"}', 'Task not found'],
        ['broken JSON', 'TaskUpdate', '{', 'Updated task #1 status'],
        ['an unknown status', 'TaskUpdate', '{"taskId":"1","status":"paused"}', 'Updated task #1 status'],
    ])('leaves the list untouched for %s', (_label, tool, detail, output) => {
        const tasks: TaskItem[] = [{ id: '1', subject: '甲', status: 'pending' }];
        expect(applyTaskTool(tasks, tool, detail, output)).toBe(tasks);
    });
});

describe('carryOverTasks', () => {
    it('keeps an unfinished list for the next turn and drops a finished one', () => {
        const open: TaskItem[] = [{ id: '1', subject: '甲', status: 'completed' }, { id: '2', subject: '乙', status: 'pending' }];
        expect(carryOverTasks(open)).toBe(open);
        expect(carryOverTasks([{ id: '1', subject: '甲', status: 'completed' }])).toEqual([]);
        expect(carryOverTasks(undefined)).toEqual([]);
    });
});
