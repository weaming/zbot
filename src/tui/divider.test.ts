import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { DividerLine } from "./divider.js";
import { createMessageComponent, renderSystemText, updateMessageComponent, type RenderContext } from "./render/messages.js";
import { ChatStore } from "./store.js";
import type { UiMessage } from "./store.js";

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const stripAnsi = (s: string) => s.replace(ANSI_RE, "");

const baseCtx: RenderContext = {
    detailed: false,
    spinnerIndex: 0,
    columns: 60,
    diffDetail: false,
    diffMessageIds: new Set(),
};

describe("DividerLine", () => {
    test("renders centered full-width rule matching terminal width with CJK & emoji", () => {
        const divider = new DividerLine({ label: "🗜️ 已压缩上下文" });
        const lines = divider.render(60);
        expect(lines).toHaveLength(1);
        expect(visibleWidth(lines[0]!)).toBe(60);
        const plain = stripAnsi(lines[0]!);
        expect(plain).toContain("─");
        expect(plain).toContain("🗜️ 已压缩上下文");
        expect(plain.startsWith(" ─")).toBe(true);
        expect(plain.endsWith("─ ")).toBe(true);
    });

    test("supports dashed rule char for steer transitions", () => {
        const divider = new DividerLine({ label: "↪ 前段回复已切换", ruleChar: "┄" });
        const lines = divider.render(50);
        expect(visibleWidth(lines[0]!)).toBe(50);
        expect(stripAnsi(lines[0]!)).toContain("┄");
    });

    test("truncates cleanly on narrow terminals without overflowing width", () => {
        const divider = new DividerLine({ label: "🗜️ 已压缩上下文（这是一个非常长的说明标签）" });
        for (const width of [12, 20, 32]) {
            const lines = divider.render(width);
            expect(lines).toHaveLength(1);
            expect(visibleWidth(lines[0]!)).toBeLessThanOrEqual(width);
        }
    });
});

describe("TUI message readability & dividers", () => {
    test("compaction and session-clear messages render as full-width centered dividers", () => {
        for (const text of ["🗜️ 已压缩上下文", "🗑️ 已清空当前会话"]) {
            const msg: UiMessage = { id: 1, role: "system", text, streaming: false };
            const entry = createMessageComponent(msg);
            expect(entry.divider).toBeDefined();
            expect(entry.body).toBeUndefined();
            const rendered = entry.root.render(60);
            // top spacer + divider line + bottom spacer
            expect(rendered.length).toBe(3);
            expect(stripAnsi(rendered[1]!)).toContain("──");
            expect(stripAnsi(rendered[1]!)).toContain(text);
            expect(visibleWidth(rendered[1]!)).toBe(60);
        }
    });

    test("error system messages render with left accent bar and regular notices use soft gray", () => {
        const errText = renderSystemText({
            id: 2,
            role: "system",
            text: "⚠️ 连接超时\n请检查网络",
            streaming: false,
        });
        const errLines = errText.split("\n");
        expect(errLines).toHaveLength(2);
        expect(stripAnsi(errLines[0]!)).toBe("▎ ⚠️ 连接超时");
        expect(stripAnsi(errLines[1]!)).toBe("▎ 请检查网络");

        const infoText = renderSystemText({
            id: 3,
            role: "system",
            text: "已切换到新会话",
            streaming: false,
        });
        expect(infoText).not.toBe("已切换到新会话");
        expect(stripAnsi(infoText)).toBe("已切换到新会话");
    });

    test("steer_status timeline item renders as a full-width dashed divider", () => {
        const msg: UiMessage = {
            id: 4,
            role: "assistant",
            text: "前段内容",
            streaming: false,
            timeline: [
                { type: "text", text: "前段内容" },
                { type: "steer_status", phase: "steered" },
                { type: "text", text: "续接内容" },
            ],
        };
        const entry = createMessageComponent(msg);
        updateMessageComponent(entry, msg, baseCtx);
        const plain = entry.root.render(60).map(stripAnsi);
        const steerLine = plain.find(line => line.includes("前段回复已切换"));
        expect(steerLine).toBeDefined();
        expect(steerLine!).toContain("┄┄");
    });

    test("assistant abort/interrupt markers render with distinct ⊘ status indicator", () => {
        const msg: UiMessage = {
            id: 5,
            role: "assistant",
            text: "已经写到一半\n\n（已中止）",
            streaming: false,
            timeline: [{ type: "text", text: "已经写到一半\n\n（已中止）" }],
        };
        const entry = createMessageComponent(msg);
        updateMessageComponent(entry, msg, baseCtx);
        const lines = entry.root.render(60);
        const abortLine = lines.find(line => stripAnsi(line).includes("（已中止）"));
        expect(abortLine).toBeDefined();
        expect(stripAnsi(abortLine!).trim()).toBe("⊘ （已中止）");
        // 确认带 ANSI 告警着色而非纯文本
        expect(abortLine!).toContain("\x1b[");
    });

    test("live context_compacted UIEvent projects into store as compaction divider message", () => {
        const store = new ChatStore();
        store.setCurrentSession("session-1");
        store.applyEvent(1, "session-1", { type: "context_compacted", scope: "session" });
        const messages = store.getMessages();
        expect(messages).toHaveLength(1);
        expect(messages[0]!.role).toBe("system");
        expect(messages[0]!.text).toBe("🗜️ 已压缩上下文");
    });
});
