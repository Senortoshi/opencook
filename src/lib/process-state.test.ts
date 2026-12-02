import { beforeEach, describe, expect, it, vi } from "vitest";
import { processState, resetProcessState } from "./process-state";

describe("processState", () => {
  beforeEach(() => {
    resetProcessState();
  });

  it("runs init once and returns the same object for the same name", () => {
    const init = vi.fn(() => ({ n: 0 }));
    const a = processState("x", init);
    a.n = 5;
    const b = processState("x", init);
    expect(b).toBe(a);
    expect(b.n).toBe(5);
    expect(init).toHaveBeenCalledTimes(1);
  });

  it("keeps different names apart", () => {
    const a = processState("a", () => ({ n: 1 }));
    const b = processState("b", () => ({ n: 2 }));
    expect(a).not.toBe(b);
  });

  it("survives a second copy of the module (the production-build case)", async () => {
    const first = processState("shared", () => ({ spent: 0 }));
    first.spent = 1300;
    vi.resetModules();
    const again = await import("./process-state");
    expect(again.processState).not.toBe(processState); // really a second copy
    expect(again.processState("shared", () => ({ spent: 0 })).spent).toBe(1300);
  });

  it("two copies of the spend budget share one counter", async () => {
    const a = await import("./server-spend-budget");
    vi.resetModules();
    const b = await import("./server-spend-budget");
    expect(b).not.toBe(a);
    a.recordDailySpend(1300);
    expect(b.dailySpendStatus().spentSats).toBe(1300);
  });

  it("resetProcessState starts over", () => {
    processState("x", () => ({ n: 0 })).n = 9;
    resetProcessState();
    expect(processState("x", () => ({ n: 0 })).n).toBe(0);
  });
});
