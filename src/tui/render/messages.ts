/**
 * 消息列表渲染：把 store 的消息视图投影成组件树。
 *
 * 从 ChatApp 抽出的纯投影层：只读 store 快照与少量显示开关，
 * 输出 Container 树，唯一的回写是流式 reasoning 的增量游标（`renderedOffset`），
 * 它属于渲染状态而非业务状态。
 *
 * 抽出的理由：这是 app.ts 里唯一还在做「从数据到组件」的区域，
 * 输入输出都明确，可以脱离 ChatApp 的完整装配单独验证。
 */

import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import type { Component } from "@earendil-works/pi-tui";
import { collectCollapsedFileBlocks } from "../app-helpers.js";
import { DividerLine } from "../divider.js";
import { PeerMessageView, renderPeerPlain } from "../peer-message.js";
import { ReasoningBlock } from "../reasoning-block.js";
import { findLastTextItem } from "../store-message.js";
import { SPINNER_FRAMES } from "../session-marker.js";
import { StreamingReasoningBlock } from "../streaming-reasoning.js";
import { markdownTheme, theme } from "../theme.js";
import { ToolBlockText } from "../tool-block-text.js";
import type { Citation } from "../../types/session.js";
import type { PeerResultStatus, PeerResultText } from "../../utils/peer-result.js";
import {
    isAskUserTool,
    isFileMutationTool,
    isTodoTool,
    parsePeerSendBlock,
    renderCollapsedFileBlocks,
    renderCollapsedToolBlock,
    renderExpandedToolBlock,
    type PeerSendDigest,
} from "../tool-block-display.js";
import type { AssistantTimelineItem, UiMessage } from "../store.js";

/** 单条 timeline item 的组件缓存项：流式期间跳过未变化的历史子节点重建。 */
interface CachedTimelineItem {
    key: string;
    text?: string;
    component: Component | undefined;
}

/** 单条消息的组件状态：组件树 + 重建所需的缓存。 */
export interface MessageComponents {
    messageId: number;
    root: Container;
    body?: Text;
    /** 上下文边界分隔条（压缩、清空会话）：随终端宽度自适应居中渲染。 */
    divider?: DividerLine;
    /** 群消息专用视图：按折叠态在单行文本与 Markdown 块之间切换。 */
    peerView?: PeerMessageView;
    timeline?: Container;
    /** 流式 reasoning 视口块缓存（按 timeline item 持久，增量追加）。 */
    reasoningBlocks?: Map<AssistantTimelineItem, StreamingReasoningBlock>;
    /** 按 timeline item 缓存已构建的子组件，避免活跃回合每 16ms 重建全部历史块。 */
    itemCache?: WeakMap<AssistantTimelineItem, CachedTimelineItem>;
    /** 上次渲染时的内容指纹：用于跳过未变化消息的重建。 */
    renderKey?: string;
}

/** 渲染所需的外部视图参数：都由宿主在调用时提供，渲染器不持有状态。 */
export interface RenderContext {
    /** 详细模式（Ctrl+O）：展开全部思考与工具块。 */
    detailed: boolean;
    /** 当前 spinner 帧下标。 */
    spinnerIndex: number;
    /** 终端列数（流式 reasoning 的视口宽度）。 */
    columns: number;
    /** ⌃T：在正常模式下也展开历史 turn 的改动详情。 */
    diffDetail: boolean;
    /** 允许展开改动详情的消息 id（按需向上滚动加载的窗口）。 */
    diffMessageIds: ReadonlySet<number>;
    /**
     * 当前真正在跑的那条 assistant 消息 id（由回合状态推导）。
     * `null` 表示没有活跃回合；`undefined` 表示调用方未提供，退回消息自身的 streaming 标记。
     */
    activeTurnMessageId?: number | null;
}

/** 该消息是否落在 ⌃T 的详情窗口内；流式消息不受窗口限制。 */
function isDiffExpanded(message: UiMessage, ctx: RenderContext): boolean {
    return ctx.diffDetail && ctx.diffMessageIds.has(message.id);
}

/** 该消息是否属于正在运行的回合。 */
function isRunningMessage(message: UiMessage, ctx: RenderContext): boolean {
    if (ctx.activeTurnMessageId !== undefined) return ctx.activeTurnMessageId === message.id;
    return message.streaming;
}

/**
 * 消息内容指纹：覆盖影响渲染的所有字段。流式消息随 text/timeline 变化，
 * 折叠态变化时通过前缀位一并纳入，保证切换后重绘。
 */
export function messageRenderKey(message: UiMessage, ctx: RenderContext): string {
    const flags = [
        ctx.detailed ? 1 : 0,
        isDiffExpanded(message, ctx) ? 1 : 0,
        isRunningMessage(message, ctx) ? 1 : 0,
    ].join("");
    if (message.role === "assistant") {
        const timeline = message.timeline ?? [];
        const last = timeline[timeline.length - 1];
        const lastText = last && "text" in last ? last.text.length : 0;
        // 只有流式且尚无 timeline 的等待态才受 spinner 影响，单独纳入，避免 120ms
        // tick 让所有历史消息指纹失效。用「timeline 长度 + 末段长度 + 流式标记 +
        // text 长度」近似内容，避免对长文本做完整字符串拼接。
        const waiting = message.streaming && timeline.length === 0
            ? `|s${ctx.spinnerIndex % SPINNER_FRAMES.length}`
            : "";
        // 工具块状态：result/expanded/耗时/取消就绪后 timeline 长度不变，须单列指纹
        const tools = (message.toolBlocks ?? [])
            .map(block => [
                block.id,
                block.expanded ? 1 : 0,
                block.result === undefined ? 0 : block.result.length,
                block.durationMs ?? -1,
                block.cancelled ? 1 : 0,
                block.liveOutput ? `${block.liveOutput.length}:${block.liveOutput.slice(-16)}` : "",
            ].join(":"))
            .join(",");
        // 来源清单只随事件一次性到达，但长度变化要能触发重绘
        const sources = timeline.reduce((count, item) => item.type === "sources" ? count + item.items.length : count, 0);
        return `${flags}|a|${message.streaming ? 1 : 0}|${timeline.length}|${lastText}|${sources}|${message.text?.length ?? 0}|${message.reasoning?.length ?? 0}|${tools}${waiting}`;
    }
    return `${flags}|${message.role}|${message.text?.length ?? 0}|${message.peer ? 1 : 0}`;
}

/** 判定系统消息是否属于上下文边界分界线（压缩、清空会话）。 */
function isBoundaryDividerMessage(text: string): boolean {
    const trimmed = text.trim();
    return trimmed.startsWith("🗜️ 已压缩上下文") || trimmed === "🗑️ 已清空当前会话";
}

/** 新建一条消息的组件骨架（按 role 分派）。 */
export function createMessageComponent(message: UiMessage): MessageComponents {
    const root = new Container();
    const base = { messageId: message.id, root };
    let result: MessageComponents;

    if (message.role === "assistant") {
        const timeline = new Container();
        root.addChild(timeline);
        result = { ...base, timeline, reasoningBlocks: new Map() };
    } else if (message.role === "user") {
        const body = new Text(theme.user(`❯ ${message.text}`), 1, 1, theme.userBackground);
        root.addChild(body);
        result = { ...base, body };
    } else if (message.peer) {
        // 会话间消息/结果：同一套视图，按方向与状态配色
        const peerView = new PeerMessageView({ text: message.text, peer: message.peer });
        root.addChild(peerView);
        result = { ...base, peerView };
    } else if (isBoundaryDividerMessage(message.text)) {
        // 上下文边界（压缩/清空）：上下留白 + 全宽居中细线，一眼区分新旧上下文
        const divider = new DividerLine({
            label: message.text.trim(),
            ruleChar: "─",
            ruleStyle: theme.divider,
            labelStyle: theme.dividerLabel,
        });
        root.addChild(new Spacer(1));
        root.addChild(divider);
        result = { ...base, divider };
    } else {
        const body = new Text(renderSystemText(message), 1, 0);
        root.addChild(body);
        result = { ...base, body };
    }

    // 消息底部空行：回复后分隔下一条消息，用户消息后与回复衔接
    root.addChild(new Spacer(1));
    return result;
}

/** 内容变化时就地更新已存在的组件，避免整棵树重建。 */
export function updateMessageComponent(
    entry: MessageComponents,
    message: UiMessage,
    ctx: RenderContext,
): void {
    if (message.role === "assistant" && entry.timeline) {
        updateAssistantTimeline(entry, message, ctx);
        entry.root.children = [entry.timeline, new Spacer(1)];
        entry.root.invalidate();
        return;
    }

    if (entry.peerView) {
        entry.peerView.setMessage({ text: message.text, peer: message.peer! });
        entry.peerView.invalidate();
        return;
    }

    if (entry.divider) {
        entry.divider.setLabel(message.text.trim());
        entry.divider.invalidate();
        return;
    }

    if (!entry.body) return;
    if (message.role === "user") {
        entry.body.setText(theme.user(`❯ ${message.text}`));
    } else {
        entry.body.setText(renderSystemText(message));
    }
    entry.body.invalidate();
}

/**
 * 系统消息的终端渲染形态：
 * - 会话间消息/结果走专用渲染
 * - 错误/告警（⚠️ / ❌）带柔和左侧竖条与告警色，一眼定位问题
 * - 普通系统提示走柔和灰（保留内嵌链接等 ANSI 样式），与助手正文清晰分层
 */
export function renderSystemText(message: UiMessage): string {
    if (message.peer) return renderPeerPlain({ text: message.text, peer: message.peer });
    const trimmed = message.text.trimStart();
    if (trimmed.startsWith("⚠️") || trimmed.startsWith("❌")) {
        const bar = theme.statusBad("▎");
        return message.text
            .split("\n")
            .map((line, index) => `${bar} ${index === 0 ? theme.statusBad(line) : theme.toolError(line)}`)
            .join("\n");
    }
    return theme.system(message.text);
}

/** 按 assistant turn 的时间线渲染思考、正文和工具调用。 */
function updateAssistantTimeline(entry: MessageComponents, message: UiMessage, ctx: RenderContext): void {
    const container = entry.timeline!;
    const timeline = message.timeline ?? (message.text ? [{ type: "text", text: message.text }] : []);
    const showDetail = isRunningMessage(message, ctx) || ctx.detailed;
    // 改动详情：运行中的 turn 始终展开，历史 turn 只在 ⌃T 窗口内展开
    const showDiff = showDetail || isDiffExpanded(message, ctx);
    const children: Component[] = [];
    // 末条正文只渲染一次：循环外算好，避免每个 text item 都从尾扫一遍 timeline
    const lastTextItem = findLastTextItem(timeline);
    const hasSteerSegment = timeline.some(item => item.type === "steer_status"
        && (item.phase === "completed" || item.phase === "steered"));

    if (message.streaming && timeline.length === 0) {
        const spinnerChar = SPINNER_FRAMES[ctx.spinnerIndex % SPINNER_FRAMES.length];
        children.push(new Text(theme.dim(`${spinnerChar} 等待响应...`), 1, 0));
    }

    const itemCache = entry.itemCache ??= new WeakMap<AssistantTimelineItem, CachedTimelineItem>();
    for (let index = 0; index < timeline.length; index++) {
        const item = timeline[index]!;
        const fileBlocks = !showDetail ? collectCollapsedFileBlocks(timeline, index) : [];
        let component: Component | undefined;
        if (fileBlocks.length > 0) {
            const fileKey = `files|${showDiff ? 1 : 0}|${fileBlocks.map(b => `${b.name ?? ""}:${b.args?.length ?? -1}:${b.result?.length ?? -1}:${b.durationMs ?? -1}:${b.isError ? 1 : 0}`).join(",")}`;
            const cached = itemCache.get(item);
            if (cached && cached.key === fileKey) {
                component = cached.component;
            } else {
                component = new ToolBlockText(renderCollapsedFileBlocks(fileBlocks, showDiff), 1, true);
                itemCache.set(item, { key: fileKey, component });
            }
        } else {
            component = renderTimelineItemCached(item, lastTextItem, hasSteerSegment, showDetail, showDiff, entry, ctx, itemCache);
        }
        if (!component) continue;
        if (children.length > 0) children.push(new Spacer(1));
        children.push(component);
        if (fileBlocks.length > 0) index += fileBlocks.length - 1;
    }

    container.children = children;
    container.invalidate();
}

function renderTimelineItemCached(
    item: AssistantTimelineItem,
    lastTextItem: AssistantTimelineItem | undefined,
    hasSteerSegment: boolean,
    showDetail: boolean,
    showDiff: boolean,
    entry: MessageComponents,
    ctx: RenderContext,
    itemCache: WeakMap<AssistantTimelineItem, CachedTimelineItem>,
): Component | undefined {
    // 流式 reasoning 视口块自带增量追加与宽高同步，直接走 syncStreamingReasoning
    if (item.type === "reasoning" && !ctx.detailed) {
        return showDetail ? syncStreamingReasoning(entry, item, ctx) : undefined;
    }
    const { key, text } = timelineItemCacheKey(item, lastTextItem === item, hasSteerSegment, showDetail, showDiff, ctx.detailed);
    const cached = itemCache.get(item);
    if (cached && cached.key === key && cached.text === text) {
        return cached.component;
    }
    const component = renderTimelineItem(item, lastTextItem, hasSteerSegment, showDetail, showDiff, entry, ctx);
    itemCache.set(item, { key, text, component });
    return component;
}

function timelineItemCacheKey(
    item: AssistantTimelineItem,
    isLastText: boolean,
    hasSteerSegment: boolean,
    showDetail: boolean,
    showDiff: boolean,
    detailed: boolean,
): { key: string; text?: string } {
    switch (item.type) {
        case "reasoning":
            return { key: `r|${showDetail ? 1 : 0}|${detailed ? 1 : 0}`, text: item.text };
        case "user":
            return { key: "u", text: item.text };
        case "peer":
            return { key: `p|${item.peer.direction}|${item.peer.peerId}|${item.peer.peerTitle ?? ""}|${item.peer.ok ?? ""}|${item.peer.lost ? 1 : 0}|${item.peer.late ? 1 : 0}`, text: item.text };
        case "sources":
            return { key: `s|${item.items.length}` };
        case "text":
            return { key: `t|${showDetail ? 1 : 0}|${isLastText ? 1 : 0}|${hasSteerSegment ? 1 : 0}`, text: item.text };
        case "steer_status":
            return { key: `st|${item.phase}` };
        case "tool": {
            const b = item.block;
            return {
                key: `tl|${showDetail ? 1 : 0}|${showDiff ? 1 : 0}|${b.id}|${b.name ?? ""}|${b.args?.length ?? -1}|${b.expanded ? 1 : 0}|${b.result?.length ?? -1}|${b.durationMs ?? -1}|${b.cancelled ? 1 : 0}|${b.isError ? 1 : 0}|${b.liveOutput?.length ?? 0}`,
                text: b.result ?? b.liveOutput,
            };
        }
    }
}

function renderTimelineItem(
    item: AssistantTimelineItem,
    lastTextItem: AssistantTimelineItem | undefined,
    hasSteerSegment: boolean,
    showDetail: boolean,
    showDiff: boolean,
    entry: MessageComponents,
    ctx: RenderContext,
): Component | undefined {
    if (item.type === "reasoning") {
        if (!showDetail) return undefined;
        if (ctx.detailed) {
            // 详细模式：完整 Markdown（人工展开全量内容）
            return new ReasoningBlock(item.text);
        }
        return syncStreamingReasoning(entry, item, ctx);
    }

    if (item.type === "user") {
        if (!item.text) return undefined;
        // 与独立用户消息一致：上下各留 1 行同色背景
        return new Text(theme.user(`❯ ${item.text}`), 1, 1, theme.userBackground);
    }

    if (item.type === "peer") {
        // 回合执行中到达的会话间消息/结果：同样始终渲染全文
        return new PeerMessageView({ text: item.text, peer: item.peer });
    }

    if (item.type === "sources") {
        const text = renderSources(item.items);
        return text ? new Markdown(text, 1, 0, markdownTheme) : undefined;
    }

    if (item.type === "text") {
        if (!item.text) return undefined;
        const isLastText = lastTextItem === item;
        if (!showDetail && !isLastText && !hasSteerSegment) return undefined;
        return renderAssistantTextItem(item.text);
    }

    if (item.type === "steer_status") {
        const label = {
            completed: "↪ 前段回复已完成 · 等待 Steer 续接",
            steered: "↪ 前段回复已切换 · 以上为切换前快照",
        }[item.phase];
        return new DividerLine({
            label,
            ruleChar: "┄",
            ruleStyle: theme.divider,
            labelStyle: theme.dim,
        });
    }

    if (item.type !== "tool") return undefined;

    // 期望结果的 session_send：发了什么、对方回了什么都要看得见，正文与结果都走 Markdown，
    // 且不受 ⌃O 与单块折叠影响（头部摘要 + 正文 + 结果，形态固定）
    const peerSend = item.block ? parsePeerSendBlock(item.block) : undefined;
    if (peerSend) return renderPeerSendBlock(peerSend);

    // todo 已由底部常驻条展示最新状态，不再出现在事件流里
    if (item.block && isTodoTool(item.block.name)) return undefined;
    const isFileMutation = item.block && isFileMutationTool(item.block.name);
    // 提问与文件变更同理：折叠态也要看得见「问了什么、答了什么」
    const isAskUser = item.block && isAskUserTool(item.block.name);
    // 文件变更工具在折叠模式下也保留（结果就绪后）
    const shouldShowTool = showDetail || isAskUser || (isFileMutation && item.block.result !== undefined);
    if (!shouldShowTool) return undefined;
    const text = item.block.expanded
        ? renderExpandedToolBlock(item.block, showDiff)
        : renderCollapsedToolBlock(item.block, showDiff);
    return new ToolBlockText(text, 1, isFileMutation);
}

const TRAILING_ABORT_RE = /\n\n(（已中止）|（中断）)$/;

/**
 * 助手正文渲染：把末尾的「（已中止）」/「（中断）」拆出为醒目的告警状态行，
 * 不改动 store 里的原始文本，同时避免与普通中文括号混在一起。
 */
function renderAssistantTextItem(text: string): Component {
    const trimmed = text.trim();
    if (trimmed === "（已中止）" || trimmed === "（中断）") {
        return new Text(theme.statusWarn(`⊘ ${trimmed}`), 1, 0);
    }
    const match = TRAILING_ABORT_RE.exec(text);
    if (match) {
        const body = text.slice(0, match.index);
        const label = match[1]!;
        const root = new Container();
        if (body.trim()) {
            root.addChild(new Markdown(body, 1, 0, markdownTheme));
            root.addChild(new Spacer(1));
        }
        root.addChild(new Text(theme.statusWarn(`⊘ ${label}`), 1, 0));
        return root;
    }
    return new Markdown(text, 1, 0, markdownTheme);
}

/** 会话间发送块：头部摘要 + 正文 + 结果，全部常驻，没有折叠态。 */
function renderPeerSendBlock(digest: PeerSendDigest): Component {
    const root = new Container();
    root.addChild(new Text(digest.head, 1, 0));

    // 正文原样交 Markdown：trim 会吃掉开头就是缩进代码块的缩进
    if (digest.text.trim()) root.addChild(new Markdown(digest.text, 1, 0, markdownTheme));

    const result = digest.result;
    if (result && result.body.trim()) {
        root.addChild(new Text(theme.dim(peerSendResultLabel(digest, result)), 1, 0));
        root.addChild(new Markdown(result.body, 1, 0, markdownTheme));
    } else if (digest.waitSeconds > 0 && !digest.isError && !digest.cancelled) {
        root.addChild(new Text(theme.dim("↩ 等待结果回传…"), 1, 0));
    }
    return root;
}

/**
 * 结果区标签：按「实际拿到了什么」着色，而不是按调用形态。
 * 只有拆出会话间结果格式的才是对方产出，其余是回执（wait_seconds 的超时/转后台提示也在此列）。
 */
function peerSendResultLabel(digest: PeerSendDigest, result: PeerResultText): string {
    if (digest.isError) return "↩ 失败";
    if (!result.isResult) return digest.waitSeconds > 0 ? "↩ 返回" : "↩ 已发送";
    return `↩ 结果${peerSendStatusSuffix(result.status)}`;
}

/** 结果状态后缀：被取消/未正常完成/迟到都要说出来，别把异常产出当正常结果。 */
function peerSendStatusSuffix(status: PeerResultStatus | undefined): string {
    if (status === "cancelled") return "（已取消）";
    if (status === "failed") return "（未完成）";
    if (status === "late") return "（迟到）";
    return "";
}

/** 托管搜索的来源清单使用 Markdown 链接，折叠态也展示。 */
function renderSources(items: Citation[]): string {
    if (items.length === 0) return "";
    const lines = [`🌐 来源 ${items.length}`];
    items.forEach((item, index) => {
        const label = (item.title || item.url).replaceAll("[", "\\[").replaceAll("]", "\\]");
        const url = item.url.replaceAll("(", "%28").replaceAll(")", "%29");
        lines.push(`${index + 1}. [${label}](<${url}>)`);
    });
    return lines.join("\n");
}

/** 流式 reasoning：增量消费 item.text，渲染固定 UI 行视口（块高恒定，历史不跳动）。 */
function syncStreamingReasoning(
    entry: MessageComponents,
    item: Extract<AssistantTimelineItem, { type: "reasoning" }>,
    ctx: RenderContext,
): StreamingReasoningBlock {
    const blocks = entry.reasoningBlocks ??= new Map();
    let block = blocks.get(item);
    if (!block) {
        block = new StreamingReasoningBlock();
        blocks.set(item, block);
    }
    const width = Math.max(10, ctx.columns - 2);
    const offset = item.renderedOffset ?? 0;
    if (item.text.length < offset || block.width !== width) {
        // 文本回退或终端 resize：全量重建窗口
        block.reset(item.text, width);
    } else {
        block.append(item.text.slice(offset), width);
    }
    item.renderedOffset = item.text.length;
    return block;
}
