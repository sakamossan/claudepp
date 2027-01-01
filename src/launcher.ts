import type { ErrorCode } from "./explain.js";
import type {
  FailureDiagnostics,
  MultiplexerPort,
} from "./multiplexer-port.js";
import type { StageId, TraceEntry, TraceResult } from "./stages.js";
import type { GateTimings, LaunchTimings } from "./timings.js";
import { sleepSync } from "./command-exec.js";
import { pickFailureDiagnostics } from "./multiplexer-port.js";
import { inputReadyGate } from "./sender.js";
import { DEFAULT_SESSION_TIMINGS } from "./timings.js";

export type LaunchReadinessResult =
  | {
      ok: true;
      elapsedMs: number;
      trace: TraceEntry[];
    }
  | ({
      ok: false;
      kind: "agent-vanished" | "launch-timeout" | "untrusted-workspace";
      stage: StageId;
      trace: TraceEntry[];
      timeoutMs?: number;
      visibleScreen?: string;
    } & Partial<FailureDiagnostics>);
export type LaunchedTarget = {
  ok: true;
  port: MultiplexerPort;
  target: string;
  destination: LaunchDestinationKeys;
  vanishedBeforeTypingMessage: string;
};
export type LaunchDestinationKeys =
  | {
      agentName: string;
      pane: string;
      block?: never;
    }
  | {
      block: string;
      agentName?: never;
      pane?: never;
    };
export type LaunchFailure = {
  error: ErrorCode;
  stage: StageId;
} & Record<string, unknown>;
export type LaunchFailureResult = {
  ok: false;
  failure: LaunchFailure;
};
export function launchFailure(
  error: ErrorCode,
  stage: StageId,
  rest: Record<string, unknown>,
): LaunchFailureResult {
  return { ok: false, failure: { error, stage, ...rest } };
}
export type AgentLauncherOptions = {
  timings?: Partial<LaunchTimings & GateTimings>;
};
export class AgentLauncher {
  private readonly timings: LaunchTimings & GateTimings;
  constructor(
    private readonly port: MultiplexerPort,
    opts: AgentLauncherOptions = {},
  ) {
    this.timings = { ...DEFAULT_SESSION_TIMINGS, ...opts.timings };
  }
  waitReadiness(target: string): LaunchReadinessResult {
    const timeoutMs = this.timings.inputReadyTimeoutMs;
    const deadline = Date.now() + timeoutMs;
    let agentMs = 0;
    let idleMs = 0;
    let stage: StageId = "agent";
    const preRows = (result: TraceResult): TraceEntry[] =>
      stage === "agent"
        ? [{ stage: "agent", ms: agentMs, result }]
        : [
            { stage: "agent", ms: agentMs, result: "ok" },
            { stage: "idle", ms: idleMs, result },
          ];
    while (true) {
      if (Date.now() >= deadline) {
        return {
          ok: false,
          kind: "launch-timeout",
          stage,
          trace: preRows("timeout"),
          timeoutMs,
          visibleScreen: this.port.readVisible(target),
        };
      }
      const agentStartedAt = Date.now();
      const phase = this.port.readLaunchedAgentPhase(target);
      agentMs += Date.now() - agentStartedAt;
      if (phase === "gone") {
        stage = "agent";
        return {
          ok: false,
          kind: "agent-vanished",
          stage: "agent",
          trace: preRows("gone"),
        };
      }
      if (phase === "not-reporting-yet") {
        stage = "agent";
        sleepSync(this.timings.readinessPanePollMs);
        agentMs += this.timings.readinessPanePollMs;
        continue;
      }
      stage = "idle";
      const remaining = deadline - Date.now();
      const idleStartedAt = Date.now();
      const settled = this.port.waitIdleOrBlocked(
        target,
        Math.max(remaining, 0),
      );
      idleMs += Date.now() - idleStartedAt;
      if (settled) {
        const gate = inputReadyGate(
          this.port,
          target,
          deadline,
          true,
          this.timings,
          idleMs,
        );
        const agentRow: TraceEntry = {
          stage: "agent",
          ms: agentMs,
          result: "ok",
        };
        if (!gate.ok) {
          const untrusted = gate.reason === "untrusted-workspace";
          return {
            ok: false,
            kind: untrusted ? "untrusted-workspace" : "launch-timeout",
            stage: gate.stage,
            trace: [agentRow, ...gate.trace],
            ...(untrusted ? {} : { timeoutMs }),
            visibleScreen: this.port.readVisible(target),
            ...pickFailureDiagnostics(gate),
          };
        }
        return {
          ok: true,
          elapsedMs: gate.elapsedMs,
          trace: [agentRow, ...gate.trace],
        };
      }
    }
  }
}
