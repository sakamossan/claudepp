import type { RexLaunchRequest } from "./launch-rex.js";
import type { RexPort } from "./rex-adapter.js";
import type { TraceEntry } from "./stages.js";
import { describe, expect, it, vi } from "vitest";
import {
  BLOCK,
  blockStatus,
  fakeHerdrPort,
  fakeRexPort,
  FAST_TIMINGS,
  marks,
  rexSessions,
  rexVanishingAfterEnter,
} from "./__tests__/fakes.js";
import { runLaunch } from "./launch.js";
import { AgentLauncher } from "./launcher.js";
import { rexMultiplexerPort } from "./rex-multiplexer-port.js";
import { VANISHED_AFTER_ENTER_MESSAGE } from "./sender.js";

const REQ = {
  multiplexer: "rex" as const,
  session: "main",
  cwd: "/work",
  label: "issue-1",
};
const launch = (
  rex: RexPort,
  req: Partial<RexLaunchRequest> & {
    prompt?: string;
  } = {},
) =>
  runLaunch(
    { ...REQ, ...req },
    { herdr: fakeHerdrPort(), rex, timings: FAST_TIMINGS },
  );
describe("rex の runLaunch", () => {
  it("happy path: run → 入力受付 → 送信まで通って成功 JSON を返す", () => {
    const rex = fakeRexPort();
    const result = launch(rex, { prompt: "hello" });
    expect(result).toEqual({
      ok: true,
      value: {
        ok: true,
        block: BLOCK,
        promptSent: true,
        attempts: 1,
        readyMs: expect.any(Number),
        trace: expect.any(Array),
      },
    });
    expect(result.ok && marks(result.value.trace)).toEqual([
      "run:ok",
      "agent:ok",
      "idle:ok",
      "box:ok",
      "rc:ok",
      "1 alive:ok",
      "1 box:ok",
      "1 type:ok",
      "1 enter:ok",
    ]);
  });
  it("prompt が未指定・空文字なら送信を飛ばして起動だけで完了する", () => {
    for (const prompt of [undefined, ""]) {
      const rex = fakeRexPort({ blockSendText: vi.fn() });
      const result = launch(rex, prompt === undefined ? {} : { prompt });
      expect(result).toMatchObject({
        ok: true,
        value: { block: BLOCK, promptSent: false },
      });
      expect(rex.blockSendText).not.toHaveBeenCalled();
    }
  });
  it("session / label / cwd と claudeArgv を rex run へそのまま渡す (argv は 1 本も足さない)", () => {
    const runClaudeInNewBlock = vi.fn(() => ({
      ok: true as const,
      block: BLOCK,
    }));
    launch(fakeRexPort({ runClaudeInNewBlock }), {
      claudeArgv: ["--remote-control", "[exiting] x"],
    });
    expect(runClaudeInNewBlock).toHaveBeenCalledWith(
      "main",
      "issue-1",
      "/work",
      ["--remote-control", "[exiting] x"],
    );
  });
  it("server に接続できなければ server-down (stage=run)", () => {
    const result = launch(
      fakeRexPort({
        runClaudeInNewBlock: () => ({
          ok: false,
          serverDown: true,
          stderr: "no Rex server is running",
        }),
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      failure: {
        error: "server-down",
        stage: "run",
        stderr: "no Rex server is running",
        message: expect.stringContaining("rex server start"),
      },
    });
    expect(!result.ok && marks(result.failure.trace as TraceEntry[])).toEqual([
      "run:failed",
    ]);
  });
  it("それ以外の rex run の失敗は start-failed (rex の stderr を載せる)", () => {
    const result = launch(
      fakeRexPort({
        runClaudeInNewBlock: () => ({
          ok: false,
          serverDown: false,
          stderr: 'session target "main" not found',
        }),
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      failure: {
        error: "start-failed",
        stage: "run",
        session: "main",
        cwd: "/work",
        label: "issue-1",
        stderr: 'session target "main" not found',
      },
    });
  });
  it("起動したブロックが消えたら agent-vanished (stage=agent)", () => {
    const result = launch(fakeRexPort({ blockGet: () => null }));
    expect(result).toMatchObject({
      ok: false,
      failure: { error: "agent-vanished", stage: "agent", block: BLOCK },
    });
  });
  it("入力受付まで届かなければ launch-timeout (止まった stage と画面を載せる)", () => {
    const result = launch(
      fakeRexPort({
        readBoxBody: () => null,
        readVisible: () => "screen",
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      failure: {
        error: "launch-timeout",
        stage: "box",
        block: BLOCK,
        timeoutMs: FAST_TIMINGS.inputReadyTimeoutMs,
        visibleScreen: "screen",
        programStatus: { state: "idle", app: "claude-code" },
      },
    });
  });
  it("未 trust な workspace は untrusted-workspace で止まり、何も入力しない", () => {
    const blockSendKey = vi.fn();
    const result = launch(
      fakeRexPort({
        blockGet: () => blockStatus("blocked"),
        readVisible: () =>
          "Quick safety check: Is this a project you created or one you trust?\n❯ No, exit\n  Yes, I trust this folder",
        blockSendKey,
      }),
      { prompt: "hello" },
    );
    expect(result).toMatchObject({
      ok: false,
      failure: { error: "untrusted-workspace", stage: "dialog", block: BLOCK },
    });
    expect(!result.ok && "timeoutMs" in result.failure).toBe(false);
    expect(blockSendKey).not.toHaveBeenCalled();
  });
  it("Enter の後にブロックが消えたら agent-vanished-after-enter", () => {
    const result = launch(fakeRexPort(rexVanishingAfterEnter()), {
      prompt: "hello",
    });
    expect(result).toMatchObject({
      ok: false,
      failure: {
        error: "agent-vanished-after-enter",
        stage: "alive",
        block: BLOCK,
        message: VANISHED_AFTER_ENTER_MESSAGE,
      },
    });
  });
  it("送信を確認できなければ誤った成功を返さず send-unverified", () => {
    const result = launch(fakeRexPort({ waitWorking: () => false }), {
      prompt: "hello",
    });
    expect(result).toMatchObject({
      ok: false,
      failure: {
        error: "send-unverified",
        block: BLOCK,
        verify: "rex-program-working",
        sendVerdict: "submitted-unconfirmed",
        lastAgentStatus: "idle",
        programStatus: { state: "idle", app: "claude-code" },
      },
    });
  });
});
describe("--session と --label の省略", () => {
  const omitted = (over: Partial<RexPort>) => {
    const runClaudeInNewBlock = vi.fn(() => ({
      ok: true as const,
      block: BLOCK,
    }));
    const result = runLaunch(
      { multiplexer: "rex", cwd: "/wt/repo/4843" },
      {
        herdr: fakeHerdrPort(),
        rex: fakeRexPort({ runClaudeInNewBlock, ...over }),
        timings: FAST_TIMINGS,
      },
    );
    return { result, runClaudeInNewBlock };
  };
  it("セッションが 1 つならそこへ、cwd のディレクトリ名をラベルにして起動する", () => {
    const { result, runClaudeInNewBlock } = omitted(rexSessions("session:a"));
    expect(result).toMatchObject({ ok: true, value: { block: BLOCK } });
    expect(runClaudeInNewBlock).toHaveBeenCalledWith(
      "session:a",
      "4843",
      "/wt/repo/4843",
      [],
    );
  });
  it("セッションが 0 個なら usage で、rex new での作り方を返す", () => {
    const { result, runClaudeInNewBlock } = omitted(rexSessions());
    expect(result).toMatchObject({
      ok: false,
      failure: { error: "usage", detail: expect.stringContaining("rex new") },
    });
    expect(runClaudeInNewBlock).not.toHaveBeenCalled();
  });
  it("セッションが 2 つ以上なら usage で、一覧を返す", () => {
    const { result, runClaudeInNewBlock } = omitted(
      rexSessions("session:a", "session:b"),
    );
    expect(result).toMatchObject({
      ok: false,
      failure: {
        error: "usage",
        detail: expect.stringContaining("--session"),
        sessions: [
          { session_id: "session:a", label: "label-session:a" },
          { session_id: "session:b", label: "label-session:b" },
        ],
      },
    });
    expect(runClaudeInNewBlock).not.toHaveBeenCalled();
  });
  it("一覧を読めなければ server-down と start-failed に分ける", () => {
    const failing = (serverDown: boolean) =>
      omitted({
        listSessions: () => ({ ok: false, serverDown, stderr: "boom" }),
      }).result;
    expect(failing(true)).toMatchObject({
      failure: { error: "server-down", stage: "run" },
    });
    expect(failing(false)).toMatchObject({
      failure: { error: "start-failed", stage: "run", stderr: "boom" },
    });
  });
  it("--session を渡せば一覧を読まない", () => {
    const listSessions = vi.fn();
    launch(fakeRexPort({ listSessions }));
    expect(listSessions).not.toHaveBeenCalled();
  });
});
describe("rex の AgentLauncher.waitReadiness", () => {
  it("records が空の間は claude の起動前として待ち、報告が来たら進む", () => {
    const seq = [blockStatus(null), blockStatus(null)];
    const blockGet = vi.fn(() => seq.shift() ?? blockStatus("idle"));
    const r = new AgentLauncher(rexMultiplexerPort(fakeRexPort({ blockGet })), {
      timings: FAST_TIMINGS,
    }).waitReadiness(BLOCK);
    expect(r).toMatchObject({ ok: true });
    expect(blockGet.mock.calls.length).toBeGreaterThan(2);
  });
  it("records が空のまま deadline に達したら stage=agent の launch-timeout", () => {
    const r = new AgentLauncher(
      rexMultiplexerPort(fakeRexPort({ blockGet: () => blockStatus(null) })),
      { timings: { ...FAST_TIMINGS, inputReadyTimeoutMs: 20 } },
    ).waitReadiness(BLOCK);
    expect(r).toMatchObject({
      ok: false,
      kind: "launch-timeout",
      stage: "agent",
    });
  });
  it("fresh 起動なので blocked も待ち受け、MCP ダイアログには escape を送る", () => {
    let dialog = true;
    const blockSendKey = vi.fn(() => {
      dialog = false;
    });
    const r = new AgentLauncher(
      rexMultiplexerPort(
        fakeRexPort({
          blockGet: () => blockStatus(dialog ? "blocked" : "idle"),
          readVisible: () =>
            dialog ? "New MCP server found in this project: x" : "",
          blockSendKey,
        }),
      ),
      { timings: FAST_TIMINGS },
    ).waitReadiness(BLOCK);
    expect(r).toMatchObject({ ok: true });
    expect(blockSendKey).toHaveBeenCalledWith(BLOCK, "escape");
  });
});
