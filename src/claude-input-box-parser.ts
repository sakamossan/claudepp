const SGR_RE = /\x1b\[([0-9;]*)m/g;
const BOX_RULE_RE = /^\s*─{10,}\s*$/;
const BOX_LABELED_RULE_RE = /^\s*─{10,}\s+\S[^─]*\s+─+\s*$/;
const isTopRule = (line: string) =>
  BOX_RULE_RE.test(line) || BOX_LABELED_RULE_RE.test(line);
const PROMPT_MARKER = "❯";
function applySgr(dim: boolean, params: string[]): boolean {
  let next = dim;
  for (let i = 0; i < params.length;) {
    const p = params[i];
    if (p === "38" || p === "48" || p === "58") {
      const mode = params[i + 1];
      i += mode === "2" ? 5 : mode === "5" ? 3 : 1;
      continue;
    }
    if (p === "0" || p === "22") next = false;
    if (p === "2") next = true;
    i += 1;
  }
  return next;
}
function stripDimAndSgr(line: string): string {
  let out = "";
  let dim = false;
  let last = 0;
  for (const m of line.matchAll(SGR_RE)) {
    const at = m.index ?? 0;
    if (!dim) out += line.slice(last, at);
    last = at + m[0].length;
    dim = applySgr(dim, m[1] === "" ? ["0"] : m[1].split(";"));
  }
  if (!dim) out += line.slice(last);
  return out;
}
export type BoxRead = {
  body: string;
  truncated: boolean;
};
export function parseBox(ansi: string): BoxRead | null {
  const lines = ansi.split(/\r?\n/).map(stripDimAndSgr);
  let bottom = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (BOX_RULE_RE.test(lines[i])) {
      bottom = i;
      break;
    }
  }
  if (bottom < 0) return null;
  let top = -1;
  for (let i = bottom - 1; i >= 0; i--) {
    if (isTopRule(lines[i])) {
      top = i;
      break;
    }
  }
  let body = lines.slice(top + 1, bottom);
  const marker = body.findLastIndex((l) => l.includes(PROMPT_MARKER));
  if (marker >= 0) {
    const head = body[marker];
    body = [
      head.slice(head.indexOf(PROMPT_MARKER) + 1),
      ...body.slice(marker + 1),
    ];
  }
  return {
    body: body.join(" ").replace(/\s+/g, " ").trim(),
    truncated: top < 0,
  };
}
export function parseBoxBody(ansi: string): string | null {
  return parseBox(ansi)?.body ?? null;
}
