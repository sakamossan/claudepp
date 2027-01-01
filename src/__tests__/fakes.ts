import type { CmdResult, Exec } from "../command-exec.js";
import type {
  HerdrLaunchPort,
  HerdrPort,
  HerdrSendPort,
} from "../herdr-adapter.js";
import type {
  BlockGetResponse,
  RexLaunchPort,
  RexPort,
  RexSendPort,
} from "../rex-adapter.js";
import type { TraceEntry } from "../stages.js";
import type { SessionTimings } from "../timings.js";

export function fakeSendPort(): HerdrSendPort {
  let box = "";
  return {
    agentGet: () => null,
    waitIdle: () => true,
    waitIdleOrBlocked: () => true,
    waitWorking: () => true,
    readVisible: () => "",
    agentExplain: () => null,
    paneRun: () => {
      box = "";
    },
    paneSendText: (_pane: string, text: string) => {
      box += text;
    },
    readBox: () => ({ body: box, truncated: false }),
    readBoxBody: () => box,
    agentSendKeys: () => {
      box = "";
    },
  };
}
export function fixedBox(
  read: () => string | null,
  truncated: () => boolean = () => false,
): Pick<HerdrSendPort, "readBox" | "readBoxBody"> {
  return {
    readBox: () => {
      const body = read();
      return body === null ? null : { body, truncated: truncated() };
    },
    readBoxBody: read,
  };
}
export function fakeLaunchPort(): HerdrLaunchPort {
  return {
    probeServer: () => ({ status: "up", stderr: "" }),
    tabCreate: () => ({ ok: true, tabId: "tab-1", paneId: "w1:p1" }),
    paneWaitOutput: () => "matched",
    paneReadTail: () => "",
    agentStart: () => ({ ok: true, busyRetries: 0 }),
  };
}
export function fakeHerdrPort(over: Partial<HerdrPort> = {}): HerdrPort {
  return {
    ...fakeSendPort(),
    ...fakeLaunchPort(),
    agentGet: () => ({
      agent: "claude",
      agent_status: "idle",
      pane_id: "w1:p1",
    }),
    ...over,
  };
}
export const FAST_TIMINGS: Partial<SessionTimings> = {
  pollIntervalMs: 1,
  boxReadyTimeoutMs: 10,
  landingTimeoutMs: 10,
  slashSubmitFloorMs: 1,
  exitDialogGoneTimeoutMs: 20,
  inputReadyPollMs: 1,
  inputReadyTimeoutMs: 200,
  idleProbeSliceMs: 1,
  interstitialSettleMs: 1,
  readinessPanePollMs: 1,
  shellReadyTimeoutMs: 20,
  shellProbeWaitMs: 5,
};
export const marks = (trace: readonly TraceEntry[]) =>
  trace.map(
    (e) =>
      `${e.attempt === undefined ? "" : `${e.attempt} `}${e.stage}:${e.result}`,
  );
export type ExecRouter = (bin: string, args: string[]) => CmdResult | undefined;
export function fakeExec(router: ExecRouter): Exec {
  return (bin, args) => {
    const r = router(bin, args);
    if (r) return r;
    throw new Error(`unmocked exec call: ${bin} ${args.join(" ")}`);
  };
}
export function execOk(stdout = ""): CmdResult {
  return { code: 0, stdout, stderr: "" };
}
export function execNg(stderr = "", code = 1): CmdResult {
  return { code, stdout: "", stderr };
}
export const BLOCK = "block:00000000-0000-0000-0000-000000000001";
export function blockStatus(
  status: string | null,
  block = BLOCK,
): BlockGetResponse {
  return {
    block_id: block,
    agent_status: status,
    record: status === null ? null : { state: status, app: "claude-code" },
  };
}
export function fakeRexSendPort(): RexSendPort {
  let box = "";
  return {
    blockGet: () => null,
    waitIdle: () => true,
    waitIdleOrBlocked: () => true,
    waitWorking: () => true,
    readVisible: () => "",
    blockSendTextThenEnter: () => {
      box = "";
    },
    blockSendText: (_block: string, text: string) => {
      box += text;
    },
    readBox: () => ({ body: box, truncated: false }),
    readBoxBody: () => box,
    blockSendKey: () => {
      box = "";
    },
  };
}
export function rexSessions(...ids: string[]): Pick<RexPort, "listSessions"> {
  return {
    listSessions: () => ({
      ok: true,
      sessions: ids.map((id) => ({ session_id: id, label: `label-${id}` })),
    }),
  };
}
export function fakeRexLaunchPort(): RexLaunchPort {
  return {
    runClaudeInNewBlock: () => ({ ok: true, block: BLOCK }),
    listSessions: () => ({
      ok: true,
      sessions: [{ session_id: "session:1", label: "main" }],
    }),
  };
}
export function fakeRexPort(over: Partial<RexPort> = {}): RexPort {
  return {
    ...fakeRexSendPort(),
    ...fakeRexLaunchPort(),
    blockGet: () => blockStatus("idle"),
    resolveBlockId: (block: string) => ({ ok: true, block }),
    ...over,
  };
}
export function herdrVanishingAfterEnter(
  pane = "w1:p1",
): Pick<HerdrPort, "agentGet" | "waitWorking"> {
  let alive = true;
  return {
    agentGet: () =>
      alive ? { agent: "claude", agent_status: "idle", pane_id: pane } : null,
    waitWorking: () => {
      alive = false;
      return false;
    },
  };
}
export function rexVanishingAfterEnter(): Pick<
  RexPort,
  "blockGet" | "waitWorking"
> {
  let alive = true;
  return {
    blockGet: () => (alive ? blockStatus("idle") : null),
    waitWorking: () => {
      alive = false;
      return false;
    },
  };
}
