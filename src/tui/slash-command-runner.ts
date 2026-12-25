/**
 * TUI 斜杠命令执行器：把 `/...` 命令分发与参数校验/展示逻辑从 ChatApp 主类中抽离。
 */

import { buildReviewPrompt, parseSlashCommand } from "../commands/slash-command.js";
import {
    describeModelView,
    effectiveReasoningEffort,
    resolveEffort,
    resolveModelUse,
} from "../commands/slash-model.js";
import { setRuntimeReasoningEffort } from "../config/index.js";
import {
    formatBackgroundTaskDetails,
    formatElapsed,
    MAX_SHOWN_BACKGROUND_TASKS,
    MAX_TASK_TEXT_COLUMNS,
} from "../format/task-format.js";
import { truncatePlain } from "../format/text.js";
import type { SessionHost } from "../host/session-host.js";
import { buildMcpStatusHelpText, getMcpServersStatus } from "../mcp/client-manager.js";
import { getChatModelOptions } from "../services/chat-runtime.js";
import { backgroundTaskManager } from "../tools/background-tasks.js";
import { formatDisplayPath, resolveExistingDir } from "../tools/cwd-tool.js";
import type { ChatModelSelection } from "../types/chat-model.js";
import type { ImageAssetRef } from "../types/image.js";
import { extractFencedCodeBlocks, writeClipboardText } from "../utils/clipboard.js";
import { buildHelpText, buildSkillsHelpText } from "./slash-commands.js";
import type { ChatStore } from "./store.js";

/** 需要当前会话才能执行的命令（无会话时直接提示，不静默失败）。 */
const SESSION_REQUIRED_COMMANDS = new Set([
    "/clear",
    "/archive",
    "/unarchive",
    "/delete",
    "/close",
    "/compact",
    "/continue",
    "/system",
    "/model",
    "/cwd",
    "/copy",
]);

const DESTRUCTIVE_CONFIRM_WINDOW_MS = 5_000;

export interface SlashCommandHost {
    readonly agent: SessionHost;
    readonly store: ChatStore;
    currentModelSelection(): ChatModelSelection | undefined;
    setCurrentModelSelection(selection: ChatModelSelection): void;
    currentCwd(): string;
    activateSessionCwd(cwd: string): void;
    enqueueOrSend(text: string, images?: ImageAssetRef[]): void;
    recordSubmittedInput(sessionId: string, text: string): void;
    addToEditorHistory(text: string): void;
    clearEditorText(): void;
    dropDraft(sessionId: string): void;
    restoreFocus(): void;
    flash(message: string): void;
    renderStatusBar(): void;
    scrollToEnd(): void;
    persistModelSelection(sessionId: string, selection: ChatModelSelection): Promise<void>;
    applyModelSelection(sessionId: string, selection: ChatModelSelection, makeDefault: boolean): Promise<void>;
    openModelPanel(sessionId: string): void;
    openMcpPanel(sessionId: string): void;
    openSessionPanel(): void;
    openShortcutPanel(): void;
    newSession(): Promise<void>;
    clearCurrentSession(): Promise<void>;
    deleteCurrentSession(): Promise<void>;
    closeCurrentSession(): Promise<void>;
    archiveCurrentSession(): Promise<void>;
    unarchiveCurrentSession(): Promise<void>;
    compactCurrent(instruction?: string): Promise<void>;
    continueCurrent(): Promise<void>;
    requestRuntimeReload(sessionId: string | null): Promise<void>;
}

export class SlashCommandRunner {
    private pendingConfirm?: { command: "/clear" | "/delete"; sessionId: string; expiresAt: number };

    constructor(private readonly host: SlashCommandHost) {}

    /**
     * 斜杠命令：先经共享解析层判定（完整命令名 + 参数校验）。
     * 未知 `/xxx` 按普通文本交给模型；已识别但参数非法则报明确错误。
     */
    async handle(raw: string, images: ImageAssetRef[] = []): Promise<void> {
        const parsed = parseSlashCommand(raw);
        if (parsed.kind === "text") {
            // 普通文本与编辑器提交口径一致：去掉首尾空白后再交给模型
            this.host.enqueueOrSend(raw.trim(), images);
            return;
        }
        if (parsed.kind === "invalid") {
            const sessionId = this.host.store.currentSessionId;
            if (sessionId) this.host.recordSubmittedInput(sessionId, raw.trim());
            else this.host.addToEditorHistory(raw.trim());
            this.host.store.pushSystemMessage(parsed.message, sessionId ?? undefined);
            this.host.clearEditorText();
            this.host.restoreFocus();
            return;
        }

        const sessionId = this.host.store.currentSessionId;
        const { name, args } = parsed;
        // /review 等价于用户直接输入评审指令：附加说明拼在固定指令后面一起送给模型
        if (name === "/review") {
            this.host.clearEditorText();
            this.host.enqueueOrSend(buildReviewPrompt(args[0]));
            this.host.restoreFocus();
            return;
        }
        if (sessionId) this.host.recordSubmittedInput(sessionId, raw.trim());
        else this.host.addToEditorHistory(raw.trim());
        if (!sessionId && SESSION_REQUIRED_COMMANDS.has(name)) {
            this.host.clearEditorText();
            this.host.flash("没有打开的会话：直接输入消息即新建，或 ⌃N");
            return;
        }

        // 在执行命令前清理本次命令自身对应的输入与草稿，
        // 避免 /compact、/continue 等异步命令执行期间用户新输入的内容在结束时被清空，
        // 也避免 /new、/close、/archive、/delete 切换会话后误清目标会话恢复的草稿。
        if (sessionId) {
            this.host.dropDraft(sessionId);
        }
        this.host.clearEditorText();

        switch (name) {
            case "/new":
                await this.host.newSession();
                break;
            case "/sessions":
                if (args[0]) this.showSessionMatches(args[0]);
                else this.host.openSessionPanel();
                break;
            case "/tasks":
                await this.showBackgroundTasks(args, sessionId);
                break;
            case "/ps":
                this.showProcesses(sessionId);
                break;
            case "/stop":
                await this.stopWork(args, sessionId);
                break;
            case "/copy":
                this.copyLastReply(args, sessionId);
                break;
            case "/reload":
                await this.host.requestRuntimeReload(sessionId);
                break;
            case "/keys":
                this.host.openShortcutPanel();
                break;
            case "/clear":
                await this.runWithDestructiveConfirm("/clear", args, sessionId!, () => this.host.clearCurrentSession());
                break;
            case "/delete":
                await this.runWithDestructiveConfirm("/delete", args, sessionId!, () => this.host.deleteCurrentSession());
                break;
            case "/close":
                await this.host.closeCurrentSession();
                break;
            case "/archive":
                await this.host.archiveCurrentSession();
                break;
            case "/unarchive":
                await this.host.unarchiveCurrentSession();
                break;
            case "/compact":
                await this.host.compactCurrent(args[0]);
                break;
            case "/cwd":
                await this.changeCwd(args[0] ?? "");
                break;
            case "/continue":
                await this.host.continueCurrent();
                break;
            case "/system":
                await this.showSystemPrompt();
                break;
            case "/skills":
                this.host.store.pushSystemMessage(buildSkillsHelpText(), sessionId ?? undefined);
                break;
            case "/mcp":
                if (args.length > 0) {
                    await this.applyMcpToggle(args, sessionId ?? undefined);
                } else if (sessionId) {
                    this.host.openMcpPanel(sessionId);
                } else {
                    this.host.store.pushSystemMessage(buildMcpStatusHelpText());
                }
                break;
            case "/model":
                if (args.length === 0) {
                    this.host.openModelPanel(sessionId!);
                } else if (args[0] === "effort") {
                    await this.handleEffortCommand(args.slice(1), sessionId ?? undefined);
                } else {
                    await this.applyModelCommand(args, sessionId ?? undefined);
                }
                break;
            case "/help":
                this.host.store.pushSystemMessage(buildHelpText(), sessionId ?? undefined);
                break;
            default:
                // 解析层只放行已知命令；这里兜底未接入的实现
                this.host.store.pushSystemMessage(`命令 ${name} 尚未接入 TUI。`, sessionId ?? undefined);
        }

        this.host.restoreFocus();
    }

    private async handleEffortCommand(args: string[], sessionId?: string): Promise<void> {
        const raw = args[0];
        const current = this.host.currentModelSelection();
        const view = describeModelView(current);
        const choices = view.efforts;
        const currentEffort = effectiveReasoningEffort(current);

        if (raw === undefined) {
            this.host.store.pushSystemMessage([
                `当前思考强度: ${currentEffort}`,
                `用法: /model effort <${choices.join("|")}>`,
                "说明:",
                "  - auto: 不传思考强度参数，由上游服务端按默认配置处理",
                "  - 其他值会按当前协议和厂家直接发送给上游",
            ].join("\n"), sessionId);
            return;
        }

        const resolved = resolveEffort(raw, choices);
        if (!resolved.ok) {
            this.host.store.pushSystemMessage(`⚠️ ${resolved.error}`, sessionId);
            return;
        }
        const normalized = resolved.effort;
        if (sessionId) {
            const selection: ChatModelSelection = {
                provider: view.current.provider,
                protocol: view.current.protocol as ChatModelSelection["protocol"],
                model: view.current.model,
                reasoningEffort: normalized,
            };
            try {
                await this.host.persistModelSelection(sessionId, selection);
                this.host.setCurrentModelSelection(selection);
                const sessionSummary = this.host.store.sessions.find(session => session.sessionId === sessionId);
                if (sessionSummary) sessionSummary.modelSelection = selection;
                this.host.store.pushSystemMessage(normalized === "auto"
                    ? "🧠 当前会话思考强度已设为 auto（不传参数，使用服务端默认）"
                    : `🧠 当前会话思考强度已设置为: ${normalized}`,
                sessionId);
            } catch (error: any) {
                this.host.store.pushSystemMessage(`思考强度设置保存失败：${error?.message ?? String(error)}`, sessionId);
            }
        } else if (normalized === "auto") {
            setRuntimeReasoningEffort(undefined);
            this.host.store.pushSystemMessage("🧠 思考强度已重置为 auto（不传思考强度参数，走服务端默认）", sessionId);
        } else {
            setRuntimeReasoningEffort(normalized);
            this.host.store.pushSystemMessage(`🧠 思考强度已设置为: ${normalized}`, sessionId);
        }

        this.host.renderStatusBar();
    }

    /** /model <协议> <模型> [强度|auto]：与面板走同一条落盘路径（不复制业务逻辑）。 */
    private async applyModelCommand(args: string[], sessionId?: string): Promise<void> {
        if (!sessionId) {
            this.host.flash("没有打开的会话");
            return;
        }
        const [provider, model, effort] = args;
        const resolved = resolveModelUse(
            getChatModelOptions(),
            provider,
            model,
            effort,
            effectiveReasoningEffort(this.host.currentModelSelection()),
        );
        if (!resolved.ok) {
            this.host.store.pushSystemMessage(resolved.error, sessionId);
            return;
        }
        await this.host.applyModelSelection(sessionId, resolved.selection, false);
    }

    /** /mcp enable|disable <服务名>：面板勾选的非交互等价入口。 */
    private async applyMcpToggle(args: string[], sessionId?: string): Promise<void> {
        const [action, name] = args;
        if (!sessionId) {
            this.host.flash("没有打开的会话");
            return;
        }
        if (this.host.agent.isSessionBusy(sessionId)) {
            this.host.flash("会话执行中，暂不能调整 lazy MCP 工具的下发");
            return;
        }
        const servers = getMcpServersStatus();
        if (!name || !servers.some(server => server.name === name)) {
            this.host.store.pushSystemMessage(
                `没有这个 MCP 服务：${name ?? "（缺失）"}。可选：${servers.map(server => server.name).join(" | ") || "（无）"}`,
                sessionId,
            );
            return;
        }
        try {
            const enabled = await this.host.agent.getSessionLazyMcpServers(sessionId);
            const next = action === "enable"
                ? [...new Set([...enabled, name])]
                : enabled.filter(server => server !== name);
            await this.host.agent.setSessionLazyMcpServers(sessionId, next);
            this.host.store.pushSystemMessage(
                action === "enable" ? `已为本会话启用 lazy MCP：${name}` : `已为本会话停用 lazy MCP：${name}`,
                sessionId,
            );
        } catch (error: any) {
            this.host.store.pushSystemMessage(`MCP 选择保存失败：${error?.message ?? String(error)}`, sessionId);
        }
    }

    /** /sessions <查询>：面板的文本视图（面板本身只按键盘搜索，参数不能被静默丢掉）。 */
    private showSessionMatches(query: string): void {
        const keyword = query.trim().toLowerCase();
        const matched = this.host.store.sessions.filter(session => [session.sessionId, session.title ?? "", session.cwd ?? ""]
            .some(field => field.toLowerCase().includes(keyword)));
        if (matched.length === 0) {
            this.host.store.pushSystemMessage(`没有匹配「${query}」的会话`);
            return;
        }
        const lines = matched.map(session => [
            `- ${session.sessionId}`,
            session.title ? `「${session.title}」` : "",
            `· ${session.messageCount} 轮`,
            session.archived ? "· 已归档" : "",
            session.cwd ? `· ${formatDisplayPath(session.cwd)}` : "",
        ].filter(Boolean).join(" "));
        this.host.store.pushSystemMessage(`匹配「${query}」的会话（${matched.length} 个）：\n${lines.join("\n")}`);
    }

    private async showSystemPrompt(): Promise<void> {
        const sessionId = this.host.store.currentSessionId;
        if (!sessionId) return;

        try {
            const systemPrompt = await this.host.agent.getSystemPrompt(sessionId);
            this.host.store.pushSystemMessage(`当前 system prompt：\n\n${systemPrompt || "（空）"}`, sessionId);
            this.host.scrollToEnd();
        } catch (error: any) {
            this.host.store.pushSystemMessage(`⚠️ system prompt 读取失败: ${error.message}`, sessionId);
        }
    }

    /** /cwd：无参显示当前目录（~ 缩写），有参切换并落盘到会话。 */
    private async changeCwd(raw: string): Promise<void> {
        const sessionId = this.host.store.currentSessionId;
        if (!sessionId) return;

        const current = this.host.currentCwd();
        if (!raw) {
            this.host.store.pushSystemMessage(`当前工作目录：${formatDisplayPath(current)}`, sessionId);
            return;
        }

        const resolved = resolveExistingDir(raw, current);
        if ("error" in resolved) {
            this.host.flash(resolved.error);
            return;
        }
        if (resolved.cwd === current) {
            this.host.store.pushSystemMessage(`当前工作目录已经是 ${formatDisplayPath(current)}`, sessionId);
            return;
        }

        try {
            await this.host.agent.setSessionCwd(sessionId, resolved.cwd);
        } catch (error: any) {
            this.host.flash(error?.message ?? String(error));
            return;
        }
        this.host.activateSessionCwd(resolved.cwd);
        this.host.renderStatusBar();
        this.host.flash(`工作目录已切换：${formatDisplayPath(resolved.cwd)}`);
    }

    /**
     * 破坏性命令（/clear、/delete）二次确认：
     * 空会话或显式带 `confirm` 直接执行；非空会话首次仅提示，5 秒内再执行一次生效。
     */
    private async runWithDestructiveConfirm(
        command: "/clear" | "/delete",
        args: string[],
        sessionId: string,
        run: () => Promise<void>,
    ): Promise<void> {
        const explicitConfirm = args[0]?.toLowerCase() === "confirm";
        const hasMessages = this.host.store.messages.length > 0;
        const now = Date.now();
        const confirmedRepeat = this.pendingConfirm?.command === command
            && this.pendingConfirm.sessionId === sessionId
            && now <= this.pendingConfirm.expiresAt;

        if (explicitConfirm || !hasMessages || confirmedRepeat) {
            this.pendingConfirm = undefined;
            await run();
            return;
        }

        this.pendingConfirm = { command, sessionId, expiresAt: now + DESTRUCTIVE_CONFIRM_WINDOW_MS };
        this.host.flash(`5 秒内再执行一次 ${command} 确认（或输入 ${command} confirm）`);
    }

    /** /copy [code|N]：复制上条助手回复正文或指定围栏代码块到系统剪贴板。 */
    private copyLastReply(args: string[], sessionId: string | null): void {
        if (!sessionId) {
            this.host.flash("没有打开的会话");
            return;
        }
        const messages = this.host.store.messages;
        let replyText = "";
        for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
            const msg = messages[idx];
            if (msg?.role !== "assistant") continue;
            const candidate = (msg.text || (msg.timeline ?? [])
                .filter((item): item is { type: "text"; text: string } => item.type === "text")
                .map(item => item.text)
                .join("\n\n")).trim();
            if (candidate) {
                replyText = candidate;
                break;
            }
        }
        if (!replyText) {
            this.host.flash("当前会话暂无可复制的助手回复");
            return;
        }

        const target = args[0]?.trim().toLowerCase();
        let toCopy = replyText;
        let label = `上条回复（${replyText.length} 字）`;
        if (target) {
            const blocks = extractFencedCodeBlocks(replyText);
            if (blocks.length === 0) {
                this.host.flash("上条回复中未找到代码块");
                return;
            }
            const nth = target === "code" ? 1 : Number(target);
            if (!Number.isInteger(nth) || nth < 1 || nth > blocks.length) {
                this.host.flash(`上条回复只有 ${blocks.length} 个代码块`);
                return;
            }
            toCopy = blocks[blocks.length - nth]!;
            const lineCount = toCopy === "" ? 0 : toCopy.split("\n").length;
            label = blocks.length > 1 ? `代码块 #${blocks.length - nth + 1}（${lineCount} 行）` : `代码块（${lineCount} 行）`;
        }

        const result = writeClipboardText(toCopy);
        if (result.ok) {
            this.host.flash(`📋 已复制${label}`);
        } else {
            this.host.flash(`⚠️ 复制失败：${result.error ?? "未知错误"}`);
        }
    }

    /** 列出当前会话运行中的后台 shell 任务。 */
    private showProcesses(sessionId: string | null): void {
        if (!sessionId) {
            this.host.store.pushSystemMessage("没有打开的会话，无法查看后台任务");
            return;
        }

        const running = backgroundTaskManager.list(sessionId).filter(task => task.status === "running");
        if (running.length === 0) {
            this.host.store.pushSystemMessage("没有正在运行的后台任务", sessionId);
            return;
        }

        const lines = [`后台任务（${running.length} 个运行中）：`, ""];
        for (const task of running.slice(0, MAX_SHOWN_BACKGROUND_TASKS)) {
            const command = truncatePlain(task.command, MAX_TASK_TEXT_COLUMNS);
            const elapsed = formatElapsed(task.startedAt);
            lines.push(`  • ${task.id}${elapsed ? ` · ${elapsed}` : ""}  ${command}`);

            const stdoutLine = task.stdout?.trim().split(/\r\n|\r|\n/).at(-1);
            const stderrLine = task.stderr?.trim().split(/\r\n|\r|\n/).at(-1);
            if (stdoutLine) lines.push(`    ↳ ${truncatePlain(stdoutLine, MAX_TASK_TEXT_COLUMNS)}`);
            if (stderrLine) lines.push(`    ↳ 错误：${truncatePlain(stderrLine, MAX_TASK_TEXT_COLUMNS - 6)}`);
        }

        if (running.length > MAX_SHOWN_BACKGROUND_TASKS) {
            lines.push(`  …还有 ${running.length - MAX_SHOWN_BACKGROUND_TASKS} 个任务`);
        }
        lines.push("", "使用 /stop <task_id> 终止指定任务，/stop 终止全部");
        this.host.store.pushSystemMessage(lines.join("\n"), sessionId);
    }

    /** 终止当前会话的后台任务；无参数或 all 终止全部运行中的任务。 */
    private async stopWork(args: string[], sessionId: string | null): Promise<void> {
        const target = args[0]?.trim().toLowerCase();
        if (!sessionId) {
            this.host.store.pushSystemMessage("没有打开的会话，无法终止后台任务");
            return;
        }

        if (!target || target === "all") {
            const running = backgroundTaskManager.list(sessionId).filter(task => task.status === "running");
            if (running.length === 0) {
                this.host.store.pushSystemMessage("没有正在运行的后台任务", sessionId);
                return;
            }
            let stopped = 0;
            for (const task of running) {
                if (backgroundTaskManager.stop(task.id, sessionId)) stopped += 1;
            }
            this.host.store.pushSystemMessage(`已请求终止 ${stopped} 个后台任务`, sessionId);
            return;
        }

        const task = backgroundTaskManager.get(target, sessionId);
        if (!task) {
            this.host.store.pushSystemMessage(`后台任务不存在或不属于当前会话：${target}`, sessionId);
            return;
        }
        const wasRunning = backgroundTaskManager.stop(target, sessionId);
        this.host.store.pushSystemMessage(
            wasRunning ? `已请求终止后台任务 ${target}` : `后台任务 ${target} 当前状态：${task.status}`,
            sessionId,
        );
    }

    private async showBackgroundTasks(args: string[], sessionId: string | null): Promise<void> {
        const [rawAction, taskId, rawWaitSeconds] = args;
        const action = (rawAction ?? "list").toLowerCase();
        const scope = sessionId ?? undefined;

        if (action === "list") {
            const tasks = backgroundTaskManager.list(scope);
            if (tasks.length === 0) {
                this.host.store.pushSystemMessage("当前没有后台任务", sessionId ?? undefined);
                return;
            }
            const lines = tasks.map(task => {
                const command = task.command.replace(/\s+/g, " ").trim();
                const suffix = task.status === "running" ? "运行中" : task.status;
                return `- ${task.id} [${suffix}] ${command}`;
            });
            this.host.store.pushSystemMessage(`后台任务：\n${lines.join("\n")}\n\n用法：/tasks status|wait|stop <task_id>`, sessionId ?? undefined);
            return;
        }

        if (!taskId) {
            this.host.store.pushSystemMessage(`/tasks ${action} 需要 task_id；用法：/tasks ${action} <task_id>`, sessionId ?? undefined);
            return;
        }

        if (action === "status") {
            const task = backgroundTaskManager.get(taskId, scope);
            this.host.store.pushSystemMessage(task ? formatBackgroundTaskDetails(task) : `后台任务不存在或不属于当前会话：${taskId}`, sessionId ?? undefined);
            return;
        }

        if (action === "wait") {
            const parsedSeconds = Number(rawWaitSeconds);
            const waitSeconds = Number.isFinite(parsedSeconds) && parsedSeconds > 0 ? Math.min(600, Math.round(parsedSeconds)) : 10;
            const task = await backgroundTaskManager.wait(taskId, waitSeconds * 1_000, scope);
            this.host.store.pushSystemMessage(task ? formatBackgroundTaskDetails(task) : `后台任务不存在或不属于当前会话：${taskId}`, sessionId ?? undefined);
            return;
        }

        if (action === "stop") {
            const wasRunning = backgroundTaskManager.stop(taskId, scope);
            const task = backgroundTaskManager.get(taskId, scope);
            const message = !task
                ? `后台任务不存在或不属于当前会话：${taskId}`
                : wasRunning
                    ? `已请求终止后台任务 ${taskId}`
                    : `后台任务 ${taskId} 当前状态：${task.status}`;
            this.host.store.pushSystemMessage(message, sessionId ?? undefined);
            return;
        }

        this.host.store.pushSystemMessage("用法：/tasks [list|status|wait|stop] [task_id] [wait_seconds]", sessionId ?? undefined);
    }
}
