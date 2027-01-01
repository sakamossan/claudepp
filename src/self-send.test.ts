import type { HerdrSendPort } from "./herdr-adapter.js";
import type { SelfSendEnv } from "./self-send.js";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  BLOCK,
  blockStatus,
  fakeRexSendPort,
  fakeSendPort,
  herdrVanishingAfterEnter,
} from "./__tests__/fakes.js";
import { useVirtualClock } from "./__tests__/virtual-clock.js";
import { selfSend, selfSendWatchLog } from "./self-send.js";
import { VANISHED_AFTER_ENTER_MESSAGE } from "./sender.js";

useVirtualClock();
const PANE = "w1:p1";
type SelfSendPorts = Parameters<typeof selfSend>[1];
function env(over: Partial<SelfSendEnv> = {}): SelfSendEnv & {
  armed: {
    prompts: string[];
    logPath: string;
  }[];
} {
  const armed: {
    prompts: string[];
    logPath: string;
  }[] = [];
  return {
    herdrPaneId: PANE,
    rexBlock: null,
    arm: (prompts, logPath) => armed.push({ prompts, logPath }),
    armed,
    ...over,
  };
}
function herdr(over: Partial<HerdrSendPort> = {}): SelfSendPorts {
  return {
    rex: fakeRexSendPort(),
    herdr: {
      ...fakeSendPort(),
      agentGet: () => ({
        agent: "claude",
        agent_status: "idle",
        pane_id: PANE,
      }),
      ...over,
    },
  };
}
function exitingHerdr(
  over: Partial<HerdrSendPort> = {},
  typed: string[] = [],
): SelfSendPorts {
  let exited = false;
  return herdr({
    paneRun: (_pane: string, text: string) => {
      typed.push(text);
      if (text.trim() === "/exit") exited = true;
    },
    agentGet: () =>
      exited ? null : { agent: "claude", agent_status: "idle", pane_id: PANE },
    ...over,
  });
}
describe("selfSend (武装モード)", () => {
  it("watcher を起こして armed を返す (この時点では何も撃っていない)", () => {
    const e = env();
    const r = selfSend(["/exit"], herdr(), e);
    expect(r).toEqual({
      ok: true,
      payload: { target: PANE, prompts: ["/exit"], armed: true },
    });
    expect(e.armed).toEqual([
      { prompts: ["/exit"], logPath: selfSendWatchLog(PANE) },
    ]);
  });
  it("複数コマンドは 1 つの watcher にまとめて渡す (順序はそのまま)", () => {
    const e = env();
    const r = selfSend(["/rename [exiting]my-session", "/exit"], herdr(), e);
    expect(r).toEqual({
      ok: true,
      payload: {
        target: PANE,
        prompts: ["/rename [exiting]my-session", "/exit"],
        armed: true,
      },
    });
    expect(e.armed).toHaveLength(1);
    expect(e.armed[0]?.prompts).toEqual([
      "/rename [exiting]my-session",
      "/exit",
    ]);
  });
  it("終端コマンドの後ろに何か続いたら usage (撃った時点で pane が無い)", () => {
    const e = env();
    const r = selfSend(["/exit", "/clear"], herdr(), e);
    expect(r).toMatchObject({ ok: false, error: "usage" });
    expect(
      String(
        (
          r as {
            summary: string;
          }
        ).summary,
      ),
    ).toContain("come last");
    expect(e.armed).toEqual([]);
  });
  it("スラッシュ以外が 1 つでも混ざれば全体を usage で弾く", () => {
    const e = env();
    expect(selfSend(["/clear", "こんにちは"], herdr(), e)).toMatchObject({
      ok: false,
      error: "usage",
    });
    expect(e.armed).toEqual([]);
  });
  it("pane が取れなければ usage (実行環境に宛先が無い)", () => {
    const r = selfSend(["/exit"], herdr(), env({ herdrPaneId: null }));
    expect(r).toMatchObject({ ok: false, error: "usage" });
  });
  it("平文とスラッシュ以外は usage (send の担当領域)", () => {
    for (const argv of [[], ["こんにちは"], [""]]) {
      expect(selfSend(argv, herdr(), env())).toMatchObject({
        ok: false,
        error: "usage",
      });
    }
  });
});
describe("selfSend (watcher モード)", () => {
  it("idle 到達 + 入力欄が空なら送出して成功する", () => {
    const r = selfSend(["--watch", "/exit"], exitingHerdr(), env());
    expect(r).toMatchObject({
      ok: true,
      payload: {
        target: PANE,
        prompts: ["/exit"],
        sent: [{ prompt: "/exit", evidence: "herdr-agent-gone" }],
      },
    });
  });
  it("ターンを始めるコマンドは working 検証で通る (#2371 / #2507)", () => {
    const r = selfSend(["--watch", "/my-skill 1"], herdr(), env());
    expect(r).toEqual({
      ok: true,
      payload: {
        target: PANE,
        prompts: ["/my-skill 1"],
        sent: [{ prompt: "/my-skill 1", evidence: "herdr-agent-working" }],
      },
    });
  });
  it("複数コマンドを順に打ち、成立した証拠を打った順で返す", () => {
    const typed: string[] = [];
    const r = selfSend(
      ["--watch", "/rename [exiting]my-session", "/exit"],
      exitingHerdr({}, typed),
      env(),
    );
    expect(r).toMatchObject({
      ok: true,
      payload: {
        target: PANE,
        prompts: ["/rename [exiting]my-session", "/exit"],
        sent: [
          {
            prompt: "/rename [exiting]my-session",
            evidence: "claude-box-cleared",
          },
          { prompt: "/exit", evidence: "herdr-agent-gone" },
        ],
      },
    });
    expect(typed).toEqual(["/rename [exiting]my-session ", "/exit "]);
  });
  it("途中で失敗したら残りを打たず、sent と failedAt を載せる", () => {
    const typed: string[] = [];
    const r = selfSend(
      ["--watch", "/clear", "/exit"],
      herdr({
        paneRun: (_pane: string, text: string) => {
          typed.push(text);
        },
        agentGet: () =>
          typed.length >= 1
            ? null
            : { agent: "claude", agent_status: "idle", pane_id: PANE },
      }),
      env(),
    );
    expect(r).toMatchObject({
      ok: false,
      error: "agent-vanished",
      payload: {
        stage: "alive",
        prompts: ["/clear", "/exit"],
        prompt: "/exit",
        failedAt: 2,
        sent: [{ prompt: "/clear", evidence: "claude-box-cleared" }],
      },
    });
    expect(typed).toEqual(["/clear "]);
  });
  it("ターンが明けなければ not-ready (stage=idle) で、撃たずに終わる", () => {
    let ran = 0;
    const r = selfSend(
      ["--watch", "/exit"],
      herdr({
        waitIdle: () => false,
        paneRun: () => {
          ran++;
        },
      }),
      env(),
    );
    expect(r).toMatchObject({
      ok: false,
      error: "not-ready",
      payload: {
        prompts: ["/exit"],
        stage: "idle",
        timeoutMs: expect.any(Number),
        elapsedMs: expect.any(Number),
      },
    });
    expect(ran).toBe(0);
  });
  it("shell を残したまま idle になったセッションへ締めの /exit を送出する", () => {
    const r = selfSend(
      ["--watch", "/exit"],
      exitingHerdr({
        agentExplain: () => ({
          state: "idle",
          matchedRule: {
            id: "live_prompt_box",
            state: "idle",
            priority: 950,
          },
          visibleBlocker: false,
          visibleIdle: true,
          visibleWorking: false,
          fallbackReason: null,
          manifestVersion: "2026.09.04.1",
          rules: [{ id: "live_prompt_box", matched: true }],
          regions: {},
        }),
      }),
      env(),
    );
    expect(r).toMatchObject({
      ok: true,
      payload: {
        prompts: ["/exit"],
        sent: [{ prompt: "/exit", evidence: "herdr-agent-gone" }],
      },
    });
  });
  it("入力欄に書きかけがあれば not-ready (stage=draft) で、書きかけごと submit しない", () => {
    let ran = 0;
    const r = selfSend(
      ["--watch", "/exit"],
      herdr({
        readBoxBody: () => "書きかけ",
        paneRun: () => {
          ran++;
        },
      }),
      env(),
    );
    expect(r).toMatchObject({
      ok: false,
      error: "not-ready",
      payload: { prompts: ["/exit"], stage: "draft", boxBody: "書きかけ" },
    });
    expect(ran).toBe(0);
  });
  it("入力欄を読めない (判定不能) もキャンセル側へ倒し、値をそのまま載せる", () => {
    const r = selfSend(
      ["--watch", "/exit"],
      herdr({ readBoxBody: () => null }),
      env(),
    );
    expect(r).toMatchObject({
      ok: false,
      error: "not-ready",
      payload: { stage: "draft", boxBody: null },
    });
  });
  it("宛先が消えていれば agent-vanished", () => {
    const r = selfSend(
      ["--watch", "/exit"],
      herdr({ agentGet: () => null }),
      env(),
    );
    expect(r).toMatchObject({
      ok: false,
      error: "agent-vanished",
      payload: { stage: "alive" },
    });
  });
  it("Enter の後に宛先が消えたら agent-vanished-after-enter で、受理の可能性を案内する", () => {
    const r = selfSend(
      ["--watch", "/my-skill 1"],
      herdr(herdrVanishingAfterEnter(PANE)),
      env(),
    );
    expect(r).toMatchObject({
      ok: false,
      error: "agent-vanished-after-enter",
      payload: { stage: "alive", message: VANISHED_AFTER_ENTER_MESSAGE },
    });
    expect(!r.ok && r.summary).toContain("may have been accepted");
  });
  it("submit を確認できなければ send-unverified に止まった段が載る (#2630)", () => {
    const r = selfSend(
      ["--watch", "/my-skill 1"],
      herdr({ waitWorking: () => false }),
      env(),
    );
    expect(r).toMatchObject({
      ok: false,
      error: "send-unverified",
      payload: { stage: "enter", prompt: "/my-skill 1", failedAt: 1 },
    });
    expect(
      (
        r as {
          summary: string;
        }
      ).summary,
    ).toContain("stage=enter");
  });
});
describe("selfSendWatchLog", () => {
  it("pane 別に割り、id の記号はファイル名として安全な文字へ潰す", () => {
    expect(selfSendWatchLog("w1:p2")).toBe(
      `${tmpdir()}/claudepp-self-send-watch-w1_p2.log`,
    );
    expect(selfSendWatchLog("w1:p2")).not.toBe(selfSendWatchLog("w1:p3"));
  });
});
describe("selfSend の宛先の判定", () => {
  it("$REX_BLOCK だけがあれば rex のブロックへ送り、block を返す", () => {
    const e = env({ herdrPaneId: null, rexBlock: BLOCK });
    expect(selfSend(["/exit"], herdr(), e)).toEqual({
      ok: true,
      payload: { block: BLOCK, prompts: ["/exit"], armed: true },
    });
    expect(e.armed[0]?.logPath).toBe(selfSendWatchLog(BLOCK));
  });
  it("rex の watcher は rex のポートで送り、herdr には触れない", () => {
    let exited = false;
    const typed: string[] = [];
    const herdrPort = new Proxy({} as HerdrSendPort, {
      get: () => {
        throw new Error("herdr を呼び出した");
      },
    });
    const rex = {
      ...fakeRexSendPort(),
      blockGet: () => (exited ? null : blockStatus("done")),
      blockSendTextThenEnter: (_block: string, text: string) => {
        typed.push(text);
        exited = true;
      },
    };
    expect(
      selfSend(
        ["--watch", "/exit"],
        { herdr: herdrPort, rex },
        env({ herdrPaneId: null, rexBlock: BLOCK }),
      ),
    ).toEqual({
      ok: true,
      payload: {
        block: BLOCK,
        prompts: ["/exit"],
        sent: [{ prompt: "/exit", evidence: "rex-program-gone" }],
      },
    });
    expect(typed).toEqual(["/exit "]);
  });
  function watchOnRex(
    prompts: string[],
    port: (typed: string[]) => Partial<ReturnType<typeof fakeRexSendPort>>,
  ) {
    const typed: string[] = [];
    const rex = {
      ...fakeRexSendPort(),
      blockSendTextThenEnter: (_block: string, text: string) => {
        typed.push(text);
      },
      ...port(typed),
    };
    const result = selfSend(
      ["--watch", ...prompts],
      { ...herdr(), rex },
      env({ herdrPaneId: null, rexBlock: BLOCK }),
    );
    return { result, typed };
  }
  it("rex の watcher は、ターンが終わらないままブロックが消えると not-ready (stage=idle) で送信しない", () => {
    const { result, typed } = watchOnRex(["/exit"], () => ({
      waitIdle: () => false,
      blockGet: () => null,
    }));
    expect(result).toMatchObject({
      ok: false,
      error: "not-ready",
      payload: {
        block: BLOCK,
        prompts: ["/exit"],
        stage: "idle",
        timeoutMs: expect.any(Number),
        elapsedMs: expect.any(Number),
      },
    });
    expect(typed).toEqual([]);
  });
  it("rex の watcher は複数のコマンドを順に送り、成立した証拠を送信順に返す", () => {
    const { result, typed } = watchOnRex(
      ["/rename [exiting]my-session", "/exit"],
      (typed) => ({
        blockGet: () => (typed.includes("/exit ") ? null : blockStatus("idle")),
      }),
    );
    expect(result).toMatchObject({
      ok: true,
      payload: {
        block: BLOCK,
        prompts: ["/rename [exiting]my-session", "/exit"],
        sent: [
          {
            prompt: "/rename [exiting]my-session",
            evidence: "claude-box-cleared",
          },
          { prompt: "/exit", evidence: "rex-program-gone" },
        ],
      },
    });
    expect(typed).toEqual(["/rename [exiting]my-session ", "/exit "]);
  });
  it("rex の watcher は途中で失敗したら残りを送らず、sent と failedAt を載せる", () => {
    const { result, typed } = watchOnRex(["/clear", "/exit"], (typed) => ({
      blockGet: () => (typed.length >= 1 ? null : blockStatus("idle")),
    }));
    expect(result).toMatchObject({
      ok: false,
      error: "agent-vanished",
      payload: {
        stage: "alive",
        prompts: ["/clear", "/exit"],
        prompt: "/exit",
        failedAt: 2,
        sent: [{ prompt: "/clear", evidence: "claude-box-cleared" }],
      },
    });
    expect(typed).toEqual(["/clear "]);
  });
  it.each([
    ["両方ある", PANE, BLOCK],
    ["どちらも無い", null, null],
  ])("%s なら watcher を起こさず usage を返す", (_, herdrPaneId, rexBlock) => {
    const e = env({ herdrPaneId, rexBlock });
    const r = selfSend(["/exit"], herdr(), e);
    expect(r).toMatchObject({ ok: false, error: "usage" });
    expect(!r.ok && r.payload.detail).toMatch(
      /\$HERDR_PANE_ID and \$REX_BLOCK/,
    );
    expect(e.armed).toEqual([]);
  });
});
