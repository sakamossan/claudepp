import type { HerdrPort } from "./herdr-adapter.js";
import type { LaunchedTarget, LaunchFailureResult } from "./launcher.js";
import type { StageId, TraceEntry, TraceResult } from "./stages.js";
import type { LaunchTimings } from "./timings.js";
import { basename } from "node:path";
import {
  PROBE_UNAVAILABLE_MESSAGE,
  SERVER_DOWN_MESSAGE,
  SERVER_PROTOCOL_MISMATCH_MESSAGE,
} from "./herdr-adapter.js";
import { herdrMultiplexerPort } from "./herdr-multiplexer-port.js";
import { launchFailure } from "./launcher.js";

type LaunchDestination =
  | {
      cwd: string;
      paneId?: never;
    }
  | {
      paneId: string;
      cwd?: never;
    };
export type HerdrLaunchRequest = LaunchDestination & {
  agentName?: string;
  claudeArgv?: string[];
};
export type ShellGateResult =
  | {
      ok: true;
      probeCount: number;
      elapsedMs: number;
    }
  | {
      ok: false;
      reason: "timeout" | "probe-unavailable";
      probeCount: number;
      elapsedMs: number;
      visibleScreen: string;
    };
const PROBE_MARKER_PREFIX = "claudepp-shell-ready-";
const PROBE_TYPED_PREFIX = "echo claudepp''-shell-ready-";
let probeSeq = 0;
function probeNonce(): string {
  return `${process.pid.toString(36)}-${(++probeSeq).toString(36)}-${Date.now().toString(36)}`;
}
export function deriveAgentName(paneId: string): string {
  return `claudepp-${paneId.replaceAll(":", "-").toLowerCase()}`;
}
function waitShellReady(
  herdr: HerdrPort,
  paneId: string,
  timings: LaunchTimings,
): ShellGateResult {
  const startedAt = Date.now();
  const deadline = startedAt + timings.shellReadyTimeoutMs;
  const nonce = probeNonce();
  const fail = (
    reason: "timeout" | "probe-unavailable",
    probes: number,
  ): ShellGateResult => ({
    ok: false,
    reason,
    probeCount: probes,
    elapsedMs: Date.now() - startedAt,
    visibleScreen: herdr.paneReadTail(paneId),
  });
  for (let probes = 1; ; probes++) {
    herdr.paneRun(paneId, `${PROBE_TYPED_PREFIX}${nonce}`);
    const remaining = deadline - Date.now();
    const waited =
      remaining > 0
        ? herdr.paneWaitOutput(
            paneId,
            `${PROBE_MARKER_PREFIX}${nonce}`,
            Math.min(timings.shellProbeWaitMs, remaining),
          )
        : "timeout";
    if (waited === "matched") {
      return {
        ok: true,
        probeCount: probes,
        elapsedMs: Date.now() - startedAt,
      };
    }
    if (waited === "unavailable") return fail("probe-unavailable", probes);
    if (Date.now() >= deadline) return fail("timeout", probes);
  }
}
export function launchOnHerdr(
  req: HerdrLaunchRequest,
  herdr: HerdrPort,
  timings: LaunchTimings,
  trace: TraceEntry[],
): LaunchedTarget | LaunchFailureResult {
  const mark = (
    stage: StageId,
    startedAt: number,
    result: TraceResult,
    extra?: Pick<TraceEntry, "probeCount" | "elapsedMs" | "busyRetries">,
  ) => trace.push({ stage, ms: Date.now() - startedAt, result, ...extra });
  const probeStartedAt = Date.now();
  const probe = herdr.probeServer();
  if (probe.status !== "up") {
    mark("probe", probeStartedAt, "failed");
    return probe.status === "protocol-mismatch"
      ? launchFailure("server-protocol-mismatch", "probe", {
          message: SERVER_PROTOCOL_MISMATCH_MESSAGE,
          trace,
        })
      : launchFailure("server-down", "probe", {
          message: SERVER_DOWN_MESSAGE,
          stderr: probe.stderr,
          trace,
        });
  }
  mark("probe", probeStartedAt, "ok");
  let paneId: string;
  if (req.paneId === undefined) {
    const tabStartedAt = Date.now();
    const tab = herdr.tabCreate(req.agentName ?? basename(req.cwd), req.cwd);
    if (!tab.ok) {
      mark("tab", tabStartedAt, "failed");
      return launchFailure("tab-create-failed", "tab", {
        agentName: req.agentName,
        cwd: req.cwd,
        stderr: tab.stderr,
        trace,
      });
    }
    mark("tab", tabStartedAt, "ok");
    paneId = tab.paneId;
  } else {
    paneId = req.paneId;
  }
  const agentName = req.agentName ?? deriveAgentName(paneId);
  const shellStartedAt = Date.now();
  const shell = waitShellReady(herdr, paneId, timings);
  if (!shell.ok) {
    const unavailable = shell.reason === "probe-unavailable";
    const counts = `probeCount=${shell.probeCount}, elapsedMs=${shell.elapsedMs}`;
    mark("shell", shellStartedAt, unavailable ? "unavailable" : "timeout", {
      probeCount: shell.probeCount,
      elapsedMs: shell.elapsedMs,
    });
    return launchFailure("start-failed", "shell", {
      agentName,
      stderr: unavailable
        ? `shell-probe-unavailable: the probe wait for pane ${paneId} returned without waiting (${counts})`
        : `shell-not-ready: pane ${paneId} did not answer the probe handshake (${counts})`,
      probeCount: shell.probeCount,
      visibleScreen: shell.visibleScreen,
      ...(unavailable ? { message: PROBE_UNAVAILABLE_MESSAGE } : {}),
      trace,
    });
  }
  mark("shell", shellStartedAt, "ok", {
    probeCount: shell.probeCount,
    elapsedMs: shell.elapsedMs,
  });
  const startStartedAt = Date.now();
  const start = herdr.agentStart(agentName, paneId, [
    ...(req.claudeArgv ?? []),
  ]);
  if (!start.ok) {
    mark("start", startStartedAt, "failed", {
      busyRetries: start.busyRetries,
    });
    return launchFailure("start-failed", "start", {
      agentName,
      stderr: start.stderr,
      visibleScreen: herdr.paneReadTail(paneId),
      trace,
    });
  }
  mark("start", startStartedAt, start.notReady === true ? "fail-open" : "ok", {
    busyRetries: start.busyRetries,
  });
  return {
    ok: true,
    port: herdrMultiplexerPort(herdr),
    target: paneId,
    destination: { agentName, pane: paneId },
    vanishedBeforeTypingMessage:
      "The target agent disappeared before the body was sent (nothing was typed into the abandoned pane)",
  };
}
