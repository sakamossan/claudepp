import { afterEach, beforeEach, vi } from "vitest";

const START = new Date("2026-12-27T00:00:00Z").getTime();
export function useVirtualClock(): {
  reset: () => void;
} {
  let now = START;
  const reset = () => {
    now = START;
    vi.setSystemTime(now);
  };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    reset();
    vi.spyOn(Atomics, "wait").mockImplementation(((
      _array: Int32Array,
      _index: number,
      _value: number,
      ms: number,
    ) => {
      now += Math.max(ms, 1);
      vi.setSystemTime(now);
      return "timed-out";
    }) as typeof Atomics.wait);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  return { reset };
}
