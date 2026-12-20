// Local-calendar ISO dates. Pure, framework-agnostic.
//
// `Date.prototype.toISOString()` formats in UTC, so `toISOString().slice(0, 10)`
// returns TOMORROW's date during the evening west of UTC (e.g. after 6 PM in
// US Central time) and yesterday's for date math done in local time east of
// UTC. Ledger dates are calendar days in the user's own time zone, so format
// from the local components instead.

/** A Date's LOCAL calendar date as ISO `YYYY-MM-DD`. */
export function localIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Today's date in the user's local time zone, as ISO `YYYY-MM-DD`. */
export function todayIso(): string {
  return localIsoDate(new Date());
}
