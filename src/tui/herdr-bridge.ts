/**
 * Herdr / hc / programStatus 状态与元数据同步桥接器。
 *
 * 把终端窗格级的状态上报（blocked > working > idle）、元数据（title / model / session / tabs）
 * 与终端标题设置从 ChatApp 主类中抽离，避免状态同步逻辑与界面布局交织。
 */

import { getChatApiSettings, validateChatApiSettings } from "../services/chat-runtime.js";
import type { ChatModelSelection } from "../types/chat-model.js";
import { hcReporter } from "./hc-reporter.js";
import { herdrReporter, normalizeDisplayText, tabSessionToken } from "./herdr-reporter.js";
import { programStatus } from "./program-status.js";

export interface HerdrBridgeHost {
    currentSessionId(): string | null;
    currentSessionTitle(): string | undefined;
    currentModelSelection(): ChatModelSelection | undefined;
    claimedSessionIds(): string[];
    hasActiveTurn(): boolean;
    questionBlockedMessage(): string | undefined;
    isTerminalStarted(): boolean;
    setTerminalTitle(title: string): void;
}

export class HerdrBridge {
    /** 启动期阻断原因（provider 配置无效等）：herdr 语义状态保持 blocked。 */
    private blockReason: string | undefined;
    /** 上次同步给 herdr 的 tab 条（当前会话 + 全部会话）：没变就不重复上报。 */
    private tabKey: string | undefined;
    private terminalTitle = "";

    constructor(private readonly host: HerdrBridgeHost) {}

    /**
     * 启动期阻断（provider 配置无效等）：herdr 侧一直显示 blocked 并带原因。
     * 该阻断不会在运行期解除，除非切换到可用模型。
     */
    setBlocked(reason: string): void {
        this.blockReason = reason;
        this.syncState();
    }

    /** 换到可用模型后解除启动期阻断，否则 herdr 会一直显示 blocked。 */
    clearBlockIfModelValid(selected: ChatModelSelection): void {
        if (this.blockReason && !validateChatApiSettings(getChatApiSettings(selected))) {
            this.blockReason = undefined;
            this.syncState();
        }
    }

    /**
     * 把本实例的聚合状态上报给 herdr：阻塞 > 运行中 > 空闲。
     * herdr 的 agent 状态是 pane 级，多会话并行时必须看全体而不是刚结束的那个会话。
     */
    syncState(): void {
        const questionBlock = this.host.questionBlockedMessage();
        const active = this.host.hasActiveTurn();
        programStatus.sync(active, this.blockReason
            ? { msg: this.blockReason, kind: "auth" }
            : questionBlock
                ? { msg: questionBlock, kind: "question" }
                : undefined);
        // 同一 source 的 metadata 可能被别的进程 release 清掉：状态每次变化都
        // 兜底补一次（内部按 5s 节流），否则 pane 会一直缺 session token。
        herdrReporter.refreshMetadata();
        if (hcReporter.refreshMetadata()) programStatus.reassert();
        const block = this.blockReason ?? questionBlock;
        if (block) {
            herdrReporter.report("blocked", block);
            return;
        }
        herdrReporter.report(active ? "working" : "idle");
    }

    /** 展示元数据：标题 + 显示名 + model/session/tabs token。 */
    syncMetadata(): void {
        const sessionId = this.host.currentSessionId();
        const title = this.host.currentSessionTitle();
        const selection = this.host.currentModelSelection();
        const model = selection?.model ?? getChatApiSettings(selection).model;
        this.syncTerminalTitle(title);
        programStatus.setTitle(title);
        this.syncState();
        const metadata = {
            title: title ?? null,
            displayAgent: "zbot",
            tokens: {
                model: model || null,
                session: sessionId ? sessionId.slice(-8) : null,
                // 整条 tab 条：单实例多会话时，外部靠它把每个会话分别列出来。
                tabs: tabSessionToken(this.host.claimedSessionIds()) ?? null,
            },
        };
        herdrReporter.reportMetadata(metadata);
        hcReporter.reportMetadata(metadata);
    }

    /** tab 条变化（新开、关闭、切换）时才触发元数据同步，避免 120ms spinner 高频重算。 */
    syncIfTabsChanged(tabKey: string): void {
        if (tabKey === this.tabKey) return;
        this.tabKey = tabKey;
        this.syncMetadata();
    }

    syncTerminalTitle(rawTitle = ""): void {
        if (!this.host.isTerminalStarted() || process.env.HERDR_ENV !== "1") return;
        const title = normalizeDisplayText(rawTitle.replace(/[\u0080-\u009f]/g, " ")) ?? "";
        if (title === this.terminalTitle) return;
        this.host.setTerminalTitle(title);
        this.terminalTitle = title;
    }

    /** 正常退出时清理标题与上报状态。 */
    release(): void {
        this.syncTerminalTitle();
        programStatus.release();
        hcReporter.release();
        herdrReporter.release();
    }

    /** 强退前同步清状态：微任务队列没有机会在 process.exit 之后继续跑。 */
    releaseSync(): void {
        this.syncTerminalTitle();
        programStatus.release();
        hcReporter.release();
        herdrReporter.releaseSync();
    }
}
