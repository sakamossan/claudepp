const CURSOR_FORWARD_RE = /\x1b\[(\d*)C/g;
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const NON_SGR_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-ln-~]/g;
const SGR_RE = /\x1b\[[0-9;:]*m/g;
const NO_BREAK_SPACE = String.fromCodePoint(160);
export function takeVisibleRows(content: string, rows: number): string[] {
  const lines = content.split("\n").map((l) => l.replace(/\r$/, ""));
  return rows > 0 ? lines.slice(-rows) : lines;
}
export function expandCursorForwardToSpaces(vt: string): string {
  return vt.replace(CURSOR_FORWARD_RE, (_, n: string) =>
    " ".repeat(n === "" ? 1 : Number(n)),
  );
}
export function replaceNoBreakSpaceWithSpace(text: string): string {
  return text.replaceAll(NO_BREAK_SPACE, " ");
}
function keepOnlySgr(line: string): string {
  return replaceNoBreakSpaceWithSpace(
    expandCursorForwardToSpaces(line)
      .replace(OSC_RE, "")
      .replace(NON_SGR_CSI_RE, ""),
  );
}
export function visibleScreenWithSgr(content: string, rows: number): string {
  return takeVisibleRows(content, rows).map(keepOnlySgr).join("\n");
}
export function visibleScreenText(content: string, rows: number): string {
  return takeVisibleRows(content, rows)
    .map((l) => keepOnlySgr(l).replace(SGR_RE, ""))
    .join("\n");
}
