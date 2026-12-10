// FreeHand's own session files are the source of truth. The host stores only a
// canonical session reference, never a second transcript or the agent's secrets.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { SessionInfo } from "../types.ts";

const ID = /^[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/;
const FILE = "session.json";
const MAX_METADATA = 128 * 1024;

export type Data = Record<string, unknown>;
export const text = (v: unknown): string | undefined => typeof v === "string" && v ? v : undefined;
export const finite = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
export const data = (v: unknown): Data => v && typeof v === "object" && !Array.isArray(v) ? v as Data : {};
export const isSessionId = (v: unknown): v is string => typeof v === "string" && ID.test(v);

/** Read only bounded regular files. Do not follow metadata symlinks or block on a FIFO. */
export function metadata(path: string): Data {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_METADATA) throw new Error("Not a FreeHand metadata file");
    const buf = Buffer.alloc(st.size + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n !== st.size) throw new Error("FreeHand metadata changed while it was read");
    return data(JSON.parse(buf.toString("utf8", 0, n)));
  } finally {
    closeSync(fd);
  }
}

export function optionalMetadata(path: string): Data {
  try { return metadata(path); } catch { return {}; }
}

/** Find the first prompt without replaying every saved conversation in the picker. */
function preview(directory: string): { text?: string; modified?: number } {
  try {
    const logs = join(directory, "log");
    if (!lstatSync(logs).isDirectory()) return {};
    const fd = openSync(join(logs, "journal.jsonl"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) return {};
      const buf = Buffer.alloc(Math.min(MAX_METADATA, st.size));
      const n = readSync(fd, buf, 0, buf.length, 0);
      const rows = buf.toString("utf8", 0, n).split("\n");
      if (n < st.size) rows.pop();
      for (const line of rows) {
        let entry: Data;
        try { entry = data(JSON.parse(line)); } catch { continue; }
        if (entry.kind !== "user" || entry.context_only || entry.queued) continue;
        let prompt = text(entry.text)?.trim() ?? "";
        if (prompt.startsWith("<context>")) {
          const boundary = prompt.indexOf("</context>");
          prompt = boundary < 0 ? "" : prompt.slice(boundary + "</context>".length).trim();
        }
        const first = prompt.split(/\r?\n/, 1)[0];
        if (first) return { text: Array.from(first).slice(0, 120).join(""), modified: st.mtimeMs };
      }
      return { modified: st.mtimeMs };
    } finally {
      closeSync(fd);
    }
  } catch {
    return {};
  }
}

export type SavedSession = { id: string; directory: string; file: string; cwd: string; title: string | null };

export class FreeHandSessions {
  readonly root: string;

  constructor(home: string | undefined, cwd: string) {
    this.root = join(home ? resolve(cwd, home) : join(homedir(), ".freehand"), "sessions");
  }

  /** No prefix, most-recent fallback or arbitrary path even when given a file reference. */
  get(ref: string): SavedSession {
    const id = isSessionId(ref) ? ref : basename(dirname(ref));
    if (!isSessionId(id)) throw new Error("Choose an exact FreeHand session, not a prefix.");
    const root = realpathSync(this.root);
    const dir = join(root, id);
    const file = join(dir, FILE);
    if (!lstatSync(dir).isDirectory() || (ref !== id && resolve(ref) !== file && resolve(ref) !== join(this.root, id, FILE))) {
      throw new Error("This session is not in FreeHand's session directory.");
    }
    const info = metadata(file);
    const cwd = text(info.cwd);
    if (info.id !== id || !cwd || !isAbsolute(cwd)) throw new Error("The FreeHand session has no matching identity and workspace.");
    return { id, directory: dir, file, cwd, title: text(info.title) ?? null };
  }

  files(): string[] {
    try {
      const root = realpathSync(this.root);
      return readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && isSessionId(entry.name))
        .map((entry) => join(root, entry.name, FILE));
    } catch {
      return [];
    }
  }

  describe(ref: string): SessionInfo | null {
    try {
      const saved = this.get(ref);
      const first = preview(saved.directory);
      return { path: saved.file, name: saved.title, firstMessage: first.text ?? saved.id,
        cwd: saved.cwd, modified: Math.max(lstatSync(saved.file).mtimeMs, first.modified ?? 0), messageCount: null };
    } catch {
      return null;
    }
  }
}
