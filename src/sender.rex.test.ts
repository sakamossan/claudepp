import type { RexSendPort } from "./rex-adapter.js";
import { describe, expect, it, vi } from "vitest";
import {
  BLOCK,
  blockStatus,
  execOk,
  fakeExec,
  fakeRexSendPort,
  FAST_TIMINGS,
  fixedBox,
  marks,
  rexVanishingAfterEnter,
} from "./__tests__/fakes.js";
import { RexAdapter } from "./rex-adapter.js";
import { rexMultiplexerPort } from "./rex-multiplexer-port.js";
import { AgentSender, inputReadyGate, splitChunks } from "./sender.js";
import {
  EXIT_DIALOG_MAX_ENTERS,
  SEND_CHUNK_MAX_BYTES,
  SEND_MAX_ATTEMPTS,
} from "./stages.js";
import { DEFAULT_SESSION_TIMINGS } from "./timings.js";

const send = (over: Partial<RexSendPort>, text: string) =>
  new AgentSender(
    rexMultiplexerPort({ ...fakeRexSendPort(), ...over }),
    BLOCK,
    FAST_TIMINGS,
  ).send(text);
describe("rex の宛先の生存判定", () => {
  it("records が空のブロックには何も入力せず agent-vanished を返す", () => {
    const blockSendText = vi.fn();
    const blockSendKey = vi.fn();
    const r = send(
      { blockGet: () => blockStatus(null), blockSendText, blockSendKey },
      "hello",
    );
    expect(r).toMatchObject({
      ok: false,
      reason: "agent-vanished",
      attempts: 1,
    });
    expect(blockSendText).not.toHaveBeenCalled();
    expect(blockSendKey).not.toHaveBeenCalled();
  });
  it("Enter の後にブロックが消えたら agent-vanished-after-enter を返す", () => {
    const r = send(rexVanishingAfterEnter(), "hello");
    expect(r).toMatchObject({
      ok: false,
      reason: "agent-vanished-after-enter",
      attempts: 2,
    });
  });
  it("/exit の後に records だけが空になれば rex-program-gone で成功する", () => {
    let exited = false;
    const r = send(
      {
        blockGet: () => blockStatus(exited ? null : "idle"),
        blockSendTextThenEnter: () => {
          exited = true;
        },
      },
      "/exit",
    );
    expect(r).toMatchObject({ ok: true, evidence: "rex-program-gone" });
  });
  it("box が先に空へ戻っても、claude の終了まで待って rex-program-gone を返す", () => {
    let sent = false;
    let lookupsAfterSend = 0;
    const blockSendKey = vi.fn();
    const r = send(
      {
        ...fixedBox(() => ""),
        blockGet: () =>
          sent && ++lookupsAfterSend > 1 ? null : blockStatus("idle"),
        blockSendTextThenEnter: () => {
          sent = true;
        },
        blockSendKey,
      },
      "/exit",
    );
    expect(r).toMatchObject({
      ok: true,
      evidence: "rex-program-gone",
      attempts: 1,
    });
    expect(marks(r.trace)).toEqual([
      "1 alive:ok",
      "1 box:ok",
      "1 type:ok",
      "1 enter:ok",
    ]);
    expect(blockSendKey).not.toHaveBeenCalled();
  });
  it("最後の試行の Enter で終了した場合も rex-program-gone で成功する", () => {
    let enters = 0;
    const exited = () => enters >= SEND_MAX_ATTEMPTS;
    const r = send(
      {
        ...fixedBox(() => (exited() ? null : "/exit ")),
        blockGet: () => (exited() ? null : blockStatus("idle")),
        blockSendKey: (_block, key) => {
          if (key === "enter") enters += 1;
        },
      },
      "/exit",
    );
    expect(r).toMatchObject({
      ok: true,
      evidence: "rex-program-gone",
      attempts: SEND_MAX_ATTEMPTS,
    });
    expect(enters).toBe(SEND_MAX_ATTEMPTS);
  });
  it("/quit も終了するコマンドとして扱う", () => {
    let exited = false;
    const r = send(
      {
        ...fixedBox(() => (exited ? null : "")),
        blockGet: () => (exited ? null : blockStatus("idle")),
        blockSendTextThenEnter: () => {
          exited = true;
        },
      },
      "/quit",
    );
    expect(r).toMatchObject({
      ok: true,
      evidence: "rex-program-gone",
      attempts: 2,
    });
  });
});
describe("rex の exit ダイアログ", () => {
  function exitDialogBlock(
    opts: {
      status?: string;
      visible?: string;
      staysOpen?: boolean;
      boxLooksFilled?: boolean;
    } = {},
  ) {
    let phase: "prompt" | "dialog" | "exited" = "prompt";
    const blockSendKey = vi.fn((_block: string, key: string) => {
      if (key === "enter" && phase === "dialog" && !opts.staysOpen)
        phase = "exited";
    });
    return {
      ...fixedBox(() => {
        if (phase === "exited") return null;
        return phase === "dialog" && opts.boxLooksFilled
          ? "Background work is running / shell · sleep 1800"
          : "";
      }),
      blockGet: () => {
        if (phase === "exited") return null;
        return blockStatus(
          phase === "dialog" ? (opts.status ?? "done") : "idle",
        );
      },
      readVisible: () =>
        phase === "dialog"
          ? (opts.visible ??
            "Background work is running\n❯ Exit and stop tasks")
          : "",
      blockSendTextThenEnter: () => {
        phase = "dialog";
      },
      blockSendKey,
    };
  }
  it("凍結文言が無い画面では Enter を送らず submitted-late になる", () => {
    const block = exitDialogBlock({ visible: "Do you want to proceed?" });
    const r = send(block, "/exit");
    expect(r).toMatchObject({
      ok: false,
      reason: "unverified",
      verify: "claude-box-cleared",
      sendVerdict: "submitted-late",
      lastAgentStatus: "done",
    });
    expect(marks(r.trace).at(-1)).toBe("1 dialog:timeout");
    expect(block.blockSendKey).not.toHaveBeenCalled();
  });
  it.each(["blocked", "done", "idle"])(
    "status が %s でも、凍結文言があれば Enter を 1 回送る",
    (status) => {
      const block = exitDialogBlock({ status });
      expect(send(block, "/exit")).toMatchObject({
        ok: true,
        evidence: "rex-program-gone",
      });
      expect(block.blockSendKey.mock.calls).toEqual([[BLOCK, "enter"]]);
    },
  );
  it("ダイアログが消えなくても Enter は上限の 1 回まで", () => {
    const block = exitDialogBlock({ staysOpen: true });
    const r = send(block, "/exit");
    expect(r).toMatchObject({
      ok: false,
      reason: "unverified",
      sendVerdict: "submitted-late",
      lastAgentStatus: "done",
    });
    expect(marks(r.trace)).toEqual([
      "1 alive:ok",
      "1 box:ok",
      "1 type:ok",
      "1 enter:ok",
      "1 dialog:timeout",
    ]);
    expect(block.blockSendKey).toHaveBeenCalledTimes(EXIT_DIALOG_MAX_ENTERS);
  });
  it("box に残留が読める形 (#2608 当時) は次の試行の dialog stage で終了を確かめる", () => {
    const block = exitDialogBlock({ boxLooksFilled: true });
    const r = send(block, "/exit");
    expect(r).toMatchObject({
      ok: true,
      evidence: "rex-program-gone",
      attempts: 2,
    });
    expect(marks(r.trace)).toEqual([
      "1 alive:ok",
      "1 box:ok",
      "1 type:ok",
      "1 enter:timeout",
      "2 alive:ok",
      "2 dialog:ok",
    ]);
    expect(block.blockSendKey).toHaveBeenCalledTimes(1);
  });
  it("box に残留が読める形でダイアログが消えなくても Enter は上限の 1 回まで", () => {
    const block = exitDialogBlock({ boxLooksFilled: true, staysOpen: true });
    const r = send(block, "/exit");
    expect(r).toMatchObject({
      ok: false,
      reason: "unverified",
      sendVerdict: "submitted-unconfirmed",
      lastAgentStatus: "done",
    });
    expect(marks(r.trace)).toEqual([
      "1 alive:ok",
      "1 box:ok",
      "1 type:ok",
      "1 enter:timeout",
      "2 alive:ok",
      "2 dialog:timeout",
      "3 alive:ok",
      "3 box:foreign",
    ]);
    expect(block.blockSendKey).toHaveBeenCalledTimes(EXIT_DIALOG_MAX_ENTERS);
  });
});
describe("rex の失敗診断", () => {
  it("send の失敗は programStatus を持ち、detection を持たない", () => {
    const r = send(
      { blockGet: () => blockStatus("idle"), waitWorking: () => false },
      "hello",
    );
    expect(r).toMatchObject({
      ok: false,
      reason: "unverified",
      verify: "rex-program-working",
      lastAgentStatus: "idle",
      programStatus: { state: "idle", app: "claude-code" },
    });
    expect(r).not.toHaveProperty("detection");
  });
  it("gate の失敗は programStatus を持つ。ブロックが消えていれば null", () => {
    const gate = (blockGet: RexSendPort["blockGet"]) =>
      inputReadyGate(
        rexMultiplexerPort({
          ...fakeRexSendPort(),
          ...fixedBox(() => null),
          blockGet,
        }),
        BLOCK,
        Date.now() + 500,
        false,
        { ...DEFAULT_SESSION_TIMINGS, ...FAST_TIMINGS },
      );
    expect(gate(() => blockStatus("idle"))).toMatchObject({
      ok: false,
      stage: "box",
      programStatus: { state: "idle" },
    });
    expect(gate(() => null)).toMatchObject({ ok: false, programStatus: null });
  });
  it("idle を待っている間にブロックが消えたら、予算を使い切る前に返る", () => {
    const startedAt = Date.now();
    const r = inputReadyGate(
      rexMultiplexerPort({ ...fakeRexSendPort(), waitIdle: () => false }),
      BLOCK,
      startedAt + 10000,
      false,
      { ...DEFAULT_SESSION_TIMINGS, ...FAST_TIMINGS },
    );
    expect(r).toMatchObject({ ok: false, stage: "idle", programStatus: null });
    expect(Date.now() - startedAt).toBeLessThan(5000);
  });
});
describe("rex の打鍵", () => {
  it("長い本文は splitChunks の結果と同じ順序と内容で blockSendText に渡す", () => {
    const body = "あ".repeat(600) + "abc";
    const chunks = splitChunks(body, SEND_CHUNK_MAX_BYTES);
    const port = fakeRexSendPort();
    const blockSendText = vi.fn(port.blockSendText);
    const r = send(
      { ...port, blockGet: () => blockStatus("idle"), blockSendText },
      body,
    );
    expect(r).toMatchObject({ ok: true, attempts: 1 });
    expect(chunks).toHaveLength(3);
    expect(blockSendText.mock.calls).toEqual(chunks.map((c) => [BLOCK, c]));
  });
  it("typeTextThenEnter は本文と enter の 2 回に分けて送る", () => {
    const calls: string[][] = [];
    const port = rexMultiplexerPort(
      new RexAdapter(
        fakeExec((_bin, args) => {
          calls.push(args);
          return execOk();
        }),
      ),
    );
    port.typeTextThenEnter(BLOCK, "/clear ");
    expect(calls).toEqual([
      ["--autostart=false", "send", "-b", BLOCK, "--", "/clear "],
      ["--autostart=false", "send-key", "-b", BLOCK, "enter"],
    ]);
  });
  it("MCP ダイアログには escape を送る", () => {
    let dialog = true;
    const blockSendKey = vi.fn(() => {
      dialog = false;
    });
    const r = inputReadyGate(
      rexMultiplexerPort({
        ...fakeRexSendPort(),
        blockGet: () => blockStatus(dialog ? "blocked" : "idle"),
        readVisible: () =>
          dialog ? "New MCP server found in this project: x" : "",
        blockSendKey,
      }),
      BLOCK,
      Date.now() + 1000,
      true,
      { ...DEFAULT_SESSION_TIMINGS, ...FAST_TIMINGS },
    );
    expect(r).toMatchObject({ ok: true });
    expect(blockSendKey.mock.calls).toEqual([[BLOCK, "escape"]]);
  });
});
