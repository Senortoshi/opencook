import { afterEach, describe, expect, it } from "vitest";
import { cookPaymentsDisabled } from "./cook-switch";

describe("cookPaymentsDisabled", () => {
  const before = process.env.COOK_PAYMENTS_DISABLED;
  afterEach(() => {
    if (before === undefined) delete process.env.COOK_PAYMENTS_DISABLED;
    else process.env.COOK_PAYMENTS_DISABLED = before;
  });

  it("is open when unset or anything other than true/1", () => {
    delete process.env.COOK_PAYMENTS_DISABLED;
    expect(cookPaymentsDisabled()).toBe(false);
    for (const v of ["", "false", "0", "no", "off"]) {
      process.env.COOK_PAYMENTS_DISABLED = v;
      expect(cookPaymentsDisabled()).toBe(false);
    }
  });

  it("is closed for true or 1, any case, with spaces", () => {
    for (const v of ["true", "1", " TRUE ", "True"]) {
      process.env.COOK_PAYMENTS_DISABLED = v;
      expect(cookPaymentsDisabled()).toBe(true);
    }
  });
});
