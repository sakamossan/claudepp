import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import { buildDist, capture, claudepp } from "./__tests__/dist-cli.js";

const exTest = test.skipIf(!process.env.EXTERNAL);
const LAUNCH_TEST_TIMEOUT_MS = 7 * 60 * 1000;
const SMOKE_PROMPT = "ok とだけ返してください。ツールは使わないでください";
const LONG_SMOKE_PROMPT = `${"filler ".repeat(180)}ここまでの filler は無視して、ok とだけ返してください。ツールは使わないでください`;
function launchedMessage(launched: {
  stderr: string;
  json: Record<string, unknown>;
}): string {
  return `${launched.stderr}\n--- json ---\n${JSON.stringify(launched.json, null, 2)}`;
}
async function closeTabByLabel(label: string): Promise<void> {
  const ids = async () => {
    const r = await capture("herdr", ["tab", "list"]);
    if (r.code !== 0) return [];
    const tabs: {
      tab_id?: string;
      label?: string;
    }[] = JSON.parse(r.stdout)?.result?.tabs ?? [];
    return tabs.flatMap((t) =>
      t.label === label && t.tab_id ? [t.tab_id] : [],
    );
  };
  const hit = await ids();
  if (hit.length !== 1) return;
  await capture("herdr", ["tab", "close", hit[0]]);
  expect(await ids()).toEqual([]);
}
async function liveSessionNames(): Promise<string[]> {
  const r = await capture("claude", ["agents", "--json"]);
  if (r.code !== 0) return [];
  const agents: {
    name?: string;
  }[] = JSON.parse(r.stdout);
  return Array.isArray(agents)
    ? agents.flatMap((a) => (a.name ? [a.name] : []))
    : [];
}
const CLAUDE_CONFIG = join(homedir(), ".claude.json");
async function trustedProjects(): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(CLAUDE_CONFIG, "utf8"));
    const projects = (
      parsed as {
        projects?: unknown;
      }
    )?.projects;
    return projects && typeof projects === "object"
      ? (projects as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}
async function expectUntrusted(cwd: string): Promise<void> {
  const projects = await trustedProjects();
  const trusted: string[] = [];
  for (let dir = cwd; ; dir = dirname(dir)) {
    const entry = projects[dir] as
      | {
          hasTrustDialogAccepted?: unknown;
        }
      | undefined;
    if (entry?.hasTrustDialogAccepted === true) trusted.push(dir);
    if (dir === parse(dir).root) break;
  }
  expect(
    trusted,
    `${cwd} の祖先が trust 済みなので trust ダイアログを踏めない。この検証はホストの状態に依存するので skip せず落とす`,
  ).toEqual([]);
}
async function forgetProject(cwd: string): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(CLAUDE_CONFIG, "utf8");
  } catch {
    return;
  }
  const parsed = JSON.parse(raw) as {
    projects?: Record<string, unknown>;
  };
  if (!parsed.projects || !(cwd in parsed.projects)) return;
  delete parsed.projects[cwd];
  await writeFile(
    CLAUDE_CONFIG,
    `${JSON.stringify(parsed, null, 2)}\n`,
    "utf8",
  );
}
async function trustProject(cwd: string): Promise<void> {
  const parsed = JSON.parse(await readFile(CLAUDE_CONFIG, "utf8")) as {
    projects?: Record<string, unknown>;
  };
  parsed.projects ??= {};
  const entry = parsed.projects[cwd];
  parsed.projects[cwd] = {
    ...(entry && typeof entry === "object" ? entry : {}),
    hasTrustDialogAccepted: true,
  };
  await writeFile(
    CLAUDE_CONFIG,
    `${JSON.stringify(parsed, null, 2)}\n`,
    "utf8",
  );
  const projects = await trustedProjects();
  expect(
    (
      projects[cwd] as
        | {
            hasTrustDialogAccepted?: unknown;
          }
        | undefined
    )?.hasTrustDialogAccepted,
    `${cwd} の trust 登録を読み戻せない`,
  ).toBe(true);
}
async function makeTrustedCwd(prefix: string): Promise<string> {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  await trustProject(cwd);
  return cwd;
}
async function makeUntrustedCwd(): Promise<string> {
  const cwd = await realpath(
    await mkdtemp(join(homedir(), "claudepp-smoke-untrusted-")),
  );
  const inited = await capture("git", ["init", "--quiet", cwd]);
  expect(inited.code, inited.stderr).toBe(0);
  await expectUntrusted(cwd);
  return cwd;
}
describe("claudepp 実機スモーク (EXTERNAL)", () => {
  beforeAll(buildDist, 300000);
  exTest(
    "未 trust な cwd では Enter を撃たず untrusted-workspace で止まり、claude は生き残る",
    async () => {
      const agentName = `claudepp-untrusted-${randomUUID().slice(0, 8)}`;
      const cwd = await makeUntrustedCwd();
      try {
        const launched = await claudepp([
          "launch",
          "--multiplexer",
          "herdr",
          "--cwd",
          cwd,
          "--agent-name",
          agentName,
          "--prompt",
          SMOKE_PROMPT,
          "--",
          "-n",
          agentName,
        ]);
        expect(launched.json, launchedMessage(launched)).toMatchObject({
          ok: false,
          error: "untrusted-workspace",
          stage: "dialog",
          agentName,
          hint: "claudepp explain input-ready",
        });
        expect(launched.code).toBe(1);
        expect(
          (
            launched.json as {
              trace: {
                stage: string;
                result: string;
              }[];
            }
          ).trace,
        ).toContainEqual(
          expect.objectContaining({ stage: "dialog", result: "fail-closed" }),
        );
        const visibleScreen = String(launched.json["visibleScreen"] ?? "");
        const cursor = visibleScreen
          .split("\n")
          .filter((line) => line.includes("❯"))
          .map((line) => line.trim());
        expect(cursor, visibleScreen).toEqual(["❯ No, exit"]);
        expect(visibleScreen).toContain("Yes, I trust this folder");
        const pane = String(launched.json["pane"] ?? "");
        const alive = await capture("herdr", ["agent", "get", pane]);
        expect(alive.code, alive.stdout || alive.stderr).toBe(0);
        expect(JSON.parse(alive.stdout).result.agent).toMatchObject({
          name: agentName,
          agent_status: "blocked",
        });
      } finally {
        await closeTabByLabel(agentName).catch(() => undefined);
        await forgetProject(cwd).catch(() => undefined);
        await rm(cwd, { recursive: true, force: true });
      }
    },
    LAUNCH_TEST_TIMEOUT_MS,
  );
  exTest(
    "dist の CLI で launch → send + read-back 検証 → 不在確認まで通る",
    async () => {
      const agentName = `claudepp-smoke-${randomUUID().slice(0, 8)}`;
      const cwd = await makeTrustedCwd("claudepp-smoke-");
      try {
        const launched = await claudepp([
          "launch",
          "--multiplexer",
          "herdr",
          "--cwd",
          cwd,
          "--agent-name",
          agentName,
          "--prompt",
          SMOKE_PROMPT,
          "--",
          "-n",
          agentName,
        ]);
        expect(launched.json, launchedMessage(launched)).toMatchObject({
          ok: true,
          agentName,
          promptSent: true,
          trace: expect.any(Array),
        });
        expect(launched.code).toBe(0);
        const stages = (
          launched.json as {
            trace: {
              stage: string;
            }[];
          }
        ).trace.map((e) => e.stage);
        expect(stages.slice(0, 5)).toEqual([
          "probe",
          "tab",
          "shell",
          "start",
          "agent",
        ]);
        expect(stages).toContain("enter");
        await closeTabByLabel(agentName);
        expect(await liveSessionNames()).not.toContain(agentName);
      } finally {
        await closeTabByLabel(agentName).catch(() => undefined);
        await forgetProject(cwd).catch(() => undefined);
        await rm(cwd, { recursive: true, force: true });
      }
    },
    LAUNCH_TEST_TIMEOUT_MS,
  );
  exTest(
    "1 write で割れる長さの本文も chunk 送出で欠けずに届く",
    async () => {
      const agentName = `claudepp-smoke-long-${randomUUID().slice(0, 8)}`;
      const cwd = await makeTrustedCwd("claudepp-smoke-long-");
      try {
        const launched = await claudepp([
          "launch",
          "--multiplexer",
          "herdr",
          "--cwd",
          cwd,
          "--agent-name",
          agentName,
          "--prompt",
          LONG_SMOKE_PROMPT,
          "--",
          "-n",
          agentName,
        ]);
        expect(launched.json, launchedMessage(launched)).toMatchObject({
          ok: true,
          agentName,
          promptSent: true,
        });
        expect(launched.code).toBe(0);
        const trace = (
          launched.json as {
            trace: {
              stage: string;
              result: string;
            }[];
          }
        ).trace;
        expect(trace.filter((e) => e.result === "partial")).toEqual([]);
        expect(trace).toContainEqual(
          expect.objectContaining({ stage: "type", result: "ok" }),
        );
        await closeTabByLabel(agentName);
        expect(await liveSessionNames()).not.toContain(agentName);
      } finally {
        await closeTabByLabel(agentName).catch(() => undefined);
        await forgetProject(cwd).catch(() => undefined);
        await rm(cwd, { recursive: true, force: true });
      }
    },
    LAUNCH_TEST_TIMEOUT_MS,
  );
});
