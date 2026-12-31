import assert from "node:assert/strict";
import { openDatabase, registrationBalance } from "./db.js";
import {
  applyInstallmentFreeze,
  freezeOverdueInstallments,
  installmentCutoffOn,
} from "./installment-freeze.js";
import {
  createRegistration,
  getRegistration,
  payInFullEligible,
  recordPayInFullFromGateway,
  recordPayment,
} from "./registrations.js";

delete process.env.RESEND_API_KEY;
delete process.env.SEMAPHORE_API_KEY;

assert.equal(installmentCutoffOn("2026-12-15"), "2026-12-31");
assert.equal(installmentCutoffOn("2027-01-15"), "2027-01-31");
assert.equal(installmentCutoffOn("2027-02-15"), "2027-03-03");

const db = openDatabase(":memory:");

function firstMoverSeat(email, mobile) {
  const registration = createRegistration(db, {
    productCode: "first_mover",
    paymentPlan: "installment",
    fullName: "Freeze Buyer",
    email,
    mobile,
    registeredOn: "2026-11-12",
  });
  recordPayment(db, { registrationId: registration.id, amountCents: 100_000, method: "manual" });
  return getRegistration(db, registration.id);
}

const cutoffSeat = firstMoverSeat("cutoff@example.com", "09170001001");
assert.equal(cutoffSeat.installments[1].due_on, "2026-12-15");
assert.equal(applyInstallmentFreeze(db, cutoffSeat.id, "2026-12-31"), false);
const stillOpen = getRegistration(db, cutoffSeat.id);
assert.equal(stillOpen.plan_status, "active");
assert.equal(stillOpen.amount_due_cents, 1_300_000);
assert.equal(registrationBalance(db, cutoffSeat.id), 1_200_000);
recordPayment(db, {
  registrationId: cutoffSeat.id,
  installmentId: stillOpen.installments[1].id,
  amountCents: 200_000,
  method: "manual",
});
assert.equal(registrationBalance(db, cutoffSeat.id), 1_000_000);

const frozenSeat = firstMoverSeat("frozen@example.com", "09170001002");
assert.equal(applyInstallmentFreeze(db, frozenSeat.id, "2027-01-01"), true);
const frozen = getRegistration(db, frozenSeat.id);
assert.equal(frozen.plan_status, "frozen");
assert.equal(frozen.amount_due_cents, 1_800_000);
assert.equal(frozen.balance_cents, 1_700_000);
assert.equal(frozen.installments.filter((item) => item.status === "paid").length, 1);
assert.equal(frozen.installments.find((item) => item.status === "due").amount_cents, 1_700_000);
assert.ok(frozen.installments.slice(2).every((item) => item.status === "waived"));
assert.equal(payInFullEligible(frozen), true);
assert.equal(applyInstallmentFreeze(db, frozenSeat.id, "2027-01-02"), false);

assert.throws(
  () => recordPayment(db, { registrationId: frozenSeat.id, amountCents: 200_000, method: "manual" }),
  /remaining Regular balance/,
);

const settled = recordPayInFullFromGateway(db, {
  registrationId: frozenSeat.id,
  amountCents: 1_700_000,
  method: "hitpay:online",
  externalReference: "freeze-pif-1",
});
assert.equal(settled.balance_cents, 0);
assert.equal(settled.plan_status, "fully_paid");
assert.equal(settled.amount_due_cents, 1_800_000);

const unpaidOpening = createRegistration(db, {
  productCode: "first_mover",
  paymentPlan: "installment",
  fullName: "No Slot Fee",
  email: "opening@example.com",
  mobile: "09170001003",
  registeredOn: "2026-11-12",
});
assert.equal(applyInstallmentFreeze(db, unpaidOpening.id, "2027-01-01"), false);

const early = createRegistration(db, {
  productCode: "early_bird",
  paymentPlan: "installment",
  fullName: "Early Buyer",
  email: "early-freeze@example.com",
  mobile: "09170001004",
  registeredOn: "2026-12-10",
});
recordPayment(db, { registrationId: early.id, amountCents: 400_000, method: "manual" });
assert.equal(applyInstallmentFreeze(db, early.id, "2027-03-03"), false);
assert.equal(applyInstallmentFreeze(db, early.id, "2027-03-04"), true);
assert.equal(getRegistration(db, early.id).balance_cents, 1_400_000);

const batch = firstMoverSeat("batch@example.com", "09170001005");
assert.equal(freezeOverdueInstallments(db, "2026-12-31") >= 0, true);
assert.equal(getRegistration(db, batch.id).plan_status, "active");
assert.equal(freezeOverdueInstallments(db, "2027-01-01") >= 1, true);
assert.equal(getRegistration(db, batch.id).plan_status, "frozen");

console.log("verify-installment-freeze: ok");
