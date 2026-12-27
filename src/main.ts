import { Notice, Plugin, WorkspaceLeaf, Modal, Setting } from 'obsidian';
import { installWorkbuddyWarmup, workbuddyConfigDirectory } from './providers/codebuddy/workbuddyWarmup';
import { CodebuddyProvider } from './providers/codebuddy';
import { HermesProvider, isLocalHermesGateway } from './providers/hermes';
import { GenericAcpProvider } from './providers/generic';
import type { ChatProvider } from './providers';
import { discoverHermes, gatewaySetting } from './shared/hermesDiscover';
import { sanitizeModelForBackend } from './shared/cliOptions';
import { WorkbuddianChatView, VIEW_TYPE_CHAT } from './features/chat/view';
import { ConversationManager } from './core/session/manager';
import { migrateSettings, normalizePersistedData, getErrorMessage, type WorkbuddianSettings, type PersistedData } from './types';
import { WorkbuddianSettingTab } from './features/settings/tab';
import { CodebuddyLoginModal } from './features/settings/codebuddyLoginModal';
import { registerWorkbuddianIcon, WORKBUDDIAN_ICON_ID } from './shared/icon';
import { applyPrimaryColor } from './shared/primaryColor';
import { runInlineEdit } from './features/inline-edit';
import { FloatingInlineEdit } from './features/inline-edit/floatingEdit';
import { createNewChat } from './features/chat/tabs';
import { openInstructionModal } from './features/chat/instructionModal';
import { applyLang, t } from './i18n';
import { bbError } from './shared/logBuffer';
import { createSerialUpdater } from './core/session/serialDataWriter';
import { codebuddyLoginSupport } from './shared/codebuddyLogin';
import { SetupHint } from './shared/setupHint';
import { nextAvailableNotePath } from './shared/noteWriteback';

/**
 * 插件入口。启动顺序有意固定：
 * 设置（含语言）→ 图标/主色调 → provider + 灌配置 → 会话管理器（共享单实例）→
 * ACP 会话 id 读写桥 → 视图注册 → ribbon/命令 → 设置页。
 * 任何一步抛错都收敛到 onload 顶层，弹 Notice 而不是让 Obsidian 静默挂起。
 */
export default class WorkbuddianPlugin extends Plugin {
    settings: WorkbuddianSettings;
    api: ChatProvider;
    chatView: WorkbuddianChatView | null = null;
    manager: ConversationManager;
    private setupHint: SetupHint;
    private codebuddyLoginModal: CodebuddyLoginModal | null = null;
    /** data.json 的唯一写入口：设置和会话的保存排队执行，互不覆盖 */
    private readonly updateData = createSerialUpdater<PersistedData>(() => this.loadData(), (data) => this.saveData(data));

    async onload() {
        try {
            await this.loadSettings();
            applyLang(this.settings.language);
            registerWorkbuddianIcon(); // 品牌图标须在使用该 id 之前注册
            applyPrimaryColor(this.settings.primaryColor);

            this.api = this.settings.backend === 'hermes' ? new HermesProvider()
                : this.settings.backend === 'acp' ? new GenericAcpProvider() : new CodebuddyProvider();
            // 在首次连接之前订阅，不漏掉结果
            this.setupHint = new SetupHint({
                version: this.manifest.version,
                backend: this.settings.backend,
                storage: window.localStorage,
                connection: () => this.api.connection,
                cli: () => codebuddyLoginSupport(this.api.getScriptPath()),
                recheck: () => this.recheckConnection(),
            });
            this.register(this.api.onConnectionChange(() => this.setupHint.update()));
            this.applySettingsToApi();
            // 关闭 vault 窗口时 Obsidian 只触发 pagehide/unload，不调用 onunload；
            // 这里同步终止本插件拉起的 WorkBuddy worker、CodeBuddy CLI 和通用智能体，避免残留孤儿进程（Hermes 会自己退出）。
            this.registerDomEvent(window, 'pagehide', () => {
                if (!(this.api instanceof HermesProvider)) this.api.killOwnedWorkersNow();
            });
            // CodeBuddy 的模型列表以 ACP session/new 返回为准；后台发现不阻塞插件启动。
            if (this.api instanceof CodebuddyProvider) {
                const vaultPath = (this.app.vault.adapter as { basePath?: string }).basePath;
                void this.api.refreshAvailableModels(vaultPath).then(() => this.refreshOpenViews())
                    .catch(() => bbError('[WB] 模型目录加载失败'));
            }

            // 所有聊天视图共享同一个 ConversationManager：避免侧边栏 + 主编辑区
            // 两个面板各自持有内存状态、互相用旧快照覆盖对方的改动
            this.manager = new ConversationManager();
            this.manager.setPersistCallback((conversations) => this.persistConversations(conversations));

            // provider 懒加载/回写 ACP 会话 id 的桥（Conversation.acpSessionId 为唯一真相）
            this.api.setConversationLookup({
                getAcpSessionId: (key) => this.manager.findBySessionId(key)?.acpSessionId,
                setAcpSessionId: (key, id) => {
                    const conv = this.manager.findBySessionId(key);
                    if (conv) this.manager.setAcpSessionId(conv.id, id);
                },
            });

            this.registerView(VIEW_TYPE_CHAT, (leaf) => this.buildChatView(leaf));
            this.addRibbonIcon(WORKBUDDIAN_ICON_ID, t('cmd.ribbonTooltip'), () => void this.activateView());
            this.registerCommands();
            this.addSettingTab(new WorkbuddianSettingTab(this.app, this));
            // 未登录时 input 层会派发该事件：自动打开一键登录（浏览器登录页），避免小白卡在错误卡
            const openLogin = () => this.openCodebuddyLogin();
            document.addEventListener('workbuddian:codebuddy-login', openLogin);
            this.register(() => document.removeEventListener('workbuddian:codebuddy-login', openLogin));
        } catch (e) {
            bbError('[WB] 插件加载失败:', e);
            new Notice(t('cmd.loadFailed'));
        }
    }

    onunload() {
        this.codebuddyLoginModal?.close();
        this.codebuddyLoginModal = null;
        this.api.dispose();
        applyPrimaryColor('');
    }

    /** 打开/复用 CodeBuddy 一键登录窗口（设置按钮、命令、未登录自动触发共用） */
    openCodebuddyLogin(): void {
        if (this.codebuddyLoginModal) return; // 已经在登录窗口中，避免重复启动登录服务
        this.codebuddyLoginModal = new CodebuddyLoginModal(this.app, this, () => {
            this.codebuddyLoginModal = null;
        });
        this.codebuddyLoginModal.open();
    }

    /** 视图工厂：每个 leaf 一个 view，共享 api/manager/settings 与两个数据回调 */
    private buildChatView(leaf: WorkspaceLeaf): WorkbuddianChatView {
        const view = new WorkbuddianChatView(leaf, this.api, this.manager, this.settings, async () => {
            const data = normalizePersistedData(await this.loadData());
            return data.conversations || [];
        }, async () => { await this.saveSettings(); }, this.setupHint);
        this.chatView = view;
        return view;
    }

    private registerCommands() {
        this.addCommand({ id: 'install-workbuddy-connector', name: t('warmup.install'), callback: () => {
            const configDir = workbuddyConfigDirectory();
            const modal = new Modal(this.app);
            modal.titleEl.setText(t('warmup.install'));
            modal.contentEl.createEl('p', { text: t('warmup.desc') });
            modal.contentEl.createEl('p', { text: configDir });
            new Setting(modal.contentEl)
                .addButton(button => button.setButtonText(t('warmup.confirm')).setCta().onClick(() => {
                    try { installWorkbuddyWarmup(configDir); new Notice(t('warmup.installed'), 10_000); modal.close(); }
                    catch (error) { new Notice(getErrorMessage(error)); }
                }))
                .addButton(button => button.setButtonText(t('approval.cancel')).onClick(() => modal.close()));
            modal.open();
        } });
        this.addCommand({ id: 'open-chat', name: t('cmd.openChat'), callback: () => void this.activateView() });
        this.addCommand({
            id: 'codebuddy-login',
            name: t('cmd.codebuddyLogin'),
            callback: () => this.openCodebuddyLogin(),
        });
        this.addCommand({
            id: 'open-chat-main-pane',
            name: t('cmd.openChatMainPane'),
            callback: () => void this.activateMainPaneView(),
        });
        this.addCommand({
            id: 'inline-edit',
            name: t('cmd.inlineEdit'),
            editorCallback: (editor) => {
                const basePath = (this.app.vault.adapter as { basePath?: string }).basePath;
                runInlineEdit(this.app, this.api, editor, basePath);
            },
        });
        // 浮动内联编辑:选区上方出浮动工具条,就地改不弹窗
        this.addCommand({
            id: 'inline-edit-floating',
            name: t('cmd.inlineEditFloating'),
            // 快捷键:Cmd/Ctrl+Shift+E(可在 Obsidian 设置改)
            hotkeys: [{ modifiers: ['Mod', 'Shift'], key: 'E' }],
            editorCallback: (editor) => {
                const basePath = (this.app.vault.adapter as { basePath?: string }).basePath;
                new FloatingInlineEdit(this.api, editor, basePath).open();
            },
        });

        // 编辑器右键菜单:选中文字 → 右键 →「Workbuddian编辑」(更人性化,不用开命令面板)
        this.registerEvent(this.app.workspace.on('editor-menu', (menu, editor) => {
            if (!editor.getSelection().trim()) return; // 无选区不加项
            // 保存选区:点菜单项时编辑器失焦,选区会被清,先存下来触发时恢复
            const savedSel = {
                from: editor.getCursor('from'),
                to: editor.getCursor('to'),
                text: editor.getSelection(),
            };
            menu.addItem((item) =>
                item.setTitle(t('cmd.inlineEditFloating')).setIcon('wand-2').onClick(() => {
                    const basePath = (this.app.vault.adapter as { basePath?: string }).basePath;
                    new FloatingInlineEdit(this.api, editor, basePath, savedSel).open();
                })
            );
        }));

        // 命令面板增强：常用操作快捷键级入口（A2）
        this.addCommand({
            id: 'new-chat',
            name: t('cmd.newChat'),
            callback: () => {
                void this.activateView();
                // 等待面板出现后新建对话
                window.setTimeout(() => {
                    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0];
                    const view = leaf?.view as WorkbuddianChatView | undefined;
                    if (view) void createNewChat(view);
                }, 300);
            },
        });
        this.addCommand({
            id: 'edit-instruction',
            name: t('cmd.editInstruction'),
            callback: () => {
                void this.activateView();
                window.setTimeout(() => {
                    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0];
                    const view = leaf?.view as WorkbuddianChatView | undefined;
                    if (view) openInstructionModal(view, '');
                }, 300);
            },
        });
        this.addCommand({
            id: 'open-settings',
            name: t('cmd.openSettings'),
            callback: () => {
                // app.setting 是 Obsidian 运行时存在但类型未公开的 API,类型断言访问
                const setting = (this.app as unknown as { setting?: { open?: () => void; openTabById?: (id: string) => void } }).setting;
                if (setting?.open) setting.open();
                if (setting?.openTabById) setting.openTabById('workbuddian');
            },
        });
        this.addCommand({
            id: 'export-current-chat',
            name: t('cmd.exportChat'),
            callback: () => {
                const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0];
                const view = leaf?.view as WorkbuddianChatView | undefined;
                if (!view) { new Notice(t('cmd.openChatFirst')); return; }
                void this.exportCurrentChat(view);
            },
        });
        // 批量导出:把所有会话合并成一个 Markdown 笔记
        this.addCommand({
            id: 'export-all-chats',
            name: t('cmd.exportAllChats'),
            callback: () => {
                void this.exportAllChats();
            },
        });
        this.addCommand({
            id: 'search-chats',
            name: t('cmd.searchChats'),
            callback: () => {
                void this.activateView();
                window.setTimeout(() => {
                    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0];
                    const view = leaf?.view as WorkbuddianChatView | undefined;
                    if (view) view.openSearch();
                }, 300);
            },
        });
    }

    /** 导出当前会话为笔记（命令面板增强） */
    private async exportCurrentChat(view: WorkbuddianChatView): Promise<void> {
        const conv = view.getActiveConversation();
        if (!conv || conv.messages.length === 0) {
            new Notice(t('tabs.nothingToExport'));
            return;
        }
        const { formatConversationAsMarkdown } = await import('./shared/export');
        const markdown = formatConversationAsMarkdown(conv);
        if (!markdown) { new Notice(t('tabs.nothingToExport')); return; }
        const fileName = nextAvailableNotePath(conv.title, this.app.vault.getFiles().map((f) => f.path));
        try {
            await this.app.vault.create(fileName, markdown);
            new Notice(t('tabs.exportedAs').replace('{name}', fileName));
        } catch (err) {
            new Notice(t('tabs.exportFailed').replace('{err}', getErrorMessage(err)));
        }
    }

    /** 批量导出所有会话为一个 Markdown 笔记(带分隔线) */
    private async exportAllChats(): Promise<void> {
        const convs = this.manager.getAll();
        const { formatConversationsAsMarkdown } = await import('./shared/export');
        const markdown = formatConversationsAsMarkdown(convs);
        if (!markdown) { new Notice(t('tabs.nothingToExport')); return; }
        const date = new Date().toISOString().slice(0, 10);
        const fileName = nextAvailableNotePath(`workbuddian-导出-${date}`, this.app.vault.getFiles().map((f) => f.path));
        try {
            await this.app.vault.create(fileName, markdown);
            new Notice(t('tabs.exportedAs').replace('{name}', fileName));
        } catch (err) {
            new Notice(t('tabs.exportFailed').replace('{err}', getErrorMessage(err)));
        }
    }

    /** 会话持久化单点：读出旧数据、换掉会话段、整体写回（管理器回调唯一入口） */
    private async persistConversations(conversations: import('./types').Conversation[]): Promise<void> {
        await this.updateData((raw) => ({ ...normalizePersistedData(raw), conversations }));
    }

    /** 整体替换设置（重置 / 导入）：就地更新，已打开的面板共用同一个设置对象，替换对象会让它们一直用旧设置 */
    async replaceSettings(next: WorkbuddianSettings): Promise<void> {
        const backendChanged = next.backend !== this.settings.backend;
        Object.assign(this.settings, next);
        applyLang(this.settings.language);
        this.applySettingsToApi();
        await this.saveSettings();
        this.refreshOpenViews();
        if (backendChanged) new Notice(t('hermes.needRestart'));
    }

    /** 登录引导里的「重新检测」：重新查找 CLI 再连接；连上后刷新模型列表 */
    private async recheckConnection(): Promise<void> {
        const vaultPath = (this.app.vault.adapter as { basePath?: string }).basePath;
        if (this.api instanceof HermesProvider) await this.api.recheckConnection(vaultPath);
        else {
            this.api.setCodebuddyPath(this.settings.codebuddyPath);
            await this.api.refreshAvailableModels(vaultPath);
        }
        this.refreshOpenViews();
    }

    /** 语言切换后就地刷新所有已打开的聊天面板，无需重开面板或 Cmd+R */
    refreshOpenViews() {
        for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)) {
            const view = leaf.view;
            if (view instanceof WorkbuddianChatView) void view.refreshUI();
        }
    }

    /** 把当前 settings 灌入 provider（onload 与「重置为默认」复用） */
    applySettingsToApi() {
        // 切后端残留自愈：hermes 挂着 codebuddy 的模型 id 时回落 auto（旧版可能已把残留写进 data.json）
        const sanitizedModel = sanitizeModelForBackend(this.settings.backend, this.settings.model);
        if (sanitizedModel !== this.settings.model) {
            this.settings.model = sanitizedModel;
            void this.saveSettings();
        }
        this.api.setCodebuddyPath(this.settings.codebuddyPath);
        this.api.setTimeout(this.settings.cliTimeoutMinutes * 60_000);
        this.api.setNodePath(this.settings.nodePath);
        this.api.setModel(this.settings.model);
        this.api.setPermissionMode(this.settings.permissionMode);
        this.api.setMcpServersJson(this.settings.mcpServersJson);
        this.api.setCustomAgentsJson(this.settings.customAgentsJson);
        this.api.setThoughtLevel(this.settings.thoughtLevel);
        // 通用智能体不在启动时连接：发消息或打开模型菜单时才启动
        if (this.api instanceof GenericAcpProvider) this.api.setAgentCommand(this.settings.acpCommand);
        // Hermes 后端:灌 gateway 地址(留空 = 本机自动发现，不存进设置) + API key(自动从 ~/.hermes 探测)
        if (this.api instanceof HermesProvider) {
            const discovered = discoverHermes();
            const gatewayUrl = gatewaySetting(this.settings.hermesGatewayUrl, discovered);
            let changed = gatewayUrl !== this.settings.hermesGatewayUrl;
            this.settings.hermesGatewayUrl = gatewayUrl;
            if (discovered) {
                // 本机 gateway 实际用进程环境(.env 的 API_SERVER_KEY)，config.yaml 里的旧 key
                // 会 401；每次加载用探测值校正，避免用户一直沿用失效 key。
                if (discovered.apiKey && isLocalHermesGateway(this.settings.hermesGatewayUrl)
                    && this.settings.hermesApiKey !== discovered.apiKey) {
                    this.settings.hermesApiKey = discovered.apiKey;
                    changed = true;
                }
            }
            if (changed) void this.saveSettings();
            this.api.setGateway(this.settings.hermesGatewayUrl, this.settings.hermesApiKey);
            this.api.setHermesCliPath(this.settings.hermesCliPath);
            void this.api.init(); // 探测一次定 ACP/HTTP 模式（异步，不阻塞设置灌入）
            // 后台拉一次真实模型目录，避免首次打开菜单只看到 auto
            const vaultPath = (this.app.vault.adapter as { basePath?: string }).basePath;
            void this.api.refreshAvailableModels(vaultPath)
                .then(() => this.refreshOpenViews())
                .catch(() => bbError('[WB] Hermes 模型目录加载失败'));
        }
    }

    /** 复用已有 leaf 或新建目标 leaf，然后 reveal + focus；失败给分级 Notice */
    private async openPanel(createLeaf: () => WorkspaceLeaf | null, errNotice: string, findExisting?: () => WorkspaceLeaf | null) {
        try {
            const { workspace } = this.app;
            // 不要把右侧窄面板误当成主编辑区面板：两个命令的 view 必须各自复用正确位置。
            // 传入 findExisting 时严格限定目标位置；返回 null 代表创建新 leaf，不能再回退到另一位置的旧面板。
            let leaf = findExisting ? findExisting() : workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0];
            if (!leaf) {
                // setViewState 只对新 leaf 调用：对已有 leaf 重设会重建视图、丢掉输入框/滚动状态
                leaf = createLeaf();
                if (leaf) await leaf.setViewState({ type: VIEW_TYPE_CHAT, active: true });
            }
            if (leaf) {
                await workspace.revealLeaf(leaf);
                workspace.setActiveLeaf(leaf, { focus: true });
            } else {
                new Notice(t('cmd.cannotCreatePanel'));
            }
        } catch (e) {
            bbError('[WB] 打开聊天面板失败:', e);
            new Notice(errNotice);
        }
    }

    async activateView() {
        await this.openPanel(() => {
            // 全新 Obsidian 环境下右侧边栏可能还没有 leaf，先尝试创建右侧 leaf；
            // 失败则回退到创建普通 root leaf
            const { workspace } = this.app;
            return workspace.getRightLeaf(false) ?? workspace.getLeaf(true);
        }, t('cmd.openPanelFailed'));
    }

    async activateMainPaneView() {
        await this.openPanel(
            () => this.app.workspace.getLeaf('tab'),
            t('cmd.openMainPaneFailed'),
            () => this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)
                .find((leaf) => {
                    try { return leaf.getRoot() !== this.app.workspace.rightSplit; }
                    catch { return false; }
                }) ?? null,
        );
    }

    async loadPersistedConversations() {
        if (!this.chatView) return;
        const { conversations = [] } = normalizePersistedData(await this.loadData());
        await this.chatView.loadConversations(conversations);
    }

    async loadSettings() {
        const data = normalizePersistedData(await this.loadData());
        this.settings = migrateSettings(data.settings);
    }

    async saveSettings() {
        await this.updateData((raw) => ({ ...normalizePersistedData(raw), settings: this.settings }));
        this.api.setCodebuddyPath(this.settings.codebuddyPath);
        applyPrimaryColor(this.settings.primaryColor);
    }
}
