import type { HerdrPort, ScreenDetection } from "./herdr-adapter.js";
import type { Multiplexer } from "./multiplexer-port.js";
import type { RexPort } from "./rex-adapter.js";
import { describe, expect, it } from "vitest";
import { execNg, execOk, fakeLaunchPort, fixedBox } from "./__tests__/fakes.js";
import { runWithAnyCwd as run } from "./__tests__/run-cli.js";
import { useVirtualClock } from "./__tests__/virtual-clock.js";
import { sleepSync } from "./command-exec.js";
import { herdrMultiplexerPort } from "./herdr-multiplexer-port.js";
import { RexAdapter } from "./rex-adapter.js";
import { rexMultiplexerPort } from "./rex-multiplexer-port.js";
import { AgentSender, inputReadyGate, isTurnlessCommand } from "./sender.js";
import { SEND_MAX_ATTEMPTS } from "./stages.js";

const clock = useVirtualClock();
const EXIT_DIALOG = "Background work is running\n❯ Exit and stop tasks";
class Screen {
  box: string | null = "";
  status: string | null = "idle";
  launching = false;
  present = true;
  visible = "";
  exitDialogOpen = false;
  exitDialogStatus: Record<Multiplexer, string> = {
    herdr: "blocked",
    rex: "done",
  };
  serverDown = false;
  sessionMissing = false;
  unresolvable = false;
  ops: string[] = [];
  constructor(
    private readonly on: {
      submit?: (s: Screen, text: string) => void;
      escape?: (s: Screen) => void;
    } = {},
  ) {}
  openExitDialog() {
    this.exitDialogOpen = true;
    this.visible = EXIT_DIALOG;
  }
  statusOn(multiplexer: Multiplexer): string | null {
    if (!this.present) return null;
    return this.exitDialogOpen
      ? this.exitDialogStatus[multiplexer]
      : this.status;
  }
  type(text: string) {
    this.ops.push(`type ${text}`);
    if (this.box !== null) this.box += text;
  }
  key(k: "enter" | "escape") {
    this.ops.push(k);
    if (k === "escape") return this.on.escape?.(this);
    const text = this.box ?? "";
    if (this.on.submit) return this.on.submit(this, text);
    this.box = "";
    if (!isTurnlessCommand(text.trim())) this.status = "working";
  }
}
const screenWith = (fields: Partial<Screen>) => (): Screen =>
  Object.assign(new Screen(), fields);
const exitDialogScreen = () =>
  new Screen({
    submit: (s) => {
      if (s.exitDialogOpen) {
        s.box = null;
        s.present = false;
        return;
      }
      s.box = "";
      s.openExitDialog();
    },
  });
const TARGET = "target-1";
function commonReads(s: Screen, multiplexer: Multiplexer) {
  const waitFor = (states: string[]) => (_target: string, ms: number) => {
    const status = s.statusOn(multiplexer);
    if (status !== null && states.includes(status)) return true;
    sleepSync(ms);
    return false;
  };
  return {
    waitIdle: waitFor(["idle", "done"]),
    waitIdleOrBlocked: waitFor(["idle", "done", "blocked"]),
    waitWorking: waitFor(["working"]),
    readVisible: () => s.visible,
    ...fixedBox(() => s.box),
  };
}
function herdrPort(s: Screen): HerdrPort {
  return {
    ...fakeLaunchPort(),
    ...commonReads(s, "herdr"),
    agentGet: () => {
      if (!s.present || s.unresolvable || s.serverDown) return null;
      if (s.launching) return { agent: "claude" };
      const status = s.statusOn("herdr");
      return status === null
        ? { pane_id: TARGET, agent_status: "unknown" }
        : { pane_id: TARGET, agent: "claude", agent_status: status };
    },
    agentExplain: () => (s.present ? ({} as ScreenDetection) : null),
    agentSendKeys: (_target, key) => s.key(key === "esc" ? "escape" : "enter"),
    paneSendText: (_target, text) => s.type(text),
    paneRun: (_target, text) => {
      if (text.startsWith("echo ")) return;
      s.type(text);
      s.key("enter");
    },
    probeServer: () =>
      s.serverDown
        ? { status: "down", stderr: "no server" }
        : { status: "up", stderr: "" },
    tabCreate: () => ({ ok: true, tabId: "tab-1", paneId: TARGET }),
  };
}
function rexPort(s: Screen): RexPort {
  return {
    ...commonReads(s, "rex"),
    blockGet: () => {
      if (!s.present) return null;
      const status = s.statusOn("rex");
      return {
        block_id: TARGET,
        agent_status: status,
        record: status === null ? null : { state: status },
      };
    },
    blockSendKey: (_target, key) =>
      s.key(key === "escape" ? "escape" : "enter"),
    blockSendText: (_target, text) => s.type(text),
    blockSendTextThenEnter: (_target, text) => {
      s.type(text);
      s.key("enter");
    },
    resolveBlockId: () => {
      if (s.serverDown)
        return { ok: false, serverDown: true, stderr: "no server" };
      if (s.unresolvable)
        return { ok: false, serverDown: false, stderr: "none" };
      return { ok: true, block: TARGET };
    },
    listSessions: () => ({ ok: true, sessions: [{ session_id: "main" }] }),
    runClaudeInNewBlock: () =>
      s.serverDown
        ? { ok: false, serverDown: true, stderr: "no server" }
        : { ok: true, block: TARGET },
  };
}
const TIMINGS = {
  pollIntervalMs: 1,
  boxReadyTimeoutMs: 30,
  landingTimeoutMs: 30,
  slashSubmitFloorMs: 4,
  exitDialogGoneTimeoutMs: 20,
  inputReadyPollMs: 1,
  inputReadyTimeoutMs: 300,
  idleProbeSliceMs: 1,
  rcConnectTimeoutMs: 30,
  interstitialSettleMs: 5,
};
type Json = Record<string, unknown>;
type TraceRow = {
  attempt?: number;
  stage: string;
  result: string;
};
const traceLines = (trace: unknown) =>
  (trace as TraceRow[]).map((e) => `${e.attempt ?? ""} ${e.stage}:${e.result}`);
function withoutElapsedTime(result: object): Json {
  const { elapsedMs: _elapsedMs, trace, ...rest } = result as Json;
  return {
    ...rest,
    ...(trace === undefined ? {} : { trace: traceLines(trace) }),
  };
}
const COMMON_VALUES = new Map<string, string>(
  [
    herdrMultiplexerPort(herdrPort(new Screen())),
    rexMultiplexerPort(rexPort(new Screen())),
  ].flatMap(({ vocabulary }) => [
    [vocabulary.agentWorking, "agent-working"] as const,
    [vocabulary.agentGone, "agent-gone"] as const,
  ]),
);
const DIAGNOSTICS_KEY = { herdr: "detection", rex: "programStatus" } as const;
const DESTINATION_KEYS = {
  herdr: ["target", "pane"],
  rex: ["block"],
} as const satisfies Record<Multiplexer, readonly string[]>;
function commonShape(result: object, multiplexer: Multiplexer): Json {
  const toCommonValue = (v: unknown): unknown => {
    if (typeof v === "string") return COMMON_VALUES.get(v) ?? v;
    if (Array.isArray(v)) return v.map(toCommonValue);
    if (v !== null && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => [k, toCommonValue(x)]),
      );
    return v;
  };
  return Object.fromEntries(
    Object.entries(withoutElapsedTime(result)).map(([k, v]) => {
      if (k === DIAGNOSTICS_KEY[multiplexer]) return ["diagnostics", "present"];
      if ((DESTINATION_KEYS[multiplexer] as readonly string[]).includes(k))
        return ["destination", v];
      return [k, toCommonValue(v)];
    }),
  );
}
type Scenario = {
  name: string;
  screen: () => Screen;
  herdrDiffers?: Json;
};
function expectHerdrToMatchRex(
  results: {
    herdr: object;
    rex: object;
  },
  herdrDiffers: Json = {},
) {
  expect(commonShape(results.herdr, "herdr")).toEqual({
    ...commonShape(results.rex, "rex"),
    ...herdrDiffers,
  });
}
type SendScenario = Scenario & {
  text: string;
};
const HERDR_CANNOT_READ_BOX_WITHOUT_CLAUDE: Json = {
  reason: "unverified",
  verify: "agent-working",
  sendVerdict: "unreadable",
  attempts: SEND_MAX_ATTEMPTS,
  trace: [
    ...Array.from({ length: SEND_MAX_ATTEMPTS }, (_, i) => [
      `${i + 1} alive:ok`,
      `${i + 1} box:timeout`,
    ]).flat(),
    " grace:timeout",
  ],
  lastAgentStatus: "unknown",
  boxBody: null,
  visibleScreen: "",
  diagnostics: "present",
};
const SEND_SCENARIOS: SendScenario[] = [
  {
    name: "空の box へ送って working になる",
    text: "hello",
    screen: () => new Screen(),
  },
  {
    name: "Enter が 1 回無視される",
    text: "hello",
    screen: () => {
      let ignored = false;
      return new Screen({
        submit: (s) => {
          if (!ignored) {
            ignored = true;
            return;
          }
          s.box = "";
          s.status = "working";
        },
      });
    },
  },
  {
    name: "別内容が残っている",
    text: "hello",
    screen: screenWith({ box: "書きかけの下書き" }),
  },
  {
    name: "本文の途中だけが残る",
    text: "hello world",
    screen: () =>
      new Screen({
        submit: (s) => {
          s.box = "lo world";
        },
      }),
  },
  {
    name: "宛先が消えている",
    text: "hello",
    screen: screenWith({ present: false }),
  },
  {
    name: "Enter の後に宛先が消える",
    text: "hello",
    screen: () =>
      new Screen({
        submit: (s) => {
          s.present = false;
        },
      }),
  },
  {
    name: "/clear は box クリアで確かめる",
    text: "/clear",
    screen: () => new Screen(),
  },
  {
    name: "/exit で claude が居なくなる",
    text: "/exit",
    screen: () =>
      new Screen({
        submit: (s) => {
          s.box = null;
          s.present = false;
        },
      }),
  },
  {
    name: "/exit で done のまま exit ダイアログが開き、Enter で終了する",
    text: "/exit",
    screen: exitDialogScreen,
  },
  {
    name: "/exit の exit ダイアログが Enter でも閉じない",
    text: "/exit",
    screen: () =>
      new Screen({
        submit: (s) => {
          s.box = "";
          s.openExitDialog();
        },
      }),
    herdrDiffers: { lastAgentStatus: "blocked" },
  },
  {
    name: "/exit の後に records だけが空になる",
    text: "/exit",
    screen: () =>
      new Screen({
        submit: (s) => {
          s.box = "";
          s.status = null;
        },
      }),
  },
  {
    name: "records が空 (claude が居ないブロック)",
    text: "hello",
    screen: screenWith({ status: null, box: null }),
    herdrDiffers: HERDR_CANNOT_READ_BOX_WITHOUT_CLAUDE,
  },
  {
    name: "送信前から working (ターンの実行中)",
    text: "hello",
    screen: screenWith({ status: "working" }),
  },
  {
    name: "submit しても working にならない",
    text: "hello",
    screen: () =>
      new Screen({
        submit: (s) => {
          s.box = "";
        },
      }),
  },
];
describe("送信のシナリオ", () => {
  const sendOnHerdr = (s: Screen, text: string) =>
    new AgentSender(herdrMultiplexerPort(herdrPort(s)), TARGET, TIMINGS).send(
      text,
    );
  const sendOnRex = (s: Screen, text: string) =>
    new AgentSender(rexMultiplexerPort(rexPort(s)), TARGET, TIMINGS).send(text);
  it.each(SEND_SCENARIOS)("$name", ({ text, screen, herdrDiffers }) => {
    const onRex = screen();
    const onHerdr = screen();
    const rex = sendOnRex(onRex, text);
    const herdr = sendOnHerdr(onHerdr, text);
    expect({
      result: withoutElapsedTime(rex),
      ops: onRex.ops,
    }).toMatchSnapshot();
    expectHerdrToMatchRex({ herdr, rex }, herdrDiffers);
    expect(onHerdr.ops).toEqual(onRex.ops);
  });
  it("herdr は exit ダイアログの文言があっても、done のままなら Enter を送らない", () => {
    const s = exitDialogScreen();
    s.exitDialogStatus.herdr = "done";
    expect(sendOnHerdr(s, "/exit")).toMatchObject({
      ok: false,
      reason: "unverified",
      sendVerdict: "submitted-late",
      lastAgentStatus: "done",
    });
    expect(s.ops).toEqual(["type /exit ", "enter"]);
  });
  it("rex は exit ダイアログの文言があれば、blocked でも Enter を送る", () => {
    const s = exitDialogScreen();
    s.exitDialogStatus.rex = "blocked";
    expect(sendOnRex(s, "/exit")).toMatchObject({
      ok: true,
      evidence: "rex-program-gone",
    });
    expect(s.ops).toEqual(["type /exit ", "enter", "enter"]);
  });
});
const GATE_SCENARIOS: (Scenario & {
  detectInterstitial: boolean;
})[] = [
  {
    name: "入力を受け付ける",
    detectInterstitial: false,
    screen: () => new Screen(),
  },
  {
    name: "box が描かれない",
    detectInterstitial: false,
    screen: screenWith({ box: null }),
  },
  {
    name: "/rc connecting… が消えない (fail-open)",
    detectInterstitial: false,
    screen: screenWith({ visible: "/rc connecting…" }),
  },
  {
    name: "MCP ダイアログを escape で通す",
    detectInterstitial: true,
    screen: () => {
      const s = new Screen({
        escape: (x) => {
          x.status = "idle";
          x.visible = "";
        },
      });
      s.status = "blocked";
      s.visible = "New MCP server found in this project: x";
      return s;
    },
  },
  {
    name: "trust ダイアログで止まる",
    detectInterstitial: true,
    screen: screenWith({
      status: "blocked",
      visible:
        "Quick safety check: Is this a project you created or one you trust?\n❯ Yes, I trust this folder",
    }),
  },
  {
    name: "records が空のまま",
    detectInterstitial: false,
    screen: screenWith({ status: null }),
  },
  {
    name: "ブロックが無い",
    detectInterstitial: false,
    screen: screenWith({ present: false }),
  },
  {
    name: "idle にならない",
    detectInterstitial: false,
    screen: screenWith({ status: "working" }),
  },
];
describe("入力受付 gate のシナリオ", () => {
  it.each(GATE_SCENARIOS)(
    "$name",
    ({ screen, detectInterstitial, herdrDiffers }) => {
      const onRex = screen();
      const onHerdr = screen();
      const gate = (port: Parameters<typeof inputReadyGate>[0]) =>
        inputReadyGate(
          port,
          TARGET,
          Date.now() + 50,
          detectInterstitial,
          TIMINGS,
        );
      const rex = gate(rexMultiplexerPort(rexPort(onRex)));
      const herdr = gate(herdrMultiplexerPort(herdrPort(onHerdr)));
      expect({
        result: withoutElapsedTime(rex),
        ops: onRex.ops,
      }).toMatchSnapshot();
      expectHerdrToMatchRex({ herdr, rex }, herdrDiffers);
      expect(onHerdr.ops).toEqual(onRex.ops);
    },
  );
});
const ROWS = 24;
const RULE = "─".repeat(80);
function fakeRexCommand(s: Screen) {
  const argv: string[][] = [];
  const ok = (out: unknown) => execOk(JSON.stringify(out));
  const terminalContent = () => {
    const box = s.box === null ? [] : [RULE, `❯ ${s.box}`, RULE];
    const lines = [s.visible, ...box, "  status"];
    while (lines.length < ROWS) lines.push("");
    return lines.join("\r\n");
  };
  const exec = (bin: string, args: string[]) => {
    expect(bin).toBe("rex");
    argv.push(args);
    const rest = args.slice(1);
    const command = rest[0] === "block" ? `block ${rest[1]}` : rest[0];
    if (s.serverDown) return execNg("no server", 4);
    if (command === "run") {
      if (s.sessionMissing) return execNg("not found", 3);
      return ok({ window_id: "w", block_ids: [TARGET] });
    }
    if (command === "block inspect" && s.unresolvable) return execNg("none", 3);
    if (!s.present) return execNg("not found", 3);
    if (command === "block inspect") return ok({ block: { block_id: TARGET } });
    if (command === "send") {
      s.type(rest.at(-1) as string);
      return ok({});
    }
    if (command === "send-key") {
      s.key(rest.at(-1) === "escape" ? "escape" : "enter");
      return ok({});
    }
    if (command === "block call") {
      const method = rest[4];
      if (method === "size") return ok({ rows: ROWS, columns: 80 });
      if (method === "format") return ok({ content: terminalContent() });
      if (method === "program_status")
        return ok({
          records:
            s.status === null ? [] : [{ state: s.status, app: "claude-code" }],
        });
    }
    throw new Error(`unmocked rex call: ${args.join(" ")}`);
  };
  return { exec, argv };
}
type CliScenario = {
  name: string;
  argv: (multiplexer: Multiplexer) => string[];
  screen?: () => Screen;
  herdrDiffers?: Json | "rex-only";
};
const launch =
  (...rest: string[]) =>
  (multiplexer: Multiplexer) => [
    "launch",
    ...(multiplexer === "rex"
      ? ["--session", "main", "--cwd", "/work/repo", "--label", "issue-1"]
      : [
          "--multiplexer",
          "herdr",
          "--cwd",
          "/work/repo",
          "--agent-name",
          "issue-1",
        ]),
    ...rest,
  ];
const toDestination =
  (command: "send" | "wait-input-ready", ...rest: string[]) =>
  (multiplexer: Multiplexer) => [
    command,
    multiplexer === "rex" ? "--block" : "--agent-name",
    "x",
    ...rest,
  ];
const selfSend =
  (...rest: string[]) =>
  () => ["self-send", ...rest];
const HERDR_UNRESOLVED_AGENT_NAME: Json = {
  agentName: "x",
  destination: undefined,
  stderr: undefined,
};
const CLI_SCENARIOS: CliScenario[] = [
  { name: "launch: 起動だけ", argv: launch("--", "--model", "opus") },
  { name: "launch: 本文を送る", argv: launch("--prompt", "hello\nworld") },
  {
    name: "launch: server に接続できない",
    argv: launch(),
    screen: screenWith({ serverDown: true }),
  },
  {
    name: "launch: セッションが無い",
    argv: launch(),
    screen: screenWith({ sessionMissing: true }),
    herdrDiffers: "rex-only",
  },
  {
    name: "launch: ブロックがすぐ消える",
    argv: launch(),
    screen: screenWith({ present: false }),
  },
  {
    name: "launch: claude が何も報告しない",
    argv: launch(),
    screen: screenWith({ status: null, launching: true }),
  },
  {
    name: "launch: 未 trust の workspace",
    argv: launch(),
    screen: screenWith({
      status: "blocked",
      visible:
        "Quick safety check: Is this a project you created or one you trust?",
    }),
  },
  {
    name: "launch: 本文の送信中にブロックが消える",
    argv: launch("--prompt", "hello"),
    screen: () =>
      new Screen({
        submit: (s) => {
          s.present = false;
        },
      }),
  },
  { name: "send: 平文", argv: toDestination("send", "hello") },
  { name: "send: - で始まる本文", argv: toDestination("send", "--", "-n") },
  { name: "send: /clear", argv: toDestination("send", "/clear") },
  {
    name: "send: 解決できない宛先",
    argv: toDestination("send", "hello"),
    screen: screenWith({ unresolvable: true }),
    herdrDiffers: HERDR_UNRESOLVED_AGENT_NAME,
  },
  {
    name: "send: server に接続できない",
    argv: toDestination("send", "hello"),
    screen: screenWith({ serverDown: true }),
    herdrDiffers: {
      ...HERDR_UNRESOLVED_AGENT_NAME,
      error: "agent-vanished",
      message: undefined,
    },
  },
  {
    name: "send: claude が居ないブロック",
    argv: toDestination("send", "hello"),
    screen: screenWith({ status: null, box: null }),
    herdrDiffers: {
      ...HERDR_CANNOT_READ_BOX_WITHOUT_CLAUDE,
      reason: undefined,
      error: "send-unverified",
      stage: "box",
    },
  },
  {
    name: "send: submit を確認できない",
    argv: toDestination("send", "hello"),
    screen: () => new Screen({ submit: () => {} }),
  },
  { name: "wait-input-ready", argv: toDestination("wait-input-ready") },
  {
    name: "wait-input-ready: 時間切れ",
    argv: toDestination("wait-input-ready", "--timeout", "3000"),
    screen: screenWith({ status: "working" }),
  },
  {
    name: "wait-input-ready: 不正な --timeout と解決できない宛先",
    argv: toDestination("wait-input-ready", "--timeout", "0"),
    screen: screenWith({ unresolvable: true }),
    herdrDiffers: {
      ...HERDR_UNRESOLVED_AGENT_NAME,
      error: "agent-vanished",
      detail: undefined,
    },
  },
  {
    name: "self-send --watch: /rename と /exit",
    argv: selfSend("--watch", "/rename x", "/exit"),
    screen: () =>
      new Screen({
        submit: (s, text) => {
          if (text.trim() === "/exit") s.present = false;
          s.box = "";
        },
      }),
  },
  {
    name: "self-send --watch: ターンが明けない",
    argv: selfSend("--watch", "/exit"),
    screen: screenWith({ status: "working" }),
  },
  {
    name: "self-send --watch: 入力欄に下書きがある",
    argv: selfSend("--watch", "/exit"),
    screen: screenWith({ box: "draft" }),
  },
  { name: "self-send: 起動するだけ", argv: selfSend("/exit") },
];
function countConsecutiveCalls(argv: string[][]): string[] {
  const runs: {
    call: string;
    count: number;
  }[] = [];
  for (const args of argv) {
    const call = JSON.stringify(args);
    const last = runs.at(-1);
    if (last?.call === call) last.count += 1;
    else runs.push({ call, count: 1 });
  }
  return runs.map(({ call, count }) => `${count} x ${call}`);
}
function commonLaunchShape(json: Json): Json {
  const trace = json.trace as TraceRow[];
  const from = trace.findIndex((e) => e.stage === "agent");
  return {
    ok: json.ok,
    error: json.error,
    promptSent: json.promptSent,
    trace: from === -1 ? [] : traceLines(trace.slice(from)),
  };
}
describe("CLI のシナリオ", () => {
  const execute = (
    multiplexer: Multiplexer,
    argv: string[],
    ports: {
      herdr?: HerdrPort;
      rex?: RexPort;
    },
  ) => {
    clock.reset();
    const unexpected = new Proxy({} as HerdrPort & RexPort, {
      get: (_, method) => {
        throw new Error(`${multiplexer} の実行で ${String(method)} を呼んだ`);
      },
    });
    const { exitCode, stdout } = run(argv, {
      herdr: ports.herdr ?? unexpected,
      rex: ports.rex ?? unexpected,
      selfSendEnv: {
        herdrPaneId: multiplexer === "herdr" ? TARGET : null,
        rexBlock: multiplexer === "rex" ? TARGET : null,
        arm: () => {},
      },
    });
    const {
      hint: _hint,
      version: _version,
      recovery: _recovery,
      ...json
    } = JSON.parse(stdout) as Json;
    return { exitCode, json };
  };
  it.each(CLI_SCENARIOS)(
    "$name",
    ({ argv, screen = () => new Screen(), herdrDiffers }) => {
      const command = fakeRexCommand(screen());
      const { exitCode, json } = execute("rex", argv("rex"), {
        rex: new RexAdapter(command.exec),
      });
      expect({
        exitCode,
        argv: countConsecutiveCalls(command.argv),
        json,
      }).toMatchSnapshot();
      if (herdrDiffers === "rex-only") return;
      const onRex = screen();
      const onHerdr = screen();
      const rex = execute("rex", argv("rex"), {
        rex: rexPort(onRex),
      });
      const herdr = execute("herdr", argv("herdr"), {
        herdr: herdrPort(onHerdr),
      });
      if (argv("rex")[0] === "launch")
        expect(commonLaunchShape(herdr.json)).toEqual({
          ...commonLaunchShape(rex.json),
          ...herdrDiffers,
        });
      else
        expectHerdrToMatchRex(
          { herdr: herdr.json, rex: rex.json },
          herdrDiffers,
        );
      expect(herdr.exitCode).toBe(rex.exitCode);
      expect(onHerdr.ops).toEqual(onRex.ops);
    },
  );
});
