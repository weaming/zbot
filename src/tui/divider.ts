/**
 * 自适应终端宽度的居中分隔条组件。
 *
 * 用于上下文压缩、清空会话、Steer 切段等重要时间线边界：
 * 根据终端列宽动态计算两侧细线长度，窄屏自动截断标签不换行。
 */

import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { theme } from "./theme.js";

export interface DividerOptions {
    /** 居中展示的文案。 */
    label: string;
    /** 填充线字符：实线 `─` 用于上下文边界，虚线 `┄` 用于回合内切换边界。 */
    ruleChar?: string;
    /** 线条着色函数，默认使用柔和浅灰。 */
    ruleStyle?: (text: string) => string;
    /** 标签着色函数，默认使用柔青色。 */
    labelStyle?: (text: string) => string;
    /** 左右内边距列数，默认 1（与消息正文对齐）。 */
    paddingX?: number;
}

export class DividerLine implements Component {
    private label: string;
    private readonly ruleChar: string;
    private readonly ruleStyle: (text: string) => string;
    private readonly labelStyle: (text: string) => string;
    private readonly paddingX: number;

    constructor(options: DividerOptions) {
        this.label = options.label;
        this.ruleChar = options.ruleChar ?? "─";
        this.ruleStyle = options.ruleStyle ?? theme.divider;
        this.labelStyle = options.labelStyle ?? theme.dividerLabel;
        this.paddingX = options.paddingX ?? 1;
    }

    setLabel(label: string): void {
        this.label = label;
    }

    render(width: number): string[] {
        const innerWidth = Math.max(1, width - this.paddingX * 2);
        const pad = " ".repeat(this.paddingX);

        // 极窄终端下只显示截断后的标签，不强塞横线导致折行
        const maxLabelWidth = Math.max(1, innerWidth - 6);
        const labelText = visibleWidth(this.label) > maxLabelWidth
            ? truncateToWidth(this.label, maxLabelWidth, "…")
            : this.label;
        const labelWidth = visibleWidth(labelText);

        const gap = labelWidth + 4 <= innerWidth ? "  " : " ";
        const gapWidth = gap.length * 2;
        const remaining = innerWidth - labelWidth - gapWidth;
        if (remaining < 2) {
            return [`${pad}${this.labelStyle(truncateToWidth(this.label, innerWidth, "…"))}${pad}`];
        }

        const leftCount = Math.floor(remaining / 2);
        const rightCount = remaining - leftCount;
        const leftRule = this.ruleStyle(this.ruleChar.repeat(leftCount));
        const rightRule = this.ruleStyle(this.ruleChar.repeat(rightCount));
        return [`${pad}${leftRule}${gap}${this.labelStyle(labelText)}${gap}${rightRule}${pad}`];
    }

    invalidate(): void {}
}
