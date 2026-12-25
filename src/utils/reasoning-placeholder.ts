/**
 * 明文思维链缺失时补进上行请求的占位文本与过滤工具。
 *
 * DeepSeek 思维模式要求每个助手轮都带回明文 `reasoning_text`（且不能为空白），
 * 历史里总会有拿不到明文的轮次（模型自身跳过思考的 ET 轮、中断恢复、换过 provider 的老消息），
 * 补一条极简占位比整轮 400 划算。
 *
 * 历史版本曾用过 `"(thinking unavailable)"` 作为占位，但英文短语放进思维链上下文后极易诱发
 * 模型上下文模仿（输出纯占位，或在真实思考前拼上 `"(thinking unavailable) "` 前缀）。
 * 现改用单字符 `"."` 避免诱发模仿，同时在流式输出、落盘与历史重放中兼容剥离新旧占位。
 */
export const REASONING_PLACEHOLDER = ".";

/** 旧版占位文本：老会话日志或已被污染的上下文里仍可能出现，需要识别并剥离。 */
export const LEGACY_REASONING_PLACEHOLDER = "(thinking unavailable)";

const LEGACY_PREFIX_RE = /^\s*(?:\(thinking unavailable\)\s*)+/;

/** 这段文本是不是纯占位（新旧口径均识别）。 */
export function isReasoningPlaceholder(text: string): boolean {
    const trimmed = text.trim();
    return trimmed === REASONING_PLACEHOLDER || trimmed === LEGACY_REASONING_PLACEHOLDER;
}

/** 剥离纯占位或旧版占位前缀，保留紧随其后的真实思考内容。 */
export function stripReasoningPlaceholder(text: string): string {
    const trimmed = text.trim();
    if (!trimmed || trimmed === REASONING_PLACEHOLDER || trimmed === LEGACY_REASONING_PLACEHOLDER) {
        return "";
    }
    if (LEGACY_PREFIX_RE.test(text)) {
        return text.replace(LEGACY_PREFIX_RE, "");
    }
    return text;
}

/**
 * 清理 Responses `output` 里残留的旧版占位文本：
 * - 纯旧版占位替换为极简占位 `"."`，保持上游必需的非空 `reasoning_text` 形态，不再继续污染上下文；
 * - 带真实思考的旧版前缀（如 `"(thinking unavailable) snapshot."`）剥掉前缀保留真实思考。
 */
export function sanitizeReasoningOutputItems(items: any[]): any[] {
    let changed = false;
    const nextItems = items.map(item => {
        if (item?.type !== "reasoning" || !Array.isArray(item.content)) return item;
        let itemChanged = false;
        const nextContent = item.content.map((part: any) => {
            if (part?.type !== "reasoning_text" || typeof part.text !== "string") return part;
            const cleaned = stripReasoningPlaceholder(part.text);
            const nextText = cleaned || REASONING_PLACEHOLDER;
            if (nextText === part.text) return part;
            itemChanged = true;
            return { ...part, text: nextText };
        });
        if (!itemChanged) return item;
        changed = true;
        return { ...item, content: nextContent };
    });
    return changed ? nextItems : items;
}

/**
 * 流式思考增量过滤器：仅在首段可能匹配占位前缀时暂存，一旦排除立即透传（正常思考零延迟）。
 */
export class ReasoningPlaceholderFilter {
    private pending = "";
    private passthrough = false;
    private strippedLegacy = false;

    push(delta: string): string {
        if (!delta) return "";
        if (this.passthrough) return delta;

        this.pending += delta;
        while (this.pending) {
            if (this.strippedLegacy) {
                this.pending = this.pending.replace(/^\s+/, "");
                if (!this.pending) return "";
            }

            const leadWsLen = this.pending.match(/^\s*/)?.[0].length ?? 0;
            const body = this.pending.slice(leadWsLen);
            if (!body) return "";

            if (body.startsWith(LEGACY_REASONING_PLACEHOLDER)) {
                this.pending = this.pending.slice(leadWsLen + LEGACY_REASONING_PLACEHOLDER.length);
                this.strippedLegacy = true;
                continue;
            }
            if (LEGACY_REASONING_PLACEHOLDER.startsWith(body)) {
                return "";
            }
            if (!this.strippedLegacy && body.startsWith(REASONING_PLACEHOLDER)
                && body.slice(REASONING_PLACEHOLDER.length).trim() === "") {
                return "";
            }

            const out = this.pending;
            this.pending = "";
            this.passthrough = true;
            return out;
        }
        return "";
    }

    finish(): string {
        if (this.passthrough) return "";
        const tail = stripReasoningPlaceholder(this.pending);
        this.pending = "";
        this.passthrough = true;
        return tail;
    }

    reset(): void {
        this.pending = "";
        this.passthrough = false;
        this.strippedLegacy = false;
    }
}
