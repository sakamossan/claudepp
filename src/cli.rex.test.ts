import type { RexPort } from "./rex-adapter.js";
import { basename } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  BLOCK,
  blockStatus,
  fakeHerdrPort,
  fakeRexPort,
  rexSessions,
  rexVanishingAfterEnter,
} from "./__tests__/fakes.js";
import { runWithAnyCwd as run } from "./__tests__/run-cli.js";
import { run as runCli } from "./cli.js";
import { hintFor } from "./explain.js";
import {
  VANISHED_AFTER_ENTER_MESSAGE,
  VANISHED_BEFORE_ENTER_MESSAGE,
} from "./sender.js";
import { CLAUDEPP_VERSION } from "./version.js";

const call = (argv: string[], over: Partial<RexPort> = {}) => {
  const herdr = fakeHerdrPort({
    probeServer: vi.fn(() => ({ status: "up" as const, stderr: "" })),
  });
  const r = run(argv, { herdr, rex: fakeRexPort(over) });
  return { ...r, json: JSON.parse(r.stdout), herdr };
};
describe("claudepp launch --multiplexer", () => {
  it.each([
    ["rex", []],
    ["herdr", ["--multiplexer", "herdr"]],
  ])("%s は存在しない --cwd を渡されると何も起動せず usage", (_, flags) => {
    const runClaudeInNewBlock = vi.fn();
    const tabCreate = vi.fn();
    const r = run(["launch", ...flags, "--cwd", "/no/such/dir"], {
      herdr: fakeHerdrPort({ tabCreate }),
      rex: fakeRexPort({ runClaudeInNewBlock }),
      isDirectory: () => false,
    });
    expect(r.exitCode).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({
      ok: false,
      error: "usage",
      detail: expect.stringContaining("/no/such/dir"),
    });
    expect(runClaudeInNewBlock).not.toHaveBeenCalled();
    expect(tabCreate).not.toHaveBeenCalled();
  });
  it("相対パスの --cwd は絶対パスにして rex へ渡す", () => {
    const runClaudeInNewBlock = vi.fn(() => ({
      ok: true as const,
      block: BLOCK,
    }));
    call(["launch", "--session", "main", "--cwd", "."], {
      runClaudeInNewBlock,
    });
    expect(runClaudeInNewBlock).toHaveBeenCalledWith(
      "main",
      basename(process.cwd()),
      process.cwd(),
      [],
    );
  });
  it("--cwd の検査はデフォルトで実際のファイルシステムを見る", () => {
    const launchIn = (cwd: string) =>
      JSON.parse(
        runCli(["launch", "--cwd", cwd], { rex: fakeRexPort() }).stdout,
      );
    expect(launchIn(import.meta.dirname)).toMatchObject({ ok: true });
    expect(launchIn(`${import.meta.dirname}/no-such`).error).toBe("usage");
    expect(launchIn(import.meta.filename).error).toBe("usage");
  });
  it("省略時は rex で起動し、block と version を返す", () => {
    const runClaudeInNewBlock = vi.fn(() => ({
      ok: true as const,
      block: BLOCK,
    }));
    const { exitCode, json, herdr } = call(
      [
        "launch",
        "--session",
        "main",
        "--cwd",
        "/w",
        "--label",
        "x",
        "--",
        "--model",
        "opus",
      ],
      { runClaudeInNewBlock },
    );
    expect(exitCode).toBe(0);
    expect(json).toMatchObject({
      ok: true,
      block: BLOCK,
      promptSent: false,
      version: CLAUDEPP_VERSION,
    });
    expect(json).not.toHaveProperty("pane");
    expect(runClaudeInNewBlock).toHaveBeenCalledWith("main", "x", "/w", [
      "--model",
      "opus",
    ]);
    expect(herdr.probeServer).not.toHaveBeenCalled();
  });
  it.each([
    ["rex に --pane", ["--pane", "w1:p1"], "--pane"],
    [
      "rex に --agent-name",
      ["--cwd", "/w", "--agent-name", "a"],
      "--agent-name",
    ],
    [
      "herdr に --session",
      ["--multiplexer", "herdr", "--cwd", "/w", "--session", "s"],
      "--session",
    ],
    [
      "herdr に --label",
      ["--multiplexer", "herdr", "--cwd", "/w", "--label", "l"],
      "--label",
    ],
    ["未知のマルチプレクサー", ["--multiplexer", "tmux"], "tmux"],
    ["rex で --cwd なし", ["--session", "s"], "--cwd"],
    ["空文字の --session", ["--cwd", "/w", "--session", ""], "--session"],
    ["空文字の --label", ["--cwd", "/w", "--label", ""], "--label"],
  ])("%s は何も起動せず usage で落ちる", (_, flags, mentioned) => {
    const runClaudeInNewBlock = vi.fn();
    const { exitCode, json, herdr } = call(["launch", ...flags], {
      runClaudeInNewBlock,
    });
    expect(exitCode).toBe(1);
    expect(json).toMatchObject({ ok: false, error: "usage" });
    expect(json.detail).toContain(mentioned);
    expect(runClaudeInNewBlock).not.toHaveBeenCalled();
    expect(herdr.probeServer).not.toHaveBeenCalled();
  });
  it("--session を決められなければ、一覧と recovery を載せた usage を返す", () => {
    const sessions = [
      { session_id: "session:a", label: "a" },
      { session_id: "session:b", label: "b" },
    ];
    const { exitCode, json, stderr } = call(["launch", "--cwd", "/w"], {
      listSessions: () => ({ ok: true, sessions }),
    });
    expect(exitCode).toBe(1);
    expect(json).toMatchObject({
      ok: false,
      error: "usage",
      sessions,
      recovery: expect.stringContaining("claudepp --help"),
      hint: expect.any(String),
    });
    expect(stderr!.split("\n")).toHaveLength(1);
  });
});
describe("--block の宛先", () => {
  it("send はラベルを 1 回だけブロック ID に解決し、block を返す", () => {
    const resolveBlockId = vi.fn(() => ({ ok: true as const, block: BLOCK }));
    const { json } = call(["send", "--block", "x", "hello"], {
      resolveBlockId,
    });
    expect(json).toMatchObject({
      ok: true,
      block: BLOCK,
      evidence: "rex-program-working",
    });
    expect(json).not.toHaveProperty("target");
    expect(resolveBlockId.mock.calls).toEqual([["x"]]);
  });
  it.each(["send", "wait-input-ready"])(
    "%s は解決できない --block を agent-vanished にする",
    (sub) => {
      const { json } = call(
        [sub, "--block", "x", ...(sub === "send" ? ["hello"] : [])],
        {
          resolveBlockId: () => ({
            ok: false,
            serverDown: false,
            stderr: "not found",
          }),
        },
      );
      expect(json).toMatchObject({
        ok: false,
        error: "agent-vanished",
        block: "x",
        stderr: "not found",
      });
    },
  );
  it.each(["send", "wait-input-ready"])(
    "%s は server に接続できなければ server-down (stage は載せない)",
    (sub) => {
      const { json } = call(
        [sub, "--block", "x", ...(sub === "send" ? ["hello"] : [])],
        {
          resolveBlockId: () => ({
            ok: false,
            serverDown: true,
            stderr: "no server",
          }),
        },
      );
      expect(json).toMatchObject({
        ok: false,
        error: "server-down",
        block: "x",
        message: expect.stringContaining("rex server start"),
        stderr: "no server",
      });
      expect(json).not.toHaveProperty("stage");
    },
  );
  it("send は Enter の後にブロックが消えると、受理の可能性を案内する", () => {
    const { json, stderr } = call(
      ["send", "--block", BLOCK, "hello"],
      rexVanishingAfterEnter(),
    );
    expect(json).toMatchObject({
      ok: false,
      error: "agent-vanished-after-enter",
      stage: "alive",
      message: VANISHED_AFTER_ENTER_MESSAGE,
    });
    expect(stderr).not.toContain("nothing was ever typed");
  });
  it("send は本文の入力後、Enter の前にブロックが消えると、Enter を押していないと案内する", () => {
    let alive = true;
    const { json } = call(["send", "--block", BLOCK, "hello"], {
      blockGet: () => (alive ? blockStatus("idle") : null),
      blockSendText: () => {
        alive = false;
      },
    });
    expect(json).toMatchObject({
      ok: false,
      error: "agent-vanished",
      message: VANISHED_BEFORE_ENTER_MESSAGE,
    });
  });
  it.each([
    ["--pane", "w1:p1"],
    ["--agent-name", "a"],
  ])("--block と %s の二重指定は usage", (flag, value) => {
    const { json } = call(["send", "--block", "x", flag, value, "hello"]);
    expect(json).toMatchObject({ ok: false, error: "usage" });
  });
  it("wait-input-ready の失敗は programStatus を載せ、stderr もそれを案内する", () => {
    const { json, stderr } = call(
      ["wait-input-ready", "--block", BLOCK, "--timeout", "10"],
      { waitIdle: () => false },
    );
    expect(json).toMatchObject({
      ok: false,
      error: "not-ready",
      block: BLOCK,
      programStatus: { state: "idle" },
    });
    expect(json).not.toHaveProperty("detection");
    expect(stderr).toContain("jq .programStatus");
  });
  it("--timeout と宛先の両方が不正なら、rex は --timeout、herdr は宛先のエラーを返す", () => {
    const rex = call(["wait-input-ready", "--block", "x", "--timeout", "0"], {
      resolveBlockId: () => ({
        ok: false,
        serverDown: false,
        stderr: "not found",
      }),
    });
    const herdr = call([
      "wait-input-ready",
      "--pane",
      "broken",
      "--timeout",
      "0",
    ]);
    expect(rex.json.detail).toContain("--timeout");
    expect(herdr.json.detail).toContain("--pane");
  });
  it("wait-input-ready は入力を受け付けるブロックに ok と block を返す", () => {
    const { exitCode, json } = call(["wait-input-ready", "--block", BLOCK]);
    expect(exitCode).toBe(0);
    expect(json).toMatchObject({ ok: true, block: BLOCK });
  });
  it("wait-input-ready は idle を待つ間にブロックが消えると not-ready (stage=idle) を返す", () => {
    const { exitCode, json } = call(
      ["wait-input-ready", "--block", BLOCK, "--timeout", "50"],
      { waitIdle: () => false, blockGet: () => null },
    );
    expect(exitCode).toBe(1);
    expect(json).toMatchObject({
      ok: false,
      error: "not-ready",
      stage: "idle",
      programStatus: null,
    });
  });
  it("wait-input-ready --detect-interstitial は trust の画面で untrusted-workspace を返す", () => {
    const { exitCode, json } = call(
      ["wait-input-ready", "--block", BLOCK, "--detect-interstitial"],
      { readVisible: () => "Yes, I trust this folder" },
    );
    expect(exitCode).toBe(1);
    expect(json).toMatchObject({ ok: false, error: "untrusted-workspace" });
  });
  it("send は claude が居ない (records が空の) ブロックへ何も入力しない", () => {
    const blockSendText = vi.fn();
    const blockSendTextThenEnter = vi.fn();
    const blockSendKey = vi.fn();
    const { exitCode, json } = call(["send", "--block", BLOCK, "hello"], {
      blockGet: () => blockStatus(null),
      blockSendText,
      blockSendTextThenEnter,
      blockSendKey,
    });
    expect(exitCode).toBe(1);
    expect(json).toMatchObject({
      ok: false,
      error: "agent-vanished",
      stage: "alive",
      block: BLOCK,
    });
    expect(blockSendText).not.toHaveBeenCalled();
    expect(blockSendTextThenEnter).not.toHaveBeenCalled();
    expect(blockSendKey).not.toHaveBeenCalled();
  });
  it("send-unverified は終了時の画面と状態を載せる", () => {
    const { exitCode, json } = call(["send", "--block", BLOCK, "hello"], {
      waitWorking: () => false,
      readVisible: () => "screen",
    });
    expect(exitCode).toBe(1);
    expect(json).toMatchObject({
      ok: false,
      error: "send-unverified",
      block: BLOCK,
      verify: "rex-program-working",
      lastAgentStatus: "idle",
      visibleScreen: "screen",
      programStatus: { state: "idle" },
    });
  });
  it("- で始まる本文は -- の後ろに置いて --block の宛先へ送れる", () => {
    const box = fakeRexPort();
    const blockSendText = vi.fn(box.blockSendText);
    const { json } = call(["send", "--block", BLOCK, "--", "--model"], {
      ...box,
      blockSendText,
    });
    expect(json).toMatchObject({ ok: true });
    expect(blockSendText.mock.calls).toEqual([[BLOCK, "--model"]]);
  });
});
describe("rex の失敗 JSON の hint", () => {
  const LAUNCH = ["launch", "--cwd", "/w"];
  const WATCH = ["self-send", "--watch", "/clear"];
  const runFails = (serverDown: boolean, stderr: string): Partial<RexPort> => ({
    runClaudeInNewBlock: () => ({ ok: false, serverDown, stderr }),
  });
  const resolveFails = (
    serverDown: boolean,
    stderr: string,
  ): Partial<RexPort> => ({
    resolveBlockId: () => ({ ok: false, serverDown, stderr }),
  });
  const TRUST_SCREEN =
    "Quick safety check: Is this a project you created or one you trust?";
  const cases: {
    name: string;
    argv: string[];
    rex?: Partial<RexPort>;
    herdrPaneId?: string;
    error: string;
  }[] = [
    {
      name: "launch セッション 0 個",
      argv: LAUNCH,
      rex: rexSessions(),
      error: "usage",
    },
    {
      name: "launch セッション複数",
      argv: LAUNCH,
      rex: rexSessions("a", "b"),
      error: "usage",
    },
    {
      name: "launch server に接続できない",
      argv: LAUNCH,
      rex: runFails(true, "connection refused"),
      error: "server-down",
    },
    {
      name: "launch rex run の失敗",
      argv: LAUNCH,
      rex: runFails(false, "no such session"),
      error: "start-failed",
    },
    {
      name: "launch rex が PATH に無い",
      argv: LAUNCH,
      rex: runFails(false, "spawnSync rex ENOENT"),
      error: "start-failed",
    },
    {
      name: "launch 起動したブロックが消えた",
      argv: LAUNCH,
      rex: { blockGet: () => null },
      error: "agent-vanished",
    },
    {
      name: "launch 未 trust の workspace",
      argv: LAUNCH,
      rex: {
        blockGet: () => blockStatus("blocked"),
        readVisible: () => TRUST_SCREEN,
      },
      error: "untrusted-workspace",
    },
    {
      name: "launch 送信を確認できない",
      argv: [...LAUNCH, "--prompt", "hello"],
      rex: { waitWorking: () => false },
      error: "send-unverified",
    },
    {
      name: "send --block を解決できない",
      argv: ["send", "--block", "x", "hello"],
      rex: resolveFails(false, "not found"),
      error: "agent-vanished",
    },
    {
      name: "send server に接続できない",
      argv: ["send", "--block", "x", "hello"],
      rex: resolveFails(true, "no server"),
      error: "server-down",
    },
    {
      name: "send Enter の後にブロックが消えた",
      argv: ["send", "--block", BLOCK, "hello"],
      rex: rexVanishingAfterEnter(),
      error: "agent-vanished-after-enter",
    },
    {
      name: "send claude が居ないブロック",
      argv: ["send", "--block", BLOCK, "hello"],
      rex: { blockGet: () => blockStatus(null) },
      error: "agent-vanished",
    },
    {
      name: "send 送信を確認できない",
      argv: ["send", "--block", BLOCK, "hello"],
      rex: { waitWorking: () => false },
      error: "send-unverified",
    },
    {
      name: "wait-input-ready 予算切れ",
      argv: ["wait-input-ready", "--block", BLOCK, "--timeout", "10"],
      rex: { waitIdle: () => false },
      error: "not-ready",
    },
    {
      name: "self-send 環境変数が両方ある",
      argv: ["self-send", "/exit"],
      herdrPaneId: "w1:p1",
      error: "usage",
    },
    {
      name: "self-send watcher の下書き",
      argv: WATCH,
      rex: { readBoxBody: () => "draft" },
      error: "not-ready",
    },
    {
      name: "self-send watcher の宛先の消滅",
      argv: WATCH,
      rex: { blockGet: () => null },
      error: "agent-vanished",
    },
  ];
  it.each(cases)(
    "$name は $error で、対応する hint と 1 行の stderr を返す",
    ({ argv, rex, herdrPaneId, error }) => {
      const r = run(argv, {
        herdr: fakeHerdrPort(),
        rex: fakeRexPort(rex),
        selfSendEnv: {
          herdrPaneId: herdrPaneId ?? null,
          rexBlock: BLOCK,
          arm: vi.fn(),
        },
      });
      const payload = JSON.parse(r.stdout);
      expect(payload.error).toBe(error);
      expect(payload.hint).toBe(hintFor(payload.error));
      expect(r.stderr).toBeTruthy();
      expect(r.stderr!.split("\n")).toHaveLength(1);
    },
  );
});
