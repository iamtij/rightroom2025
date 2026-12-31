import { registrationBalance } from "./db.js";
import { addDays, manilaParts } from "./time.js";
import { REGULAR_CENTS } from "./training-director.js";

/** Last calendar day to keep the installment plan. Dec 15 + 16 days = Dec 31. */
export const INSTALLMENT_CUTOFF_DAYS = 16;

export function installmentCutoffOn(dueOn) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dueOn || ""))) return null;
  return addDays(dueOn, INSTALLMENT_CUTOFF_DAYS);
}

export function installmentFreezeStartsOn(dueOn) {
  const cutoff = installmentCutoffOn(dueOn);
  return cutoff ? addDays(cutoff, 1) : null;
}

function paidCents(items) {
  return items.reduce((sum, item) => sum + (Number(item.amount_paid_cents) || 0), 0);
}

function openingUnpaid(items) {
  const first = items[0];
  if (!first) return true;
  if (first.kind === "on_registration" || first.sequence === 1) {
    return first.status !== "paid" && first.status !== "waived" && (first.amount_paid_cents || 0) < first.amount_cents;
  }
  return false;
}

export function overdueInstallmentPastCutoff(registration, today = manilaParts().date) {
  if (!registration || registration.status !== "confirmed") return false;
  if (registration.payment_plan !== "installment") return false;
  if (registration.currency !== "PHP") return false;
  if (registration.fully_paid_at || registration.balance_cents === 0) return false;
  if (String(registration.product_code || "").startsWith("test")) return false;
  if (registration.plan_status === "frozen") return true;
  const items = registration.installments || [];
  if (openingUnpaid(items)) return false;
  const overdue = items.find((item) =>
    item.status === "due"
    && (item.amount_paid_cents || 0) < item.amount_cents
    && item.kind !== "on_registration"
    && item.due_on
    && item.due_on < today
  );
  if (!overdue) return false;
  const cutoff = installmentCutoffOn(overdue.due_on);
  return Boolean(cutoff && today > cutoff);
}

export function applyInstallmentFreeze(db, registrationId, today = manilaParts().date) {
  const id = Number(registrationId);
  if (!id) return false;
  const registration = db.prepare(`
    SELECT r.*, p.code AS product_code
    FROM registrations r
    JOIN ticket_products p ON p.id = r.product_id
    WHERE r.id = ?
  `).get(id);
  if (!registration) return false;
  const installments = db.prepare(`
    SELECT * FROM registration_installments
    WHERE registration_id = ?
    ORDER BY sequence
  `).all(id);
  const snapshot = {
    ...registration,
    balance_cents: registrationBalance(db, id),
    installments,
  };
  if (registration.plan_status === "frozen") return false;
  if (!overdueInstallmentPastCutoff(snapshot, today)) return false;

  const paid = paidCents(installments);
  const remaining = Math.max(0, REGULAR_CENTS - paid);
  const target = installments.find((item) => item.status === "due" && (item.amount_paid_cents || 0) < item.amount_cents)
    || installments.find((item) => item.status !== "paid" && item.status !== "waived");
  if (!target) return false;

  const run = db.transaction(() => {
    db.prepare(`
      UPDATE registration_installments
      SET amount_cents = 0, status = 'waived'
      WHERE registration_id = ? AND id != ? AND status != 'paid'
    `).run(id, target.id);
    if (remaining <= 0) {
      db.prepare(`
        UPDATE registration_installments
        SET amount_cents = ?, status = 'paid', paid_at = COALESCE(paid_at, ?)
        WHERE id = ?
      `).run(Math.max(target.amount_cents, target.amount_paid_cents), new Date().toISOString(), target.id);
      db.prepare(`
        UPDATE registrations
        SET amount_due_cents = ?, plan_status = 'fully_paid',
            qr_token = COALESCE(qr_token, lower(hex(randomblob(16)))),
            fully_paid_at = COALESCE(fully_paid_at, ?)
        WHERE id = ?
      `).run(REGULAR_CENTS, new Date().toISOString(), id);
      return;
    }
    db.prepare(`
      UPDATE registration_installments
      SET amount_cents = ?, status = 'due'
      WHERE id = ?
    `).run(target.amount_paid_cents + remaining, target.id);
    db.prepare(`
      UPDATE registrations
      SET amount_due_cents = ?, plan_status = 'frozen'
      WHERE id = ?
    `).run(REGULAR_CENTS, id);
  });
  run();
  return true;
}

export function freezeOverdueInstallments(db, today = manilaParts().date) {
  const rows = db.prepare(`
    SELECT r.id
    FROM registrations r
    JOIN ticket_products p ON p.id = r.product_id
    WHERE r.status = 'confirmed'
      AND r.payment_plan = 'installment'
      AND r.currency = 'PHP'
      AND r.fully_paid_at IS NULL
      AND r.plan_status != 'frozen'
      AND p.code NOT LIKE 'test%'
  `).all();
  let frozen = 0;
  for (const row of rows) {
    if (applyInstallmentFreeze(db, row.id, today)) frozen += 1;
  }
  return frozen;
}
