import type { ErrorCode } from "./explain.js";
import type { HerdrSendPort } from "./herdr-adapter.js";
import type { ResolvedDestination } from "./multiplexer-port.js";
import type { RexSendPort } from "./rex-adapter.js";
import type { SendEvidence } from "./sender.js";
import type { StageId } from "./stages.js";
import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { herdrDestination } from "./herdr-multiplexer-port.js";
import { diagnosticsReadingHint } from "./multiplexer-port.js";
import { rexDestination } from "./rex-multiplexer-port.js";
import {
  AgentSender,
  lastStage,
  snapshotFields,
  TERMINATING_SLASH_COMMANDS,
  waitInputAccepting,
} from "./sender.js";
import { SELF_SEND_IDLE_TIMEOUT_MS } from "./stages.js";
import { DEFAULT_SESSION_TIMINGS } from "./timings.js";

export const SELF_SEND_WATCH_FLAG = "--watch";
export function selfSendWatchLog(target: string): string {
  return join(
    tmpdir(),
    `claudepp-self-send-watch-${target.replace(/[^A-Za-z0-9_-]/g, "_")}.log`,
  );
}
export type SelfSendEnv = {
  herdrPaneId: string | null;
  rexBlock: string | null;
  arm: (prompts: string[], logPath: string) => void;
};
const SELF_SEND_GATES = ["idle", "draft"] as const satisfies readonly StageId[];
export type SelfSendResult =
  | {
      ok: true;
      payload: Record<string, unknown>;
    }
  | {
      ok: false;
      error: ErrorCode;
      payload: Record<string, unknown>;
      summary: string;
    };
function selfDestination(
  ports: {
    herdr: HerdrSendPort;
    rex: RexSendPort;
  },
  env: SelfSendEnv,
):
  | ResolvedDestination
  | {
      usage: string;
    } {
  const { herdrPaneId, rexBlock } = env;
  if (herdrPaneId && rexBlock)
    return {
      usage:
        "both $HERDR_PANE_ID and $REX_BLOCK are set, so self-send cannot tell which one this session runs in; unset the one it does not",
    };
  if (herdrPaneId) return herdrDestination(ports.herdr, herdrPaneId);
  if (rexBlock) return rexDestination(ports.rex, rexBlock);
  return {
    usage:
      "not running under a herdr pane or a rex block ($HERDR_PANE_ID and $REX_BLOCK unset); cannot self-send",
  };
}
export function armWatcher(prompts: string[], logPath: string): void {
  const logFd = openSync(logPath, "w");
  spawn(
    process.execPath,
    [
      ...process.execArgv,
      process.argv[1],
      "self-send",
      SELF_SEND_WATCH_FLAG,
      ...prompts,
    ],
    { stdio: ["ignore", logFd, logFd], detached: true },
  ).unref();
  closeSync(logFd);
}
export function selfSend(
  argv: string[],
  ports: {
    herdr: HerdrSendPort;
    rex: RexSendPort;
  },
  env: SelfSendEnv,
): SelfSendResult {
  const destination = selfDestination(ports, env);
  if ("usage" in destination) {
    const detail = destination.usage;
    return { ok: false, error: "usage", payload: { detail }, summary: detail };
  }
  const { port, target, key } = destination;
  const watching = argv[0] === SELF_SEND_WATCH_FLAG;
  const prompts = watching ? argv.slice(1) : argv;
  const notSlash = prompts.find((p) => !p || !p.startsWith("/"));
  if (prompts.length === 0 || notSlash !== undefined) {
    const detail = `self-send takes one or more slash commands (e.g. "/rename [exiting]my-session" "/exit"); got ${prompts.length === 0 ? "no argument" : JSON.stringify(notSlash)}`;
    return { ok: false, error: "usage", payload: { detail }, summary: detail };
  }
  const terminatingAt = prompts.findIndex((p) =>
    TERMINATING_SLASH_COMMANDS.includes(p.trim()),
  );
  if (terminatingAt !== -1 && terminatingAt !== prompts.length - 1) {
    const detail = `a terminating command (${TERMINATING_SLASH_COMMANDS.join(" / ")}) can only come last; got ${JSON.stringify(prompts[terminatingAt])} at ${terminatingAt + 1}/${prompts.length}`;
    return { ok: false, error: "usage", payload: { detail }, summary: detail };
  }
  if (!watching) {
    env.arm(prompts, selfSendWatchLog(target));
    return { ok: true, payload: { ...key, prompts, armed: true } };
  }
  const waitStartedAt = Date.now();
  const settled = waitInputAccepting(
    port,
    target,
    waitStartedAt + SELF_SEND_IDLE_TIMEOUT_MS,
    (ms) => port.waitIdle(target, ms),
    DEFAULT_SESSION_TIMINGS.idleProbeSliceMs,
  );
  if (settled === "timeout") {
    const visibleScreen = port.readVisible(target);
    const diagnostics = port.readFailureDiagnostics(target);
    const reading = diagnosticsReadingHint(diagnostics);
    return {
      ok: false,
      error: "not-ready",
      payload: {
        ...key,
        prompts,
        stage: SELF_SEND_GATES[0],
        timeoutMs: SELF_SEND_IDLE_TIMEOUT_MS,
        elapsedMs: Date.now() - waitStartedAt,
        visibleScreen,
        ...diagnostics,
      },
      summary: `self-send ${target}: not-ready — stage=idle (${Date.now() - waitStartedAt}ms; read ${reading.subject} with ${reading.jq})`,
    };
  }
  const boxBody = port.readBoxBody(target);
  if (boxBody !== "") {
    return {
      ok: false,
      error: "not-ready",
      payload: {
        ...key,
        prompts,
        stage: SELF_SEND_GATES[1],
        boxBody,
      },
      summary: `self-send ${target}: not-ready — stage=draft (nothing was typed because the input box holds a draft)`,
    };
  }
  const sender = new AgentSender(port, target);
  const sent: {
    prompt: string;
    evidence: SendEvidence;
  }[] = [];
  for (const [index, prompt] of prompts.entries()) {
    const result = sender.send(prompt);
    if (result.ok) {
      sent.push({ prompt, evidence: result.evidence });
      continue;
    }
    const failedAt = index + 1;
    const where = `${failedAt}/${prompts.length}`;
    if (result.reason !== "unverified") {
      return {
        ok: false,
        error: result.reason,
        payload: {
          stage: "alive",
          ...key,
          prompts,
          prompt,
          failedAt,
          sent,
          attempts: result.attempts,
          trace: result.trace,
          message: result.message,
        },
        summary: `self-send ${target} ${prompt} (${where}): ${result.reason} — stage=alive — ${result.message ?? "the target could not be resolved and nothing was ever typed"}`,
      };
    }
    const reading = diagnosticsReadingHint(result);
    return {
      ok: false,
      error: "send-unverified",
      payload: {
        stage: lastStage(result.trace),
        ...key,
        prompts,
        prompt,
        failedAt,
        sent,
        attempts: result.attempts,
        trace: result.trace,
        verify: result.verify,
        sendVerdict: result.sendVerdict,
        ...snapshotFields(result),
      },
      summary: `self-send ${target} ${prompt} (${where}): send-unverified — stage=${lastStage(result.trace)} verify=${result.verify} sendVerdict=${result.sendVerdict} lastAgentStatus=${result.lastAgentStatus} attempts=${result.attempts} (read the box / screen dumps and ${reading.subject} with \`| jq -r .boxBody\` / \`| jq -r .visibleScreen\` / ${reading.jq})`,
    };
  }
  return { ok: true, payload: { ...key, prompts, sent } };
}
