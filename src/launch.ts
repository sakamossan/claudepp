import type { HerdrPort } from "./herdr-adapter.js";
import type { HerdrLaunchRequest } from "./launch-herdr.js";
import type { RexLaunchRequest } from "./launch-rex.js";
import type { LaunchDestinationKeys, LaunchFailureResult } from "./launcher.js";
import type { RexPort } from "./rex-adapter.js";
import type { TraceEntry } from "./stages.js";
import type { SessionTimings } from "./timings.js";
import { launchOnHerdr } from "./launch-herdr.js";
import { launchOnRex } from "./launch-rex.js";
import { AgentLauncher, launchFailure } from "./launcher.js";
import { pickFailureDiagnostics } from "./multiplexer-port.js";
import {
  AgentSender,
  lastStage,
  snapshotFields,
  UNTRUSTED_WORKSPACE_MESSAGE,
} from "./sender.js";
import { DEFAULT_SESSION_TIMINGS } from "./timings.js";

export type LaunchRequest = (
  | ({
      multiplexer: "herdr";
    } & HerdrLaunchRequest)
  | ({
      multiplexer: "rex";
    } & RexLaunchRequest)
) & {
  prompt?: string;
  claudeArgv?: string[];
};
export type LaunchDeps = {
  herdr: HerdrPort;
  rex: RexPort;
  timings?: Partial<SessionTimings>;
};
export type LaunchSuccess = {
  ok: true;
  promptSent: boolean;
  readyMs: number;
  trace: TraceEntry[];
  attempts?: number;
} & LaunchDestinationKeys;
export type LaunchResult =
  | {
      ok: true;
      value: LaunchSuccess;
    }
  | LaunchFailureResult;
export function runLaunch(req: LaunchRequest, deps: LaunchDeps): LaunchResult {
  const trace: TraceEntry[] = [];
  const timings = { ...DEFAULT_SESSION_TIMINGS, ...deps.timings };
  const launched =
    req.multiplexer === "herdr"
      ? launchOnHerdr(req, deps.herdr, timings, trace)
      : launchOnRex(req, deps.rex, trace);
  if (!launched.ok) return launched;
  const { port, target, destination } = launched;
  const readiness = new AgentLauncher(port, { timings }).waitReadiness(target);
  trace.push(...readiness.trace);
  if (!readiness.ok) {
    if (readiness.kind === "agent-vanished")
      return launchFailure("agent-vanished", readiness.stage, {
        ...destination,
        trace,
      });
    if (readiness.kind === "untrusted-workspace")
      return launchFailure("untrusted-workspace", readiness.stage, {
        ...destination,
        message: UNTRUSTED_WORKSPACE_MESSAGE,
        visibleScreen: readiness.visibleScreen,
        ...pickFailureDiagnostics(readiness),
        trace,
      });
    return launchFailure("launch-timeout", readiness.stage, {
      ...destination,
      timeoutMs: readiness.timeoutMs,
      visibleScreen: readiness.visibleScreen,
      ...pickFailureDiagnostics(readiness),
      trace,
    });
  }
  const readyMs = readiness.elapsedMs;
  const sendText = req.prompt ?? "";
  if (sendText === "") {
    return {
      ok: true,
      value: {
        ok: true,
        ...destination,
        promptSent: false,
        readyMs,
        trace,
      },
    };
  }
  const sender = new AgentSender(port, target, timings);
  const sent = sender.send(sendText);
  trace.push(...sent.trace);
  if (!sent.ok) {
    if (sent.reason !== "unverified") {
      return launchFailure(sent.reason, "alive", {
        ...destination,
        attempts: sent.attempts,
        trace,
        message: sent.message ?? launched.vanishedBeforeTypingMessage,
      });
    }
    return launchFailure("send-unverified", lastStage(sent.trace), {
      ...destination,
      attempts: sent.attempts,
      trace,
      verify: sent.verify,
      sendVerdict: sent.sendVerdict,
      ...snapshotFields(sent),
    });
  }
  return {
    ok: true,
    value: {
      ok: true,
      ...destination,
      promptSent: true,
      attempts: sent.attempts,
      readyMs,
      trace,
    },
  };
}
