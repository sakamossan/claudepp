import { spawnSync } from "node:child_process";

export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
export type CmdResult = {
  code: number;
  stdout: string;
  stderr: string;
};
export type Exec = (bin: string, args: string[]) => CmdResult;
export function cmd(
  bin: string,
  args: string[],
  opts: {
    env?: NodeJS.ProcessEnv;
  } = {},
): CmdResult {
  const p = spawnSync(bin, args, {
    ...opts,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    code: p.status ?? 1,
    stdout: p.stdout ?? "",
    stderr: p.stderr || p.error?.message || "",
  };
}
