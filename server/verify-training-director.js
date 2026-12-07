import assert from "node:assert/strict";
import { openDatabase } from "./db.js";
import { syncMemberRewards } from "./gold-club.js";
import { lookupMember, parseMemberCsv, saveMember } from "./members.js";
import { createRegistration } from "./registrations.js";
import { buildComparison, trainingOffer, trainingRateCents } from "./training-director.js";

const db = openDatabase(":memory:");

assert.equal(trainingRateCents("director"), 1_350_000);
assert.equal(trainingRateCents("regional"), 900_000);
assert.equal(trainingRateCents("national"), 450_000);

const earlyGold = buildComparison({
  promoCents: 1_500_000,
  promoLabel: "Early Bird",
  training: trainingOffer({ training_role: "regional" }),
  gold: { code: "GOLD_50", totalCents: 900_000 },
});
assert.equal(earlyGold.applied, "gold");
assert.equal(earlyGold.totalCents, 900_000);
assert.equal(earlyGold.rows.find((row) => row.applied).label, "Gold Club · 50% off ₱18,000");

const firstMover = buildComparison({
  promoCents: 1_200_000,
  promoLabel: "First Mover",
  training: trainingOffer({ training_role: "director" }),
  gold: null,
});
assert.equal(firstMover.applied, "promo");
assert.equal(firstMover.totalCents, 1_200_000);

function addMember(name, email, mobile, role, gold = {}) {
  saveMember(db, {
    fullName: name,
    email,
    mobile,
    chapter: "BNI Eagles",
    category: "Care",
    businessName: "Care Co",
    regStatus: "updated",
    country: "Philippines",
    goldClub: Boolean(gold.club),
    sponsors2026: gold.year || 0,
    sponsorsAugDec2026: gold.late || 0,
    sponsorDataAsOf: "2026-12-01",
    goldReward: gold.reward || "",
    trainingRole: role,
  });
  return db.prepare("SELECT * FROM members WHERE email = ?").get(email);
}

let seat = 0;
function register(person, product, plan = "full", couponCode = "") {
  seat += 1;
  return createRegistration(db, {
    productCode: product,
    paymentPlan: plan,
    fullName: person.full_name,
    email: `seat${seat}-${person.email}`,
    mobile: `0918${String(2000000 + seat)}`,
    registeredOn: "2026-12-03",
    attendeeType: "member",
    business: "Care Co",
    industry: "Care",
    chapter: "BNI Eagles",
    couponCode,
    member: person,
  });
}

const regional = addMember("Rita Regional", "rita@example.com", "09170001001", "regional");
const early = register(regional, "early_bird", "installment");
assert.equal(early.payment_plan, "full");
assert.equal(early.amount_due_cents, 900_000);
assert.equal(early.applied_rate, "training");
assert.equal(early.installments.length, 1);
assert.equal(early.installments[0].list_amount_cents, 1_800_000);

const director = addMember("Dina Director", "dina@example.com", "09170001002", "director");
const mover = register(director, "first_mover", "installment");
assert.equal(mover.payment_plan, "installment");
assert.equal(mover.amount_due_cents, 1_300_000);
assert.equal(mover.applied_rate, "promo");

const both = addMember("Gio Both", "gio@example.com", "09170001003", "regional", {
  club: true,
  year: 4,
  late: 2,
  reward: "GOLD_50",
});
const goldWins = register(both, "early_bird");
assert.equal(goldWins.amount_due_cents, 900_000);
assert.equal(goldWins.gold_list_cents, 1_800_000);
assert.equal(goldWins.applied_rate, "gold");
assert.equal(goldWins.payment_plan, "full");

const national = addMember("Nia National", "nia@example.com", "09170001004", "national", {
  club: true,
  year: 4,
  late: 2,
  reward: "GOLD_50",
});
const directorWins = register(national, "early_bird");
assert.equal(directorWins.amount_due_cents, 450_000);
assert.equal(directorWins.applied_rate, "training");

const freeMember = addMember("Faye Free", "faye@example.com", "09170001005", "director", {
  club: true,
  year: 6,
  late: 4,
  reward: "GOLD_FREE",
});
const freeTicket = register(freeMember, "early_bird");
assert.equal(freeTicket.amount_due_cents, 0);
assert.equal(freeTicket.applied_rate, "gold");
assert.ok(freeTicket.qr_token);

const plain = addMember("Pat Plain", "pat@example.com", "09170001006", "");
const plainTicket = register(plain, "early_bird");
assert.equal(plainTicket.amount_due_cents, 1_500_000);
assert.equal(plainTicket.training_role, null);

db.prepare(`
  INSERT INTO coupons (code, discount_type, discount_value, currency, active)
  VALUES ('HALF', 'percent', 60, 'PHP', 1)
`).run();
const couponSeat = register(regional, "early_bird", "full", "HALF");
assert.equal(couponSeat.amount_due_cents, 720_000);
assert.equal(couponSeat.installments[0].list_amount_cents, 1_800_000);
assert.equal(couponSeat.applied_rate, "coupon");
assert.equal(couponSeat.coupon_code, "HALF");

const looked = lookupMember(db, "rita@example.com");
assert.equal(looked.training.role, "regional");
assert.equal(looked.training.products.early_bird.totalCents, 900_000);
assert.equal(looked.training.products.early_bird.allowsInstallment, false);
assert.equal(looked.training.products.first_mover.applied, "training");
assert.equal(looked.gold.club, false);

const imported = parseMemberCsv("name,email,mobile,training director\nJuan,juan@example.com,09170001999,National Training Director\n");
assert.equal(imported[0].trainingRole, "National Training Director");
saveMember(db, { ...imported[0], regStatus: "updated", country: "Philippines" });
assert.equal(db.prepare("SELECT training_role FROM members WHERE email = ?").get("juan@example.com").training_role, "national");

const kept = parseMemberCsv("name,email,mobile\nJuan,juan@example.com,09170001999\n");
saveMember(db, { ...kept[0], regStatus: "updated", country: "Philippines" });
assert.equal(db.prepare("SELECT training_role FROM members WHERE email = ?").get("juan@example.com").training_role, "national");

syncMemberRewards(db, db.prepare("SELECT * FROM members WHERE email = ?").get("rita@example.com"));
const stillTraining = db.prepare("SELECT amount_due_cents, applied_rate FROM registrations WHERE id = ?").get(early.id);
assert.equal(stillTraining.amount_due_cents, 900_000);
assert.equal(stillTraining.applied_rate, "training");

console.log("training director rates ok");
