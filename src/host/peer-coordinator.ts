/**
 * 会话间入站投递与排队执行协调器：从 LocalSessionHost 拆出，专注处理
 * 受理入站消息、忙时入队、回合内注入、队首排空、命令执行与终态结果回传。
 */

import { formatInboundPrompt, type SessionControl } from "../control/channel.js";
import type { PeerAcceptOutcome, PeerMessage, PeerResult } from "../control/protocol.js";
import type { AgentEventPayloads } from "../events/agent-events.js";
import type { UIEvent } from "../events/ui-events.js";
import type { SessionDelegation } from "../types/session.js";
import type { UserMessageInput } from "../types/image.js";
import { createUlid } from "../utils/ulid.js";
import { getShanghaiISOString } from "../utils/time.js";
import { buildReviewPrompt, parseSlashCommand, type SlashCommandParse } from "../commands/slash-command.js";
import { PeerInbox, type PeerDropReason } from "./peer-inbox.js";
import {
    executePeerCommand,
    isPeerCommandAllowedOnArchived,
    type PeerCommandHost,
    type PeerDeferredAction,
} from "./peer-command.js";
import { runSessionTurn, type TurnHost } from "./turn.js";
import type { ActiveSession, SessionReleaseCause, TurnSpec } from "./session-host-types.js";

/** 协调器向 LocalSessionHost 借用的宿主能力。 */
export interface PeerCoordinatorHost {
    readonly turnHost: TurnHost;
    readonly peerCommandHost: PeerCommandHost;
    readonly activeSessions: ReadonlyMap<string, ActiveSession>;
    readonly runtimeReady: Promise<void>;
    isClosing(): boolean;
    getControl(): SessionControl;
    getSessionDelegation(sessionId: string): Promise<SessionDelegation | undefined>;
    isSessionBusy(sessionId: string): boolean;
    isSessionArchived(sessionId: string): Promise<boolean>;
    beginSessionOperation(sessionId: string): void;
    endSessionOperation(sessionId: string): void;
    requireActiveSession(sessionId: string): Promise<unknown>;
    trackTurn<T>(sessionId: string, turn: Promise<T>): Promise<T>;
    appendPeerMessage(sessionId: string, payload: AgentEventPayloads["peer_message"]): Promise<void>;
    appendPeerResult(sessionId: string, payload: AgentEventPayloads["peer_result"]): Promise<void>;
    allocateRequestId(): number;
    notify(requestId: number, sessionId: string, event: UIEvent): void;
    closeSession(sessionId: string): Promise<void>;
    deleteSession(sessionId: string): Promise<void>;
    releaseSession(sessionId: string, options?: { cause?: SessionReleaseCause }): void;
}

export class PeerTurnCoordinator {
    /**
     * 入站投递状态机：排队（FIFO/有界）、msgId 幂等、过期与终态结果缓存都在里面。
     * 这里只按它的决策做副作用（落盘、回传、抢互斥、跑回合）。
     */
    private readonly peerInbox = new PeerInbox();
    /** 本回合已注入、等回合终态统一回传结果的入站消息。 */
    private readonly injectedInbound = new Map<string, PeerMessage[]>();

    constructor(private readonly host: PeerCoordinatorHost) {}

    queueState(sessionId: string) {
        return this.peerInbox.snapshot(sessionId);
    }

    forgetResults(sessionId: string): void {
        this.peerInbox.forgetResults(sessionId);
    }

    /** 宿主退出时：把所有排队消息按 cancelled 收尾并清空状态。 */
    closeAll(): void {
        for (const sessionId of this.peerInbox.sessionIds()) {
            this.dropAllQueuedPeerMessages(sessionId);
        }
        this.peerInbox.clear();
    }

    /**
     * 受理一条入站消息：先原子占住会话互斥，抢不到时按 queueIfBusy 入队或回 busy。
     * 排队消息在回合结束后由 drainPeerQueue 依次执行；msgId 幂等，重复投递不会重复执行。
     */
    async acceptPeerMessage(message: PeerMessage): Promise<PeerAcceptOutcome> {
        const sessionId = message.to;
        // 子会话只接受直接父会话的投递；远程 socket 来的发送方不可能是它的父会话。
        const delegation = await this.host.getSessionDelegation(sessionId);
        if (delegation && message.from !== delegation.parentSessionId) {
            return { status: "busy" };
        }
        const decision = this.peerInbox.begin(message);
        if (decision.kind === "queued") return { status: "queued", position: decision.position };
        if (decision.kind === "accepted") return { status: "accepted" };
        if (decision.kind === "replay") {
            // 客户端重试用同一 msgId：把上次结果重推一份，不重复执行
            try {
                this.host.getControl().completeInbound(sessionId, message, decision.result);
            } catch (error) {
                console.error("⚠️ [host] 重推已完成消息结果失败:", error);
            }
            return { status: "accepted" };
        }

        try {
            this.host.beginSessionOperation(sessionId);
        } catch {
            if (message.queueIfBusy !== true) {
                this.peerInbox.rollback(message);
                return { status: "busy" };
            }
            return this.enqueuePeerMessage(sessionId, message);
        }

        try {
            // 归档会话不写时间线：往 session_archived 之后追加任何事件都会把它悄悄"解除归档"。
            // 能不能执行由 runPeerTurn 按命令矩阵判定（只读/生命周期命令放行，其余回明确失败）。
            if (!await this.host.isSessionArchived(sessionId)) {
                // 先确保会话已进内存（标题、cwd 与后续回合都依赖它），再落盘时间线
                await this.host.requireActiveSession(sessionId);
                await this.recordPeerMessage(sessionId, message, "in");
            }
        } catch (error) {
            this.peerInbox.rollback(message);
            this.host.endSessionOperation(sessionId);
            throw error;
        }

        this.host.trackTurn(sessionId, this.runPeerTurn(sessionId, message));
        return { status: "accepted" };
    }

    /** 忙时入队：先同步入队（占住位次），再落盘；落盘失败回滚，避免并发投递互相覆盖。 */
    private async enqueuePeerMessage(sessionId: string, message: PeerMessage): Promise<PeerAcceptOutcome> {
        const enqueued = this.peerInbox.enqueue(message, getShanghaiISOString());
        if (enqueued === "full") return { status: "full" };

        try {
            await this.host.requireActiveSession(sessionId);
            await this.recordPeerMessage(sessionId, message, "in", {
                queued: true,
                ...(message.expiresAt ? { expiresAt: message.expiresAt } : {}),
            });
        } catch (error) {
            this.peerInbox.rollback(message);
            throw error;
        }

        return { status: "queued", position: enqueued.position };
    }

    /**
     * 回合结束后逐条执行队首消息（FIFO、过期即丢弃并回传结果）。
     *
     * 回合内已经注入过的消息不在队列里，所以这里只兜底「本回合没轮到注入」的：
     * 会话一空闲就自动开新一轮，不必等下一次用户输入。
     */
    drainPeerQueue(sessionId: string): void {
        if (this.host.isClosing() || !this.peerInbox.head(sessionId)) return;

        void (async () => {
            while (!this.host.isClosing() && !this.host.isSessionBusy(sessionId)) {
                const head = this.peerInbox.head(sessionId);
                if (!head) break;
                if (this.peerInbox.isExpired(head.message)) {
                    this.peerInbox.shift(sessionId);
                    this.settleDroppedMessage(sessionId, head.message, "expired");
                    continue;
                }

                try {
                    this.host.beginSessionOperation(sessionId);
                } catch {
                    // 竞态：又被占用，留在队首等下一轮
                    break;
                }
                // 抢到互斥才算真的开始执行：先出队，再标执行中（幂等状态从 queued 转 accepted）
                this.peerInbox.shift(sessionId);
                this.peerInbox.markRunning(head.message);
                this.host.trackTurn(sessionId, this.runPeerTurn(sessionId, head.message));
            }
        })().catch((error) => {
            console.error("⚠️ [host] 排队消息执行失败:", error);
        });
    }

    /**
     * 取出排队中的普通文本消息，注入回合内的下一次请求。
     *
     * 出队即标执行中；结果在该回合结束时按回合终态统一回传。
     * 命令类消息不注入（留给 drainPeerQueue），过期消息在这里丢弃并回传失败。
     */
    takeQueuedInboundMessages(sessionId: string): string[] {
        const prompts: string[] = [];
        const injected = this.injectedInbound.get(sessionId) ?? [];
        while (!this.host.isClosing()) {
            const head = this.peerInbox.head(sessionId);
            if (!head) break;
            if (this.peerInbox.isExpired(head.message)) {
                this.peerInbox.shift(sessionId);
                this.settleDroppedMessage(sessionId, head.message, "expired");
                continue;
            }
            const parsed = parseSlashCommand(head.message.text);
            if (parsed.kind === "command" || parsed.kind === "invalid") break;

            this.peerInbox.shift(sessionId);
            this.peerInbox.markRunning(head.message);
            injected.push(head.message);
            prompts.push(formatInboundPrompt(head.message, this.host.activeSessions.get(head.message.from)?.session.title));
        }
        if (injected.length > 0) this.injectedInbound.set(sessionId, injected);
        return prompts;
    }

    /**
     * 回合内每轮请求前的统一注入：本机 pending 在前，排队入站消息在后。
     * 各入口（TUI / web / jobs）都经由这里，注入逻辑不必各自接线。
     */
    injectConsumePending(
        sessionId: string,
        local?: () => Array<string | UserMessageInput> | undefined,
    ): () => Array<string | UserMessageInput> | undefined {
        return () => {
            const injected = this.takeQueuedInboundMessages(sessionId);
            const own = local?.();
            if (injected.length === 0) return own;
            if (!own?.length) return injected;
            return [...own, ...injected];
        };
    }

    /**
     * 回合终态：本轮注入的入站消息共享本回合最终回复作为结果。
     * 取消则回传 aborted，避免发送方继续挂着。
     */
    settleInjectedInbound(sessionId: string): void {
        const injected = this.injectedInbound.get(sessionId);
        if (!injected?.length) return;
        this.injectedInbound.delete(sessionId);

        const aborted = this.host.activeSessions.get(sessionId)?.abortController?.signal.aborted === true;
        const content = aborted ? "" : this.lastAssistantText(sessionId);
        for (const message of injected) {
            this.completePeerTurn(sessionId, message, aborted
                ? { content: "", stopReason: "aborted", failure: "回合已取消" }
                : { content, stopReason: "stop" });
        }
    }

    /** 会话不再可执行时，把队列里的消息统一按 cancelled 收尾（必须在摘 socket 之前调用）。 */
    dropAllQueuedPeerMessages(sessionId: string): void {
        for (const entry of this.peerInbox.takeAll(sessionId)) {
            this.settleDroppedMessage(sessionId, entry.message, "cancelled");
        }
    }

    /** 撤销排队中的消息；已在执行返回 running。 */
    cancelQueuedPeerMessage(
        sessionId: string,
        msgId: string,
    ): { ok: true } | { ok: false; reason: "not_found" | "running" } {
        const cancelled = this.peerInbox.cancel(sessionId, msgId);
        if (!cancelled.ok) return cancelled;
        this.settleDroppedMessage(sessionId, cancelled.message, "cancelled");
        return { ok: true };
    }

    /** 落盘一条会话间消息并推给 UI：时间线在重启后也能还原。 */
    async recordPeerMessage(
        sessionId: string,
        message: PeerMessage,
        direction: "in" | "out",
        options: { queued?: boolean; expiresAt?: string } = {},
    ): Promise<void> {
        const peerId = direction === "in" ? message.from : message.to;
        const peerTitle = this.host.activeSessions.get(peerId)?.session.title;
        const payload: AgentEventPayloads["peer_message"] = {
            msgId: message.id,
            direction,
            peerId,
            ...(peerTitle ? { peerTitle } : {}),
            text: message.text,
            ...(message.expectResult ? { expectResult: true } : {}),
            ...(message.replyTo ? { replyTo: message.replyTo } : {}),
            ...(options.queued ? { queued: true } : {}),
            ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
            createdAt: message.createdAt,
        };

        await this.host.appendPeerMessage(sessionId, payload);
        this.host.notify(this.host.allocateRequestId(), sessionId, { type: "peer_message", ...payload });
    }

    /** 落盘一条结果并推给 UI：结果也是可复盘的事实，不能只留在内存。 */
    async recordPeerResult(requester: string, payload: AgentEventPayloads["peer_result"]): Promise<void> {
        await this.host.appendPeerResult(requester, payload);
        this.host.notify(this.host.allocateRequestId(), requester, {
            type: "peer_result",
            msgId: payload.msgId,
            peerId: payload.peerId,
            ok: payload.ok,
            ...(payload.lost ? { lost: true } : {}),
            ...(payload.late ? { late: true } : {}),
            text: payload.text,
            ...(payload.stopReason ? { stopReason: payload.stopReason } : {}),
        });
    }

    notifyPeerLost(requester: string, msgIds: string[], target: string): void {
        for (const msgId of msgIds) {
            void this.recordPeerResult(requester, {
                msgId,
                peerId: target,
                ok: false,
                lost: true,
                text: `等待会话 ${target} 的结果失败：对方未在期限内回传（进程可能已退出）`,
                createdAt: getShanghaiISOString(),
            }).catch((error) => {
                console.error("⚠️ [host] 会话间结果落盘失败:", error);
            });
        }
    }

    /**
     * 结果送达后再执行归档/关闭/删除：它们会拆掉会话视图与 socket，
     * 先拆就等于把刚写出的结果连同回传链路一起扔掉。
     */
    async runDeferredPeerAction(sessionId: string, action: PeerDeferredAction): Promise<void> {
        // 会话要走了：排队中的投递先按 cancelled 收尾，调用方拿到终态而不是静静消失
        this.dropAllQueuedPeerMessages(sessionId);
        try {
            if (action === "archive") {
                await this.host.closeSession(sessionId);
                this.host.releaseSession(sessionId, { cause: "archive" });
            } else if (action === "delete") {
                await this.host.deleteSession(sessionId);
                this.host.releaseSession(sessionId, { cause: "delete" });
            } else {
                this.host.releaseSession(sessionId, { cause: "peer" });
            }
        } catch (error) {
            console.error(`⚠️ [host] 会话间 ${action} 收尾失败:`, error);
            throw error;
        }
    }

    /** 本会话内存里最后一条助手正文：注入消息的结果内容。 */
    private lastAssistantText(sessionId: string): string {
        const turns = this.host.activeSessions.get(sessionId)?.session.turns ?? [];
        for (let turnIndex = turns.length - 1; turnIndex >= 0; turnIndex -= 1) {
            const messages = turns[turnIndex]?.messages ?? [];
            for (let index = messages.length - 1; index >= 0; index -= 1) {
                const message = messages[index];
                if (message?.role === "assistant" && message.content) return message.content;
            }
        }
        return "";
    }

    /** 出队丢弃（过期/取消）：结果由状态机生成并入幂等窗口，这里只负责回传。 */
    private settleDroppedMessage(sessionId: string, message: PeerMessage, reason: PeerDropReason): void {
        const result = this.peerInbox.drop(message, reason);
        try {
            this.host.getControl().completeInbound(sessionId, message, result);
        } catch (error) {
            console.error("⚠️ [host] 排队消息丢弃结果回传失败:", error);
        }
    }

    /** 跑一轮"对方交付的"回合，并把最终输出作为结果回传。 */
    private async runPeerTurn(sessionId: string, message: PeerMessage): Promise<void> {
        const peerTitle = this.host.activeSessions.get(message.from)?.session.title;
        let prompt = formatInboundPrompt(message, peerTitle);
        let content = "";
        let stopReason = "stop";
        let failure: string | undefined;
        let deferred: PeerDeferredAction | undefined;

        // 模型回合由 runSessionTurn 自己释放互斥；命令分支与异常路径需要这里兜底
        let handedOff = false;
        try {
            // 未知 /xxx 与前导空格按纯文本交给模型；已识别命令一律执行（参数非法则明确报错）
            const parsed = parseSlashCommand(message.text);
            // 归档会话只接受只读/生命周期命令（不要求可写会话视图），其余回明确失败
            if (await this.host.isSessionArchived(sessionId)
                && !(parsed.kind === "command" && isPeerCommandAllowedOnArchived(parsed))) {
                const target = parsed.kind === "command" || parsed.kind === "invalid" ? parsed.name : "普通消息";
                this.completePeerTurn(sessionId, message, {
                    content: "",
                    stopReason: "archived",
                    failure: `会话已归档（${sessionId}），先 /unarchive 再执行 ${target}`,
                });
                return;
            }
            if (parsed.kind === "command" || parsed.kind === "invalid") {
                if (parsed.kind === "invalid") {
                    this.completePeerTurn(sessionId, message, {
                        content: "",
                        stopReason: "invalid_command",
                        failure: parsed.message,
                    });
                    return;
                }
                const command = await this.resolvePeerSlashCommand(sessionId, parsed);
                if (command.kind === "output") {
                    this.completePeerTurn(sessionId, message, { content: command.output, stopReason: "command" });
                    // 生命周期命令要等结果送达再拆链路（见 runDeferredPeerAction）
                    deferred = command.deferred;
                    // 命令自己跑过一轮（/continue）时，互斥已由那一轮释放，别再删一次
                    if (command.ranTurn) handedOff = true;
                    return;
                }
                if (command.kind === "prompt") prompt = command.prompt;
            }

            const spec: TurnSpec = {
                turnId: createUlid(),
                userMessages: [{ text: prompt, trigger: "peer" }],
                query: prompt,
                initialRequestKind: "peer_request",
                // 终态事件带上入站 msgId：`session wait --msg=` 不必靠 seq 猜回合归属
                peerMsgId: message.id,
                // 本回合内新排队的入站消息同样注入后续请求
                consumePendingMessages: this.injectConsumePending(sessionId),
                onEvent: (event) => {
                    if (event.type === "message_end") {
                        content = event.content;
                        stopReason = event.stopReason;
                    } else if (event.type === "aborted") {
                        stopReason = event.stopReason ?? "interrupted";
                    } else if (event.type === "error") {
                        failure = event.message;
                    }
                },
            };

            try {
                await this.host.runtimeReady;
                // runtimeReady 之后才交给 runSessionTurn；它内部 finally 负责释放
                handedOff = true;
                const outcome = await runSessionTurn(this.host.turnHost, sessionId, spec, { alreadyReserved: true });
                if (outcome.aborted && stopReason === "stop") stopReason = "aborted";
            } catch (error: any) {
                failure = error?.message ?? String(error);
                if (stopReason === "stop") stopReason = "error";
            } finally {
                this.completePeerTurn(sessionId, message, { content, stopReason, ...(failure ? { failure } : {}) });
            }
        } catch (error: any) {
            // 命令执行/解析抛错：回传错误，绝不让回合悬空（否则会话会永久 busy）
            this.completePeerTurn(sessionId, message, {
                content: "",
                stopReason: "error",
                failure: error?.message ?? String(error),
            });
        } finally {
            // 只有没交给 runSessionTurn 的路径才释放，避免删掉期间别的入口刚抢到的互斥
            if (!handedOff) this.host.endSessionOperation(sessionId);
            // 结果已经送达且互斥已归还：这时候归档/关闭/删除才不会掐断回传
            if (deferred) void this.runDeferredPeerAction(sessionId, deferred).catch(() => undefined);
        }
    }

    /** 会话间命令的落点：prompt 转模型指令，host 交宿主执行器。 */
    private async resolvePeerSlashCommand(
        sessionId: string,
        parsed: Extract<SlashCommandParse, { kind: "command" }>,
    ): Promise<
        { kind: "output"; output: string; deferred?: PeerDeferredAction; ranTurn?: boolean }
        | { kind: "prompt"; prompt: string }
    > {
        if (parsed.spec.peer === "prompt") {
            return { kind: "prompt", prompt: buildReviewPrompt(parsed.args[0]) };
        }
        const result = await executePeerCommand(this.host.peerCommandHost, sessionId, parsed);
        return {
            kind: "output",
            output: result.output,
            ...(result.deferred ? { deferred: result.deferred } : {}),
            ...(result.ranTurn ? { ranTurn: true } : {}),
        };
    }

    /** 落定一条会话间回合结果（命令与模型回合共用）。 */
    private completePeerTurn(
        sessionId: string,
        message: PeerMessage,
        outcome: { content: string; stopReason: string; failure?: string },
    ): void {
        const result: PeerResult = {
            msgId: message.id,
            ok: outcome.failure === undefined,
            // 失败时把原因一并放进 text：结果落盘与 CLI 等待都靠它展示，不能只留在内存
            text: outcome.content || outcome.failure || "",
            stopReason: outcome.stopReason,
            ...(outcome.failure ? { error: outcome.failure } : {}),
        };
        // 先记终态再回传：重试同一 msgId 时能重推结果，且不会重复执行
        this.peerInbox.rememberResult(message, result);
        try {
            this.host.getControl().completeInbound(sessionId, message, result);
        } catch (error) {
            console.error("⚠️ [host] 会话间结果回传失败:", error);
        }
    }
}
