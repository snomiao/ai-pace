import { activePlan, budgets, earliestPlan, evaluate, expectedEnd, fiveHourFor, unreliable } from "./pace.js";

// Only accept rows from the anonymous dashboard reader. Keep history, labels
// from the browser and the underlying provider responses out of the CLI.
export function paceReport(snapshot, now = Date.now()) {
  const plan = earliestPlan(activePlan(snapshot.announcement, now), snapshot.expectedReset, now);
  const rows = snapshot.rows.map(row =>
    evaluate(snapshot.offline ? { ...row, stale: true } : row, now, plan));
  function window(row) {
    const { used, left, usable, even, delta, reset, due, read, hours, stale } = row;
    const state = row.ended ? "ended" : row.error ? "error" : stale ? "stale" : row.state;
    return {
      used, left, usable, even, delta, reset, due, read, hours, stale, state,
      reliable: !unreliable(row), via: row.via ?? null,
      deadline: row.planned ? (row.manual ? "expected" : "announced") : "provider",
    };
  }
  return {
    now, checked: snapshot.checked, offline: !!snapshot.offline, partial: !!snapshot.partial,
    credits: rows.filter(row=>row.kind==="balance").map(row=>({
      account:row.account, label:row.label, balance:row.balance, read:row.read, reliable:!unreliable(row),
    })),
    budgets: budgets(rows).map(row => {
      const short = fiveHourFor(row, rows);
      return {
        account: row.account, label: row.label, ...window(row),
        ...(row.fiveHourDisabled && !short && {fiveHourDisabled:true}),
        forecast: expectedEnd(row, now), fiveHour: short ? window(short) : null,
      };
    }),
  };
}
