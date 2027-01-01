import type { BoxRead } from "./claude-input-box-parser.js";
import type {
  FailureDiagnostics,
  MultiplexerPort,
  MultiplexerVocabulary,
  TargetLiveness,
} from "./multiplexer-port.js";
import type { StageId, TraceEntry, TraceResult } from "./stages.js";
import type { GateTimings, SendTimings } from "./timings.js";
import { sleepSync } from "./command-exec.js";
import { pickFailureDiagnostics } from "./multiplexer-port.js";
import {
  EXIT_DIALOG_MAX_ENTERS,
  INTERSTITIAL_MAX_ENTERS,
  SEND_CHUNK_MAX_BYTES,
  SEND_GRACE_MS,
  SEND_MAX_ATTEMPTS,
  SEND_VERIFY_TIMEOUT_MS,
} from "./stages.js";
import { DEFAULT_SESSION_TIMINGS } from "./timings.js";

export const RC_CONNECTING_RE = /\/rc connecting/;
export function splitChunks(text: string, maxBytes: number): string[] {
  const chunks: string[] = [];
  let cur = "";
  let curBytes = 0;
  for (const ch of text) {
    const n = Buffer.byteLength(ch, "utf8");
    if (curBytes + n > maxBytes) {
      chunks.push(cur);
      cur = "";
      curBytes = 0;
    }
    cur += ch;
    curBytes += n;
  }
  if (cur !== "") chunks.push(cur);
  return chunks;
}
const PASTE_PLACEHOLDER_RE = /\[Pasted text #\d+[^\]]*\]/g;
export type BodyMatch =
  | {
      kind: "same";
    }
  | {
      kind: "prefix";
      landed: number;
    }
  | {
      kind: "partial";
    }
  | {
      kind: "foreign";
    };
export function matchOwnBody(
  box: BoxRead,
  chunks: readonly string[],
): BodyMatch {
  const strip = (s: string) => s.replace(/\s+/g, "");
  const withoutPlaceholder = box.body.replace(PASTE_PLACEHOLDER_RE, "");
  const pasted = withoutPlaceholder !== box.body;
  const read = strip(withoutPlaceholder);
  const prefixes = chunks.map((_, k) => strip(chunks.slice(0, k + 1).join("")));
  const whole = prefixes[prefixes.length - 1] ?? "";
  const hit = (p: string) =>
    !pasted && (box.truncated ? p.endsWith(read) : p === read);
  if (hit(whole)) return { kind: "same" };
  for (let k = prefixes.length - 2; k >= 0; k--)
    if (hit(prefixes[k])) return { kind: "prefix", landed: k + 1 };
  if (pasted) return { kind: "partial" };
  return whole.includes(read) ? { kind: "partial" } : { kind: "foreign" };
}
export const INTERSTITIAL_RE =
  /New MCP server[s]? found in this project|Use this MCP server|Select any you wish to enable/i;
export const WORKSPACE_TRUST_RE =
  /Quick safety check: Is this a project you created or one you trust|Yes, I trust this folder/i;
export const UNTRUSTED_WORKSPACE_MESSAGE =
  "claude asked whether this workspace is trusted, and its default choice is" +
  " `No, exit`, so pressing Enter would have terminated the session instead of" +
  " answering the question. Nothing was pressed and the session is still up." +
  " Granting trust is not this layer's call: either run claude once in that" +
  " directory yourself and accept the dialog, or set" +
  " `projects[<path>].hasTrustDialogAccepted` to true in `~/.claude.json`. Note" +
  " that claude decides trust per git repository, so a linked worktree inherits" +
  " it from the repository it was created from.";
export const EXIT_DIALOG_RE = /Background work is running|Exit and stop tasks/;
function isBlocked(port: MultiplexerPort, target: string): boolean {
  return port.readAgentStatus(target) === "blocked";
}
export type IdleOutcome = "idle" | "timeout";
export function waitInputAccepting(
  port: MultiplexerPort,
  target: string,
  deadline: number,
  settle: (timeoutMs: number) => boolean,
  sliceMs: number,
): IdleOutcome {
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return "timeout";
    if (settle(Math.min(remaining, sliceMs))) return "idle";
    if (!port.isTargetStillObservable(target)) return "timeout";
  }
}
export type GateFailReason = "timeout" | "untrusted-workspace";
export type InputGateResult =
  | {
      ok: true;
      elapsedMs: number;
      trace: TraceEntry[];
    }
  | ({
      ok: false;
      reason: GateFailReason;
      stage: StageId;
      elapsedMs: number;
      trace: TraceEntry[];
    } & FailureDiagnostics);
export const TERMINATING_SLASH_COMMANDS = ["/exit", "/quit"];
export const TURNLESS_SLASH_COMMANDS = [
  ...TERMINATING_SLASH_COMMANDS,
  "/clear",
  "/rename",
];
export function isTurnlessCommand(text: string): boolean {
  return TURNLESS_SLASH_COMMANDS.includes(text.trim().split(/\s+/)[0] ?? "");
}
export type SendVerify =
  MultiplexerVocabulary["agentWorking"] | "claude-box-cleared";
export type SendEvidence =
  | MultiplexerVocabulary["agentWorking"]
  | "claude-box-cleared"
  | MultiplexerVocabulary["agentGone"];
export type SendVerdict =
  | "not-delivered"
  | "landed-not-submitted"
  | "landed-partial"
  | "submitted-late"
  | "submitted-unconfirmed"
  | "unreadable";
type SendSnapshot = {
  attempts: number;
  trace: TraceEntry[];
  lastAgentStatus: string | null;
  boxBody: string | null;
  visibleScreen: string;
};
export type AgentVanishedReason =
  "agent-vanished" | "agent-vanished-after-enter";
export type SendResult =
  | {
      ok: true;
      attempts: number;
      trace: TraceEntry[];
      evidence: SendEvidence;
    }
  | {
      ok: false;
      reason: AgentVanishedReason;
      attempts: number;
      trace: TraceEntry[];
      message?: string;
    }
  | ({
      ok: false;
      reason: "unverified";
      verify: SendVerify;
      sendVerdict: SendVerdict;
    } & SendSnapshot &
      FailureDiagnostics);
export function snapshotFields(
  sent: Extract<
    SendResult,
    {
      reason: "unverified";
    }
  >,
): Pick<SendSnapshot, "lastAgentStatus" | "boxBody" | "visibleScreen"> &
  Partial<FailureDiagnostics> {
  return {
    lastAgentStatus: sent.lastAgentStatus,
    boxBody: sent.boxBody,
    visibleScreen: sent.visibleScreen,
    ...pickFailureDiagnostics(sent),
  };
}
export function lastStage(trace: readonly TraceEntry[]): StageId {
  const stopped = [...trace].reverse().find((e) => e.stage !== "grace");
  return stopped?.stage ?? "alive";
}
function hasEnteredRound(trace: readonly TraceEntry[]): boolean {
  return trace.some((e) => e.stage === "enter");
}
export const VANISHED_AFTER_ENTER_MESSAGE =
  "The target disappeared after Enter was pressed, before the submit could be" +
  " verified. The prompt may have been accepted, so check whether it ran before" +
  " sending it again.";
export const VANISHED_BEFORE_ENTER_MESSAGE =
  "The target disappeared after the body was typed but before Enter was" +
  " pressed. Nothing was submitted, so it is safe to send again.";
function vanishedResult(
  trace: TraceEntry[],
  attempts: number,
): Extract<
  SendResult,
  {
    reason: AgentVanishedReason;
  }
> {
  if (hasEnteredRound(trace))
    return {
      ok: false,
      reason: "agent-vanished-after-enter",
      attempts,
      trace,
      message: VANISHED_AFTER_ENTER_MESSAGE,
    };
  const typed = trace.some((e) => e.stage === "type");
  return {
    ok: false,
    reason: "agent-vanished",
    attempts,
    trace,
    ...(typed ? { message: VANISHED_BEFORE_ENTER_MESSAGE } : {}),
  };
}
function isAgentGone(at: TargetLiveness | null): boolean {
  return at === null || at.claudeHasLeft;
}
function classifyResidual(
  box: BoxRead,
  chunks: readonly string[],
): SendVerdict | null {
  const m = matchOwnBody(box, chunks);
  if (m.kind === "same" || m.kind === "prefix") return "landed-not-submitted";
  if (m.kind === "partial") return "landed-partial";
  return null;
}
export function classifyVerdict(
  verify: SendVerify,
  trace: readonly TraceEntry[],
  box: BoxRead | null,
  agentStatus: string | null,
  lateWorking: boolean,
  sendText: string,
): SendVerdict {
  const chunks = splitChunks(sendText, SEND_CHUNK_MAX_BYTES);
  if (verify !== "claude-box-cleared") {
    if (lateWorking || agentStatus === "working") return "submitted-late";
    if (box === null) return "unreadable";
    if (box.body !== "") {
      const residual = classifyResidual(box, chunks);
      if (residual !== null) return residual;
    }
    return hasEnteredRound(trace) ? "submitted-unconfirmed" : "not-delivered";
  }
  if (box === null) return "unreadable";
  if (box.body !== "") {
    const residual = classifyResidual(box, chunks);
    if (residual !== null) return residual;
    return hasEnteredRound(trace) ? "submitted-unconfirmed" : "not-delivered";
  }
  return hasEnteredRound(trace) ? "submitted-late" : "not-delivered";
}
export function inputReadyGate(
  port: MultiplexerPort,
  target: string,
  deadline: number,
  detectInterstitial: boolean,
  timings: GateTimings = DEFAULT_SESSION_TIMINGS,
  idleSpentMs = 0,
): InputGateResult {
  const startedAt = Date.now();
  const rcDeadline = startedAt + timings.rcConnectTimeoutMs;
  const spent = new Map<StageId, number>([["idle", idleSpentMs]]);
  const add = (stage: StageId, since: number) =>
    spent.set(stage, (spent.get(stage) ?? 0) + (Date.now() - since));
  const ended = new Map<StageId, TraceResult>();
  const rows = (): TraceEntry[] =>
    [...spent].map(([stage, ms]) => ({
      stage,
      ms,
      result: ended.get(stage) ?? "ok",
    }));
  let stage: StageId = "idle";
  let interstitialEnters = 0;
  let sawDialog = false;
  const fail = (
    s: StageId,
    reason: GateFailReason = "timeout",
  ): InputGateResult => {
    const at = sawDialog ? "dialog" : s;
    ended.set(at, reason === "timeout" ? "timeout" : "fail-closed");
    return {
      ok: false,
      reason,
      stage: at,
      elapsedMs: Date.now() - startedAt,
      trace: rows(),
      ...port.readFailureDiagnostics(target),
    };
  };
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return fail(stage);
    const idleStartedAt = Date.now();
    const settled = waitInputAccepting(
      port,
      target,
      deadline,
      (ms) =>
        detectInterstitial
          ? port.waitIdleOrBlocked(target, ms)
          : port.waitIdle(target, ms),
      timings.idleProbeSliceMs,
    );
    add("idle", idleStartedAt);
    if (settled === "timeout") {
      return fail("idle");
    }
    const roundStartedAt = Date.now();
    const visible = port.readVisible(target);
    if (detectInterstitial && WORKSPACE_TRUST_RE.test(visible)) {
      sawDialog = true;
      add("dialog", roundStartedAt);
      return fail("dialog", "untrusted-workspace");
    }
    const mcpDialog = INTERSTITIAL_RE.test(visible);
    if (
      detectInterstitial &&
      interstitialEnters < INTERSTITIAL_MAX_ENTERS &&
      (isBlocked(port, target) || mcpDialog)
    ) {
      sawDialog = true;
      stage = "dialog";
      port.pressKey(target, mcpDialog ? "escape" : "enter");
      interstitialEnters++;
      sleepSync(timings.interstitialSettleMs);
      add("dialog", roundStartedAt);
      continue;
    }
    if (sawDialog)
      ended.set(
        "dialog",
        interstitialEnters >= INTERSTITIAL_MAX_ENTERS ? "fail-open" : "ok",
      );
    if (port.readBoxBody(target) === null) {
      stage = "box";
      sleepSync(timings.inputReadyPollMs);
      add("box", roundStartedAt);
      continue;
    }
    add("box", roundStartedAt);
    const rcStartedAt = Date.now();
    if (RC_CONNECTING_RE.test(visible)) {
      if (Date.now() < rcDeadline) {
        stage = "rc";
        sleepSync(timings.inputReadyPollMs);
        add("rc", rcStartedAt);
        continue;
      }
      add("rc", rcStartedAt);
      ended.set("rc", "fail-open");
      return { ok: true, elapsedMs: Date.now() - startedAt, trace: rows() };
    }
    add("rc", rcStartedAt);
    return { ok: true, elapsedMs: Date.now() - startedAt, trace: rows() };
  }
}
export class AgentSender {
  private readonly timings: SendTimings & GateTimings;
  constructor(
    private readonly port: MultiplexerPort,
    private readonly target: string | null,
    timings?: Partial<SendTimings & GateTimings>,
  ) {
    this.timings = { ...DEFAULT_SESSION_TIMINGS, ...timings };
  }
  private pollBox(
    target: string,
    timeoutMs: number,
    pred: (body: string | null) => boolean,
  ): string | null {
    const deadline = Date.now() + timeoutMs;
    let body = this.port.readBoxBody(target);
    while (!pred(body) && Date.now() < deadline) {
      sleepSync(this.timings.pollIntervalMs);
      body = this.port.readBoxBody(target);
    }
    return body;
  }
  private pollBoxRead(
    target: string,
    timeoutMs: number,
    pred: (box: BoxRead | null) => boolean,
  ): BoxRead | null {
    const deadline = Date.now() + timeoutMs;
    let box = this.port.readBox(target);
    while (!pred(box) && Date.now() < deadline) {
      sleepSync(this.timings.pollIntervalMs);
      box = this.port.readBox(target);
    }
    return box;
  }
  private waitAgentGone(timeoutMs: number): boolean {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      if (isAgentGone(this.resolve())) return true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      sleepSync(Math.min(remaining, this.timings.inputReadyPollMs));
    }
  }
  private isExitDialogOpen(at: TargetLiveness | null, target: string): boolean {
    if (
      this.port.exitDialogRequiresBlockedStatus &&
      at?.agentStatus !== "blocked"
    )
      return false;
    return EXIT_DIALOG_RE.test(this.port.readVisible(target));
  }
  resolve(): TargetLiveness | null {
    return this.target ? this.port.readTargetLiveness(this.target) : null;
  }
  send(text: string): SendResult {
    const target = this.target;
    if (!target)
      return {
        ok: false,
        reason: "agent-vanished",
        attempts: 1,
        trace: [{ attempt: 1, stage: "alive", ms: 0, result: "gone" }],
      };
    return isTurnlessCommand(text)
      ? this.sendVerifyBoxCleared(text, target)
      : this.sendVerifyWorking(text, target);
  }
  clearPrompt(): SendResult {
    return this.send("/clear");
  }
  private sendVerifyBoxCleared(rawCommand: string, target: string): SendResult {
    const { agentGone } = this.port.vocabulary;
    const command = rawCommand.endsWith(" ") ? rawCommand : `${rawCommand} `;
    const terminating = TERMINATING_SLASH_COMMANDS.includes(command.trim());
    let attempts = 0;
    const trace: TraceEntry[] = [];
    const mark = (
      attempt: number,
      stage: StageId,
      startedAt: number,
      result: TraceResult,
    ) => trace.push({ attempt, stage, ms: Date.now() - startedAt, result });
    const goneAfterSend = (at: TargetLiveness | null) =>
      terminating && hasEnteredRound(trace) && isAgentGone(at);
    let exitDialogEnters = 0;
    const awaitExitAfterBoxCleared = (attempt: number): SendResult | null => {
      const t = this.timings;
      const startedAt = Date.now();
      const deadline = startedAt + t.exitDialogGoneTimeoutMs;
      while (true) {
        const at = this.resolve();
        if (isAgentGone(at))
          return {
            ok: true,
            attempts: attempt,
            trace,
            evidence: agentGone,
          };
        if (
          exitDialogEnters < EXIT_DIALOG_MAX_ENTERS &&
          this.isExitDialogOpen(at, target)
        ) {
          const dialogStartedAt = Date.now();
          this.port.pressKey(target, "enter");
          exitDialogEnters++;
          const gone = this.waitAgentGone(t.exitDialogGoneTimeoutMs);
          mark(attempt, "dialog", dialogStartedAt, gone ? "ok" : "timeout");
          return gone
            ? {
                ok: true,
                attempts: attempt,
                trace,
                evidence: agentGone,
              }
            : null;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          mark(attempt, "dialog", startedAt, "timeout");
          return null;
        }
        sleepSync(Math.min(remaining, t.inputReadyPollMs));
      }
    };
    for (let attempt = 1; attempt <= SEND_MAX_ATTEMPTS; attempt++) {
      attempts = attempt;
      const aliveStartedAt = Date.now();
      const at = this.resolve();
      if (goneAfterSend(at))
        return {
          ok: true,
          attempts,
          trace,
          evidence: agentGone,
        };
      if (!at) {
        mark(attempt, "alive", aliveStartedAt, "gone");
        return vanishedResult(trace, attempts);
      }
      mark(attempt, "alive", aliveStartedAt, "ok");
      const t = this.timings;
      if (
        terminating &&
        exitDialogEnters < EXIT_DIALOG_MAX_ENTERS &&
        hasEnteredRound(trace) &&
        this.isExitDialogOpen(at, target)
      ) {
        const dialogStartedAt = Date.now();
        this.port.pressKey(target, "enter");
        exitDialogEnters++;
        const gone = this.waitAgentGone(t.exitDialogGoneTimeoutMs);
        mark(attempt, "dialog", dialogStartedAt, gone ? "ok" : "timeout");
        if (gone)
          return {
            ok: true,
            attempts,
            trace,
            evidence: agentGone,
          };
        continue;
      }
      const boxStartedAt = Date.now();
      const body = this.pollBox(target, t.boxReadyTimeoutMs, (b) => b !== null);
      if (body === null) {
        mark(attempt, "box", boxStartedAt, "timeout");
        continue;
      }
      if (body === "") {
        mark(attempt, "box", boxStartedAt, "ok");
        const typeStartedAt = Date.now();
        this.port.typeTextThenEnter(target, command);
        mark(attempt, "type", typeStartedAt, "ok");
        const enterStartedAt = Date.now();
        sleepSync(t.slashSubmitFloorMs);
        if (this.pollBox(target, t.landingTimeoutMs, (b) => b === "") === "") {
          mark(attempt, "enter", enterStartedAt, "ok");
          if (!terminating)
            return {
              ok: true,
              attempts,
              trace,
              evidence: "claude-box-cleared",
            };
          const exited = awaitExitAfterBoxCleared(attempt);
          if (exited) return exited;
          break;
        }
        mark(attempt, "enter", enterStartedAt, "timeout");
        continue;
      }
      if (matchOwnBody({ body, truncated: false }, [command]).kind === "same") {
        mark(attempt, "box", boxStartedAt, "ok");
        const enterStartedAt = Date.now();
        this.port.pressKey(target, "enter");
        if (this.pollBox(target, t.landingTimeoutMs, (b) => b === "") === "") {
          mark(attempt, "enter", enterStartedAt, "ok");
          if (!terminating)
            return {
              ok: true,
              attempts,
              trace,
              evidence: "claude-box-cleared",
            };
          const exited = awaitExitAfterBoxCleared(attempt);
          if (exited) return exited;
          break;
        }
        mark(attempt, "enter", enterStartedAt, "timeout");
        continue;
      }
      mark(attempt, "box", boxStartedAt, "foreign");
      break;
    }
    if (terminating && hasEnteredRound(trace) && isAgentGone(this.resolve()))
      return {
        ok: true,
        attempts,
        trace,
        evidence: agentGone,
      };
    const box = this.port.readBox(target);
    const { agentStatus: lastAgentStatus, diagnostics } =
      this.port.readTerminalSnapshot(target);
    return {
      ok: false,
      reason: "unverified",
      verify: "claude-box-cleared",
      attempts,
      trace,
      sendVerdict: classifyVerdict(
        "claude-box-cleared",
        trace,
        box,
        lastAgentStatus,
        false,
        command,
      ),
      lastAgentStatus,
      boxBody: box?.body ?? null,
      visibleScreen: this.visibleScreen(),
      ...diagnostics,
    };
  }
  private sendVerifyWorking(sendText: string, target: string): SendResult {
    const chunks = splitChunks(sendText, SEND_CHUNK_MAX_BYTES);
    let attempts = 0;
    const { agentWorking } = this.port.vocabulary;
    let verify: SendVerify = agentWorking;
    const trace: TraceEntry[] = [];
    const mark = (
      attempt: number,
      stage: StageId,
      startedAt: number,
      result: TraceResult,
    ) => trace.push({ attempt, stage, ms: Date.now() - startedAt, result });
    for (let attempt = 1; attempt <= SEND_MAX_ATTEMPTS; attempt++) {
      attempts = attempt;
      const aliveStartedAt = Date.now();
      const at = this.resolve();
      if (!at) {
        mark(attempt, "alive", aliveStartedAt, "gone");
        return vanishedResult(trace, attempts);
      }
      mark(attempt, "alive", aliveStartedAt, "ok");
      const t = this.timings;
      verify =
        at.agentStatus === "working" ? "claude-box-cleared" : agentWorking;
      const submitted = () =>
        verify === "claude-box-cleared"
          ? this.pollBox(target, t.landingTimeoutMs, (b) => b === "") === ""
          : this.port.waitWorking(target, SEND_VERIFY_TIMEOUT_MS);
      const evidence: SendEvidence = verify;
      const boxStartedAt = Date.now();
      const box = this.pollBoxRead(
        target,
        t.boxReadyTimeoutMs,
        (b) => b !== null,
      );
      if (box === null) {
        mark(attempt, "box", boxStartedAt, "timeout");
        continue;
      }
      let from = 0;
      if (box.body !== "") {
        const m = matchOwnBody(box, chunks);
        if (m.kind === "foreign") {
          mark(attempt, "box", boxStartedAt, "foreign");
          break;
        }
        if (m.kind === "partial") {
          mark(attempt, "box", boxStartedAt, "partial");
          break;
        }
        if (m.kind === "same") {
          mark(attempt, "box", boxStartedAt, "ok");
          const enterStartedAt = Date.now();
          this.port.pressKey(target, "enter");
          if (submitted()) {
            mark(attempt, "enter", enterStartedAt, "ok");
            return { ok: true, attempts, trace, evidence };
          }
          mark(attempt, "enter", enterStartedAt, "timeout");
          continue;
        }
        from = m.landed;
      }
      mark(attempt, "box", boxStartedAt, "ok");
      const typeStartedAt = Date.now();
      let typed: TraceResult = chunks.length === 0 ? "timeout" : "ok";
      for (let k = from; k < chunks.length; k++) {
        this.port.typeText(target, chunks[k]);
        const want = k + 1;
        const landed = this.pollBoxRead(target, t.landingTimeoutMs, (b) => {
          if (b === null || b.body === "") return false;
          const m = matchOwnBody(b, chunks);
          return want === chunks.length
            ? m.kind === "same"
            : m.kind === "prefix" && m.landed === want;
        });
        if (landed === null || landed.body === "") {
          typed = "timeout";
          break;
        }
        const m = matchOwnBody(landed, chunks);
        if (m.kind === "partial" || m.kind === "foreign") {
          typed = "partial";
          break;
        }
        if (m.kind === "prefix" && m.landed < want) {
          typed = "timeout";
          break;
        }
      }
      mark(attempt, "type", typeStartedAt, typed);
      if (typed === "partial") break;
      if (typed !== "ok") continue;
      const enterStartedAt = Date.now();
      this.port.pressKey(target, "enter");
      if (submitted()) {
        mark(attempt, "enter", enterStartedAt, "ok");
        return { ok: true, attempts, trace, evidence };
      }
      mark(attempt, "enter", enterStartedAt, "timeout");
    }
    let lateWorking = false;
    if (verify !== "claude-box-cleared") {
      const graceStartedAt = Date.now();
      lateWorking = this.port.waitWorking(target, SEND_GRACE_MS);
      trace.push({
        stage: "grace",
        ms: Date.now() - graceStartedAt,
        result: lateWorking ? "ok" : "timeout",
      });
    }
    const box = this.port.readBox(target);
    const { agentStatus: lastAgentStatus, diagnostics } =
      this.port.readTerminalSnapshot(target);
    return {
      ok: false,
      reason: "unverified",
      verify,
      attempts,
      trace,
      sendVerdict: classifyVerdict(
        verify,
        trace,
        box,
        lastAgentStatus,
        lateWorking,
        sendText,
      ),
      lastAgentStatus,
      boxBody: box?.body ?? null,
      visibleScreen: this.visibleScreen(),
      ...diagnostics,
    };
  }
  visibleScreen(): string {
    return this.target ? this.port.readVisible(this.target) : "";
  }
}
