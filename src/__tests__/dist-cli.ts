import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
export const PKG_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const CLAUDEPP_BIN = join(PKG_ROOT, "dist", "bin", "claudepp.js");
export async function buildDist(): Promise<void> {
  if (!process.env.EXTERNAL) return;
  if (process.env.CLAUDEPP_SMOKE_SKIP_BUILD === "1") return;
  const built = await capture("npm", ["run", "build"], {
    cwd: PKG_ROOT,
    timeoutMs: 300000,
  });
  if (built.code !== 0)
    throw new Error(
      `dist のビルドに失敗した\n${built.stdout}\n${built.stderr}`,
    );
}
export type Captured = {
  code: number;
  stdout: string;
  stderr: string;
};
export async function capture(
  file: string,
  args: string[],
  opts: {
    cwd?: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<Captured> {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      maxBuffer: 32 * 1024 * 1024,
      ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
      ...(opts.env === undefined ? {} : { env: opts.env }),
      ...(opts.timeoutMs === undefined ? {} : { timeout: opts.timeoutMs }),
    });
    return { code: 0, stdout, stderr };
  } catch (e) {
    const err = e as {
      code?: number;
      stdout?: string;
      stderr?: string;
    };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
}
export async function claudepp(
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<
  Captured & {
    json: Record<string, unknown>;
  }
> {
  const r = await capture(process.execPath, [CLAUDEPP_BIN, ...args], { env });
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    throw new Error(
      `claudepp ${args.join(" ")}: stdout が JSON として読めない (exit=${r.code})\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`,
    );
  }
  return { ...r, json };
}
