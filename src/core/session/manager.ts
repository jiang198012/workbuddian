import type { Conversation, ChatMessage, UsageInfo, ConversationDraft, ConversationWorkspace } from '../../types';
import { generateId, getErrorMessage } from '../../types';
import { fallbackTitle } from '../../shared/autoTitle';
import { t, matchesAnyLang } from '../../i18n';
import { bbError } from '../../shared/logBuffer';

function newConversation(title?: string): Conversation {
    const now = Date.now();
    return {
        id: generateId(),
        title: title?.trim() ? title.trim() : t('chat.newConversation'),
        sessionId: '', // 首次发送消息时分配
        messages: [],
        createdAt: now,
        updatedAt: now,
    };
}

/**
 * 会话集合的内存真相源：工厂 → 查询 → 变更 → 持久化。
 * 持久化经 persistCallback 单点出口，任何写失败只记日志不抛出（聊天不能因落盘失败而中断）。
 * activeId 仅作"初始绑定"提示（view 打开/加载历史时读一次）；运行期活跃指针在每个 view 自己手里。
 */
export class ConversationManager {
    private readonly conversations = new Map<string, Conversation>();
    private activeId: string | null = null;
    private persistCallback: ((convs: Conversation[]) => Promise<void>) | null = null;

    // ---- 工厂 ----

    /** 创建新对话（写入即激活初始指针并持久化） */
    createConversation(title?: string): Conversation {
        const conv = newConversation(title);
        this.conversations.set(conv.id, conv);
        this.activeId = conv.id;
        this.commit();
        return conv;
    }

    /** 分叉会话：复制源会话消息（id 重生成）、写入 CLI 分配的分叉 acpSessionId；源不存在返回 null */
    forkConversation(sourceId: string, title: string, acpSessionId: string): Conversation | null {
        const src = this.conversations.get(sourceId);
        if (!src) return null;
        const forked = this.createConversation(title);
        forked.messages = src.messages.map((m) => ({ ...m, id: generateId() }));
        forked.sessionId = ''; // 首次发送时生成新 key；CLI 侧上下文走 acpSessionId load
        forked.acpSessionId = acpSessionId;
        forked.workspace = src.workspace ? { ...src.workspace } : undefined;
        forked.draft = undefined;
        forked.updatedAt = Date.now();
        this.commit();
        return forked;
    }

    // ---- 查询 ----

    /** 按 id 精确查找，不依赖也不影响初始指针 —— 供各视图维护各自独立的活跃对话指针 */
    getById(id: string): Conversation | null {
        return this.conversations.get(id) || null;
    }

    /** 初始指针指向的对话 */
    getActive(): Conversation | null {
        return (this.activeId && this.conversations.get(this.activeId)) || null;
    }

    /** 全部对话，按更新时间倒序 */
    getAll(): Conversation[] {
        // 置顶的排最前(各自内部按 updatedAt 降序)
        return [...this.conversations.values()].sort((a, b) => {
            if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1; // 取消置顶后是 false、从未置顶是 undefined，按同一种处理
            return b.updatedAt - a.updatedAt;
        });
    }

    /** 标签栏显示的对话（排除已关闭标签），排序同 getAll */
    getOpen(): Conversation[] {
        return this.getAll().filter((conv) => !conv.closed);
    }

    /** 按标题和消息正文做本地大小写不敏感的包含匹配；空串返回全部 */
    search(query: string): Conversation[] {
        const needle = query.trim().toLowerCase();
        const all = this.getAll();
        if (!needle) return all;
        return all.filter((conv) =>
            conv.title.toLowerCase().includes(needle)
            || conv.messages.some((msg) => msg.content.toLowerCase().includes(needle)));
    }

    /** 按 v1 sessionId 反查会话，供 provider 的 ConversationLookup 注入用 */
    findBySessionId(sessionId: string): Conversation | null {
        for (const conv of this.conversations.values()) {
            if (conv.sessionId === sessionId) return conv;
        }
        return null;
    }

    /** 是否已加载过对话数据（避免多面板重复 load() 时用旧快照互相覆盖） */
    hasConversations(): boolean {
        return this.conversations.size > 0;
    }

    // ---- 变更 ----

    /** 追加消息；首条用户消息触发截断标题（跨语言识别默认标题，兼容切换语言前后的旧数据） */
    addMessage(convId: string, role: 'user' | 'assistant', content: string, attachments?: string[]): ChatMessage | null {
        const conv = this.conversations.get(convId);
        if (!conv) return null;
        const msg: ChatMessage = { id: generateId(), role, content, timestamp: Date.now() };
        if (attachments?.length) msg.attachments = attachments;
        conv.messages.push(msg);
        conv.updatedAt = Date.now();
        if (matchesAnyLang(conv.title, 'chat.newConversation') && role === 'user' && content.trim()) {
            conv.title = fallbackTitle(content);
        }
        this.commit();
        return msg;
    }

    /** 更新指定消息内容（用于流式追加）；skipSave 跳过持久化（流式中高频调用，末尾 flush 兜底） */
    updateMessage(convId: string, msgId: string, content: string, skipSave = false): boolean {
        const msg = this.conversations.get(convId)?.messages.find((m) => m.id === msgId);
        if (!msg) return false;
        msg.content = content;
        const conv = this.conversations.get(convId)!;
        conv.updatedAt = Date.now();
        if (!skipSave) this.commit();
        return true;
    }

    /** 记录对话最近一轮的 token 用量（流式内更新，随后 flush 持久化） */
    setUsage(convId: string, usage: UsageInfo): boolean {
        const conv = this.conversations.get(convId);
        if (!conv) return false;
        conv.lastUsage = usage;
        return true;
    }

    /** 把某条消息标记为错误并设置文案 */
    setError(convId: string, msgId: string, content: string): boolean {
        const msg = this.conversations.get(convId)?.messages.find((m) => m.id === msgId);
        if (!msg) return false;
        msg.content = content;
        msg.isError = true;
        this.conversations.get(convId)!.updatedAt = Date.now();
        this.commit();
        return true;
    }

    /** 回写 v1 sessionId（provider 会话 key）；不单独持久化，靠同轮后续 commit/flush 顺带落盘 */
    setSessionId(convId: string, sessionId: string): boolean {
        const conv = this.conversations.get(convId);
        if (!conv) return false;
        conv.sessionId = sessionId;
        return true;
    }

    /** 回写 CLI 分配的 ACP 会话 id；持久化时机同 setSessionId */
    setAcpSessionId(convId: string, acpSessionId: string): boolean {
        const conv = this.conversations.get(convId);
        if (!conv) return false;
        conv.acpSessionId = acpSessionId;
        return true;
    }

    /** 更新会话级工作区覆盖项；未覆盖的字段继续回落全局设置 */
    updateWorkspace(convId: string, patch: Partial<ConversationWorkspace>): boolean {
        const conv = this.conversations.get(convId);
        if (!conv) return false;
        conv.workspace = { ...conv.workspace, ...patch };
        this.commit();
        return true;
    }

    /** 保存会话草稿；草稿变更不更新 updatedAt，避免用户打字时会话不断跳到顶部 */
    setDraft(convId: string, draft: ConversationDraft | null): boolean {
        const conv = this.conversations.get(convId);
        if (!conv) return false;
        if (draft && (draft.text || draft.attachments.length)) {
            conv.draft = { text: draft.text, attachments: [...draft.attachments] };
        } else {
            delete conv.draft;
        }
        this.commit();
        return true;
    }

    /** 重命名对话（空名拒绝） */
    renameConversation(id: string, newTitle: string): boolean {
        const trimmed = newTitle.trim();
        if (!trimmed) return false;
        const conv = this.conversations.get(id);
        if (!conv) return false;
        conv.title = trimmed;
        conv.updatedAt = Date.now();
        this.commit();
        return true;
    }

    /** 切换会话置顶状态；返回切换后的 pinned 值（未找到返回 null） */
    togglePinned(id: string): boolean | null {
        const conv = this.conversations.get(id);
        if (!conv) return null;
        conv.pinned = !conv.pinned;
        this.commit();
        return conv.pinned;
    }

    /** 切换到指定对话（仅移动初始指针） */
    switchTo(id: string): Conversation | null {
        const conv = this.conversations.get(id);
        if (!conv) return null;
        this.activeId = id;
        return conv;
    }

    /** 删除对话；被删的是初始指针指向的对话时改指到最新一个打开的对话 */
    deleteConversation(id: string): boolean {
        const existed = this.conversations.delete(id);
        if (!existed) return false;
        this.afterTabRemoved(id);
        return true;
    }

    /**
     * 关闭标签：会话保留在历史中（/resume 或搜索可重新打开）。
     * 无消息且无草稿的空会话直接丢弃，避免历史堆满空的“新对话”。
     * 返回 'closed' / 'deleted'；未找到返回 null。
     */
    closeConversation(id: string): 'closed' | 'deleted' | null {
        const conv = this.conversations.get(id);
        if (!conv) return null;
        const result = !conv.messages.length && !conv.draft ? 'deleted' : 'closed';
        if (result === 'deleted') this.conversations.delete(id);
        else conv.closed = true;
        this.afterTabRemoved(id);
        return result;
    }

    /** 重新打开已关闭的标签；返回是否有变化 */
    reopenConversation(id: string): boolean {
        const conv = this.conversations.get(id);
        if (!conv?.closed) return false;
        delete conv.closed;
        this.commit();
        return true;
    }

    /** 标签被删除/关闭后：标签栏不能为空，初始指针改指到打开的对话 */
    private afterTabRemoved(id: string): void {
        if (!this.getOpen().length) {
            this.createConversation(); // 内部已改指针并持久化
            return;
        }
        if (this.activeId === id || this.getById(this.activeId ?? '')?.closed) {
            this.activeId = this.getOpen()[0].id;
        }
        this.commit();
    }

    /** 删除最后一对 user+assistant 消息，返回该 user 的文本和附件（供重试重发）；结构不满足返回 null */
    deleteLastExchange(convId: string): { text: string; attachments: string[] } | null {
        const conv = this.conversations.get(convId);
        const messages = conv?.messages;
        if (!conv || !messages || messages.length < 2) return null;
        const last = messages[messages.length - 1];
        const prev = messages[messages.length - 2];
        if (last.role !== 'assistant' || prev.role !== 'user') return null;
        messages.length -= 2;
        conv.updatedAt = Date.now();
        this.commit();
        return { text: prev.content, attachments: [...(prev.attachments ?? [])] };
    }

    /**
     * 截断会话到某条消息为止（含该条），删除其后的所有消息。
     * 用于消息级操作：编辑已发（改完该条重发）/ 重新生成（截到该条前一条让 AI 重答）。
     * 返回截断后的消息数；目标 id 不存在返回 null。
     */
    truncateToMessage(convId: string, msgId: string, inclusive = true): number | null {
        const conv = this.conversations.get(convId);
        const messages = conv?.messages;
        if (!conv || !messages) return null;
        const idx = messages.findIndex((m) => m.id === msgId);
        if (idx < 0) return null;
        messages.length = inclusive ? idx + 1 : idx;
        conv.updatedAt = Date.now();
        this.commit();
        return messages.length;
    }

    // ---- 持久化 ----

    setPersistCallback(callback: (convs: Conversation[]) => Promise<void>) {
        this.persistCallback = callback;
    }

    /** 变更统一出口：写操作调用它把当前全量交给持久化回调 */
    private commit() {
        if (!this.persistCallback) return;
        // Promise.resolve 包一层：容忍测试里不返回 Promise 的 mock
        void Promise.resolve(this.persistCallback(this.getAll())).catch((err) => {
            bbError('[WB] persist failed:', getErrorMessage(err));
        });
    }

    /** 显式触发持久化（流式结束后调用） */
    async flush(): Promise<void> {
        if (this.persistCallback) await this.persistCallback(this.getAll());
    }

    /** 从持久化数据加载对话；空数据补一个默认新对话 */
    load(conversations: Conversation[]) {
        if (!conversations?.length) {
            this.createConversation();
            return;
        }
        conversations.forEach((conv) => this.conversations.set(conv.id, {
            ...conv,
            workspace: conv.workspace && typeof conv.workspace === 'object' ? { ...conv.workspace } : undefined,
            draft: conv.draft && typeof conv.draft.text === 'string' && Array.isArray(conv.draft.attachments)
                ? { text: conv.draft.text, attachments: conv.draft.attachments.filter((p): p is string => typeof p === 'string') }
                : undefined,
            closed: conv.closed === true ? true : undefined,
        }));
        const firstOpen = conversations.find((conv) => conv.closed !== true);
        if (firstOpen) this.activeId = firstOpen.id;
        else this.createConversation(); // 全部关闭的旧数据：补一个打开的新对话
    }
}
