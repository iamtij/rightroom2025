import assert from "node:assert/strict";
import { openDatabase, registrationBalance } from "./db.js";
import {
  createRegistration,
  payInFullEligible,
  recordPayInFullFromGateway,
  recordPayment,
} from "./registrations.js";

delete process.env.RESEND_API_KEY;
delete process.env.SEMAPHORE_API_KEY;

const db = openDatabase(":memory:");

const partial = createRegistration(db, {
  productCode: "first_mover",
  paymentPlan: "installment",
  fullName: "Test Buyer",
  email: "buyer@example.com",
  mobile: "09171234567",
  registeredOn: "2026-11-12",
});
assert.ok(payInFullEligible(partial), "installment with many open slots should allow pay in full");
assert.equal(partial.balance_cents, 1_300_000);

recordPayment(db, { registrationId: partial.id, amountCents: 100_000, method: "manual" });
const balanceAfterFirst = registrationBalance(db, partial.id);
assert.equal(balanceAfterFirst, 1_200_000);
const mid = db.prepare("SELECT * FROM registration_installments WHERE registration_id = ? ORDER BY sequence").all(partial.id);
const refreshed = {
  ...partial,
  balance_cents: balanceAfterFirst,
  payment_plan: "installment",
  installments: mid,
};
assert.ok(payInFullEligible(refreshed), "still multiple unpaid installments");

const settled = recordPayInFullFromGateway(db, {
  registrationId: partial.id,
  amountCents: balanceAfterFirst,
  method: "hitpay:online",
  externalReference: "session-pif-test-1",
});
assert.equal(settled.balance_cents, 0);
assert.equal(settled.plan_status, "fully_paid");
assert.ok(settled.qr_token);
assert.equal(registrationBalance(db, partial.id), 0);

const ledger = db.prepare("SELECT SUM(amount_cents) AS total FROM payments WHERE registration_id = ?").get(partial.id);
assert.equal(ledger.total, 1_300_000);

const payInFullRows = db.prepare("SELECT external_reference FROM payments WHERE external_reference LIKE ?").all("session-pif-test-1:%");
assert.ok(payInFullRows.length >= 2, "one ledger row per remaining installment");
const ledgerCount = db.prepare("SELECT COUNT(*) AS count FROM payments WHERE registration_id = ?").get(partial.id).count;

const again = recordPayInFullFromGateway(db, {
  registrationId: partial.id,
  amountCents: balanceAfterFirst,
  method: "hitpay:online",
  externalReference: "session-pif-test-1",
});
assert.equal(again.balance_cents, 0);
const ledgerAgain = db.prepare("SELECT COUNT(*) AS count FROM payments WHERE registration_id = ?").get(partial.id).count;
assert.equal(ledgerAgain, ledgerCount, "idempotent replay does not add payments");

assert.equal(payInFullEligible(settled), false, "fully paid plan hides pay in full");

const singleLeft = createRegistration(db, {
  productCode: "early_bird",
  paymentPlan: "installment",
  fullName: "Almost Done",
  email: "almost@example.com",
  mobile: "09181234567",
  registeredOn: "2026-11-12",
});
for (let i = 0; i < 4; i++) {
  const due = db.prepare("SELECT id, amount_cents - amount_paid_cents AS remaining FROM registration_installments WHERE registration_id = ? AND status = 'due' ORDER BY sequence").get(singleLeft.id);
  recordPayment(db, { registrationId: singleLeft.id, installmentId: due.id, amountCents: due.remaining });
}
const lastDue = db.prepare("SELECT id, amount_cents - amount_paid_cents AS remaining FROM registration_installments WHERE registration_id = ? AND status = 'due'").get(singleLeft.id);
assert.ok(lastDue, "one installment still due");
const onlyOneOpen = {
  payment_plan: "installment",
  balance_cents: registrationBalance(db, singleLeft.id),
  installments: db.prepare("SELECT * FROM registration_installments WHERE registration_id = ? ORDER BY sequence").all(singleLeft.id),
};
assert.equal(payInFullEligible(onlyOneOpen), false, "one installment left — pay next only");

console.log("verify-pay-in-full: ok");