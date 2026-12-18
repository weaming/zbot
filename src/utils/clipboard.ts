/**
 * 系统剪贴板文本写入与 Markdown 围栏代码块提取，供 `/copy` 命令使用。
 */

import { spawnSync } from "node:child_process";

export interface ClipboardWriteResult {
    ok: boolean;
    error?: string;
}

interface ClipboardCommand {
    cmd: string;
    args: string[];
}

function getClipboardCommands(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): ClipboardCommand[] {
    if (platform === "darwin") {
        return [{ cmd: "pbcopy", args: [] }];
    }
    if (platform === "win32") {
        return [{ cmd: "clip", args: [] }];
    }
    if (platform === "linux") {
        const list: ClipboardCommand[] = [];
        if (env.WAYLAND_DISPLAY) {
            list.push({ cmd: "wl-copy", args: [] });
        }
        list.push(
            { cmd: "xclip", args: ["-selection", "clipboard"] },
            { cmd: "xsel", args: ["--clipboard", "--input"] },
        );
        if (!env.WAYLAND_DISPLAY) {
            list.push({ cmd: "wl-copy", args: [] });
        }
        return list;
    }
    return [];
}

/** 将纯文本写入系统剪贴板（支持 macOS / Linux Wayland & X11 / Windows）。 */
export function writeClipboardText(
    text: string,
    platform: NodeJS.Platform = process.platform,
    env: NodeJS.ProcessEnv = process.env,
): ClipboardWriteResult {
    const commands = getClipboardCommands(platform, env);
    if (commands.length === 0) {
        return { ok: false, error: `当前平台（${platform}）暂不支持系统剪贴板写入` };
    }

    let lastError = "未找到可用的剪贴板工具";
    for (const { cmd, args } of commands) {
        const result = spawnSync(cmd, args, {
            input: text,
            encoding: "utf8",
            timeout: 3_000,
        });
        if (!result.error && result.status === 0) {
            return { ok: true };
        }
        const errCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
        if (errCode === "ENOENT") {
            lastError = `未安装剪贴板工具（尝试了 ${commands.map(item => item.cmd).join(" / ")}）`;
            continue;
        }
        lastError = result.stderr?.trim() || result.error?.message || `${cmd} 退出码 ${result.status}`;
    }

    return { ok: false, error: lastError };
}

/**
 * 从 Markdown 文本中按出现顺序提取所有围栏代码块正文（支持 ``` 与 ~~~）。
 */
export function extractFencedCodeBlocks(markdown: string): string[] {
    const lines = markdown.split(/\r?\n/);
    const blocks: string[] = [];
    let fenceChar: "`" | "~" | null = null;
    let fenceLen = 0;
    let current: string[] = [];

    for (const line of lines) {
        if (!fenceChar) {
            const open = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
            if (open?.[1]) {
                fenceChar = open[1][0] as "`" | "~";
                fenceLen = open[1].length;
                current = [];
            }
            continue;
        }
        const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
        if (closeRe.test(line)) {
            blocks.push(current.join("\n"));
            fenceChar = null;
            fenceLen = 0;
            current = [];
        } else {
            current.push(line);
        }
    }

    // 未闭合的围栏（例如流式截断）也保留已累积代码
    if (fenceChar && current.length > 0) {
        blocks.push(current.join("\n"));
    }

    return blocks;
}
