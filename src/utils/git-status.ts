/**
 * 轻量 Git 状态读取：供 TUI 状态栏展示当前分支与工作区脏标记。
 * - 分支名通过向上查找 `.git/HEAD` 同步读取（零子进程，支持 worktree/submodule）。
 * - 脏标记（dirty）通过异步 `git status --porcelain` 后台刷新，带 TTL 缓存与并发去重，绝不阻塞渲染。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { execFile } from "node:child_process";

export interface GitStatusSnapshot {
    branch?: string;
    dirty?: boolean;
}

const DIRTY_CACHE_TTL_MS = 5_000;
const GIT_STATUS_TIMEOUT_MS = 1_500;

/** 从 `.git/HEAD` 内容解析分支名或游离 HEAD 短 hash。 */
export function parseGitHeadContent(content: string): string | undefined {
    const trimmed = content.trim();
    if (!trimmed) return undefined;
    const refPrefix = "ref:";
    if (trimmed.startsWith(refPrefix)) {
        const ref = trimmed.slice(refPrefix.length).trim();
        const headsPrefix = "refs/heads/";
        return ref.startsWith(headsPrefix) ? ref.slice(headsPrefix.length) : ref;
    }
    if (/^[0-9a-fA-F]{7,40}$/.test(trimmed)) {
        return trimmed.slice(0, 7);
    }
    return undefined;
}

/** 向上查找包含 `.git` 的目录，返回 HEAD 文件路径；非 Git 仓库返回 undefined。 */
function findGitHeadPath(startDir: string): string | undefined {
    let dir = path.resolve(startDir);
    while (true) {
        const dotGit = path.join(dir, ".git");
        try {
            const stat = fs.statSync(dotGit);
            if (stat.isDirectory()) {
                return path.join(dotGit, "HEAD");
            }
            if (stat.isFile()) {
                const raw = fs.readFileSync(dotGit, "utf8").trim();
                const match = /^gitdir:\s*(.+)$/i.exec(raw);
                if (match?.[1]) {
                    const gitDir = path.resolve(dir, match[1].trim());
                    return path.join(gitDir, "HEAD");
                }
            }
        } catch {
            // 当前目录无 .git，继续向上
        }
        const parent = path.dirname(dir);
        if (parent === dir) return undefined;
        dir = parent;
    }
}

/** 同步读取当前目录所在仓库的分支名（无子进程开销）。 */
export function readGitBranchSync(cwd: string): string | undefined {
    try {
        const headPath = findGitHeadPath(cwd);
        if (!headPath) return undefined;
        const content = fs.readFileSync(headPath, "utf8");
        return parseGitHeadContent(content);
    } catch {
        return undefined;
    }
}

interface DirtyCacheEntry {
    dirty: boolean;
    updatedAt: number;
    inFlight: boolean;
}

const dirtyCache = new Map<string, DirtyCacheEntry>();

/**
 * 读取当前目录的 Git 分支与缓存脏标记。
 * 若脏标记缓存过期，会在后台异步触发一次 `git status --porcelain`，
 * 仅在脏状态实际变化时调用 `onDirtyChanged`。
 */
export function getGitStatusCached(
    cwd: string,
    onDirtyChanged?: () => void,
): GitStatusSnapshot {
    const branch = readGitBranchSync(cwd);
    if (!branch) return {};

    const now = Date.now();
    let entry = dirtyCache.get(cwd);
    const shouldRefresh = !entry || (!entry.inFlight && now - entry.updatedAt >= DIRTY_CACHE_TTL_MS);

    if (shouldRefresh) {
        if (!entry) {
            entry = { dirty: false, updatedAt: 0, inFlight: true };
            dirtyCache.set(cwd, entry);
        } else {
            entry.inFlight = true;
        }
        const currentEntry = entry;
        execFile(
            "git",
            ["status", "--porcelain", "--untracked-files=normal"],
            { cwd, timeout: GIT_STATUS_TIMEOUT_MS, maxBuffer: 512 * 1024 },
            (error, stdout) => {
                currentEntry.inFlight = false;
                currentEntry.updatedAt = Date.now();
                if (error) return;
                const nextDirty = stdout.trim().length > 0;
                if (currentEntry.dirty !== nextDirty) {
                    currentEntry.dirty = nextDirty;
                    onDirtyChanged?.();
                }
            },
        );
    }

    return {
        branch,
        dirty: entry?.dirty ?? false,
    };
}

/** 测试或切目录时清理缓存。 */
export function clearGitStatusCache(): void {
    dirtyCache.clear();
}
