import { describe, expect, test } from "bun:test";
import { formatLiveTailPreview } from "../tools/background-tasks.js";
import { ChatStore } from "./store.js";
import { renderCollapsedToolBlock } from "./tool-block-display.js";
import { buildStatusBarModel, type StatusBarInput } from "./status-bar-model.js";
import { parseGitHeadContent } from "../utils/git-status.js";
import { extractFencedCodeBlocks } from "../utils/clipboard.js";
import { PendingQueue } from "./pending-queue.js";
import { bindGlobalKeys, type GlobalKeyHost } from "./keybindings.js";
import { parseSlashCommand, SLASH_COMMAND_SPECS } from "../commands/slash-command.js";
import { SlashCommandRunner, type SlashCommandHost } from "./slash-command-runner.js";
import { PromptEditor } from "./prompt-editor.js";
import type { ImageAssetRef } from "../storage/image-store.js";

function stripAnsi(text: string): string {
    return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function baseStatusInput(overrides: Partial<StatusBarInput> = {}): StatusBarInput {
    return {
        modelName: "claude-sonnet-4-6",
        protocolLabel: "Anthropic",
        effort: "medium",
        sessionId: "sess-1",
        spinnerIndex: 0,
        now: 10_000,
        contextTokens: 20_000,
        contextWindow: 100_000,
        contextSource: "provider",
        awaitingAnswer: 0,
        backgroundRunning: 0,
        totalTokens: 0,
        promptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        cacheHitTokens: 0,
        cacheMissTokens: 0,
        costYuan: 0,
        cwd: "/Users/test/project",
        home: "/Users/test",
        isDeepSeekPriced: false,
        ...overrides,
    };
}

describe("P1-1: 长耗时 bash 实时输出预览与 ⌃B 提示", () => {
    test("formatLiveTailPreview 清洗 ANSI 与 \\r 进度条，仅保留最后 4 行非空输出", () => {
        const raw = [
            "\x1b[32mline1\x1b[0m",
            "downloading 10%\rdownloading 100%",
            "   ",
            "line3",
            "line4",
            "line5",
            "line6",
        ].join("\n");
        expect(formatLiveTailPreview(raw)).toBe("line3\nline4\nline5\nline6");

        const crOnly = "step 1\rstep 2\rstep 3\n\x1b[33mok\x1b[0m";
        expect(formatLiveTailPreview(crOnly)).toBe("step 3\nok");
    });

    test("ChatStore 投影 tool_output_delta 并在 tool_result 时清除 liveOutput", () => {
        const store = new ChatStore();
        store.setCurrentSession("s1");
        store.applyEvent(1, "s1", { type: "turn_start", turnId: "t1" });
        store.applyEvent(1, "s1", {
            type: "tool_start",
            toolId: 1,
            callId: "c1",
            name: "bash",
            args: { command: "bun test" },
        });
        store.applyEvent(1, "s1", {
            type: "tool_output_delta",
            toolId: 1,
            callId: "c1",
            preview: "running test 1\nrunning test 2",
        });

        const msg = store.messages[0]!;
        const block = msg.toolBlocks[0]!;
        expect(block.liveOutput).toBe("running test 1\nrunning test 2");

        // 折叠态展示实时输出预览
        const runningText = stripAnsi(renderCollapsedToolBlock(block, 100));
        expect(runningText).toContain("│ running test 1");
        expect(runningText).toContain("│ running test 2");

        // tool_result 到达后清除 liveOutput
        store.applyEvent(1, "s1", {
            type: "tool_result",
            toolId: 1,
            callId: "c1",
            name: "bash",
            result: "{\"exitCode\":0}",
            durationMs: 1200,
        });
        expect(block.liveOutput).toBeUndefined();
        const doneText = stripAnsi(renderCollapsedToolBlock(block, 100));
        expect(doneText).not.toContain("│ running test 1");
    });

    test("状态栏仅在 bash 工具运行 >= 3s 时附加 ⌃B 放后台提示", () => {
        const shortBash = buildStatusBarModel(baseStatusInput({
            phase: { phase: "tool", toolName: "bash", startTime: 1_000, toolStartTime: 8_000 },
            now: 10_000,
        }));
        expect(stripAnsi(shortBash.line1.right)).not.toContain("⌃B 放后台");

        const longBash = buildStatusBarModel(baseStatusInput({
            phase: { phase: "tool", toolName: "bash", startTime: 1_000, toolStartTime: 5_000 },
            now: 10_000,
        }));
        expect(stripAnsi(longBash.line1.right)).toContain("⌃B 放后台");

        const longRead = buildStatusBarModel(baseStatusInput({
            phase: { phase: "tool", toolName: "read_file", startTime: 1_000, toolStartTime: 5_000 },
            now: 10_000,
        }));
        expect(stripAnsi(longRead.line1.right)).not.toContain("⌃B 放后台");
    });
});

describe("P1-2: 状态栏上下文阈值告警色与 Git 分支/脏标记", () => {
    test("上下文占用 >=70% 标黄，>=85% 标红", () => {
        const warn = buildStatusBarModel(baseStatusInput({
            contextTokens: 75_000,
            contextWindow: 100_000,
        }));
        expect(warn.line2.left).toContain("\x1b[33m75k/100k(75.0%)");

        const bad = buildStatusBarModel(baseStatusInput({
            contextTokens: 90_000,
            contextWindow: 100_000,
        }));
        expect(bad.line2.left).toContain("\x1b[31m90k/100k(90.0%)");
    });

    test("Git 分支与脏标记渲染及 HEAD 解析", () => {
        expect(parseGitHeadContent("ref: refs/heads/feat/tui-ux\n")).toBe("feat/tui-ux");
        expect(parseGitHeadContent("372719f89abc1234567890abcdef1234567890ab\n")).toBe("372719f");
        expect(parseGitHeadContent("   ")).toBeUndefined();

        const clean = buildStatusBarModel(baseStatusInput({ gitBranch: "main", gitDirty: false }));
        expect(stripAnsi(clean.line1.right)).toContain("~/project (main)");

        const dirty = buildStatusBarModel(baseStatusInput({ gitBranch: "main", gitDirty: true }));
        expect(stripAnsi(dirty.line1.right)).toContain("~/project (main*)");
        expect(dirty.line1.right).toContain("\x1b[33m*");
    });
});

describe("P1-3: /clear 与 /delete 5 秒二次确认", () => {
    function createRunnerHost(hasMessages: boolean) {
        const store = new ChatStore();
        store.setCurrentSession("s1");
        if (hasMessages) {
            store.applyEvent(1, "s1", { type: "turn_start", turnId: "t1" });
            store.applyEvent(1, "s1", { type: "text_delta", text: "hello" });
            store.applyEvent(1, "s1", { type: "turn_end", turnId: "t1" });
        }
        const flashes: string[] = [];
        let cleared = 0;
        let deleted = 0;
        const host: SlashCommandHost = {
            agent: {} as SlashCommandHost["agent"],
            store,
            currentModelSelection: () => undefined,
            setCurrentModelSelection: () => {},
            currentCwd: () => "/tmp",
            activateSessionCwd: () => {},
            enqueueOrSend: () => {},
            recordSubmittedInput: () => {},
            addToEditorHistory: () => {},
            clearEditorText: () => {},
            dropDraft: () => {},
            restoreFocus: () => {},
            flash: (msg) => flashes.push(msg),
            renderStatusBar: () => {},
            scrollToEnd: () => {},
            persistModelSelection: async () => {},
            applyModelSelection: async () => {},
            openModelPanel: () => {},
            openMcpPanel: () => {},
            openSessionPanel: () => {},
            openShortcutPanel: () => {},
            newSession: async () => {},
            clearCurrentSession: async () => { cleared += 1; },
            deleteCurrentSession: async () => { deleted += 1; },
            closeCurrentSession: async () => {},
            archiveCurrentSession: async () => {},
            unarchiveCurrentSession: async () => {},
            compactCurrent: async () => {},
            continueCurrent: async () => {},
            requestRuntimeReload: async () => {},
        };
        return { runner: new SlashCommandRunner(host), flashes, getCleared: () => cleared, getDeleted: () => deleted };
    }

    test("非空会话首次执行 /clear 仅提示确认，5 秒内再次执行真正清空", async () => {
        const { runner, flashes, getCleared } = createRunnerHost(true);
        await runner.handle("/clear");
        expect(getCleared()).toBe(0);
        expect(flashes.at(-1)).toContain("再执行一次 /clear 确认");

        await runner.handle("/clear");
        expect(getCleared()).toBe(1);
    });

    test("带 confirm 参数或空会话直接执行 /delete", async () => {
        const nonEmpty = createRunnerHost(true);
        await nonEmpty.runner.handle("/delete confirm");
        expect(nonEmpty.getDeleted()).toBe(1);

        const empty = createRunnerHost(false);
        await empty.runner.handle("/delete");
        expect(empty.getDeleted()).toBe(1);
    });

    test("执行 /compact 等异步命令期间新输入的文字与草稿不会被命令结束清空", async () => {
        const store = new ChatStore();
        store.setCurrentSession("s1");
        let editorText = "/compact";
        let draftText: string | undefined = "/compact";
        let resolveCompact!: () => void;

        const host: SlashCommandHost = {
            agent: {} as SlashCommandHost["agent"],
            store,
            currentModelSelection: () => undefined,
            setCurrentModelSelection: () => {},
            currentCwd: () => "/tmp",
            activateSessionCwd: () => {},
            enqueueOrSend: () => {},
            recordSubmittedInput: () => {},
            addToEditorHistory: () => {},
            clearEditorText: () => { editorText = ""; },
            dropDraft: () => { draftText = undefined; },
            restoreFocus: () => {},
            flash: () => {},
            renderStatusBar: () => {},
            scrollToEnd: () => {},
            persistModelSelection: async () => {},
            applyModelSelection: async () => {},
            openModelPanel: () => {},
            openMcpPanel: () => {},
            openSessionPanel: () => {},
            openShortcutPanel: () => {},
            newSession: async () => {},
            clearCurrentSession: async () => {},
            deleteCurrentSession: async () => {},
            closeCurrentSession: async () => {},
            archiveCurrentSession: async () => {},
            unarchiveCurrentSession: async () => {},
            compactCurrent: () => new Promise<void>(resolve => { resolveCompact = resolve; }),
            continueCurrent: async () => {},
            requestRuntimeReload: async () => {},
        };

        const runner = new SlashCommandRunner(host);
        const pending = runner.handle("/compact");

        // 命令发起时已清空本次命令文本，随后用户在压缩期间输入新内容
        expect(editorText).toBe("");
        expect(draftText).toBeUndefined();
        editorText = "压缩完接着改这部分代码";
        draftText = editorText;

        resolveCompact();
        await pending;

        expect(editorText).toBe("压缩完接着改这部分代码");
        expect(draftText).toBe("压缩完接着改这部分代码");
    });
});

describe("P1-4: PromptEditor 附件 chip 行与空输入退格移除", () => {
    function createEditor() {
        const tui = { requestRender: () => {}, terminal: { rows: 24, columns: 80 } } as any;
        const editorTheme = {
            borderColor: (s: string) => s,
            selectList: {
                selectedPrefix: (s: string) => s,
                selectedText: (s: string) => s,
                description: (s: string) => s,
                scrollInfo: (s: string) => s,
                noMatch: (s: string) => s,
            },
        } as any;
        return new PromptEditor(tui, editorTheme);
    }

    test("渲染独立附件 chip 行且空输入按 Backspace 移除最后一张图片", () => {
        const editor = createEditor();
        let changeCount = 0;
        editor.onImagesChanged = () => { changeCount += 1; };

        const img1: ImageAssetRef = { id: "a", mimeType: "image/png", byteLength: 42_000, filename: "screen.png" };
        const img2: ImageAssetRef = { id: "b", mimeType: "image/jpeg", byteLength: 1024, filename: "diagram.jpg" };
        editor.setImageAttachments([img1, img2]);
        changeCount = 0;

        const rendered = editor.render(80).map(stripAnsi).join("\n");
        expect(rendered).toContain("🖼");
        expect(rendered).toContain("screen.png");
        expect(rendered).toContain("diagram.jpg");
        expect(rendered).toContain("⌫ 移除");

        // 空输入按 Backspace 移除最后一张
        editor.handleInput("\x7f");
        expect(editor.getImageAttachments().map(i => i.id)).toEqual(["a"]);
        expect(changeCount).toBe(1);

        // 再按一次全部移除
        editor.handleInput("\x7f");
        expect(editor.getImageAttachments()).toEqual([]);
        expect(changeCount).toBe(2);
    });
});

describe("P2-1: PendingQueue ⌥E 弹回编辑", () => {
    test("PendingQueue.takeAt 弹出指定项并安全收缩索引", () => {
        const q = new PendingQueue();
        q.push("s1", "first");
        q.push("s1", "second");
        q.push("s1", "third");
        q.setIndex("s1", 2);

        expect(q.takeAt("s1", 2)).toBe("third");
        expect(q.count("s1")).toBe(2);
        expect(q.index("s1")).toBe(1);
        expect(q.takeAt("s1", 99)).toBeUndefined();
        expect(q.drain("s1")).toEqual(["first", "second"]);
    });

    test("⌥E 快捷键调用 host.editPending", () => {
        const edited: number[] = [];
        const host = {
            handlePanelInput: () => false,
            isRenaming: () => false,
            cancelRename: () => {},
            openSessionPanel: () => {},
            openShortcutPanel: () => {},
            toggleQuestionPanel: () => {},
            continueCurrent: () => {},
            editorText: () => "",
            pendingCount: () => 2,
            pendingIndex: () => 1,
            setPendingIndex: () => {},
            renderPending: () => {},
            editPending: (idx: number) => edited.push(idx),
            deletePending: () => {},
            isDetailed: () => false,
            scrollPage: () => {},
            requestExitWithConfirm: () => {},
            newSession: () => {},
            requestConfirm: () => {},
            requireSession: () => true,
            deleteCurrentSession: () => {},
            selectSessionTab: () => {},
            renameCurrentSession: () => {},
            toggleDetailed: () => {},
            toggleDiffDetail: () => {},
            expandDiffDetail: () => {},
            isBusy: () => true,
            abortCurrent: () => {},
            detachForegroundTask: () => false,
            flash: () => {},
        } as unknown as GlobalKeyHost;

        let listener: ((data: string) => { consume?: boolean } | undefined) | undefined;
        const fakeTui = { addInputListener: (fn: any) => { listener = fn; } } as any;
        bindGlobalKeys(fakeTui, host);
        const result = listener?.("\x1be");
        expect(result?.consume).toBe(true);
        expect(edited).toEqual([1]);
    });
});

describe("P2-2 & P2-3: /copy 命令、代码块提取与命令文案收口", () => {
    test("extractFencedCodeBlocks 提取多个 ``` 与 ~~~ 代码块", () => {
        const md = [
            "前文",
            "```ts",
            "const a = 1;",
            "```",
            "中间",
            "~~~bash",
            "echo hi",
            "~~~",
        ].join("\n");
        expect(extractFencedCodeBlocks(md)).toEqual(["const a = 1;", "echo hi"]);
    });

    test("parseSlashCommand 正确校验 /copy 参数", () => {
        expect(parseSlashCommand("/copy")).toMatchObject({ kind: "command", name: "/copy", args: [] });
        expect(parseSlashCommand("/copy code")).toMatchObject({ kind: "command", name: "/copy", args: ["code"] });
        expect(parseSlashCommand("/copy 2")).toMatchObject({ kind: "command", name: "/copy", args: ["2"] });
        expect(parseSlashCommand("/copy 0")?.kind).toBe("invalid");
        expect(parseSlashCommand("/copy bad")?.kind).toBe("invalid");
    });

    test("SLASH_COMMAND_SPECS 包含 /copy 与收口后的 /tasks /ps /stop 文案", () => {
        const byName = new Map(SLASH_COMMAND_SPECS.map(c => [c.name, c]));
        expect(byName.has("copy")).toBe(true);
        expect(byName.get("tasks")?.description).toContain("/ps");
        expect(byName.get("stop")?.description).toContain("后台");
    });
});
