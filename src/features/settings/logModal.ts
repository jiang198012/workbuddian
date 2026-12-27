import { homedir, release } from 'os';
import { apiVersion, App, Modal, Notice, Setting } from 'obsidian';
import type WorkbuddianPlugin from '../../main';
import { HermesProvider } from '../../providers/hermes';
import { GenericAcpProvider } from '../../providers/generic';
import { codebuddyLoginSupport } from '../../shared/codebuddyLogin';
import { formatDiagnostics } from '../../shared/diagnostics';
import { getLogs, clearLogs } from '../../shared/logBuffer';
import { cliPackageVersion, resolveCodebuddyPath, resolveHermesPath } from '../../utils/cliPath';
import { t } from '../../i18n';

/** 展示内存里的 [WB] 运行日志，支持复制全部、复制诊断信息与清空；打开期间每秒自动刷新（WB-RT-008 静态快照看不到新日志） */
export class LogModal extends Modal {
    private refreshTimer: number | null = null;

    constructor(app: App, private readonly plugin: WorkbuddianPlugin) {
        super(app);
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.empty();
        contentEl.addClass('workbuddian-log-modal');
        new Setting(contentEl).setName(t('log.title')).setHeading();

        const pre = contentEl.createEl('pre', { cls: 'workbuddian-log-body' });
        const render = () => {
            const logs = getLogs();
            pre.setText(logs.length ? logs.join('\n') : t('log.empty'));
        };
        render();
        this.refreshTimer = window.setInterval(render, 1000);

        const actions = contentEl.createDiv({ cls: 'workbuddian-log-actions' });
        const copyBtn = actions.createEl('button', { text: t('log.copy') });
        copyBtn.onclick = async () => {
            await navigator.clipboard.writeText(getLogs().join('\n'));
            new Notice(t('log.copied'));
        };
        const diagBtn = actions.createEl('button', { text: t('log.copyDiagnostics'), cls: 'mod-cta' });
        diagBtn.onclick = async () => {
            await navigator.clipboard.writeText(this.diagnostics());
            new Notice(t('log.diagnosticsCopied'), 8_000);
        };
        const clearBtn = actions.createEl('button', { text: t('log.clear'), cls: 'mod-warning' });
        clearBtn.onclick = () => {
            clearLogs();
            render();
            new Notice(t('log.cleared'));
        };
    }

    /** 报告问题时要用的环境信息和日志，已脱敏 */
    private diagnostics(): string {
        const { api, manifest, settings } = this.plugin;
        const hermes = api instanceof HermesProvider;
        const agent = api instanceof GenericAcpProvider;
        const cli = hermes ? resolveHermesPath(settings.hermesCliPath)
            : agent ? api.getScriptPath() : resolveCodebuddyPath(settings.codebuddyPath);
        const connection = api.connection;
        return formatDiagnostics({
            Workbuddian: manifest.version,
            Obsidian: apiVersion,
            OS: `${process.platform} ${release()} ${process.arch}`,
            // 只写名字：启动参数里可能有密钥
            Backend: hermes ? `hermes (${api.mode})` : agent ? `acp (${api.agentName})` : `codebuddy (${codebuddyLoginSupport(cli)})`,
            CLI: `${cli || 'not found'} ${cliPackageVersion(cli)}`.trim(),
            // 能建会话不等于登录有效，所以被拒绝时要写明（#21）
            Connection: !hermes && api.credentialRejected ? 'sign-in rejected by the server (401)'
                : connection.status === 'failed' ? `failed (${connection.tier ?? 'unknown reason'})` : connection.status,
        }, getLogs(), homedir());
    }

    onClose() {
        if (this.refreshTimer !== null) {
            window.clearInterval(this.refreshTimer);
            this.refreshTimer = null;
        }
        this.contentEl.empty();
    }
}
