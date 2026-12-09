/** Admin-only First Mover installment. Public registration keeps the December start. */
export const FIRST_MOVER_JAN15_SCHEDULE = [
  { sequence: 1, kind: "on_registration", due_on: null, days_after: null, amount_cents: 100_000 },
  { sequence: 2, kind: "fixed_date", due_on: "2027-01-15", days_after: null, amount_cents: 200_000 },
  { sequence: 3, kind: "fixed_date", due_on: "2027-02-15", days_after: null, amount_cents: 200_000 },
  { sequence: 4, kind: "fixed_date", due_on: "2027-03-15", days_after: null, amount_cents: 200_000 },
  { sequence: 5, kind: "fixed_date", due_on: "2027-04-15", days_after: null, amount_cents: 200_000 },
  { sequence: 6, kind: "fixed_date", due_on: "2027-05-15", days_after: null, amount_cents: 400_000 },
];
