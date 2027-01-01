import type { LaunchedTarget, LaunchFailureResult } from "./launcher.js";
import type { RexCommandFailure, RexPort } from "./rex-adapter.js";
import type { TraceEntry } from "./stages.js";
import { basename } from "node:path";
import { launchFailure } from "./launcher.js";
import { REX_SERVER_DOWN_MESSAGE } from "./rex-adapter.js";
import { rexMultiplexerPort } from "./rex-multiplexer-port.js";

export type RexLaunchRequest = {
  cwd: string;
  session?: string;
  label?: string;
  claudeArgv?: string[];
};
export function launchOnRex(
  req: RexLaunchRequest,
  rex: RexPort,
  trace: TraceEntry[],
): LaunchedTarget | LaunchFailureResult {
  const label = req.label ?? basename(req.cwd);
  const runStartedAt = Date.now();
  const failed = (r: RexCommandFailure, session: string | undefined) => {
    trace.push({
      stage: "run",
      ms: Date.now() - runStartedAt,
      result: "failed",
    });
    return r.serverDown
      ? launchFailure("server-down", "run", {
          message: REX_SERVER_DOWN_MESSAGE,
          stderr: r.stderr,
          trace,
        })
      : launchFailure("start-failed", "run", {
          session,
          cwd: req.cwd,
          label,
          stderr: r.stderr,
          trace,
        });
  };
  let session = req.session;
  if (session === undefined) {
    const listed = rex.listSessions();
    if (!listed.ok) return failed(listed, session);
    const [only, ...others] = listed.sessions;
    if (only === undefined)
      return launchFailure("usage", "run", {
        detail:
          "launch needs a rex session to put the block in, and there is none. Create one with `rex new <label>`, then fire again",
      });
    if (others.length > 0)
      return launchFailure("usage", "run", {
        detail:
          "launch cannot choose among several rex sessions. Pass one of sessions with --session <session>",
        sessions: listed.sessions,
      });
    session = only.session_id;
  }
  const run = rex.runClaudeInNewBlock(session, label, req.cwd, [
    ...(req.claudeArgv ?? []),
  ]);
  if (!run.ok) return failed(run, session);
  trace.push({ stage: "run", ms: Date.now() - runStartedAt, result: "ok" });
  return {
    ok: true,
    port: rexMultiplexerPort(rex),
    target: run.block,
    destination: { block: run.block },
    vanishedBeforeTypingMessage:
      "The target block's claude disappeared before the body was sent (nothing was typed into the block)",
  };
}
