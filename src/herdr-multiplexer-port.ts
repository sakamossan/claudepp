import type { HerdrSendPort } from "./herdr-adapter.js";
import type {
  MultiplexerPort,
  ResolvedDestination,
} from "./multiplexer-port.js";

export function herdrMultiplexerPort(herdr: HerdrSendPort): MultiplexerPort {
  const readAgentStatus = (target: string) =>
    herdr.agentGet(target)?.agent_status ?? null;
  return {
    readTargetLiveness: (target) => {
      const agent = herdr.agentGet(target);
      if (!agent?.pane_id) return null;
      return {
        agentStatus: agent.agent_status ?? null,
        claudeHasLeft: !agent.agent || agent.agent_status === "unknown",
      };
    },
    readLaunchedAgentPhase: (target) => {
      const agent = herdr.agentGet(target);
      if (!agent) return "gone";
      return agent.pane_id === target ? "reporting" : "not-reporting-yet";
    },
    isTargetStillObservable: (target) => herdr.agentExplain(target) !== null,
    readAgentStatus,
    waitIdle: (target, timeoutMs) => herdr.waitIdle(target, timeoutMs),
    waitIdleOrBlocked: (target, timeoutMs) =>
      herdr.waitIdleOrBlocked(target, timeoutMs),
    waitWorking: (target, timeoutMs) => herdr.waitWorking(target, timeoutMs),
    readVisible: (target) => herdr.readVisible(target),
    readBox: (target) => herdr.readBox(target),
    readBoxBody: (target) => herdr.readBoxBody(target),
    pressKey: (target, key) =>
      herdr.agentSendKeys(target, key === "enter" ? "Enter" : "esc"),
    typeText: (target, text) => herdr.paneSendText(target, text),
    typeTextThenEnter: (target, text) => herdr.paneRun(target, text),
    readFailureDiagnostics: (target) => ({
      detection: herdr.agentExplain(target),
    }),
    readTerminalSnapshot: (target) => {
      const agentStatus = readAgentStatus(target);
      return {
        agentStatus,
        diagnostics: { detection: herdr.agentExplain(target) },
      };
    },
    exitDialogRequiresBlockedStatus: true,
    vocabulary: {
      agentWorking: "herdr-agent-working",
      agentGone: "herdr-agent-gone",
    },
  };
}
export function herdrDestination(
  herdr: HerdrSendPort,
  pane: string,
): ResolvedDestination {
  return {
    port: herdrMultiplexerPort(herdr),
    target: pane,
    key: { target: pane },
  };
}
