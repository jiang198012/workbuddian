import { Modal, Notice, setIcon } from 'obsidian';
import type { App } from 'obsidian';
import type { WorkbuddianChatView } from './view';
import type { SetupIssue } from '../../shared/setupHint';
import { HermesProvider } from '../../providers/hermes';
import { openWorkbuddianSettings } from './input';
import { t } from '../../i18n';

/** 按行显示步骤，反引号里的内容显示为代码 */
function renderSteps(parent: HTMLElement, issue: SetupIssue): void {
    for (const line of t(`setup.${issue}Steps`).split('\n')) {
        const row = parent.createDiv({ cls: 'workbuddian-setup-step' });
        line.split('`').forEach((part, i) => {
            if (i % 2) row.createEl('code', { text: part });
            else row.appendText(part);
        });
    }
}

/**
 * 输入框上方的登录引导：平时只有一行灰色小字，点开才显示步骤。
 * 回复中、当前会话已有报错、或正在询问是否改用 Hermes 轻量版时不显示，避免重复提示。
 */
export function renderSetupHint(view: WorkbuddianChatView): void {
    const el = view.setupHintEl;
    if (!el) return;
    const hint = view.setupHint;
    const blocked = view.isStreaming
        || !!view.getActiveConversation()?.messages.at(-1)?.isError
        || (view.api instanceof HermesProvider && view.api.liteOffered);
    const issue = blocked ? null : hint.issue;
    if (!issue) view.setupHintOpen = false;

    // 内容没变就不重绘
    const key = [issue, view.setupHintOpen, hint.checking, hint.stillFailing].join('|');
    if (el.dataset.state === key) return;
    el.dataset.state = key;

    const active = el.ownerDocument.activeElement as HTMLElement | null;
    const focused = active && el.contains(active) ? active.dataset.setup : undefined;
    el.empty();
    el.toggleClass('workbuddian-hidden', !issue);
    if (!issue) {
        if (focused) view.inputEl.focus();
        return;
    }

    if (view.setupHintOpen) {
        const card = el.createDiv({ cls: 'workbuddian-setup-card' });
        renderSteps(card, issue);
        if (hint.stillFailing) card.createDiv({ cls: 'workbuddian-setup-note', text: t('setup.stillFailing') });
        const actions = card.createDiv({ cls: 'workbuddian-setup-actions' });
        const addButton = (id: string, text: string, onClick: () => void) => {
            actions.createEl('button', { cls: 'workbuddian-usage-banner-btn', text, attr: { 'data-setup': id } }).onclick = onClick;
        };
        if (issue === 'codebuddy') {
            // 打开现有的登录窗口；登录成功后会自动重连，引导随之消失
            addButton('action', t('settings.loginButton'), () => {
                document.dispatchEvent(new CustomEvent('workbuddian:codebuddy-login'));
            });
        } else {
            addButton('action', t(hint.checking ? 'setup.checking' : 'setup.recheck'), () => void recheck(view));
            if (issue === 'missing' || issue === 'workbuddy') addButton('settings', t('setup.openSettings'), () => openWorkbuddianSettings(view));
        }
    }

    const line = el.createDiv({ cls: 'workbuddian-setup-line' });
    setIcon(line.createSpan({ cls: 'workbuddian-setup-icon' }), 'plug');
    line.createSpan({ cls: 'workbuddian-setup-text', text: t(`setup.${issue}`) });
    const toggle = line.createEl('button', {
        cls: 'workbuddian-setup-link',
        text: t(view.setupHintOpen ? 'setup.collapse' : `setup.${issue}Link`),
        attr: { 'data-setup': 'toggle', 'aria-expanded': String(view.setupHintOpen) },
    });
    toggle.onclick = () => {
        view.setupHintOpen = !view.setupHintOpen;
        renderSetupHint(view);
    };
    const close = line.createEl('button', {
        cls: 'workbuddian-setup-link', attr: { 'data-setup': 'close', 'aria-label': t('setup.close') },
    });
    setIcon(close, 'x');
    close.onclick = () => hint.dismiss();

    if (focused) (el.querySelector<HTMLElement>(`[data-setup="${focused}"]`) ?? toggle).focus();
}

async function recheck(view: WorkbuddianChatView): Promise<void> {
    const result = await view.setupHint.recheck();
    if (result === 'ok') new Notice(t('setup.connected'));
    else if (result === 'unclear') new Notice(t('setup.unclear'));
}

/** 设置页的「登录方法」：关掉引导后还能再看 */
export class SetupGuideModal extends Modal {
    constructor(app: App) { super(app); }

    onOpen(): void {
        this.titleEl.setText(t('setup.guide'));
        renderSteps(this.contentEl, 'missing');
    }

    onClose(): void { this.contentEl.empty(); }
}
