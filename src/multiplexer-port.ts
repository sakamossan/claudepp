import type { BoxRead } from "./claude-input-box-parser.js";
import type { ScreenDetection } from "./herdr-adapter.js";
import type { ProgramStatusRecord } from "./rex-adapter.js";

export type Multiplexer = "herdr" | "rex";
export const DEFAULT_MULTIPLEXER: Multiplexer = "rex";
export type TargetLiveness = {
  agentStatus: string | null;
  claudeHasLeft: boolean;
};
export type LaunchedAgentPhase = "gone" | "not-reporting-yet" | "reporting";
export type FailureDiagnostics =
  | {
      detection: ScreenDetection | null;
      programStatus?: never;
    }
  | {
      programStatus: ProgramStatusRecord | null;
      detection?: never;
    };
export type TerminalSnapshot = {
  agentStatus: string | null;
  diagnostics: FailureDiagnostics;
};
export type MultiplexerVocabulary = {
  agentWorking: "herdr-agent-working" | "rex-program-working";
  agentGone: "herdr-agent-gone" | "rex-program-gone";
};
export type MultiplexerPort = {
  readTargetLiveness(target: string): TargetLiveness | null;
  readLaunchedAgentPhase(target: string): LaunchedAgentPhase;
  isTargetStillObservable(target: string): boolean;
  readAgentStatus(target: string): string | null;
  waitIdle(target: string, timeoutMs: number): boolean;
  waitIdleOrBlocked(target: string, timeoutMs: number): boolean;
  waitWorking(target: string, timeoutMs: number): boolean;
  readVisible(target: string): string;
  readBox(target: string): BoxRead | null;
  readBoxBody(target: string): string | null;
  pressKey(target: string, key: "enter" | "escape"): void;
  typeText(target: string, text: string): void;
  typeTextThenEnter(target: string, text: string): void;
  readFailureDiagnostics(target: string): FailureDiagnostics;
  readTerminalSnapshot(target: string): TerminalSnapshot;
  exitDialogRequiresBlockedStatus: boolean;
  vocabulary: MultiplexerVocabulary;
};
export type ResolvedDestination = {
  port: MultiplexerPort;
  target: string;
  key:
    | {
        target: string;
      }
    | {
        block: string;
      };
};
export function pickFailureDiagnostics(
  from: Partial<FailureDiagnostics>,
): FailureDiagnostics | Record<string, never> {
  if (from.detection !== undefined) return { detection: from.detection };
  if (from.programStatus !== undefined)
    return { programStatus: from.programStatus };
  return {};
}
export function diagnosticsReadingHint(from: Partial<FailureDiagnostics>): {
  subject: string;
  jq: string;
} {
  return from.programStatus !== undefined
    ? { subject: "the reported status", jq: "`| jq .programStatus`" }
    : { subject: "the screen classification", jq: "`| jq .detection`" };
}
