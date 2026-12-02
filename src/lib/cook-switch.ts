/**
 * Off-switch for paying to start or fork a cook.
 *
 * Those payments are unaudited and not signed off by the owner, so a
 * deployment that holds a real wallet key sets `COOK_PAYMENTS_DISABLED=true`.
 * With it set, the server refuses to quote a cook fee or take a cook live, and
 * the page hides "Start a cook" and "Fork". Reading cooks and posting into
 * them are untouched. Unset = open (local development and tests).
 */
export function cookPaymentsDisabled(): boolean {
  const v = (process.env.COOK_PAYMENTS_DISABLED ?? "").trim().toLowerCase();
  return v === "true" || v === "1";
}
