import type { AcpStartTier } from '../providers/acp/client';
import type { ConnectionState } from '../providers/acp/provider';
import type { CodebuddyLoginSupport } from './codebuddyLogin';

/** 登录引导的四种情况：没找到应用 / CodeBuddy 没登录 / WorkBuddy 连不上 / Hermes 没就绪 */
export type SetupIssue = 'missing' | 'codebuddy' | 'workbuddy' | 'hermes';

/** CodeBuddy 后端连接失败该怎么引导；判断不了就返回 null，不显示，以免误导 */
export function codebuddySetupIssue(tier: AcpStartTier | undefined, cli: CodebuddyLoginSupport): SetupIssue | null {
    // ENOENT 也可能是缺 Node：只有确实没找到 CLI 才算没装
    if (cli === 'missing') return tier === 'cli-not-found' ? 'missing' : null;
    if (cli === 'official') return tier === 'auth-required' ? 'codebuddy' : null;
    // WorkBuddy 账号代理没就绪等错误没有分类，也按连不上处理
    return tier === 'cli-not-found' || tier === 'acp-unsupported' ? null : 'workbuddy';
}

export interface SetupHintOptions {
    version: string;
    backend: 'codebuddy' | 'hermes' | 'acp';
    /**
     * 用 localStorage：登录状态属于这台电脑，不能随库同步或导出。
     * App.saveLocalStorage 要 Obsidian 1.8.7，高于插件支持的最低版本。
     */
    storage?: Pick<Storage, 'getItem' | 'setItem'>;
    connection: () => ConnectionState;
    cli: () => CodebuddyLoginSupport;
    /** 重新检测；失败时可以抛错，结果以 connection 为准 */
    recheck: () => Promise<void>;
}

/**
 * 首次安装或更新后的登录引导：确认连不上才显示；连上或关掉后，这个版本不再显示。
 * 所有聊天面板共用一个，任一面板关掉，其他面板也一起消失。
 */
export class SetupHint {
    private readonly key: string;
    private readonly listeners = new Set<() => void>();
    private done: boolean;
    private held: SetupIssue | null = null;
    private failedAgain: SetupIssue | null = null;
    /** 正在重新检测：期间保留原来的步骤，不因状态变化闪烁 */
    checking = false;

    constructor(private readonly options: SetupHintOptions) {
        this.key = `workbuddian-setup-hint-${options.backend}`;
        this.done = this.readRecord() === options.version;
    }

    /** 现在要显示哪种引导；不用显示时为 null */
    get issue(): SetupIssue | null {
        if (this.done) return null;
        return this.checking ? this.held : this.currentIssue();
    }

    /** 重新检测后仍是同一个问题 */
    get stillFailing(): boolean { return this.failedAgain !== null && this.failedAgain === this.issue; }

    /** 连接状态变化时调用 */
    update(): void {
        if (this.options.connection().status === 'ok') this.finish();
        this.emit();
    }

    dismiss(): void {
        this.finish();
        this.emit();
    }

    /** ok = 已连上；failed = 还有能引导的问题；unclear = 没连上但判断不了原因；正在检测时返回 null */
    async recheck(): Promise<'ok' | 'failed' | 'unclear' | null> {
        if (this.checking) return null;
        const before = this.issue;
        this.held = before;
        this.failedAgain = null;
        this.checking = true;
        this.emit();
        try { await this.options.recheck(); } catch { /* 结果以 connection 为准 */ }
        this.checking = false;
        const after = this.currentIssue();
        this.failedAgain = after === before ? after : null;
        this.update();
        if (this.options.connection().status === 'ok') return 'ok';
        return after ? 'failed' : 'unclear';
    }

    onChange(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    private currentIssue(): SetupIssue | null {
        const state = this.options.connection();
        if (state.status !== 'failed' || this.options.backend === 'acp') return null; // 通用智能体的原因直接写在错误卡上
        return this.options.backend === 'hermes' ? 'hermes' : codebuddySetupIssue(state.tier, this.options.cli());
    }

    private finish(): void {
        if (this.done) return;
        this.done = true;
        try { this.options.storage?.setItem(this.key, this.options.version); } catch { /* 存不了就只在本次运行内有效 */ }
    }

    private readRecord(): string | null {
        try { return this.options.storage?.getItem(this.key) ?? null; } catch { return null; }
    }

    private emit(): void {
        for (const listener of [...this.listeners]) listener();
    }
}
