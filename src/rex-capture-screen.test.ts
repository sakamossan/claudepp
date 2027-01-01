import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseBox } from "./claude-input-box-parser.js";
import {
  expandCursorForwardToSpaces,
  replaceNoBreakSpaceWithSpace,
  takeVisibleRows,
  visibleScreenText,
  visibleScreenWithSgr,
} from "./rex-capture-screen.js";
import {
  EXIT_DIALOG_RE,
  INTERSTITIAL_RE,
  RC_CONNECTING_RE,
  WORKSPACE_TRUST_RE,
} from "./sender.js";

const ROWS = 24;
function fixture(name: string): string {
  return readFileSync(
    join(import.meta.dirname, "__tests__", "fixtures", name),
    "utf8",
  );
}
function matches(text: string) {
  return {
    rcConnecting: RC_CONNECTING_RE.test(text),
    interstitial: INTERSTITIAL_RE.test(text),
    workspaceTrust: WORKSPACE_TRUST_RE.test(text),
    exitDialog: EXIT_DIALOG_RE.test(text),
  };
}
const NONE = {
  rcConnecting: false,
  interstitial: false,
  workspaceTrust: false,
  exitDialog: false,
};
describe("takeVisibleRows", () => {
  it("末尾の空行も 1 行として数える (content が \\r\\n で終わるのは最後の行が空だから)", () => {
    expect(takeVisibleRows("a\r\nb\r\n", 2)).toEqual(["b", ""]);
  });
  it("最後の行が空でなければ \\r\\n で終わらない", () => {
    expect(takeVisibleRows("a\r\nb\r\nc", 2)).toEqual(["b", "c"]);
  });
  it("スクロールバックを含む content から末尾 rows 行だけを返す", () => {
    const rows = takeVisibleRows(fixture("wrapped-multiline.vt"), ROWS);
    expect(rows).toHaveLength(ROWS);
    expect(fixture("wrapped-multiline.vt").split("\n").length).toBeGreaterThan(
      ROWS,
    );
  });
});
describe("expandCursorForwardToSpaces / replaceNoBreakSpaceWithSpace", () => {
  it("\\e[nC を空白 n 個にし、引数なしは 1 個にする", () => {
    expect(expandCursorForwardToSpaces("a\u001B[3Cb\u001B[Cc")).toBe("a   b c");
  });
  it("U+00A0 を U+0020 にする", () => {
    expect(replaceNoBreakSpaceWithSpace("❯ hi")).toBe("❯ hi");
  });
});
describe("rex の実機の画面", () => {
  it("空の box: dim の placeholder を本文に数えない", () => {
    const content = fixture("empty-box.vt");
    expect(parseBox(visibleScreenWithSgr(content, ROWS))).toEqual({
      body: "",
      truncated: false,
    });
    expect(matches(visibleScreenText(content, ROWS))).toEqual(NONE);
  });
  it("ラベル付きの上端の罫線 (OSC 8 が行頭に付く) を上端として認める", () => {
    const content = fixture("typed-labeled-rule.vt");
    expect(parseBox(visibleScreenWithSgr(content, ROWS))).toEqual({
      body: "-n hello",
      truncated: false,
    });
  });
  it("折り返した複数行の本文を空白 1 個で連結し、\\e[1C を空白として読む", () => {
    const content = fixture("wrapped-multiline.vt");
    expect(parseBox(visibleScreenWithSgr(content, ROWS))).toEqual({
      body:
        "これは折り返しの確認です。The quick brown fox jumps over the lazy dog, and " +
        "then the quick brown fox jumps again over the lazy dog twice. " +
        "日本語の文章も混ぜて 二重空白 も入れる。",
      truncated: false,
    });
  });
  it("起動直後 (画面の下側が空いている) は罫線が無く null", () => {
    const content = fixture("startup-partial.vt");
    expect(parseBox(visibleScreenWithSgr(content, ROWS))).toBeNull();
    expect(matches(visibleScreenText(content, ROWS))).toEqual(NONE);
  });
  it("/rc connecting の表示中: box は空で、RC_CONNECTING_RE に一致する", () => {
    const content = fixture("rc-connecting.vt");
    expect(parseBox(visibleScreenWithSgr(content, ROWS))).toEqual({
      body: "",
      truncated: false,
    });
    expect(matches(visibleScreenText(content, ROWS))).toEqual({
      ...NONE,
      rcConnecting: true,
    });
  });
  it("workspace trust ダイアログ: WORKSPACE_TRUST_RE に一致し、box は null ではない", () => {
    const content = fixture("workspace-trust.vt");
    expect(parseBox(visibleScreenWithSgr(content, ROWS))).toEqual({
      body: ".bashrc elapsed time: 986.2ms",
      truncated: true,
    });
    expect(matches(visibleScreenText(content, ROWS))).toEqual({
      ...NONE,
      workspaceTrust: true,
    });
  });
  it("exit 時の background work ダイアログ: EXIT_DIALOG_RE に一致し、box は空に読める", () => {
    const content = fixture("exit-dialog.vt");
    expect(parseBoxBody(content)).toBe("");
    expect(matches(visibleScreenText(content, ROWS))).toEqual({
      ...NONE,
      exitDialog: true,
    });
  });
});
function parseBoxBody(content: string): string | null {
  return parseBox(visibleScreenWithSgr(content, ROWS))?.body ?? null;
}
