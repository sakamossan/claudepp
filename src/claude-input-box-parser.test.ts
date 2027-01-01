import { describe, expect, it } from "vitest";
import { parseBox, parseBoxBody } from "./claude-input-box-parser.js";

const RULE = `\x1b[0m\x1b[38;2;136;136;136m${"─".repeat(80)}\x1b[0m`;
const STATUS = [
  "  \u001B[0m\u001B[38;5;30mdevbox\u001B[0m\u001B[38;5;188m:\u001B[0m\u001B[38;5;155mprobe\u001B[0m",
  "  \u001B[0m\u001B[38;5;178mOpus 5\u001B[0m",
];
function screen(...boxLines: string[]): string {
  return [RULE, ...boxLines, RULE, ...STATUS].join("\r\n");
}
describe("parseBoxBody", () => {
  it("空の box は placeholder ヒント (dim) を本文として数えず空を返す", () => {
    const dump = screen(
      '❯ \u001B[0m\u001B[2mTry "how does <filepath> work?"\u001B[0m',
    );
    expect(parseBoxBody(dump)).toBe("");
  });
  it("入力済みの本文はそのまま返す (実入力は装飾なしで描かれる)", () => {
    expect(parseBoxBody(screen("❯ hello world"))).toBe("hello world");
  });
  it("送出済みで空になった box は空を返す", () => {
    expect(parseBoxBody(screen("❯"))).toBe("");
  });
  it("折り返した複数行の本文を空白 1 個で畳んで連結する", () => {
    const dump = screen(
      "❯ これは検証用の長い本文です。/loop 30m /run-in-the-loop という送出本文を模し",
      "  た文字列で、折り返しが起きる程度の長さにしてあります。abcdefghij klmnopqrst",
      "  uvwxyz 0123456789",
    );
    expect(parseBoxBody(dump)).toBe(
      "これは検証用の長い本文です。/loop 30m /run-in-the-loop という送出本文を模し " +
        "た文字列で、折り返しが起きる程度の長さにしてあります。abcdefghij klmnopqrst " +
        "uvwxyz 0123456789",
    );
  });
  it("本文が縦に溢れて上端の罫線と ❯ が画面外でも可視分を本文として返す", () => {
    const dump = ["  line 39", "  line 40", RULE, ...STATUS].join("\r\n");
    expect(parseBoxBody(dump)).toBe("line 39 line 40");
  });
  it("罫線が 1 本も無ければ判定不能として null を返す", () => {
    expect(parseBoxBody("no box here\r\njust text\r\n")).toBeNull();
  });
  it("セッション名を咥えた上端の罫線も上端として認める (#3205)", () => {
    const labeled = `${"─".repeat(94)} claudepp-3205 ─`;
    const dump = [labeled, "❯ hello world", RULE, ...STATUS].join("\r\n");
    expect(parseBox(dump)).toEqual({ body: "hello world", truncated: false });
  });
  it("ラベル付きの罫線は下端としては採らない (緩めるのは上端だけ。#3205)", () => {
    const labeled = `${"─".repeat(94)} claudepp-3205 ─`;
    const dump = [RULE, "❯ hello", labeled, ...STATUS].join("\r\n");
    expect(parseBoxBody(dump)).toBe("");
  });
  it("上端の罫線が見つかれば truncated: false (本文は全部画面内。#3205)", () => {
    expect(parseBox(screen("❯ hello world"))).toEqual({
      body: "hello world",
      truncated: false,
    });
  });
  it("下端の罫線しか無ければ truncated: true (読めたのは末尾側だけ。#3205)", () => {
    const dump = ["  line 39", "  line 40", RULE, ...STATUS].join("\r\n");
    expect(parseBox(dump)).toEqual({
      body: "line 39 line 40",
      truncated: true,
    });
  });
  it("workspace trust ダイアログは null ではなく空本文を返す (#1792)", () => {
    const AMBER = "\u001B[0m\u001B[38;2;255;193;7m";
    const GREY = "\u001B[0m\u001B[38;2;153;153;153m";
    const dump = [
      "",
      `${AMBER}${"─".repeat(120)}\x1b[0m`,
      ` ${AMBER}\x1b[1mAccessing workspace:\x1b[0m`,
      "",
      " \u001B[0m\u001B[1m/home/you/trust-probe\u001B[0m",
      "",
      " Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source",
      " project, or work from your team). If not, take a moment to review what's in this folder first.",
      "",
      " Claude Code'll be able to read, edit, and execute files here.",
      "",
      ` ${GREY}Security guide\x1b[0m`,
      "",
      ` \x1b[0m\x1b[38;2;177;185;249m❯ No, exit\x1b[0m`,
      "   Yes, I trust this folder",
      "",
      ` ${GREY}Enter to confirm · Esc to cancel\x1b[0m`,
    ].join("\r\n");
    expect(parseBoxBody(dump)).toBe("");
  });
});
