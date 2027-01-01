import type { CmdResult } from "./command-exec.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BLOCK as B, execNg, execOk, fakeExec } from "./__tests__/fakes.js";
import { execRexOutsideBlock, RexAdapter } from "./rex-adapter.js";

function recorder(respond: (args: string[]) => ReturnType<typeof execOk>) {
  const calls: string[][] = [];
  const adapter = new RexAdapter(
    fakeExec((bin, args) => {
      expect(bin).toBe("rex");
      calls.push(args);
      return respond(args);
    }),
    1,
  );
  return { adapter, calls };
}
const status = (records: unknown[]) => execOk(JSON.stringify({ records }));
describe("RexAdapter の argv", () => {
  it("すべての呼び出しの先頭に --autostart=false を付ける", () => {
    const { adapter, calls } = recorder((args) =>
      args.includes("program_status")
        ? status([{ state: "idle" }])
        : args.includes("size")
          ? execOk(JSON.stringify({ rows: 24 }))
          : args.includes("format")
            ? execOk(JSON.stringify({ content: "" }))
            : args[1] === "inspect"
              ? execOk(JSON.stringify({ block: { block_id: B } }))
              : execOk(JSON.stringify({ block_ids: [B] })),
    );
    adapter.blockGet(B);
    adapter.waitIdle(B, 10);
    adapter.readVisible(B);
    adapter.readBox(B);
    adapter.blockSendKey(B, "enter");
    adapter.blockSendText(B, "hi");
    adapter.blockSendTextThenEnter(B, "hi");
    adapter.resolveBlockId("label");
    adapter.runClaudeInNewBlock("s", "l", "/w", []);
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c[0]).toBe("--autostart=false");
  });
  it("各メソッドの argv", () => {
    const { adapter, calls } = recorder(() => execOk("{}"));
    adapter.blockGet(B);
    adapter.blockSendKey(B, "escape");
    adapter.blockSendText(B, "-n hello");
    adapter.blockSendTextThenEnter(B, "/clear ");
    adapter.resolveBlockId("cc1");
    expect(calls).toEqual([
      ["--autostart=false", "block", "call", "-b", B, "program_status"],
      ["--autostart=false", "send-key", "-b", B, "escape"],
      ["--autostart=false", "send", "-b", B, "--", "-n hello"],
      ["--autostart=false", "send", "-b", B, "--", "/clear "],
      ["--autostart=false", "send-key", "-b", B, "enter"],
      ["--autostart=false", "block", "inspect", "cc1", "--json"],
    ]);
  });
  it("画面は size と format (vt) を読む", () => {
    const { adapter, calls } = recorder((args) =>
      args.includes("size")
        ? execOk(JSON.stringify({ rows: 24 }))
        : execOk(JSON.stringify({ content: "" })),
    );
    adapter.readVisible(B);
    expect(calls).toEqual([
      ["--autostart=false", "block", "call", "-b", B, "size"],
      [
        "--autostart=false",
        "block",
        "call",
        "-b",
        B,
        "format",
        '{"format":"vt"}',
      ],
    ]);
  });
  it("runClaudeInNewBlock は rex run に --interactive / --focus=false / --json を付け、-- の後に claude と argv を並べる", () => {
    const { adapter, calls } = recorder(() =>
      execOk(JSON.stringify({ window_id: "w", block_ids: [B], revision: 2 })),
    );
    expect(
      adapter.runClaudeInNewBlock("main", "issue-1", "/work", [
        "--remote-control",
        "[exiting] a b",
      ]),
    ).toEqual({ ok: true, block: B });
    expect(calls).toEqual([
      [
        "--autostart=false",
        "run",
        "-s",
        "main",
        "--interactive",
        "--label",
        "issue-1",
        "-c",
        "/work",
        "--focus=false",
        "--json",
        "--",
        "claude",
        "--remote-control",
        "[exiting] a b",
      ],
    ]);
  });
});
describe("RexAdapter.blockGet", () => {
  it("先頭の record の state を agent_status にする", () => {
    const { adapter } = recorder(() =>
      status([
        { state: "working", msg: "1 shell still running" },
        { id: "x", state: "working" },
      ]),
    );
    expect(adapter.blockGet(B)).toEqual({
      block_id: B,
      agent_status: "working",
      record: { state: "working", msg: "1 shell still running" },
    });
  });
  it("records が空なら agent_status は null", () => {
    const { adapter } = recorder(() => status([]));
    expect(adapter.blockGet(B)).toEqual({
      block_id: B,
      agent_status: null,
      record: null,
    });
  });
  it.each([
    ["exit 3 (ブロックが無い)", execNg('block target "x" not found', 3)],
    ["exit 4 (server に接続できない)", execNg("no Rex server", 4)],
    ["JSON のパース失敗", execOk("not json")],
  ])("%s は null", (_, r) => {
    const { adapter } = recorder(() => r);
    expect(adapter.blockGet(B)).toBeNull();
  });
});
describe("RexAdapter の状態待ち", () => {
  it("待つ集合に入ったら true", () => {
    const seq = ["working", "working", "done"];
    const { adapter } = recorder(() => status([{ state: seq.shift() }]));
    expect(adapter.waitIdle(B, 1000)).toBe(true);
    expect(seq).toEqual([]);
  });
  it("timeout したら false", () => {
    const { adapter } = recorder(() => status([{ state: "working" }]));
    expect(adapter.waitIdle(B, 5)).toBe(false);
  });
  it("ブロックが消えたら待たずに false", () => {
    let n = 0;
    const { adapter } = recorder(() => {
      n++;
      return execNg("not found", 3);
    });
    expect(adapter.waitWorking(B, 1000)).toBe(false);
    expect(n).toBe(1);
  });
  it("waitIdleOrBlocked は blocked でも true、waitIdle は blocked で待ち続ける", () => {
    const { adapter } = recorder(() => status([{ state: "blocked" }]));
    expect(adapter.waitIdleOrBlocked(B, 5)).toBe(true);
    expect(adapter.waitIdle(B, 5)).toBe(false);
  });
});
describe("RexAdapter の画面の読み取り", () => {
  const content = readFileSync(
    join(import.meta.dirname, "__tests__", "fixtures", "typed-labeled-rule.vt"),
    "utf8",
  );
  const screen = (args: string[]) =>
    args.includes("size")
      ? execOk(JSON.stringify({ rows: 24, columns: 80 }))
      : execOk(JSON.stringify({ content }));
  it("readBox は表示中の画面から box を読む", () => {
    const { adapter } = recorder(screen);
    expect(adapter.readBox(B)).toEqual({ body: "-n hello", truncated: false });
  });
  it("readVisible は制御シーケンスを落とした plain text を返す", () => {
    const { adapter } = recorder(screen);
    const text = adapter.readVisible(B);
    expect(text).toContain("❯ -n hello");
    expect(text).not.toContain("\u001B");
  });
  it("画面を読めなければ readBox は null、readVisible は空文字", () => {
    const { adapter } = recorder(() => execNg("not found", 3));
    expect(adapter.readBox(B)).toBeNull();
    expect(adapter.readVisible(B)).toBe("");
  });
});
describe("RexAdapter.runClaudeInNewBlock の失敗", () => {
  it("exit 4 は serverDown", () => {
    const { adapter } = recorder(() => execNg("no Rex server is running", 4));
    expect(adapter.runClaudeInNewBlock("s", "l", "/w", [])).toEqual({
      ok: false,
      serverDown: true,
      stderr: "no Rex server is running",
    });
  });
  it("それ以外の非 0 は serverDown: false で rex の stderr を返す", () => {
    const { adapter } = recorder(() =>
      execNg('session target "s" not found', 3),
    );
    expect(adapter.runClaudeInNewBlock("s", "l", "/w", [])).toEqual({
      ok: false,
      serverDown: false,
      stderr: 'session target "s" not found',
    });
  });
  it("block_ids を読めなければ失敗", () => {
    const { adapter } = recorder(() => execOk(JSON.stringify({ block_id: B })));
    expect(adapter.runClaudeInNewBlock("s", "l", "/w", [])).toMatchObject({
      ok: false,
      serverDown: false,
    });
  });
});
describe("RexAdapter.resolveBlockId", () => {
  it("rex block inspect の block.block_id を返す", () => {
    const { adapter } = recorder(() =>
      execOk(JSON.stringify({ block: { block_id: B, label: "cc1" } })),
    );
    expect(adapter.resolveBlockId("cc1")).toEqual({ ok: true, block: B });
  });
  it("解決できなければ rex の stderr を返す", () => {
    const { adapter } = recorder(() =>
      execNg('Error: block target "cc1" not found\n', 3),
    );
    expect(adapter.resolveBlockId("cc1")).toEqual({
      ok: false,
      serverDown: false,
      stderr: 'Error: block target "cc1" not found',
    });
  });
});
describe("RexAdapter.resolveBlockId の server 不達", () => {
  it("exit 4 は serverDown にする", () => {
    const { adapter } = recorder(() => execNg("no server", 4));
    expect(adapter.resolveBlockId("cc1")).toEqual({
      ok: false,
      serverDown: true,
      stderr: "no server",
    });
  });
});
describe("execRexOutsideBlock", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("REX_BLOCK だけを外した環境で実行する", () => {
    vi.stubEnv("REX_BLOCK", B);
    vi.stubEnv("CLAUDEPP_TEST_MARK", "kept");
    const r = execRexOutsideBlock(process.execPath, [
      "-e",
      "console.log(JSON.stringify([process.env.REX_BLOCK ?? null, process.env.CLAUDEPP_TEST_MARK]))",
    ]);
    expect(JSON.parse(r.stdout)).toEqual([null, "kept"]);
  });
});
describe("RexAdapter.listSessions", () => {
  const list = (r: CmdResult) => {
    const { adapter, calls } = recorder(() => r);
    return { calls, result: adapter.listSessions() };
  };
  it("rex ls --json の sessions を返す", () => {
    const sessions = [{ session_id: "session:a", label: "main" }];
    const { calls, result } = list(execOk(JSON.stringify({ sessions })));
    expect(calls).toEqual([["--autostart=false", "ls", "--json"]]);
    expect(result).toEqual({ ok: true, sessions });
  });
  it("exit 4 は serverDown、読めない出力はそれ以外の失敗にする", () => {
    expect(list(execNg("no server", 4)).result).toEqual({
      ok: false,
      serverDown: true,
      stderr: "no server",
    });
    expect(list(execOk("{}")).result).toMatchObject({
      ok: false,
      serverDown: false,
    });
  });
});
