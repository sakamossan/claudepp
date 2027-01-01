import type {
  MultiplexerPort,
  ResolvedDestination,
} from "./multiplexer-port.js";
import type { RexSendPort } from "./rex-adapter.js";

export function rexMultiplexerPort(rex: RexSendPort): MultiplexerPort {
  return {
    readTargetLiveness: (target) => {
      const agentStatus = rex.blockGet(target)?.agent_status;
      return agentStatus ? { agentStatus, claudeHasLeft: false } : null;
    },
    readLaunchedAgentPhase: (target) => {
      const got = rex.blockGet(target);
      if (!got) return "gone";
      return got.agent_status === null ? "not-reporting-yet" : "reporting";
    },
    isTargetStillObservable: (target) => rex.blockGet(target) !== null,
    readAgentStatus: (target) => rex.blockGet(target)?.agent_status ?? null,
    waitIdle: (target, timeoutMs) => rex.waitIdle(target, timeoutMs),
    waitIdleOrBlocked: (target, timeoutMs) =>
      rex.waitIdleOrBlocked(target, timeoutMs),
    waitWorking: (target, timeoutMs) => rex.waitWorking(target, timeoutMs),
    readVisible: (target) => rex.readVisible(target),
    readBox: (target) => rex.readBox(target),
    readBoxBody: (target) => rex.readBoxBody(target),
    pressKey: (target, key) => rex.blockSendKey(target, key),
    typeText: (target, text) => rex.blockSendText(target, text),
    typeTextThenEnter: (target, text) =>
      rex.blockSendTextThenEnter(target, text),
    readFailureDiagnostics: (target) => ({
      programStatus: rex.blockGet(target)?.record ?? null,
    }),
    readTerminalSnapshot: (target) => {
      const got = rex.blockGet(target);
      return {
        agentStatus: got?.agent_status ?? null,
        diagnostics: { programStatus: got?.record ?? null },
      };
    },
    exitDialogRequiresBlockedStatus: false,
    vocabulary: {
      agentWorking: "rex-program-working",
      agentGone: "rex-program-gone",
    },
  };
}
export function rexDestination(
  rex: RexSendPort,
  block: string,
): ResolvedDestination {
  return { port: rexMultiplexerPort(rex), target: block, key: { block } };
}
