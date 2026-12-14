/**
 * A signed-out Preflight row shows its browser code only for this many days after the input.
 * The code stays the same for as long as the browser keeps its device id, so an older row would
 * let an operator tie every past input of that browser to one person. load_admin_lead_inputs
 * applies the same window in the database; this copy guards the response and labels the row.
 */
export const PREFLIGHT_BROWSER_KEY_DAYS = 7;

const DAY_MS = 86_400_000;

export function isPreflightBrowserKeyVisible(inputAt: string, now: number = Date.now()): boolean {
    const at = Date.parse(inputAt);
    return Number.isFinite(at) && now - at <= PREFLIGHT_BROWSER_KEY_DAYS * DAY_MS;
}
