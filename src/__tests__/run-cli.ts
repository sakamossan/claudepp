import { run as runCli } from "../cli.js";

export const runWithAnyCwd: typeof runCli = (argv, deps) =>
  runCli(argv, { isDirectory: () => true, ...deps });
