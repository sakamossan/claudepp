import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import {
  buildDist,
  PKG_ROOT,
  claudepp as runDistCli,
} from "./__tests__/dist-cli.js";
import { selfSendWatchLog } from "./self-send.js";

const exTest = test.skipIf(!process.env.EXTERNAL);
const SMOKE_TEST_TIMEOUT_MS = 10 * 60 * 1000;
const CLAUDE_CWD = process.env.CLAUDEPP_SMOKE_REX_CWD ?? PKG_ROOT;
const SESSION = `claudepp-smoke-${randomUUID().slice(0, 8)}`;
const CALLER_SESSION = `${SESSION}-caller`;
let callerBlock = "";
const claudepp = (args: string[]) =>
  runDistCli(args, { ...process.env, REX_BLOCK: callerBlock });
const rex = (...args: string[]) => {
  const { REX_BLOCK: _rexBlock, ...env } = process.env;
  return spawnSync("rex", ["--autostart=false", ...args], {
    encoding: "utf8",
    env,
  });
};
beforeAll(async () => {
  if (!process.env.EXTERNAL) return;
  await buildDist();
  for (const session of [SESSION, CALLER_SESSION]) {
    const r = rex("new", session);
    if (r.status !== 0) throw new Error(`rex new に失敗: ${r.stderr}`);
  }
  const caller = rex("block", "inspect", "-s", CALLER_SESSION, "--json");
  if (caller.status !== 0)
    throw new Error(`rex block inspect に失敗: ${caller.stderr}`);
  callerBlock = JSON.parse(caller.stdout).block.block_id;
}, 300000);
afterAll(() => {
  if (!process.env.EXTERNAL) return;
  for (const session of [SESSION, CALLER_SESSION]) rex("kill", session);
});
exTest(
  "launch --prompt → send → /exit が通る",
  async () => {
    const launched = await claudepp([
      "launch",
      "--session",
      SESSION,
      "--cwd",
      CLAUDE_CWD,
      "--label",
      `${SESSION}-claude`,
      "--prompt",
      "ok とだけ返してください。ツールは使わないでください",
    ]);
    expect(launched.json, launched.stderr).toMatchObject({
      ok: true,
      promptSent: true,
    });
    const block = launched.json.block as string;
    const ready = await claudepp(["wait-input-ready", "--block", block]);
    expect(ready.json, ready.stderr).toMatchObject({ ok: true });
    const sent = await claudepp([
      "send",
      "--block",
      block,
      "もう一度 ok とだけ返してください",
    ]);
    expect(sent.json, sent.stderr).toMatchObject({
      ok: true,
      evidence: "rex-program-working",
    });
    expect(
      (await claudepp(["wait-input-ready", "--block", block])).json,
    ).toMatchObject({
      ok: true,
    });
    const exited = await claudepp(["send", "--block", block, "/exit"]);
    expect(exited.json, exited.stderr).toMatchObject({
      ok: true,
      evidence: "rex-program-gone",
    });
  },
  SMOKE_TEST_TIMEOUT_MS,
);
exTest(
  "self-send は $REX_BLOCK のブロックへ送り、watcher が成功をログに書く",
  async () => {
    const launched = await claudepp([
      "launch",
      "--session",
      SESSION,
      "--cwd",
      CLAUDE_CWD,
      "--label",
      `${SESSION}-self-send`,
    ]);
    expect(launched.json, launched.stderr).toMatchObject({ ok: true });
    const block = launched.json.block as string;
    const rename = `/rename ${SESSION}-renamed`;
    const armed = await runDistCli(["self-send", rename], {
      ...process.env,
      HERDR_PANE_ID: "",
      REX_BLOCK: block,
    });
    expect(armed.json, armed.stderr).toMatchObject({
      ok: true,
      block,
      armed: true,
    });
    const watched = await vi.waitFor(
      () => JSON.parse(readFileSync(selfSendWatchLog(block), "utf8")),
      { timeout: 60000, interval: 500 },
    );
    expect(watched).toMatchObject({
      ok: true,
      block,
      sent: [{ prompt: rename, evidence: "claude-box-cleared" }],
    });
  },
  SMOKE_TEST_TIMEOUT_MS,
);
exTest(
  "存在しない --cwd の launch は usage で止まり、ブロックを作らない",
  async () => {
    const label = `${SESSION}-no-such-cwd`;
    const launched = await claudepp([
      "launch",
      "--session",
      SESSION,
      "--label",
      label,
      "--cwd",
      `${CLAUDE_CWD}/${label}`,
    ]);
    expect(launched.json, launched.stderr).toMatchObject({
      ok: false,
      error: "usage",
    });
    expect(rex("block", "inspect", "-s", SESSION, label).status).not.toBe(0);
  },
  SMOKE_TEST_TIMEOUT_MS,
);
