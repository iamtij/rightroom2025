import assert from "node:assert/strict";
import { openDatabase } from "./db.js";
import {
  listMembers,
  memberRegisterOptions,
  registerMemberByAdmin,
  saveMember,
} from "./members.js";
import { recordManualBankPayment } from "./registrations.js";

const db = openDatabase(":memory:");
db.prepare("UPDATE ticket_products SET sales_start = '2020-01-01', sales_end = '2027-12-31', payments_open = 1 WHERE code = 'first_mover'").run();

db.prepare(`
  INSERT INTO admin_users (id, email, password_hash, role, totp_enabled)
  VALUES (1, 'admin@example.com', 'x', 'admin', 1)
`).run();

saveMember(db, {
  fullName: "Bank Member",
  email: "bank.member@example.com",
  mobile: "09171110001",
  chapter: "BNI Eagles",
  category: "Care",
  businessName: "Care Co",
  regStatus: "updated",
  country: "Philippines",
  goldClub: false,
});

const member = db.prepare("SELECT * FROM members WHERE email = ?").get("bank.member@example.com");
assert.ok(member?.id);

const listed = listMembers(db);
assert.equal(listed.find((row) => row.id === member.id)?.registrationReference, null);

const options = memberRegisterOptions(db, member.id);
assert.equal(options.error, undefined);
assert.equal(options.registration, null);
assert.equal(options.defaultProductCode, "first_mover");
assert.ok(options.products.some((product) => product.code === "first_mover" && product.allowsInstallment));

const missingRef = registerMemberByAdmin(db, member.id, {
  productCode: "first_mover",
  paymentPlan: "installment",
  sendEmail: false,
}, 1);
assert.equal(missingRef.status, 400);
assert.match(missingRef.error, /Bank reference/i);

const created = registerMemberByAdmin(db, member.id, {
  productCode: "first_mover",
  paymentPlan: "installment",
  bankReference: "UB-12345",
  paidOn: "2026-11-20",
  amountReceivedCents: 100_000,
  notes: "Over the counter deposit",
  sendEmail: false,
}, 1);
assert.equal(created.error, undefined);
assert.ok(created.registration?.reference);
assert.equal(created.registration.payment_plan, "installment");
assert.equal(created.registration.attendee_type, "member");
assert.equal(created.registration.balance_cents, 1_200_000);
assert.equal(created.registration.installments.filter((item) => item.status === "paid").length, 1);
assert.equal(created.registration.installments[1].due_on, "2026-12-15");
assert.equal(created.registration.installments[1].amount_cents, 200_000);

const mover = options.products.find((product) => product.code === "first_mover");
assert.equal(mover.installmentJan15.dueTodayCents, 100_000);
assert.equal(mover.installmentJan15.totalCents, 1_300_000);
assert.deepEqual(mover.installmentJan15.rows.map((row) => [row.dueOn, row.amountCents]), [
  [null, 100_000],
  ["2027-01-15", 200_000],
  ["2027-02-15", 200_000],
  ["2027-03-15", 200_000],
  ["2027-04-15", 200_000],
  ["2027-05-15", 400_000],
]);
assert.equal(options.products.find((product) => product.code === "early_bird").installmentJan15, null);

const payment = db.prepare(`
  SELECT method, external_reference, notes, amount_cents, admin_user_id
  FROM payments
  WHERE registration_id = ?
`).get(created.registration.id);
assert.equal(payment.method, "bank");
assert.equal(payment.external_reference, "UB-12345");
assert.equal(payment.amount_cents, 100_000);
assert.equal(payment.admin_user_id, 1);
assert.match(payment.notes || "", /Paid on 2026-11-20/);
assert.match(payment.notes || "", /Over the counter deposit/);

const next = recordManualBankPayment(db, created.registration, {
  bankReference: "UB-NEXT",
  paidOn: "2026-12-15",
  amountReceivedCents: 200_000,
  notes: "December deposit",
  sendEmail: false,
}, 1);
assert.equal(next.installments.filter((item) => item.status === "paid").length, 2);
assert.equal(next.balance_cents, 1_000_000);
assert.equal(next.installments[1].status, "paid");
assert.equal(next.installments[1].amount_cents, 200_000);
const nextPay = db.prepare(`
  SELECT method, external_reference, notes, amount_cents, admin_user_id
  FROM payments WHERE external_reference = 'UB-NEXT'
`).get();
assert.equal(nextPay.method, "bank");
assert.equal(nextPay.amount_cents, 200_000);
assert.equal(nextPay.admin_user_id, 1);
assert.match(nextPay.notes || "", /Paid on 2026-12-15/);
assert.match(nextPay.notes || "", /December deposit/);
assert.throws(
  () => recordManualBankPayment(db, next, { bankReference: "", sendEmail: false }, 1),
  /Bank reference is required/,
);
assert.throws(
  () => recordManualBankPayment(db, next, { bankReference: "UB-12345", sendEmail: false }, 1),
  /already recorded/,
);
const shared = recordManualBankPayment(db, next, {
  bankReference: "UB-12345",
  paidOn: "2026-12-16",
  sendEmail: false,
  shareReference: true,
}, 1);
assert.equal(shared.installments.filter((item) => item.status === "paid").length, 3);
const sharedRows = db.prepare("SELECT share_reference, notes FROM payments WHERE external_reference = 'UB-12345' ORDER BY id").all();
assert.equal(sharedRows.length, 2);
assert.equal(sharedRows[1].share_reference, 1);
assert.match(sharedRows[1].notes || "", /Shared bank reference/);

const after = listMembers(db).find((row) => row.id === member.id);
assert.equal(after?.registrationReference, created.registration.reference);

const duplicate = registerMemberByAdmin(db, member.id, {
  productCode: "first_mover",
  paymentPlan: "full",
  bankReference: "UB-999",
  sendEmail: false,
}, 1);
assert.equal(duplicate.status, 409);
assert.equal(duplicate.reference, created.registration.reference);

saveMember(db, {
  fullName: "Full Pay Member",
  email: "full.pay@example.com",
  mobile: "09171110002",
  chapter: "BNI Eagles",
  category: "Care",
  businessName: "Care Co",
  regStatus: "updated",
  country: "Philippines",
  goldClub: false,
});
const fullMember = db.prepare("SELECT id FROM members WHERE email = ?").get("full.pay@example.com");
const full = registerMemberByAdmin(db, fullMember.id, {
  productCode: "first_mover",
  paymentPlan: "full",
  bankReference: "BDO-55",
  paidOn: "2026-11-21",
  sendEmail: false,
}, 1);
assert.equal(full.error, undefined);
assert.equal(full.registration.balance_cents, 0);
assert.equal(full.registration.plan_status, "fully_paid");
assert.ok(full.registration.qr_token);
assert.throws(
  () => recordManualBankPayment(db, full.registration, { bankReference: "BDO-EXTRA", sendEmail: false }, 1),
  /Nothing is due/,
);

saveMember(db, {
  fullName: "Gold Free Member",
  email: "gold.free@example.com",
  mobile: "09171110003",
  chapter: "BNI Eagles",
  category: "Care",
  businessName: "Care Co",
  regStatus: "updated",
  country: "Philippines",
  goldClub: true,
  sponsors2026: 6,
  sponsorsAugDec2026: 4,
  sponsorDataAsOf: "2026-11-12",
  goldReward: "GOLD_FREE",
});
const freeMember = db.prepare("SELECT id FROM members WHERE email = ?").get("gold.free@example.com");
const free = registerMemberByAdmin(db, freeMember.id, {
  productCode: "first_mover",
  paymentPlan: "full",
  sendEmail: false,
}, 1);
assert.equal(free.error, undefined);
assert.equal(free.registration.balance_cents, 0);
assert.equal(free.registration.gold_reward_current, "GOLD_FREE");
assert.equal(
  db.prepare("SELECT COUNT(*) AS n FROM payments WHERE registration_id = ?").get(free.registration.id).n,
  0,
);

saveMember(db, {
  fullName: "January Start Member",
  email: "jan15.member@example.com",
  mobile: "09171110004",
  chapter: "BNI Eagles",
  category: "Care",
  businessName: "Care Co",
  regStatus: "updated",
  country: "Philippines",
  goldClub: false,
});
const janMember = db.prepare("SELECT id FROM members WHERE email = ?").get("jan15.member@example.com");
const january = registerMemberByAdmin(db, janMember.id, {
  productCode: "first_mover",
  paymentPlan: "installment",
  installmentSchedule: "jan15",
  bankReference: "BDO-JAN15",
  paidOn: "2026-12-07",
  amountReceivedCents: 100_000,
  sendEmail: false,
}, 1);
assert.equal(january.error, undefined);
assert.equal(january.registration.payment_plan, "installment");
assert.equal(january.registration.balance_cents, 1_200_000);
assert.deepEqual(january.registration.installments.map((item) => [item.due_on, item.amount_cents, item.status]), [
  [january.registration.registered_on, 100_000, "paid"],
  ["2027-01-15", 200_000, "due"],
  ["2027-02-15", 200_000, "due"],
  ["2027-03-15", 200_000, "due"],
  ["2027-04-15", 200_000, "due"],
  ["2027-05-15", 400_000, "due"],
]);

saveMember(db, {
  fullName: "Early Bird Member",
  email: "early.jan@example.com",
  mobile: "09171110005",
  chapter: "BNI Eagles",
  category: "Care",
  businessName: "Care Co",
  regStatus: "updated",
  country: "Philippines",
  goldClub: false,
});
const earlyMember = db.prepare("SELECT id FROM members WHERE email = ?").get("early.jan@example.com");
const earlyRejected = registerMemberByAdmin(db, earlyMember.id, {
  productCode: "early_bird",
  paymentPlan: "installment",
  installmentSchedule: "jan15",
  bankReference: "BDO-NO",
  sendEmail: false,
}, 1);
assert.equal(earlyRejected.status, 400);
assert.match(earlyRejected.error, /January start/);

saveMember(db, {
  fullName: "Shared Reference Member",
  email: "shared.ref@example.com",
  mobile: "09171110006",
  chapter: "BNI Eagles",
  category: "Care",
  businessName: "Care Co",
  regStatus: "updated",
  country: "Philippines",
  goldClub: false,
});
const sharedMember = db.prepare("SELECT id FROM members WHERE email = ?").get("shared.ref@example.com");
const sharedBlocked = registerMemberByAdmin(db, sharedMember.id, {
  productCode: "first_mover",
  paymentPlan: "installment",
  bankReference: "BDO-55",
  sendEmail: false,
}, 1);
assert.equal(sharedBlocked.status, 409);
const sharedOpen = registerMemberByAdmin(db, sharedMember.id, {
  productCode: "first_mover",
  paymentPlan: "installment",
  bankReference: "BDO-55",
  sendEmail: false,
  shareReference: true,
}, 1);
assert.equal(sharedOpen.error, undefined);
assert.equal(db.prepare("SELECT share_reference FROM payments WHERE registration_id = ?").get(sharedOpen.registration.id).share_reference, 1);

console.log("verify-member-register: ok");
