import { execFileSync } from "node:child_process";

const MAX_CLIPBOARD_BYTES = 64 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function isPng(data: Buffer): boolean {
    return data.length >= PNG_SIGNATURE.length && PNG_SIGNATURE.equals(data.subarray(0, PNG_SIGNATURE.length));
}

/** 读取 macOS 剪贴板中的图片；文字剪贴板返回 undefined。 */
export function readMacOSClipboardImage(
    readClipboard: () => Buffer = () => execFileSync("pbpaste", ["-Prefer", "png"], { maxBuffer: MAX_CLIPBOARD_BYTES }),
): Buffer | undefined {
    if (process.platform !== "darwin") return undefined;

    try {
        const data = readClipboard();
        return isPng(data) ? data : undefined;
    } catch {
        return undefined;
    }
}

/**
 * 读取系统剪贴板中的 PNG 图片（支持 macOS `pbpaste` 与 Linux Wayland `wl-paste` / X11 `xclip`）。
 * 文字剪贴板或未安装剪贴板工具时静默返回 undefined。
 */
export function readClipboardImage(
    platform: NodeJS.Platform = process.platform,
    env: NodeJS.ProcessEnv = process.env,
    exec: (cmd: string, args: string[]) => Buffer = (cmd, args) =>
        execFileSync(cmd, args, { maxBuffer: MAX_CLIPBOARD_BYTES, stdio: ["ignore", "pipe", "ignore"] }),
): Buffer | undefined {
    const candidates: Array<{ cmd: string; args: string[] }> = [];
    if (platform === "darwin") {
        candidates.push({ cmd: "pbpaste", args: ["-Prefer", "png"] });
    } else if (platform === "linux") {
        if (env.WAYLAND_DISPLAY) {
            candidates.push({ cmd: "wl-paste", args: ["--no-newline", "--type", "image/png"] });
        }
        candidates.push({ cmd: "xclip", args: ["-selection", "clipboard", "-t", "image/png", "-o"] });
        if (!env.WAYLAND_DISPLAY) {
            candidates.push({ cmd: "wl-paste", args: ["--no-newline", "--type", "image/png"] });
        }
    } else {
        return undefined;
    }

    for (const { cmd, args } of candidates) {
        try {
            const data = exec(cmd, args);
            if (isPng(data)) return data;
        } catch {
            // 剪贴板不含图片或工具未安装，继续尝试下一个候选项
        }
    }
    return undefined;
}
