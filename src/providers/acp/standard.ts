import type { PermissionMode } from '../../shared/cliOptions';
import { t } from '../../i18n';
import type { ModelConfigClient } from './profile';

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const list = (v: unknown): Rec[] => (Array.isArray(v) ? v.map(rec) : []);

/** 智能体报出来的一个选项（权限模式或模型），以及怎么设置它 */
interface Selector {
    current: string;
    choices: Array<{ id: string; name: string }>;
    request(value: string): [method: string, params: Rec];
}

/** 新协议用 configOptions，旧协议用 modes / models；两种都有时以 configOptions 为准 */
function readSelector(result: unknown, kind: 'mode' | 'model'): Selector | null {
    const r = rec(result);
    const options = list(r.configOptions).filter((o) => Array.isArray(o.options));
    const option = options.find((o) => o.category === kind) ?? options.find((o) => o.id === kind);
    if (option) {
        return {
            current: str(option.currentValue),
            choices: list(option.options).flatMap((o) => (Array.isArray(o.options) ? list(o.options) : [o]))
                .map((o) => ({ id: str(o.value), name: str(o.name) })).filter((c) => c.id),
            request: (value) => ['session/set_config_option', { configId: option.id, value }],
        };
    }
    const old = kind === 'mode' ? rec(r.modes) : rec(r.models);
    const choices = (kind === 'mode' ? list(old.availableModes).map((m) => ({ id: str(m.id), name: str(m.name) }))
        : list(old.availableModels).map((m) => ({ id: str(m.modelId), name: str(m.name) }))).filter((c) => c.id);
    if (!choices.length) return null;
    return {
        current: str(kind === 'mode' ? old.currentModeId : old.currentModelId),
        choices,
        request: (value) => (kind === 'mode' ? ['session/set_mode', { modeId: value }] : ['session/set_model', { modelId: value }]),
    };
}

/**
 * 各家对应的模式 id，只收录读过源码的（Claude Code、Codex、Kimi、Qwen）和协议文档里的 ask。
 * Claude 的 dontAsk 是“没预先批准就拒绝”，Kimi 的 auto 连敏感操作也不问，都不能当成别的模式。
 */
const MODE_IDS: Record<PermissionMode, readonly string[]> = {
    default: ['default', 'ask', 'read-only'],
    acceptEdits: ['acceptEdits', 'auto-edit', 'workspace-write'],
    plan: ['plan'],
    bypassPermissions: ['bypassPermissions', 'yolo', 'agent-full-access'],
};

/**
 * 找不到对应模式时只会更严格；返回 undefined 表示保证不了，调用方不能继续。
 * 只有完全访问可以用不认识的模式：例如 OpenCode 的模式其实是智能体（build、plan），是否询问看它自己的配置。
 */
function pickMode(mode: PermissionMode, selector: Selector, initial: string): string | undefined {
    const ids = selector.choices.map((c) => c.id);
    const first = (wanted: readonly string[]) => wanted.find((id) => ids.includes(id));
    if (mode === 'plan') return first(MODE_IDS.plan);
    if (mode === 'bypassPermissions') return first(MODE_IDS.bypassPermissions) ?? [initial, ...ids].find((id) => id && !MODE_IDS.plan.includes(id));
    return first(MODE_IDS[mode]) ?? first(MODE_IDS.default);
}

interface SessionState { mode: Selector | null; model: Selector | null; initialMode: string; initialModel: string }

/** 按 ACP 标准管理会话的恢复、权限和模型：一切以智能体自己报出来的能力和选项为准 */
export class StandardAcp {
    /** 提示里显示的智能体名字 */
    label = 'ACP';
    restoreMethod: 'session/load' | 'session/resume' | null = null;
    canClose = false;
    private readonly sessions = new Map<string, SessionState>();
    private last: SessionState | null = null;

    onInitialize(result: unknown): void {
        const capabilities = rec(rec(result).agentCapabilities);
        const session = rec(capabilities.sessionCapabilities);
        this.restoreMethod = capabilities.loadSession === true ? 'session/load' : session.resume ? 'session/resume' : null;
        this.canClose = !!session.close;
        this.sessions.clear();
        this.last = null;
    }

    /**
     * 新建或恢复会话后调用；恢复时可以不返回选项，这时沿用同一个智能体之前报的。
     * shortcut: 进程刚重启、恢复又不返回选项时，会当成没有询问模式而拦下；真遇到这种智能体，再先建临时会话读取选项
     */
    onSession(sessionId: string, result: unknown): void {
        const mode = readSelector(result, 'mode') ?? this.last?.mode ?? null;
        const model = readSelector(result, 'model') ?? this.last?.model ?? null;
        const state = { mode, model: model && { ...model }, initialMode: mode?.current ?? '', initialModel: model?.current ?? '' };
        this.sessions.set(sessionId, state);
        this.last = state;
    }

    readModels(result: unknown): { models: Array<{ id: string; name?: string }>; currentModelId?: string } | null {
        const selector = readSelector(result, 'model');
        if (!selector?.choices.length) return null;
        return {
            models: selector.choices.map(({ id, name }) => (name ? { id, name } : { id })),
            ...(selector.current ? { currentModelId: selector.current } : {}),
        };
    }

    /** 恢复时没报模式的会话，用同一个智能体在别的会话里报的 */
    private modeOf(sessionId: string): Selector | null { return this.sessions.get(sessionId)?.mode ?? this.last?.mode ?? null; }

    /** 智能体有真正的完全访问模式，才能替用户自动允许；否则它来询问说明它的配置要求确认 */
    canBypass(sessionId: string): boolean {
        return !!this.modeOf(sessionId)?.choices.some((c) => MODE_IDS.bypassPermissions.includes(c.id));
    }

    /** 返回 true 表示智能体没有这个模型，已改用它的默认模型 */
    async applyConfig(client: ModelConfigClient, sessionId: string, config: { model?: string; mode?: string }): Promise<boolean> {
        const state = this.sessions.get(sessionId);
        if (config.mode) {
            const selector = this.modeOf(sessionId);
            const target = selector ? pickMode(config.mode as PermissionMode, selector, state?.initialMode ?? '') : undefined;
            if (selector && target) await this.set(client, sessionId, selector, target);
            else if (config.mode !== 'bypassPermissions') {
                throw new Error(t(config.mode === 'plan' ? 'provider.agentNoPlan' : 'provider.agentNoAsk').replace('{cli}', this.label));
            }
        }
        const wanted = config.model && config.model !== 'auto' ? config.model : '';
        const model = state?.model;
        const known = !!model?.choices.some((c) => c.id === wanted);
        const target = known ? wanted : state?.initialModel;
        if (model && target && target !== model.current) {
            await this.set(client, sessionId, model, target);
            model.current = target;
        }
        return !!wanted && !known;
    }

    /** 失败必须报错：否则会带着旧的（可能更宽松的）权限或别的模型继续 */
    private async set(client: ModelConfigClient, sessionId: string, selector: Selector, value: string): Promise<void> {
        const [method, params] = selector.request(value);
        try {
            await client.request(method, { sessionId, ...params });
        } catch (e) {
            throw new Error(t('provider.agentConfigFailed').replace('{cli}', this.label).replace('{value}', value)
                .replace('{detail}', e instanceof Error ? e.message : String(e)));
        }
    }
}
