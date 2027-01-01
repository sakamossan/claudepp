import { describe, expect, it } from "vitest";
import { cmd } from "./command-exec.js";

describe("cmd", () => {
  it("起動できないコマンドは非 0 で、stderr に理由を載せる", () => {
    const r = cmd("claudepp-no-such-binary", []);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("claudepp-no-such-binary ENOENT");
  });
  it("起動できたコマンドの stderr はそのまま返す", () => {
    const r = cmd(process.execPath, [
      "-e",
      "process.stderr.write('boom'); process.exit(3)",
    ]);
    expect(r).toEqual({ code: 3, stdout: "", stderr: "boom" });
  });
});
