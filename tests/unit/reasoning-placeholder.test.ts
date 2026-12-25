import { describe, expect, test } from "bun:test";
import {
    LEGACY_REASONING_PLACEHOLDER,
    REASONING_PLACEHOLDER,
    ReasoningPlaceholderFilter,
    isReasoningPlaceholder,
    sanitizeReasoningOutputItems,
    stripReasoningPlaceholder,
} from "../../src/utils/reasoning-placeholder.js";
import { collectResponsesStream } from "../../src/tools/orchestrator/responses-stream.js";
import { collectChatStream } from "../../src/tools/orchestrator/chat-stream.js";
import { normalizeResponsesResponse } from "../../src/tools/orchestrator/responses-output.js";
import { materializeResponsesInput } from "../../src/tools/orchestrator/messages.js";

function runFilter(chunks: string[]): string[] {
    const filter = new ReasoningPlaceholderFilter();
    const out: string[] = [];
    for (const chunk of chunks) {
        const piece = filter.push(chunk);
        if (piece) out.push(piece);
    }
    const tail = filter.finish();
    if (tail) out.push(tail);
    return out;
}

describe("reasoning-placeholder 工具", () => {
    test("新占位为极简非空字符，避免诱发模型模仿英文短语", () => {
        expect(REASONING_PLACEHOLDER).toBe(".");
        expect(isReasoningPlaceholder(".")).toBe(true);
        expect(isReasoningPlaceholder(LEGACY_REASONING_PLACEHOLDER)).toBe(true);
        expect(isReasoningPlaceholder(" (thinking unavailable) ")).toBe(true);
        expect(isReasoningPlaceholder("snapshot.")).toBe(false);
    });

    test("stripReasoningPlaceholder 剥离纯占位与旧版占位前缀并保留真实思考", () => {
        expect(stripReasoningPlaceholder("(thinking unavailable)")).toBe("");
        expect(stripReasoningPlaceholder(".")).toBe("");
        expect(stripReasoningPlaceholder("(thinking unavailable) snapshot.")).toBe("snapshot.");
        expect(stripReasoningPlaceholder("(thinking unavailable)\n\nLet me check")).toBe("Let me check");
        expect(stripReasoningPlaceholder("(thinking unavailable) (thinking unavailable) ok")).toBe("ok");
        expect(stripReasoningPlaceholder(".env needs update")).toBe(".env needs update");
        expect(stripReasoningPlaceholder("Let me check")).toBe("Let me check");
    });

    test("ReasoningPlaceholderFilter 对正常思考首帧零延迟透传", () => {
        expect(runFilter(["Let", " me", " check"])).toEqual(["Let", " me", " check"]);
        expect(runFilter(["先检查", "代码"])).toEqual(["先检查", "代码"]);
    });

    test("ReasoningPlaceholderFilter 流式丢弃纯占位，剥离旧版前缀后只吐出真实思考", () => {
        expect(runFilter(["(", "thinking", " unavailable", ")"])).toEqual([]);
        expect(runFilter(["."])).toEqual([]);
        expect(runFilter(["(", "thinking", " unavailable", ")", " ", "snapshot."])).toEqual(["snapshot."]);
        expect(runFilter(["(thinking unavailable)\n\n", "Now click"])).toEqual(["Now click"]);
        expect(runFilter(["(", "note", "): keep"])).toEqual(["(note", "): keep"]);
        expect(runFilter([".", "env", " file"])).toEqual([".env", " file"]);
    });

    test("sanitizeReasoningOutputItems 清理 response_output 中的旧版占位与前缀", () => {
        const items = [
            {
                type: "reasoning",
                id: "r1",
                content: [{ type: "reasoning_text", text: "(thinking unavailable)" }],
            },
            {
                type: "reasoning",
                id: "r2",
                content: [{ type: "reasoning_text", text: "(thinking unavailable) snapshot." }],
            },
            {
                type: "function_call",
                call_id: "c1",
                name: "bash",
                arguments: "{}",
            },
        ];
        const cleaned = sanitizeReasoningOutputItems(items);
        expect(cleaned[0].content[0].text).toBe(".");
        expect(cleaned[1].content[0].text).toBe("snapshot.");
        expect(cleaned[2]).toBe(items[2]);
    });
});

describe("流式与协议层占位隔离", () => {
    test("Responses 流式增量剥离旧版占位前缀，不向 UI 发送 (thinking unavailable)", async () => {
        async function* stream() {
            yield { type: "response.reasoning_text.delta", delta: "(thinking" } as any;
            yield { type: "response.reasoning_text.delta", delta: " unavailable) " } as any;
            yield { type: "response.reasoning_text.delta", delta: "snapshot." } as any;
            yield {
                type: "response.completed",
                response: {
                    id: "resp_1",
                    status: "completed",
                    output: [
                        {
                            type: "reasoning",
                            id: "r1",
                            content: [{ type: "reasoning_text", text: "(thinking unavailable) snapshot." }],
                        },
                        {
                            type: "message",
                            role: "assistant",
                            content: [{ type: "output_text", text: "done" }],
                        },
                    ],
                },
            } as any;
        }

        const deltas: string[] = [];
        const raw = await collectResponsesStream(stream(), event => {
            if (event.type === "reasoning_delta") deltas.push(event.delta);
        });
        expect(deltas.join("")).toBe("snapshot.");
        expect(raw.reasoning_content).toBe("snapshot.");

        const normalized = normalizeResponsesResponse(raw);
        expect(normalized.choices[0].message.reasoning_content).toBe("snapshot.");
        expect(normalized.choices[0].message.response_output[0].content[0].text).toBe("snapshot.");
    });

    test("Responses 纯占位思考不产生 reasoning_delta 也不落盘 reasoning_content", async () => {
        async function* stream() {
            yield { type: "response.reasoning_text.delta", delta: "(thinking unavailable)" } as any;
            yield {
                type: "response.completed",
                response: {
                    id: "resp_2",
                    status: "completed",
                    output: [
                        {
                            type: "reasoning",
                            id: "r2",
                            content: [{ type: "reasoning_text", text: "(thinking unavailable)" }],
                        },
                        {
                            type: "function_call",
                            id: "fc_1",
                            call_id: "call_1",
                            name: "bash",
                            arguments: "{}",
                        },
                    ],
                },
            } as any;
        }

        const deltas: string[] = [];
        const raw = await collectResponsesStream(stream(), event => {
            if (event.type === "reasoning_delta") deltas.push(event.delta);
        });
        expect(deltas).toEqual([]);
        expect(raw.reasoning_content).toBeUndefined();

        const normalized = normalizeResponsesResponse(raw);
        expect(normalized.choices[0].message.reasoning_content).toBeUndefined();
        expect(normalized.choices[0].message.response_output[0].content[0].text).toBe(".");
    });

    test("Chat Completions 流式增量剥离旧版占位前缀", async () => {
        async function* stream() {
            yield { choices: [{ index: 0, delta: { reasoning_content: "(thinking unavailable) " }, finish_reason: null }] } as any;
            yield { choices: [{ index: 0, delta: { reasoning_content: "snapshot." }, finish_reason: null }] } as any;
            yield { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] } as any;
        }

        const deltas: string[] = [];
        const { assistantMsg } = await collectChatStream(stream(), event => {
            if (event.type === "reasoning_delta") deltas.push(event.delta);
        });
        expect(deltas.join("")).toBe("snapshot.");
        expect(assistantMsg.reasoning_content).toBe("snapshot.");
    });

    test("materializeResponsesInput 清理老会话历史中的旧版占位，切断上下文模仿循环", async () => {
        const items = await materializeResponsesInput([
            { role: "user", content: "继续" },
            {
                role: "assistant",
                content: null,
                response_output: [
                    {
                        type: "reasoning",
                        id: "r_old",
                        content: [{ type: "reasoning_text", text: "(thinking unavailable)" }],
                    },
                    { type: "function_call", call_id: "c1", name: "bash", arguments: "{}" },
                ],
            },
            { role: "tool", tool_call_id: "c1", content: "ok" },
        ] as any, { ensurePlaintextReasoning: true });

        expect(items[1]).toMatchObject({
            type: "reasoning",
            content: [{ type: "reasoning_text", text: "." }],
        });
    });

    test("无 response_output 的老助手消息若 reasoning_content 为旧版占位，回填时也替换为极简占位", async () => {
        const items = await materializeResponsesInput([
            { role: "user", content: "继续" },
            {
                role: "assistant",
                content: null,
                reasoning_content: "(thinking unavailable)",
                tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{}" } }],
            },
            { role: "tool", tool_call_id: "c1", content: "ok" },
        ] as any, { ensurePlaintextReasoning: true });

        expect(items[1]).toMatchObject({
            type: "reasoning",
            content: [{ type: "reasoning_text", text: "." }],
        });
    });
});
