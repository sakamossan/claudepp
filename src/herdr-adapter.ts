import type { BoxRead } from "./claude-input-box-parser.js";
import type { CmdResult, Exec } from "./command-exec.js";
import { parseBox } from "./claude-input-box-parser.js";
import { cmd, sleepSync } from "./command-exec.js";

export type AgentGetResponse = {
  name?: string;
  agent?: string;
  pane_id?: string;
  terminal_id?: string;
  agent_status?: string;
  cwd?: string;
  title?: string;
  tab_id?: string;
};
export type DetectionRuleSummary = {
  id: string;
  state?: string;
  priority?: number;
  region?: string;
  matched: boolean;
  contains?: string[];
  regex?: string[];
  lineRegex?: string[];
  anyCount?: number;
  allCount?: number;
  notCount?: number;
  regionBytes?: number;
};
export type ScreenDetection = {
  state: string;
  matchedRule: {
    id: string;
    state?: string;
    priority?: number;
    region?: string;
  } | null;
  visibleBlocker: boolean;
  visibleIdle: boolean;
  visibleWorking: boolean;
  fallbackReason: string | null;
  manifestVersion: string | null;
  screenDetectionSkipped?: true;
  warning?: string;
  rules: DetectionRuleSummary[];
  regions: Record<string, string>;
};
const SCREEN_DETECTION_FIELD_SET: Record<
  keyof Required<ScreenDetection>,
  true
> = {
  state: true,
  matchedRule: true,
  visibleBlocker: true,
  visibleIdle: true,
  visibleWorking: true,
  fallbackReason: true,
  manifestVersion: true,
  screenDetectionSkipped: true,
  warning: true,
  rules: true,
  regions: true,
};
export const SCREEN_DETECTION_FIELDS = Object.keys(SCREEN_DETECTION_FIELD_SET);
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}
function asNonZero(v: unknown): number | undefined {
  return typeof v === "number" && v !== 0 ? v : undefined;
}
function asStrings(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === "string");
  return out.length > 0 ? out : undefined;
}
function compact<T extends object>(o: T): T {
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined) delete (o as Record<string, unknown>)[k];
  }
  return o;
}
export function summarizeDetection(raw: unknown): ScreenDetection | null {
  if (!isRecord(raw)) return null;
  const state = asString(raw.state);
  if (state === undefined || !Array.isArray(raw.evaluated_rules)) return null;
  const regions: Record<string, string> = {};
  const rules: DetectionRuleSummary[] = [];
  for (const r of raw.evaluated_rules) {
    if (!isRecord(r)) return null;
    const id = asString(r.id);
    if (id === undefined) return null;
    const evidence = isRecord(r.evidence) ? r.evidence : {};
    const region = asString(r.region);
    const preview = asString(evidence.region_preview);
    if (region !== undefined && preview !== undefined && !regions[region]) {
      regions[region] = preview;
    }
    rules.push(
      compact({
        id,
        state: asString(r.state),
        priority: typeof r.priority === "number" ? r.priority : undefined,
        region,
        matched: r.matched === true,
        contains: asStrings(evidence.contains),
        regex: asStrings(evidence.regex),
        lineRegex: asStrings(evidence.line_regex),
        anyCount: asNonZero(evidence.any_count),
        allCount: asNonZero(evidence.all_count),
        notCount: asNonZero(evidence.not_count),
        regionBytes: asNonZero(evidence.region_bytes),
      }),
    );
  }
  const matched = raw.matched_rule;
  const matchedId = isRecord(matched) ? asString(matched.id) : undefined;
  const warning = asString(raw.warning);
  return {
    state,
    matchedRule:
      isRecord(matched) && matchedId !== undefined
        ? compact({
            id: matchedId,
            state: asString(matched.state),
            priority:
              typeof matched.priority === "number"
                ? matched.priority
                : undefined,
            region: asString(matched.region),
          })
        : null,
    visibleBlocker: raw.visible_blocker === true,
    visibleIdle: raw.visible_idle === true,
    visibleWorking: raw.visible_working === true,
    fallbackReason: asString(raw.fallback_reason) ?? null,
    manifestVersion: asString(raw.manifest_version) ?? null,
    ...(raw.screen_detection_skipped === true
      ? { screenDetectionSkipped: true as const }
      : {}),
    ...(warning !== undefined ? { warning } : {}),
    rules,
    regions,
  };
}
export function herdrErrorCode(r: CmdResult): string | null {
  for (const stream of [r.stderr, r.stdout]) {
    const text = stream.trim();
    if (text === "") continue;
    try {
      const code = JSON.parse(text)?.error?.code;
      if (typeof code === "string" && code !== "") return code;
    } catch {}
  }
  return null;
}
export type HerdrServerProbe = "up" | "down" | "protocol-mismatch";
export type HerdrServerProbeResult = {
  status: HerdrServerProbe;
  stderr: string;
};
const PROTOCOL_MISMATCH_CODE = "protocol_mismatch";
export const SERVER_DOWN_MESSAGE =
  "No herdr server is running (the api socket is unreachable). Start one with" +
  " `herdr server` (or whatever keeps it resident on your host), then fire again" +
  " (this layer does not start servers).";
export const SERVER_PROTOCOL_MISMATCH_MESSAGE =
  "The running herdr server speaks a protocol incompatible with the client" +
  " (only the binary was replaced and the old server is still up)." +
  " Check the versions with `herdr status`, stop it with `herdr server stop`," +
  " then fire again once it is back up with the new binary (whatever keeps it" +
  " resident will restart it; otherwise start it yourself)." +
  " Stopping closes every running pane.";
export type PaneWaitResult = "matched" | "timeout" | "unavailable";
const PROBE_WAIT_ENTERED_RATIO = 0.5;
export const PROBE_UNAVAILABLE_MESSAGE =
  "`herdr pane wait-output` returned without waiting, so the shell probe could" +
  " not be answered. Either the running herdr is older than the subcommand" +
  " (it landed in 0.8.2 and older builds print the usage and exit non-zero), or" +
  " the pane is gone / the server stopped answering. Check with `herdr status`" +
  " and `herdr pane list`, upgrade herdr if it is older than 0.8.2, then fire" +
  " again.";
export const AGENT_START_TIMEOUT_MS = 300000;
const AGENT_PANE_BUSY = "agent_pane_busy";
export const AGENT_START_RETRY_MS = 300;
export const AGENT_START_RETRIES = 100;
const AGENT_NOT_READY = "agent_not_ready";
export type TabCreateResult =
  | {
      ok: true;
      tabId: string;
      paneId: string;
    }
  | {
      ok: false;
      stderr: string;
    };
export type AgentStartResult =
  | {
      ok: true;
      notReady?: true;
      busyRetries: number;
    }
  | {
      ok: false;
      stderr: string;
      busyRetries: number;
    };
export class HerdrAdapter {
  constructor(protected readonly exec: Exec = cmd) {}
  agentGet(target: string): AgentGetResponse | null {
    const r = this.exec("herdr", ["agent", "get", target]);
    if (r.code !== 0) return null;
    try {
      return JSON.parse(r.stdout)?.result?.agent ?? null;
    } catch {
      return null;
    }
  }
  waitIdle(target: string, timeoutMs: number): boolean {
    return (
      this.exec("herdr", [
        "agent",
        "wait",
        target,
        "--until",
        "idle",
        "--until",
        "done",
        "--timeout",
        String(timeoutMs),
      ]).code === 0
    );
  }
  waitIdleOrBlocked(target: string, timeoutMs: number): boolean {
    return (
      this.exec("herdr", [
        "agent",
        "wait",
        target,
        "--until",
        "idle",
        "--until",
        "done",
        "--until",
        "blocked",
        "--timeout",
        String(timeoutMs),
      ]).code === 0
    );
  }
  waitWorking(target: string, timeoutMs: number): boolean {
    return (
      this.exec("herdr", [
        "agent",
        "wait",
        target,
        "--until",
        "working",
        "--timeout",
        String(timeoutMs),
      ]).code === 0
    );
  }
  private agentRead(target: string, args: string[]): string | null {
    const r = this.exec("herdr", ["agent", "read", target, ...args]);
    return r.code !== 0 ? null : r.stdout;
  }
  readVisible(target: string): string {
    return (
      this.agentRead(target, ["--source", "visible", "--format", "text"]) ?? ""
    );
  }
  readBox(target: string): BoxRead | null {
    const text = this.agentRead(target, [
      "--source",
      "visible",
      "--format",
      "ansi",
    ]);
    return text === null ? null : parseBox(text);
  }
  readBoxBody(target: string): string | null {
    return this.readBox(target)?.body ?? null;
  }
  agentExplain(target: string): ScreenDetection | null {
    const r = this.exec("herdr", ["agent", "explain", target, "--json"]);
    if (r.code !== 0) return null;
    try {
      return summarizeDetection(JSON.parse(r.stdout));
    } catch {
      return null;
    }
  }
  agentSendKeys(target: string, keys: string): void {
    this.exec("herdr", ["agent", "send-keys", target, keys]);
  }
  paneRun(pane: string, text: string): void {
    this.exec("herdr", ["pane", "run", pane, text]);
  }
  paneSendText(pane: string, text: string): void {
    this.exec("herdr", ["pane", "send-text", pane, text]);
  }
  probeServer(): HerdrServerProbeResult {
    const r = this.exec("herdr", ["agent", "list"]);
    const stderr = r.stderr.trim();
    if (r.code === 0) return { status: "up", stderr };
    return herdrErrorCode(r) === PROTOCOL_MISMATCH_CODE
      ? { status: "protocol-mismatch", stderr }
      : { status: "down", stderr };
  }
  tabCreate(label: string, cwd: string): TabCreateResult {
    const r = this.exec("herdr", [
      "tab",
      "create",
      "--cwd",
      cwd,
      "--label",
      label,
      "--no-focus",
    ]);
    if (r.code !== 0) return { ok: false, stderr: r.stderr.trim() };
    try {
      const result = JSON.parse(r.stdout)?.result;
      const tabId = result?.tab?.tab_id;
      const paneId = result?.root_pane?.pane_id;
      if (
        typeof tabId === "string" &&
        tabId &&
        typeof paneId === "string" &&
        paneId
      )
        return { ok: true, tabId, paneId };
    } catch {}
    return {
      ok: false,
      stderr:
        "could not parse tab_id / root_pane.pane_id from `herdr tab create`",
    };
  }
  paneWaitOutput(
    pane: string,
    match: string,
    timeoutMs: number,
  ): PaneWaitResult {
    const startedAt = Date.now();
    const r = this.exec("herdr", [
      "pane",
      "wait-output",
      pane,
      "--match",
      match,
      "--source",
      "visible",
      "--timeout",
      String(timeoutMs),
    ]);
    if (r.code === 0) return "matched";
    return Date.now() - startedAt >= timeoutMs * PROBE_WAIT_ENTERED_RATIO
      ? "timeout"
      : "unavailable";
  }
  paneReadTail(pane: string): string {
    const r = this.exec("herdr", [
      "pane",
      "read",
      pane,
      "--source",
      "visible",
      "--format",
      "text",
    ]);
    return r.code !== 0 ? "" : r.stdout;
  }
  agentStart(
    name: string,
    paneId: string,
    claudeArgs: string[],
  ): AgentStartResult {
    const argv = [
      "agent",
      "start",
      name,
      "--kind",
      "claude",
      "--pane",
      paneId,
      "--timeout",
      String(AGENT_START_TIMEOUT_MS),
      "--",
      ...claudeArgs,
    ];
    for (let i = 0; ; i++) {
      const r = this.exec("herdr", argv);
      if (r.code === 0) return { ok: true, busyRetries: i };
      if (herdrErrorCode(r) === AGENT_NOT_READY)
        return { ok: true, notReady: true, busyRetries: i };
      const stderr = r.stderr.trim();
      if (!stderr.includes(AGENT_PANE_BUSY) || i >= AGENT_START_RETRIES) {
        return { ok: false, stderr, busyRetries: i };
      }
      sleepSync(AGENT_START_RETRY_MS);
    }
  }
}
export type HerdrSendPort = Pick<
  HerdrAdapter,
  | "agentGet"
  | "waitIdle"
  | "waitIdleOrBlocked"
  | "waitWorking"
  | "readVisible"
  | "readBox"
  | "readBoxBody"
  | "agentExplain"
  | "agentSendKeys"
  | "paneRun"
  | "paneSendText"
>;
export type HerdrLaunchPort = Pick<
  HerdrAdapter,
  "probeServer" | "tabCreate" | "paneWaitOutput" | "paneReadTail" | "agentStart"
>;
export type HerdrPort = HerdrLaunchPort & HerdrSendPort;
