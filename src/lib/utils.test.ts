import { describe, expect, it } from "vitest";
import { clockTime, dayKey, dayLabel } from "./utils";

// All cases use UTC (`local = false`) so they do not depend on the machine's zone.
describe("post time helpers", () => {
  it("clockTime gives the time of day, zero-padded", () => {
    expect(clockTime("2026-08-02 14:11:46", false)).toBe("14:11");
    expect(clockTime("2026-08-02 07:05:00", false)).toBe("07:05");
    expect(clockTime("2026-08-02T00:00:00Z", false)).toBe("00:00");
  });

  it("dayKey is the same for two posts on one day and differs across midnight", () => {
    expect(dayKey("2026-11-11 00:00:01", false)).toBe("2026-11-11");
    expect(dayKey("2026-11-11 23:59:59", false)).toBe("2026-11-11");
    expect(dayKey("2026-11-12 00:00:00", false)).toBe("2026-11-12");
  });

  it("dayLabel names today, yesterday, a date this year, and a date in another year", () => {
    const now = new Date("2026-11-13T10:00:00Z");
    expect(dayLabel("2026-11-13 01:00:00", false, now)).toBe("Today");
    expect(dayLabel("2026-11-12 23:00:00", false, now)).toBe("Yesterday");
    expect(dayLabel("2026-11-11 15:20:00", false, now)).toBe("November 11");
    expect(dayLabel("2025-12-31 15:20:00", false, now)).toBe("December 31, 2025");
  });

  it("dayLabel calls the last day of the previous month Yesterday", () => {
    const now = new Date("2026-03-01T00:30:00Z");
    expect(dayLabel("2026-02-28 23:50:00", false, now)).toBe("Yesterday");
  });
});
