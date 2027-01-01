import type { BoxRead } from "./claude-input-box-parser.js";
import type { CmdResult, Exec } from "./command-exec.js";
import { parseBox } from "./claude-input-box-parser.js";
import { cmd, sleepSync } from "./command-exec.js";
import {
  visibleScreenText,
  visibleScreenWithSgr,
} from "./rex-capture-screen.js";

export const REX_EXIT_NOT_FOUND = 3;
export const REX_EXIT_SERVER_UNREACHABLE = 4;
export const REX_SERVER_DOWN_MESSAGE =
  "No rex server is reachable. Start one with `rex server start` (or whatever" +
  " keeps it resident on your host), then fire again (this layer does not start" +
  " servers).";
export type ProgramStatusRecord = {
  id?: string;
  state?: string;
  kind?: string;
  progress?: number | null;
  app?: string;
  effective_app?: string;
  title?: string;
  msg?: string;
  updated_at?: string;
};
export type BlockGetResponse = {
  block_id: string;
  agent_status: string | null;
  record: ProgramStatusRecord | null;
};
export type RexCommandFailure = {
  ok: false;
  serverDown: boolean;
  stderr: string;
};
export type RunClaudeResult =
  | {
      ok: true;
      block: string;
    }
  | RexCommandFailure;
export type RexSession = {
  session_id: string;
  label?: string;
};
export type ListSessionsResult =
  | {
      ok: true;
      sessions: RexSession[];
    }
  | RexCommandFailure;
export const PROGRAM_STATUS_POLL_INTERVAL_MS = 100;
const IDLE_STATES = ["idle", "done"];
const IDLE_OR_BLOCKED_STATES = ["idle", "done", "blocked"];
const WORKING_STATES = ["working"];
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function commandFailure(r: CmdResult): RexCommandFailure {
  return {
    ok: false,
    serverDown: r.code === REX_EXIT_SERVER_UNREACHABLE,
    stderr: r.stderr.trim(),
  };
}
function isRexSession(v: unknown): v is RexSession {
  return isRecord(v) && typeof v.session_id === "string";
}
export type ResolveBlockResult =
  | {
      ok: true;
      block: string;
    }
  | RexCommandFailure;
export const execRexOutsideBlock: Exec = (bin, args) => {
  const { REX_BLOCK: _rexBlock, ...env } = process.env;
  return cmd(bin, args, { env });
};
export class RexAdapter {
  constructor(
    private readonly exec: Exec = execRexOutsideBlock,
    private readonly programStatusPollIntervalMs = PROGRAM_STATUS_POLL_INTERVAL_MS,
  ) {}
  private rex(args: string[]): CmdResult {
    return this.exec("rex", ["--autostart=false", ...args]);
  }
  private blockCall(
    block: string,
    method: string,
    input?: Record<string, unknown>,
  ): unknown {
    const r = this.rex([
      "block",
      "call",
      "-b",
      block,
      method,
      ...(input === undefined ? [] : [JSON.stringify(input)]),
    ]);
    if (r.code !== 0) return null;
    try {
      return JSON.parse(r.stdout);
    } catch {
      return null;
    }
  }
  blockGet(block: string): BlockGetResponse | null {
    const out = this.blockCall(block, "program_status");
    if (!isRecord(out) || !Array.isArray(out.records)) return null;
    const first = out.records[0];
    if (!isRecord(first))
      return { block_id: block, agent_status: null, record: null };
    const record = first as ProgramStatusRecord;
    return {
      block_id: block,
      agent_status: typeof record.state === "string" ? record.state : null,
      record,
    };
  }
  private pollStatus(
    block: string,
    states: readonly string[],
    timeoutMs: number,
  ): boolean {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const got = this.blockGet(block);
      if (got === null) return false;
      if (got.agent_status !== null && states.includes(got.agent_status))
        return true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      sleepSync(Math.min(remaining, this.programStatusPollIntervalMs));
    }
  }
  waitIdle(block: string, timeoutMs: number): boolean {
    return this.pollStatus(block, IDLE_STATES, timeoutMs);
  }
  waitIdleOrBlocked(block: string, timeoutMs: number): boolean {
    return this.pollStatus(block, IDLE_OR_BLOCKED_STATES, timeoutMs);
  }
  waitWorking(block: string, timeoutMs: number): boolean {
    return this.pollStatus(block, WORKING_STATES, timeoutMs);
  }
  private readScreen(block: string): {
    content: string;
    rows: number;
  } | null {
    const size = this.blockCall(block, "size");
    if (!isRecord(size) || typeof size.rows !== "number") return null;
    const formatted = this.blockCall(block, "format", { format: "vt" });
    if (!isRecord(formatted) || typeof formatted.content !== "string")
      return null;
    return { content: formatted.content, rows: size.rows };
  }
  readVisible(block: string): string {
    const screen = this.readScreen(block);
    return screen === null
      ? ""
      : visibleScreenText(screen.content, screen.rows);
  }
  readBox(block: string): BoxRead | null {
    const screen = this.readScreen(block);
    return screen === null
      ? null
      : parseBox(visibleScreenWithSgr(screen.content, screen.rows));
  }
  readBoxBody(block: string): string | null {
    return this.readBox(block)?.body ?? null;
  }
  blockSendKey(block: string, key: string): void {
    this.rex(["send-key", "-b", block, key]);
  }
  blockSendText(block: string, text: string): void {
    this.rex(["send", "-b", block, "--", text]);
  }
  blockSendTextThenEnter(block: string, text: string): void {
    this.blockSendText(block, text);
    this.blockSendKey(block, "enter");
  }
  resolveBlockId(block: string): ResolveBlockResult {
    const r = this.rex(["block", "inspect", block, "--json"]);
    if (r.code !== 0) return commandFailure(r);
    try {
      const id = JSON.parse(r.stdout)?.block?.block_id;
      if (typeof id === "string" && id !== "") return { ok: true, block: id };
    } catch {}
    return { ok: false, serverDown: false, stderr: r.stderr.trim() };
  }
  listSessions(): ListSessionsResult {
    const r = this.rex(["ls", "--json"]);
    if (r.code !== 0) return commandFailure(r);
    try {
      const sessions: unknown = JSON.parse(r.stdout)?.sessions;
      if (Array.isArray(sessions) && sessions.every(isRexSession))
        return { ok: true, sessions };
    } catch {}
    return {
      ok: false,
      serverDown: false,
      stderr: `could not parse sessions from \`rex ls --json\`: ${r.stdout.trim()}`,
    };
  }
  runClaudeInNewBlock(
    session: string,
    label: string,
    cwd: string,
    claudeArgv: string[],
  ): RunClaudeResult {
    const r = this.rex([
      "run",
      "-s",
      session,
      "--interactive",
      "--label",
      label,
      "-c",
      cwd,
      "--focus=false",
      "--json",
      "--",
      "claude",
      ...claudeArgv,
    ]);
    if (r.code !== 0) return commandFailure(r);
    try {
      const ids = JSON.parse(r.stdout)?.block_ids;
      const block = Array.isArray(ids) ? ids[0] : undefined;
      if (typeof block === "string" && block !== "") return { ok: true, block };
    } catch {}
    return {
      ok: false,
      serverDown: false,
      stderr: `could not parse block_ids from \`rex run --json\`: ${r.stdout.trim()}`,
    };
  }
}
export type RexSendPort = Pick<
  RexAdapter,
  | "blockGet"
  | "waitIdle"
  | "waitIdleOrBlocked"
  | "waitWorking"
  | "readVisible"
  | "readBox"
  | "readBoxBody"
  | "blockSendKey"
  | "blockSendText"
  | "blockSendTextThenEnter"
>;
export type RexLaunchPort = Pick<
  RexAdapter,
  "runClaudeInNewBlock" | "listSessions"
>;
export type RexCliPort = Pick<RexAdapter, "resolveBlockId">;
export type RexPort = RexLaunchPort & RexSendPort & RexCliPort;
