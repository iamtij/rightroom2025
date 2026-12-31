import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { migrateHitpayCardChannel, openDatabase } from "./db.js";
import { currentTotp } from "./auth.js";
import { createRegistration, getEntryPass, recordPayment, resumeTokenMatches } from "./registrations.js";
import { upayPublicCheckoutInfo, upaySettlement } from "./upay.js";
import { buyerPaymentChannels, listPaymentChannels, savePaymentChannels, savePaynamicsMethods, seedPaymentChannels } from "./payment-channels.js";
import { convenienceFeeCents, paymentCharge, settlementBaseCents } from "./convenience-fee.js";
import { handleHitpayWebhook, hitpayCentavos, hitpayPaymentMethods, paymentAccepted, repairHitpayMismatches, startHitpayPayment } from "./hitpay.js";

delete process.env.ALLOW_TEST_TICKET;

const db = openDatabase(":memory:");
assert.equal(db.prepare("SELECT payments_open FROM ticket_products WHERE code = 'first_mover'").get().payments_open, 0);
db.prepare("UPDATE ticket_products SET sales_start = '2020-01-01'").run();

const qrChannel = () => listPaymentChannels(db).find((item) => item.code === "hitpay_qr");
const qrNote = "You'll get a QR Ph code on the next screen. Stay on that page if you already paid.";
assert.equal(qrChannel().customLabel, "");
assert.equal(qrChannel().customNote, "");
assert.equal(qrChannel().note, qrNote);
assert.equal(qrChannel().enabled, false);
assert.equal(listPaymentChannels(db).find((item) => item.code === "hitpay_card").enabled, false);
assert.equal(listPaymentChannels(db).find((item) => item.code === "hitpay_gcash").enabled, false);
assert.equal(listPaymentChannels(db).find((item) => item.code === "hitpay_qr_hosted").enabled, false);
assert.deepEqual(hitpayPaymentMethods("card"), ["card_cybersource"]);
assert.deepEqual(hitpayPaymentMethods("qr"), ["qrph_netbank"]);
assert.deepEqual(hitpayPaymentMethods("qr_hosted"), ["qrph_netbank"]);
assert.deepEqual(hitpayPaymentMethods("gcash"), ["gcash"]);
const legacyHitpay = new Database(":memory:");
legacyHitpay.exec(`
  CREATE TABLE registrations (id INTEGER PRIMARY KEY);
  CREATE TABLE registration_installments (id INTEGER PRIMARY KEY);
  INSERT INTO registrations (id) VALUES (1);
  INSERT INTO registration_installments (id) VALUES (1);
  CREATE TABLE hitpay_payments (
    id INTEGER PRIMARY KEY,
    registration_id INTEGER NOT NULL,
    installment_id INTEGER NOT NULL,
    session_id TEXT NOT NULL UNIQUE,
    gateway_ref TEXT,
    amount_cents INTEGER NOT NULL,
    currency TEXT NOT NULL,
    fee_cents INTEGER NOT NULL DEFAULT 0,
    channel TEXT NOT NULL CHECK (channel IN ('qr', 'online')),
    status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'failed', 'expired')),
    gateway_status TEXT,
    qr_code TEXT,
    payment_url TEXT,
    expires_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  INSERT INTO hitpay_payments (registration_id, installment_id, session_id, amount_cents, currency, channel, status)
  VALUES (1, 1, 'qr-session', 100, 'PHP', 'qr', 'pending');
`);
assert.throws(() => legacyHitpay.prepare(`
  INSERT INTO hitpay_payments (registration_id, installment_id, session_id, amount_cents, currency, channel, status)
  VALUES (1, 1, 'card-session', 100, 'PHP', 'card', 'pending')
`).run());
migrateHitpayCardChannel(legacyHitpay);
legacyHitpay.prepare(`
  INSERT INTO hitpay_payments (registration_id, installment_id, session_id, amount_cents, currency, channel, status)
  VALUES (1, 1, 'card-session', 100, 'PHP', 'card', 'pending')
`).run();
legacyHitpay.prepare(`
  INSERT INTO hitpay_payments (registration_id, installment_id, session_id, amount_cents, currency, channel, status)
  VALUES (1, 1, 'gcash-session', 100, 'PHP', 'gcash', 'pending')
`).run();
legacyHitpay.prepare(`
  INSERT INTO hitpay_payments (registration_id, installment_id, session_id, amount_cents, currency, channel, status)
  VALUES (1, 1, 'qr-hosted-session', 100, 'PHP', 'qr_hosted', 'pending')
`).run();
assert.equal(legacyHitpay.prepare("SELECT channel FROM hitpay_payments WHERE session_id = 'qr-session'").get().channel, "qr");
legacyHitpay.close();
process.env.IBMC_ENABLE_HITPAY_CARD = "true";
seedPaymentChannels(db);
assert.equal(buyerPaymentChannels(db).find((item) => item.code === "hitpay_card").label, "HitPay card");
delete process.env.IBMC_ENABLE_HITPAY_CARD;
savePaymentChannels(db, { hitpay_card: false });
assert.equal(
  buyerPaymentChannels(db).find((item) => item.code === "upay").note,
  "UnionBank collects this for GLOBAL REFERRAL MARKETING INC.",
);
{
  const saved = {
    fetch: global.fetch,
    key: process.env.HITPAY_API_KEY,
    base: process.env.HITPAY_API_BASE_URL,
    origin: process.env.PUBLIC_WEB_URL,
  };
  process.env.HITPAY_API_KEY = "test-key";
  process.env.HITPAY_API_BASE_URL = "https://api.hit-pay.com";
  process.env.PUBLIC_WEB_URL = "https://ibmcph.com";
  db.prepare("UPDATE ticket_products SET payments_open = 1 WHERE code = 'first_mover'").run();
  savePaymentChannels(db, { hitpay_qr: true, hitpay_qr_hosted: true, hitpay_gcash: true });
  const sent = [];
  global.fetch = async (_url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (body) sent.push(body);
    const hosted = Boolean(body?.redirect_url);
    return new Response(JSON.stringify({
      id: `gw-create-${sent.length}`,
      status: "pending",
      url: hosted ? "https://securecheckout.hit-pay.com/payment-request/test" : undefined,
      qr_code_data: hosted ? undefined : { qr_code: "00020101021226-test-qr" },
    }), { status: 201, headers: { "content-type": "application/json" } });
  };
  const payer = createRegistration(db, {
    productCode: "first_mover",
    paymentPlan: "full",
    fullName: "Channel Payer",
    email: "channel-payer@example.com",
    mobile: "09170000111",
    registeredOn: "2026-11-12",
  });
  const embedded = await startHitpayPayment(db, payer, "qr");
  assert.equal(embedded.error, undefined);
  assert.equal(sent[0].generate_qr, true);
  assert.deepEqual(sent[0].payment_methods, ["qrph_netbank"]);
  assert.equal(sent[0].redirect_url, undefined);
  assert.ok(embedded.hitpay.qrDataUrl);
  assert.equal(embedded.hitpay.paymentUrl, "");
  const hostedQr = await startHitpayPayment(db, payer, "qr_hosted");
  assert.equal(hostedQr.error, undefined);
  assert.equal(sent[1].generate_qr, undefined);
  assert.deepEqual(sent[1].payment_methods, ["qrph_netbank"]);
  assert.match(sent[1].redirect_url, /^https:\/\/ibmcph.com\/register\?paySession=/);
  assert.equal(hostedQr.hitpay.qrDataUrl, "");
  assert.equal(hostedQr.hitpay.paymentUrl, "https://securecheckout.hit-pay.com/payment-request/test");
  const gcash = await startHitpayPayment(db, payer, "gcash");
  assert.equal(gcash.error, undefined);
  assert.equal(sent[2].generate_qr, undefined);
  assert.deepEqual(sent[2].payment_methods, ["gcash"]);
  assert.match(sent[2].redirect_url, /^https:\/\/ibmcph.com\/register\?paySession=/);
  assert.equal(gcash.hitpay.paymentUrl, "https://securecheckout.hit-pay.com/payment-request/test");
  savePaymentChannels(db, { hitpay_qr: false, hitpay_qr_hosted: false, hitpay_gcash: false });
  db.prepare("UPDATE ticket_products SET payments_open = 0 WHERE code = 'first_mover'").run();
  global.fetch = saved.fetch;
  if (saved.key === undefined) delete process.env.HITPAY_API_KEY;
  else process.env.HITPAY_API_KEY = saved.key;
  if (saved.base === undefined) delete process.env.HITPAY_API_BASE_URL;
  else process.env.HITPAY_API_BASE_URL = saved.base;
  if (saved.origin === undefined) delete process.env.PUBLIC_WEB_URL;
  else process.env.PUBLIC_WEB_URL = saved.origin;
}
savePaymentChannels(db, { hitpay_qr: { label: "  QR Ph  " } });
assert.equal(qrChannel().customLabel, "QR Ph");
assert.equal(qrChannel().enabled, false);
savePaymentChannels(db, { hitpay_qr: true });
assert.equal(qrChannel().enabled, true);
assert.equal(qrChannel().customLabel, "QR Ph");
assert.equal(buyerPaymentChannels(db).find((item) => item.code === "hitpay_qr").label, "QR Ph");
savePaymentChannels(db, { hitpay_qr: { label: " " } });
assert.equal(qrChannel().customLabel, "");
assert.equal(qrChannel().enabled, true);
assert.equal(buyerPaymentChannels(db).find((item) => item.code === "hitpay_qr").label, "HitPay QR");
assert.throws(() => savePaymentChannels(db, { hitpay_qr: { label: "x".repeat(81) } }), /80 characters/);
savePaymentChannels(db, { hitpay_qr: false });
assert.equal(qrChannel().enabled, false);
savePaymentChannels(db, { hitpay_qr: { note: "  Scan this QR.  ", enabled: true } });
assert.equal(qrChannel().customNote, "Scan this QR.");
assert.equal(qrChannel().enabled, true);
assert.equal(buyerPaymentChannels(db).find((item) => item.code === "hitpay_qr").note, "Scan this QR.");
savePaymentChannels(db, { hitpay_qr: { label: "QR Ph" } });
assert.equal(qrChannel().customLabel, "QR Ph");
assert.equal(qrChannel().customNote, "Scan this QR.");
savePaymentChannels(db, { hitpay_qr: false });
assert.equal(qrChannel().enabled, false);
assert.equal(qrChannel().customNote, "Scan this QR.");
savePaymentChannels(db, { hitpay_qr: { note: `  ${qrNote}  ` } });
assert.equal(qrChannel().customNote, "");
savePaymentChannels(db, { hitpay_qr: { note: " " } });
assert.equal(qrChannel().customNote, "");
assert.throws(() => savePaymentChannels(db, { hitpay_qr: { note: "x".repeat(401) } }), /400 characters/);
savePaymentChannels(db, { hitpay_qr: { label: "" } });
assert.equal(qrChannel().customLabel, "");
assert.equal(qrChannel().feePercentBps, null);
assert.equal(qrChannel().feeFixedCents, null);
assert.equal(convenienceFeeCents(1_500_000, 1000, 2000), 15_000);
assert.equal(convenienceFeeCents(100_000, 1000, 2000), 2_000);
assert.equal(convenienceFeeCents(1_500_000, 1904, 2800), 28_560);
assert.equal(convenienceFeeCents(100_000, 1904, 2800), 2_800);
assert.equal(convenienceFeeCents(1_500_000, null, 2000), 2_000);
assert.equal(convenienceFeeCents(1_500_000, null, null), 0);
assert.equal(settlementBaseCents({ amount_cents: 1_515_000, fee_cents: 15_000 }), 1_500_000);
assert.equal(settlementBaseCents({ amount_cents: 1_500_000 }), 1_500_000);
assert.equal(hitpayCentavos("1,023.00"), 102_300);
assert.equal(hitpayCentavos("1023.00"), 102_300);
assert.equal(hitpayCentavos(1023), 102_300);
assert.equal(hitpayCentavos("15.00"), 1_500);
assert.equal(hitpayCentavos(""), null);
assert.equal(hitpayCentavos("nope"), null);
const commaCharge = { session_id: "sess-1023", amount_cents: 102_300 };
assert.equal(paymentAccepted({
  status: "completed",
  reference_number: "sess-1023",
  currency: "PHP",
  amount: "1,023.00",
  payments: [{ status: "succeeded", currency: "php", amount: "1,023.00" }],
}, commaCharge), true);
assert.equal(paymentAccepted({
  status: "completed",
  reference_number: "sess-1023",
  currency: "PHP",
  amount: "1,000.00",
  payments: [{ status: "succeeded", currency: "php", amount: "1,000.00" }],
}, commaCharge), false);

function groupedAmount(cents) {
  const [whole, frac] = (cents / 100).toFixed(2).split(".");
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${frac}`;
}

function insertMismatch(registration, sessionId, gatewayRef) {
  const due = registration.installments.find((item) => item.status === "due");
  db.prepare(`
    INSERT INTO hitpay_payments (
      registration_id, installment_id, session_id, gateway_ref, amount_cents, fee_cents, currency, channel, status, gateway_status
    ) VALUES (?, ?, ?, ?, ?, 0, 'PHP', 'qr', 'failed', 'mismatch')
  `).run(registration.id, due.id, sessionId, gatewayRef, due.amount_cents);
  return due;
}

const commaRegistration = createRegistration(db, {
  productCode: "first_mover",
  paymentPlan: "full",
  fullName: "Comma Payer",
  email: "comma-payer@example.com",
  mobile: "09170000102",
  registeredOn: "2026-11-12",
});
const commaDue = insertMismatch(commaRegistration, "sess-comma", "gw-comma");
const commaPayload = {
  id: "gw-comma",
  status: "completed",
  reference_number: "sess-comma",
  currency: "PHP",
  amount: groupedAmount(commaDue.amount_cents),
  payments: [{ status: "succeeded", currency: "php", amount: groupedAmount(commaDue.amount_cents) }],
};
assert.match(commaPayload.amount, /,/);
const commaRaw = JSON.stringify(commaPayload);
process.env.HITPAY_SALT = "hitpay-comma-salt";
const commaSignature = crypto.createHmac("sha256", process.env.HITPAY_SALT).update(commaRaw, "utf8").digest("hex");
const commaWebhook = await handleHitpayWebhook(db, commaRaw, commaSignature, { eventType: "completed", eventObject: "payment_request" });
assert.equal(commaWebhook.status, 200);
assert.deepEqual(db.prepare("SELECT status, gateway_status FROM hitpay_payments WHERE session_id = 'sess-comma'").get(), { status: "paid", gateway_status: "completed" });
assert.deepEqual(db.prepare("SELECT amount_cents, method FROM payments WHERE external_reference = 'sess-comma'").get(), { amount_cents: commaDue.amount_cents, method: "hitpay:qr" });

const repairRegistration = createRegistration(db, {
  productCode: "first_mover",
  paymentPlan: "full",
  fullName: "Repair Payer",
  email: "repair-payer@example.com",
  mobile: "09170000103",
  registeredOn: "2026-11-12",
});
const repairDue = insertMismatch(repairRegistration, "sess-repair", "gw-repair");
const refusedRegistration = createRegistration(db, {
  productCode: "first_mover",
  paymentPlan: "full",
  fullName: "Refused Payer",
  email: "refused-payer@example.com",
  mobile: "09170000104",
  registeredOn: "2026-11-12",
});
insertMismatch(refusedRegistration, "sess-refused", "gw-refused");
const originalFetch = global.fetch;
const savedHitpayKey = process.env.HITPAY_API_KEY;
const savedHitpayBase = process.env.HITPAY_API_BASE_URL;
process.env.HITPAY_API_KEY = "test-key";
process.env.HITPAY_API_BASE_URL = "https://api.hit-pay.com";
global.fetch = async (url) => {
  const id = String(url).split("/").pop();
  const accepted = id === "gw-repair";
  const amount = accepted ? groupedAmount(repairDue.amount_cents) : "1.00";
  const reference = accepted ? "sess-repair" : "sess-refused";
  return new Response(JSON.stringify({
    id,
    status: "completed",
    reference_number: reference,
    currency: "PHP",
    amount,
    payments: [{ status: "succeeded", currency: "php", amount }],
  }), { status: 200, headers: { "content-type": "application/json" } });
};
assert.equal(await repairHitpayMismatches(db), 1);
assert.equal(db.prepare("SELECT status FROM hitpay_payments WHERE session_id = 'sess-repair'").get().status, "paid");
assert.equal(db.prepare("SELECT amount_cents FROM payments WHERE external_reference = 'sess-repair'").get().amount_cents, repairDue.amount_cents);
assert.deepEqual(db.prepare("SELECT status, gateway_status FROM hitpay_payments WHERE session_id = 'sess-refused'").get(), { status: "failed", gateway_status: "mismatch" });
global.fetch = originalFetch;
if (savedHitpayKey === undefined) delete process.env.HITPAY_API_KEY;
else process.env.HITPAY_API_KEY = savedHitpayKey;
if (savedHitpayBase === undefined) delete process.env.HITPAY_API_BASE_URL;
else process.env.HITPAY_API_BASE_URL = savedHitpayBase;
delete process.env.HITPAY_SALT;

savePaymentChannels(db, { hitpay_qr: { feePercent: "1", feeFixed: "20", enabled: true } });
assert.equal(qrChannel().feePercentBps, 1000);
assert.equal(qrChannel().feeFixedCents, 2000);
assert.equal(buyerPaymentChannels(db).find((item) => item.code === "hitpay_qr").feeFixedCents, 2000);
assert.throws(() => savePaymentChannels(db, { hitpay_qr: { feePercent: "101" } }), /percent/);
savePaynamicsMethods(db, { paymaya_ph: { feePercent: "2.5", feeFixed: "" } });
assert.equal(db.prepare("SELECT fee_percent_bps FROM paynamics_methods WHERE code = 'paymaya_ph'").get().fee_percent_bps, 2500);
savePaynamicsMethods(db, {
  paymaya_ph: { feePercent: "2.8", feeFixed: "28" },
  grabpay_ph: { feePercent: "2.8", feeFixed: "28" },
  bpi_online: { feePercent: "1.904", feeFixed: "28" },
  ubp_online: { feePercent: "", feeFixed: "28" },
  br_landbank_ph: { feePercent: "", feeFixed: "28" },
});
const bpiFee = db.prepare("SELECT fee_percent_bps, fee_fixed_cents FROM paynamics_methods WHERE code = 'bpi_online'").get();
assert.equal(bpiFee.fee_percent_bps, 1904);
assert.equal(bpiFee.fee_fixed_cents, 2800);
assert.equal(db.prepare("SELECT fee_percent_bps FROM paynamics_methods WHERE code = 'ubp_online'").get().fee_percent_bps, null);
assert.throws(() => savePaynamicsMethods(db, { bpi_online: { feePercent: "1.9041" } }), /3 decimal places/);
db.prepare("UPDATE ticket_products SET fee_bearer = 'pass' WHERE code = 'early_bird'").run();
const passedOn = paymentCharge(db, { currency: "PHP", product_code: "early_bird" }, 1_500_000, { channel: "hitpay_qr" });
assert.equal(passedOn.feeCents, 15_000);
assert.equal(passedOn.totalCents, 1_515_000);
const small = paymentCharge(db, { currency: "PHP", fee_bearer: "pass" }, 100_000, { channel: "hitpay_qr" });
assert.equal(small.feeCents, 2_000);
const absorbed = paymentCharge(db, { currency: "PHP", fee_bearer: "shoulder" }, 1_500_000, { channel: "hitpay_qr" });
assert.equal(absorbed.feeCents, 0);
assert.equal(absorbed.totalCents, 1_500_000);
db.prepare("UPDATE ticket_products SET fee_bearer = 'shoulder' WHERE code = 'early_bird'").run();
savePaymentChannels(db, { hitpay_qr: { feePercent: "", feeFixed: "", enabled: false } });
assert.equal(qrChannel().feePercentBps, null);
assert.equal(qrChannel().enabled, false);

const scaleFile = path.join(os.tmpdir(), `ibmc-fee-scale-${process.pid}.sqlite`);
fs.rmSync(scaleFile, { force: true });
const scaleDb = new Database(scaleFile);
scaleDb.exec(`
  CREATE TABLE payment_channels (
    code TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    fee_percent_bps INTEGER,
    fee_fixed_cents INTEGER
  );
  INSERT INTO payment_channels (code, enabled, fee_percent_bps, fee_fixed_cents) VALUES ('hitpay_qr', 1, 280, 2000);
  CREATE TABLE paynamics_methods (
    code TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    fee_percent_bps INTEGER,
    fee_fixed_cents INTEGER
  );
  INSERT INTO paynamics_methods (code, enabled, fee_percent_bps, fee_fixed_cents) VALUES ('bpi_online', 1, 190, NULL);
`);
scaleDb.close();
const scaled = openDatabase(scaleFile);
assert.equal(listPaymentChannels(scaled).find((item) => item.code === "hitpay_qr").feePercentBps, 2800);
assert.equal(scaled.prepare("SELECT fee_percent_bps FROM paynamics_methods WHERE code = 'bpi_online'").get().fee_percent_bps, 1900);
scaled.close();
fs.rmSync(scaleFile, { force: true });
fs.rmSync(`${scaleFile}-wal`, { force: true });
fs.rmSync(`${scaleFile}-shm`, { force: true });

const legacyFile = path.join(os.tmpdir(), `ibmc-channel-label-${process.pid}.sqlite`);
fs.rmSync(legacyFile, { force: true });
const legacy = new Database(legacyFile);
legacy.exec(`
  CREATE TABLE payment_channels (
    code TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1))
  );
  INSERT INTO payment_channels (code, enabled) VALUES ('upay', 0), ('hitpay_qr', 1);
`);
legacy.close();
const migrated = openDatabase(legacyFile);
assert.equal(listPaymentChannels(migrated).find((item) => item.code === "hitpay_qr").enabled, true);
assert.equal(listPaymentChannels(migrated).find((item) => item.code === "upay").enabled, false);
savePaymentChannels(migrated, { hitpay_qr: { label: "Legacy QR", note: "Legacy note" } });
assert.equal(buyerPaymentChannels(migrated).find((item) => item.code === "hitpay_qr").label, "Legacy QR");
assert.equal(buyerPaymentChannels(migrated).find((item) => item.code === "hitpay_qr").note, "Legacy note");
migrated.close();
fs.rmSync(legacyFile, { force: true });
fs.rmSync(`${legacyFile}-wal`, { force: true });
fs.rmSync(`${legacyFile}-shm`, { force: true });

assert.equal(db.prepare("SELECT id FROM ticket_products WHERE code = 'test'").get(), undefined);
db.prepare(`
  INSERT INTO ticket_products (
    code, name, audience, currency, full_price_cents, installment_total_cents,
    sales_start, sales_end, allows_installment
  ) VALUES ('test', 'Test', 'local', 'PHP', 1000, NULL, '2020-01-01', '2027-05-31', 0)
`).run();
assert.throws(
  () => createRegistration(db, {
    productCode: "test",
    paymentPlan: "full",
    fullName: "Test Person",
    email: "test@example.com",
    mobile: "09170000000",
    registeredOn: "2026-11-06",
  }),
  /Unknown ticket/,
);

assert.equal(upaySettlement({ code: "TS", amount: 1000 }, 100_000), "paid");
assert.equal(upaySettlement({ code: "TS", amount: "1,000.00" }, 100_000), "paid");
assert.equal(upaySettlement({ code: "TS", amount: 1 }, 100_000), "pending");
assert.equal(upaySettlement({ code: "TS" }, 100_000), "pending");
assert.equal(upaySettlement({ code: "TF", amount: 1000 }, 100_000), "failed");
assert.equal(upaySettlement({ code: "SP", amount: 1000 }, 100_000), "pending");
assert.equal(upaySettlement({ data: [{ status: "SUCCESS", amount: "1000.00" }] }, 100_000), "paid");
assert.equal(upaySettlement({ data: [{ status: "SUCCESS", amount: "10.00" }], amount: 1000 }, 100_000), "pending");

const savedUpay = {
  UPAY_BILLER_UUID: process.env.UPAY_BILLER_UUID,
  UPAY_BASE_URL: process.env.UPAY_BASE_URL,
  UPAY_CLIENT_ID: process.env.UPAY_CLIENT_ID,
};
delete process.env.UPAY_BILLER_UUID;
assert.equal(upayPublicCheckoutInfo().checkoutMode, "off");
process.env.UPAY_BILLER_UUID = "uuid-test";
const billerOnly = upayPublicCheckoutInfo();
assert.equal(billerOnly.checkoutMode, "pending_partner_api");
assert.equal(billerOnly.ingestionReady, true);
assert.equal(billerOnly.settlementMode, "manual");
process.env.UPAY_BASE_URL = "https://api.unionbankph.com/ubp/external";
process.env.UPAY_CLIENT_ID = "c";
process.env.UPAY_CLIENT_SECRET = "s";
process.env.UPAY_PARTNER_ID = "p";
process.env.UPAY_USERNAME = "u";
process.env.UPAY_PASSWORD = "pw";
const withPartner = upayPublicCheckoutInfo();
assert.equal(withPartner.checkoutMode, "live");
assert.equal(withPartner.settlementMode, "poll");
for (const [key, value] of Object.entries(savedUpay)) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

const registration = createRegistration(db, {
  productCode: "first_mover",
  paymentPlan: "full",
  fullName: "Amina Cruz",
  email: "amina@example.com",
  mobile: "09171234567",
  registeredOn: "2026-11-12",
});
assert.ok(registration.resume_token);
assert.equal(resumeTokenMatches(registration, registration.resume_token), true);
assert.equal(resumeTokenMatches(registration, "not-the-token"), false);
assert.equal(getEntryPass(db, registration.qr_token), null);

const paid = recordPayment(db, { registrationId: registration.id, amountCents: registration.amount_due_cents, method: "manual" });
const pass = getEntryPass(db, paid.qr_token);
assert.equal(pass.fullName, "Amina Cruz");
assert.equal(pass.reference, registration.reference);
assert.equal(getEntryPass(db, "made-up-token"), null);

process.env.ALLOW_TEST_REGISTRATION = "true";
process.env.IBMC_STAGING_EARLY_PAYMENTS = "true";
process.env.IBMC_DEPLOYMENT_ENV = "staging";
db.prepare(`
  INSERT INTO ticket_products (
    code, name, audience, currency, full_price_cents, installment_total_cents,
    sales_start, sales_end, allows_installment
  ) VALUES ('test_50', 'Test Payment', 'local', 'PHP', 5000, NULL, '2020-01-01', '2027-05-31', 0)
`).run();
const testRegistration = createRegistration(db, {
  productCode: "test_50",
  paymentPlan: "full",
  fullName: "Test Person",
  email: "test50@example.com",
  mobile: "09170000050",
  registeredOn: "2026-11-12",
});
const testPaid = recordPayment(db, { registrationId: testRegistration.id, amountCents: 5_000, method: "manual" });
assert.ok(testPaid.qr_token);
const testPass = getEntryPass(db, testPaid.qr_token);
assert.ok(testPass);
assert.equal(testPass.fullName, "Test Person");
delete process.env.ALLOW_TEST_REGISTRATION;
delete process.env.IBMC_STAGING_EARLY_PAYMENTS;
assert.equal(getEntryPass(db, testPaid.qr_token), null);

const file = path.join(os.tmpdir(), `ibmc-verify-${process.pid}.sqlite`);
fs.rmSync(file, { force: true });
process.env.IBMC_DB_PATH = file;
process.env.ALLOW_TEST_TICKET = "";
delete process.env.ALLOW_TEST_REGISTRATION;
delete process.env.IBMC_STAGING_EARLY_PAYMENTS;
delete process.env.IBMC_DEPLOYMENT_ENV;
process.env.ADMIN_EMAIL = "audit@example.com";
process.env.ADMIN_PASSWORD = "correct-horse-battery";
process.env.ADMIN_SESSION_SECRET = "security-audit-test-secret-32ch";
process.env.TURNSTILE_SITE_KEY = "";
process.env.TURNSTILE_SECRET_KEY = "";
process.env.ALLOW_TEST_REGISTRATION = "false";
process.env.IBMC_STAGING_EARLY_PAYMENTS = "false";
const { createApi } = await import("./api.js");
delete process.env.ALLOW_TEST_REGISTRATION;
delete process.env.IBMC_STAGING_EARLY_PAYMENTS;
delete process.env.IBMC_DEPLOYMENT_ENV;
delete process.env.ALLOW_TEST_TICKET;
const seeded = openDatabase(file);
seeded.prepare("UPDATE ticket_products SET sales_start = '2020-01-01', payments_open = 1").run();
seeded.close();

const server = createApi().listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
const realFetch = global.fetch;
global.fetch = async (url, options = {}) => {
  const target = String(url);
  if (target.endsWith("/api/registrations") && options.method === "POST") {
    const challenge = await realFetch(`${base}/api/challenge`);
    const token = (await challenge.json()).token;
    const body = JSON.parse(options.body || "{}");
    options = { ...options, body: JSON.stringify({ ...body, challenge: body.challenge || token, companyWebsite: body.companyWebsite || "" }) };
  }
  return realFetch(url, options);
};
try {
  const blocked = await fetch(`${base}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      productCode: "test",
      paymentPlan: "full",
      fullName: "Test Person",
      email: "test@example.com",
      mobile: "09170000000",
    }),
  });
  assert.equal(blocked.status, 400);

  const created = await fetch(`${base}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      productCode: "first_mover",
      paymentPlan: "full",
      fullName: "Amina Cruz",
      email: "amina@example.com",
      mobile: "09171234567",
      attendeeType: "member",
    }),
  });
  const body = await created.json();
  assert.equal(created.status, 201);
  assert.match(created.headers.get("set-cookie") || "", /ibmc_resume=/);
  assert.equal(created.headers.get("x-frame-options"), "DENY");
  assert.equal(body.attendee.email, "amina@example.com");
  assert.ok(body.resumeToken);

  const hidden = await fetch(`${base}/api/registrations/${body.reference}`);
  const hiddenBody = await hidden.json();
  assert.equal(hidden.status, 200);
  assert.equal(hiddenBody.attendee.fullName, "");
  assert.equal(hiddenBody.attendee.email, "");
  assert.equal(hiddenBody.attendee.mobile, "");
  assert.equal(hiddenBody.resumeToken, undefined);
  assert.equal(hiddenBody.reference, body.reference);

  const shown = await fetch(`${base}/api/registrations/${body.reference}`, {
    headers: { "X-Resume-Token": body.resumeToken },
  });
  const shownBody = await shown.json();
  assert.equal(shownBody.attendee.fullName, "Amina Cruz");
  assert.equal(shownBody.attendee.email, "amina@example.com");
  assert.equal(shownBody.resumeToken, body.resumeToken);

  const missing = await fetch(`${base}/api/passes/not-a-real-pass`);
  assert.equal(missing.status, 404);

  const options = await fetch(`${base}/api/registration-options`);
  const optionBody = await options.json();
  assert.equal(options.status, 200);
  assert.equal(optionBody.tests, false);
  assert.equal(optionBody.testTicket, false);
  const testSale = await fetch(`${base}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      productCode: "test_50",
      paymentPlan: "full",
      fullName: "Test Person",
      email: "test50-http@example.com",
      mobile: "09170000051",
      attendeeType: "member",
    }),
  });
  assert.equal(testSale.status, 400);

  const side = openDatabase(file);
  side.prepare(`
    INSERT INTO members (
      full_name, email, mobile, chapter, category, business_name, reg_status, registered_at
    ) VALUES ('Member One', 'member.one@example.com', '09181234567', 'Makati', 'Consulting', 'One Co', 'updated', '2026-11-01')
  `).run();
  const registrationId = side.prepare("SELECT id FROM registrations WHERE reference = ?").get(body.reference).id;
  const installmentId = side.prepare("SELECT id FROM registration_installments WHERE registration_id = ? ORDER BY sequence LIMIT 1").get(registrationId).id;
  side.prepare(`
    INSERT INTO upay_payments (
      registration_id, installment_id, sender_ref_id, amount_cents, currency, payment_method,
      status, payment_url
    ) VALUES (?, ?, 'IBMCSECURITYTEST', 1200000, 'PHP', 'instapay', 'paid', 'https://example.test/pay')
  `).run(registrationId, installmentId);
  side.close();

  const knownLookup = await fetch(`${base}/api/members/lookup?q=${encodeURIComponent("member.one@example.com")}`);
  const unknownLookup = await fetch(`${base}/api/members/lookup?q=${encodeURIComponent("missing.person@example.com")}`);
  assert.equal(knownLookup.status, 200);
  assert.equal(unknownLookup.status, 200);
  assert.deepEqual(await knownLookup.json(), { ok: true });
  assert.deepEqual(await unknownLookup.json(), { ok: true });

  const previewHit = await fetch(`${base}/api/members/preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "member.one@example.com" }),
  });
  const previewBody = await previewHit.json();
  assert.equal(previewHit.status, 200);
  assert.equal(previewBody.found, true);
  assert.equal(previewBody.firstName, "Member");
  assert.equal(previewBody.chapter, "Makati");
  assert.match(previewBody.maskedEmail, /^me\*+@example\.com$/);
  assert.equal(previewBody.email, undefined);
  assert.equal(previewBody.mobile, undefined);
  assert.equal(previewBody.memberToken, undefined);
  assert.equal(previewBody.requiresOtp, false);
  const previewMiss = await fetch(`${base}/api/members/preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "missing.person@example.com" }),
  });
  assert.deepEqual(await previewMiss.json(), { ok: true, found: false });
  const previewBad = await fetch(`${base}/api/members/preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "not-a-contact" }),
  });
  assert.equal(previewBad.status, 400);

  const claimed = await fetch(`${base}/api/members/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "member.one@example.com" }),
  });
  const looked = await claimed.json();
  assert.equal(claimed.status, 200);
  assert.equal(looked.member.email, "member.one@example.com");
  assert.equal(looked.member.registered, false);
  assert.equal(looked.registration, undefined);
  assert.ok(looked.member.memberToken);
  assert.ok(looked.editToken);

  const proved = await fetch(`${base}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      productCode: "first_mover",
      paymentPlan: "full",
      fullName: "Member One",
      email: "attacker@example.com",
      mobile: "09170000999",
      attendeeType: "member",
      memberToken: looked.member.memberToken,
      business: "One Co",
      industry: "Consulting",
      chapter: "Makati",
    }),
  });
  const provedBody = await proved.json();
  assert.equal(proved.status, 201);
  assert.equal(provedBody.attendee.email, "member.one@example.com");
  assert.equal(provedBody.attendee.mobile, "09181234567");

  const unpaidClaim = await fetch(`${base}/api/members/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "member.one@example.com" }),
  });
  const unpaidClaimBody = await unpaidClaim.json();
  assert.equal(unpaidClaim.status, 200);
  assert.equal(unpaidClaimBody.member.registered, true);
  assert.equal(unpaidClaimBody.registration.reference, provedBody.reference);
  assert.ok(String(unpaidClaim.headers.get("set-cookie") || "").includes("ibmc_resume="));

  const payDb = openDatabase(file);
  const paidRow = payDb.prepare("SELECT id, amount_due_cents FROM registrations WHERE reference = ?").get(provedBody.reference);
  assert.ok(paidRow?.id);
  recordPayment(payDb, {
    registrationId: paidRow.id,
    amountCents: paidRow.amount_due_cents,
    method: "manual",
  });
  payDb.close();

  const paidPreview = await fetch(`${base}/api/members/preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "member.one@example.com" }),
  });
  const paidPreviewBody = await paidPreview.json();
  assert.equal(paidPreviewBody.requiresOtp, true);

  const paidClaim = await fetch(`${base}/api/members/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "member.one@example.com" }),
  });
  const paidClaimBody = await paidClaim.json();
  assert.equal(paidClaim.status, 401);
  assert.equal(paidClaimBody.requiresOtp, true);
  assert.equal(paidClaimBody.memberToken, undefined);

  const { issueMemberOtp } = await import("./otp.js");
  const incompleteDb = openDatabase(file);
  incompleteDb.prepare(`
    INSERT INTO members (
      full_name, email, mobile, phone_key, chapter, category, business_name, reg_status, registered_at
    ) VALUES (
      'Incomplete Member', 'incomplete.member@example.com', '09179990000', '9179990000',
      '', '', '', 'updated', '2026-11-01'
    )
  `).run();
  incompleteDb.close();
  const incompletePreview = await fetch(`${base}/api/members/preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "09179990000" }),
  });
  const incompletePreviewBody = await incompletePreview.json();
  assert.equal(incompletePreviewBody.found, true);
  assert.equal(incompletePreviewBody.firstName, "Incomplete");
  assert.equal(incompletePreviewBody.chapter, "");
  assert.equal(incompletePreviewBody.email, undefined);
  assert.equal(incompletePreviewBody.requiresOtp, false);
  const incompleteClaimed = await fetch(`${base}/api/members/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "incomplete.member@example.com" }),
  });
  const incompleteBody = await incompleteClaimed.json();
  assert.equal(incompleteClaimed.status, 200);
  assert.equal(incompleteBody.member.profileReady, false);
  const incompletePay = await fetch(`${base}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      productCode: "first_mover",
      paymentPlan: "full",
      fullName: "Incomplete Member",
      email: "incomplete.member@example.com",
      mobile: "09179990000",
      attendeeType: "member",
      memberToken: incompleteBody.member.memberToken,
      business: "Filled In",
      industry: "Consulting",
      chapter: "Makati",
    }),
  });
  const incompletePayBody = await incompletePay.json();
  assert.equal(incompletePay.status, 400);
  assert.equal(incompletePayBody.error, "Add your name, business, industry, chapter, email, and mobile number.");

  const returnDb = openDatabase(file);
  const returnCode = issueMemberOtp(returnDb, "member.one@example.com");
  returnDb.close();
  const returned = await fetch(`${base}/api/members/otp/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "member.one@example.com", code: returnCode.code }),
  });
  const returnedBody = await returned.json();
  assert.equal(returned.status, 200);
  assert.equal(returnedBody.member.registered, true);
  assert.equal(returnedBody.registration.reference, provedBody.reference);
  assert.equal(returnedBody.registration.attendee.fullName, "Member One");
  assert.equal(returnedBody.registration.attendee.email, "member.one@example.com");
  assert.equal(returnedBody.registration.resumeToken, provedBody.resumeToken);
  assert.ok(String(returned.headers.get("set-cookie") || "").includes("ibmc_resume="));

  const mobileDb = openDatabase(file);
  mobileDb.prepare(`
    INSERT INTO members (
      full_name, email, mobile, phone_key, chapter, category, business_name, reg_status, registered_at
    ) VALUES (
      'Mobile Member', 'mobile.roster@example.com', '09175550000', '9175550000',
      'Makati', 'Consulting', 'Mobile Co', 'updated', '2026-11-01'
    )
  `).run();
  const mobileRegistration = createRegistration(mobileDb, {
    productCode: "first_mover",
    paymentPlan: "full",
    fullName: "Mobile Member",
    email: "ticket.email@example.com",
    mobile: "09175550000",
    business: "Mobile Co",
    industry: "Consulting",
    chapter: "Makati",
    attendeeType: "member",
    registeredOn: "2026-11-12",
  });
  const mobileCode = issueMemberOtp(mobileDb, "09175550000");
  mobileDb.close();
  const mobileVerified = await fetch(`${base}/api/members/otp/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "09175550000", code: mobileCode.code }),
  });
  const mobileBody = await mobileVerified.json();
  assert.equal(mobileVerified.status, 200);
  assert.equal(mobileBody.member.registered, true);
  assert.equal(mobileBody.member.email, "mobile.roster@example.com");
  assert.equal(mobileBody.registration.reference, mobileRegistration.reference);
  assert.equal(mobileBody.registration.attendee.email, "ticket.email@example.com");
  assert.ok(mobileBody.registration.resumeToken);

  const hiddenPay = await fetch(`${base}/api/payments/upay/IBMCSECURITYTEST`);
  const hiddenPayBody = await hiddenPay.json();
  assert.equal(hiddenPay.status, 200);
  assert.equal(hiddenPayBody.registration.attendee.email, "");
  assert.equal(hiddenPayBody.registration.attendee.mobile, "");
  assert.equal(hiddenPayBody.registration.reference, body.reference);
  assert.equal(hiddenPayBody.upay.senderRefId, "IBMCSECURITYTEST");

  const shownPay = await fetch(`${base}/api/payments/upay/IBMCSECURITYTEST`, {
    headers: { "X-Resume-Token": body.resumeToken },
  });
  const shownPayBody = await shownPay.json();
  assert.equal(shownPayBody.registration.attendee.email, "amina@example.com");
  assert.equal(shownPayBody.registration.attendee.fullName, "Amina Cruz");

  const login = await fetch(`${base}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "audit@example.com", password: "correct-horse-battery" }),
  });
  const setup = await login.json();
  assert.equal(login.status, 200);
  assert.ok(setup.setupToken);
  const confirmed = await fetch(`${base}/api/admin/mfa/confirm`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ setupToken: setup.setupToken, code: currentTotp(setup.secret) }),
  });
  assert.equal(confirmed.status, 200);
  const cookie = (confirmed.headers.get("set-cookie") || "").split(";")[0];
  assert.ok(cookie.startsWith("ibmc_admin="));
  const me = await fetch(`${base}/api/admin/me`, { headers: { cookie } });
  const meBody = await me.json();
  assert.equal(me.status, 200);
  assert.equal(meBody.email, "audit@example.com");
  assert.equal(meBody.role, "super");
  const createdAdmin = await fetch(`${base}/api/admin/admins`, {
    method: "POST",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ email: "door@example.com", password: "door-pass-8" }),
  });
  const createdAdminBody = await createdAdmin.json();
  assert.equal(createdAdmin.status, 201);
  assert.equal(createdAdminBody.email, "door@example.com");
  assert.equal(createdAdminBody.role, "admin");
  assert.equal(createdAdminBody.authenticator, false);
  const shortPassword = await fetch(`${base}/api/admin/admins`, {
    method: "POST",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ email: "short@example.com", password: "short" }),
  });
  assert.equal(shortPassword.status, 400);
  const duplicateAdmin = await fetch(`${base}/api/admin/admins`, {
    method: "POST",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ email: "door@example.com", password: "door-pass-8" }),
  });
  assert.equal(duplicateAdmin.status, 400);
  const adminList = await fetch(`${base}/api/admin/admins`, { headers: { cookie } });
  const adminListBody = await adminList.json();
  assert.equal(adminList.status, 200);
  assert.ok(adminListBody.some((row) => row.email === "audit@example.com" && row.role === "super"));
  assert.ok(adminListBody.some((row) => row.email === "door@example.com" && row.role === "admin"));
  const renamed = await fetch(`${base}/api/admin/payment-channels`, {
    method: "PATCH",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ hitpay_qr: { label: "  Scan to pay  ", enabled: true } }),
  });
  const renamedBody = await renamed.json();
  assert.equal(renamed.status, 200);
  const renamedQr = renamedBody.channels.find((item) => item.code === "hitpay_qr");
  assert.equal(renamedQr.label, "HitPay QR");
  assert.equal(renamedQr.customLabel, "Scan to pay");
  assert.equal(renamedQr.enabled, true);
  const buyerChannels = await fetch(`${base}/api/payment-channels`);
  const buyerChannelBody = await buyerChannels.json();
  assert.equal(buyerChannelBody.channels.find((item) => item.code === "hitpay_qr").label, "Scan to pay");
  const noted = await fetch(`${base}/api/admin/payment-channels`, {
    method: "PATCH",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ hitpay_qr: { note: "  Official partner page.  " } }),
  });
  const notedBody = await noted.json();
  assert.equal(noted.status, 200);
  assert.equal(notedBody.channels.find((item) => item.code === "hitpay_qr").customNote, "Official partner page.");
  assert.equal(notedBody.channels.find((item) => item.code === "hitpay_qr").customLabel, "Scan to pay");
  const buyerNoted = await fetch(`${base}/api/payment-channels`);
  const buyerNotedBody = await buyerNoted.json();
  assert.equal(buyerNotedBody.channels.find((item) => item.code === "hitpay_qr").note, "Official partner page.");
  const kept = await fetch(`${base}/api/admin/payment-channels`, {
    method: "PATCH",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ hitpay_qr: false }),
  });
  const keptBody = await kept.json();
  assert.equal(kept.status, 200);
  assert.equal(keptBody.channels.find((item) => item.code === "hitpay_qr").customLabel, "Scan to pay");
  assert.equal(keptBody.channels.find((item) => item.code === "hitpay_qr").customNote, "Official partner page.");
  assert.equal(keptBody.channels.find((item) => item.code === "hitpay_qr").enabled, false);
  const tooLong = await fetch(`${base}/api/admin/payment-channels`, {
    method: "PATCH",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ hitpay_qr: { label: "x".repeat(81) } }),
  });
  assert.equal(tooLong.status, 400);
  const cleared = await fetch(`${base}/api/admin/payment-channels`, {
    method: "PATCH",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ hitpay_qr: { label: "" } }),
  });
  const clearedBody = await cleared.json();
  assert.equal(cleared.status, 200);
  assert.equal(clearedBody.channels.find((item) => item.code === "hitpay_qr").customLabel, "");
  const noteTooLong = await fetch(`${base}/api/admin/payment-channels`, {
    method: "PATCH",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ hitpay_qr: { note: "n".repeat(401) } }),
  });
  assert.equal(noteTooLong.status, 400);
  const noteCleared = await fetch(`${base}/api/admin/payment-channels`, {
    method: "PATCH",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ hitpay_qr: { note: "" } }),
  });
  const noteClearedBody = await noteCleared.json();
  assert.equal(noteCleared.status, 200);
  assert.equal(noteClearedBody.channels.find((item) => item.code === "hitpay_qr").customNote, "");
  const buyerDefault = await fetch(`${base}/api/payment-channels`);
  const buyerDefaultBody = await buyerDefault.json();
  assert.equal(
    buyerDefaultBody.channels.find((item) => item.code === "upay").note,
    "UnionBank collects this for GLOBAL REFERRAL MARKETING INC.",
  );
  const marked = await fetch(`${base}/api/admin/registrations/${body.reference}/payments`, {
    method: "POST",
    headers: { cookie },
  });
  assert.equal(marked.status, 200);
  const listed = await fetch(`${base}/api/admin/registrations`, { headers: { cookie } });
  assert.equal(listed.status, 200);

  const bankDb = openDatabase(file);
  const installment = createRegistration(bankDb, {
    productCode: "first_mover",
    paymentPlan: "installment",
    fullName: "Bank Later",
    email: "bank.later@example.com",
    mobile: "09170003333",
    registeredOn: "2026-12-01",
    attendeeType: "guest",
  });
  const opening = installment.installments.find((item) => item.status === "due");
  recordPayment(bankDb, {
    registrationId: installment.id,
    installmentId: opening.id,
    amountCents: opening.amount_cents,
    method: "bank",
    externalReference: "UB-OPEN",
    notify: false,
  });
  bankDb.close();
  const missingBankRef = await fetch(`${base}/api/admin/registrations/${installment.reference}/payments`, {
    method: "POST",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ paidOn: "2026-12-15", notes: "No reference", sendEmail: false }),
  });
  assert.equal(missingBankRef.status, 400);
  const bankPaid = await fetch(`${base}/api/admin/registrations/${installment.reference}/payments`, {
    method: "POST",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({
      bankReference: "UB-LATER",
      paidOn: "2026-12-15",
      amountReceivedCents: 200_000,
      notes: "December deposit",
      sendEmail: false,
    }),
  });
  const bankPaidBody = await bankPaid.json();
  assert.equal(bankPaid.status, 200);
  assert.equal(bankPaidBody.payments.filter((item) => item.status === "paid").length, 2);
  assert.equal(bankPaidBody.payments[1].amountCents, 200_000);
  assert.equal(bankPaidBody.transactions.some((item) => item.reference === "UB-LATER" && item.channel === "Bank"), true);
  const repeatedBank = await fetch(`${base}/api/admin/registrations/${installment.reference}/payments`, {
    method: "POST",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ bankReference: "UB-LATER", sendEmail: false }),
  });
  assert.equal(repeatedBank.status, 409);
  const sharedBank = await fetch(`${base}/api/admin/registrations/${installment.reference}/payments`, {
    method: "POST",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ bankReference: "UB-LATER", paidOn: "2026-12-16", sendEmail: false, shareReference: true }),
  });
  const sharedBankBody = await sharedBank.json();
  assert.equal(sharedBank.status, 200);
  assert.equal(sharedBankBody.payments.filter((item) => item.status === "paid").length, 3);
  assert.equal(sharedBankBody.transactions.filter((item) => item.reference === "UB-LATER" && item.gateway === "Shared reference").length, 1);

  const duplicate = await fetch(`${base}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      productCode: "first_mover",
      paymentPlan: "full",
      fullName: "Amina Cruz",
      email: "amina@example.com",
      mobile: "09170001111",
      attendeeType: "member",
    }),
  });
  assert.equal(duplicate.status, 400);

  const couponDb = openDatabase(file);
  couponDb.prepare(`
    INSERT INTO coupons (code, discount_type, discount_value, active)
    VALUES ('FREESEAT', 'percent', 100, 1)
  `).run();
  couponDb.close();
  const freeSeat = await fetch(`${base}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      productCode: "first_mover",
      paymentPlan: "full",
      fullName: "Free Seat",
      email: "free.seat@example.com",
      mobile: "09170002222",
      attendeeType: "member",
      couponCode: "FREESEAT",
    }),
  });
  assert.equal(freeSeat.status, 400);

  const callback = await fetch(`${base}/api/payments/upay/callback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ senderRefId: "IBMCSECURITYTEST" }),
  });
  assert.equal(callback.status, 401);

  const passDb = openDatabase(file);
  const qrToken = passDb.prepare("SELECT qr_token FROM registrations WHERE reference = ?").get(body.reference).qr_token;
  passDb.close();
  assert.ok(qrToken);
  const firstScan = await fetch(`${base}/api/admin/passes/check-in`, {
    method: "POST",
    headers: { "Content-Type": "application/json", cookie },
    body: JSON.stringify({ token: qrToken }),
  });
  assert.equal(firstScan.status, 200);
  const secondScan = await fetch(`${base}/api/admin/passes/check-in`, {
    method: "POST",
    headers: { "Content-Type": "application/json", cookie },
    body: JSON.stringify({ token: qrToken }),
  });
  assert.equal(secondScan.status, 409);
  const overrideScan = await fetch(`${base}/api/admin/passes/check-in`, {
    method: "POST",
    headers: { "Content-Type": "application/json", cookie },
    body: JSON.stringify({ token: qrToken, override: true }),
  });
  assert.equal(overrideScan.status, 200);

  const { hashPassword } = await import("./auth.js");
  const secondDb = openDatabase(file);
  secondDb.prepare("INSERT INTO admin_users (email, password_hash) VALUES ('second@example.com', ?)").run(hashPassword("another-correct-horse"));
  secondDb.close();
  const secondLogin = await fetch(`${base}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "second@example.com", password: "another-correct-horse" }),
  });
  const secondSetup = await secondLogin.json();
  const secondConfirm = await fetch(`${base}/api/admin/mfa/confirm`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ setupToken: secondSetup.setupToken, code: currentTotp(secondSetup.secret) }),
  });
  const secondCookie = (secondConfirm.headers.get("set-cookie") || "").split(";")[0];
  const secondMe = await fetch(`${base}/api/admin/me`, { headers: { cookie: secondCookie } });
  const secondMeBody = await secondMe.json();
  assert.equal(secondMe.status, 200);
  assert.equal(secondMeBody.role, "admin");
  const hiddenAdmins = await fetch(`${base}/api/admin/admins`, { headers: { cookie: secondCookie } });
  assert.equal(hiddenAdmins.status, 403);
  const staffDashboard = await fetch(`${base}/api/admin/dashboard`, { headers: { cookie: secondCookie } });
  assert.equal(staffDashboard.status, 200);
  const staffTickets = await fetch(`${base}/api/admin/tickets`, {
    method: "PATCH",
    headers: { cookie: secondCookie, "Content-Type": "application/json" },
    body: JSON.stringify({ code: "first_mover", paymentsOpen: false }),
  });
  assert.equal(staffTickets.status, 403);
  const staffChannels = await fetch(`${base}/api/admin/payment-channels`, {
    method: "PATCH",
    headers: { cookie: secondCookie, "Content-Type": "application/json" },
    body: JSON.stringify({ hitpay_qr: { enabled: false } }),
  });
  assert.equal(staffChannels.status, 403);
  const requested = await fetch(`${base}/api/admin/registrations/${provedBody.reference}/comp`, {
    method: "POST",
    headers: { cookie },
  });
  const requestedBody = await requested.json();
  assert.equal(requested.status, 200);
  assert.equal(requestedBody.pending, true);
  const sameAdmin = await fetch(`${base}/api/admin/registrations/${provedBody.reference}/comp`, {
    method: "POST",
    headers: { cookie },
  });
  assert.equal(sameAdmin.status, 409);
  const approved = await fetch(`${base}/api/admin/registrations/${provedBody.reference}/comp`, {
    method: "POST",
    headers: { cookie: secondCookie },
  });
  assert.equal(approved.status, 200);
  const approvedBody = await approved.json();
  assert.equal(approvedBody.balanceCents, 0);

  const ticketList = await fetch(`${base}/api/admin/tickets`, { headers: { cookie } });
  const ticketListBody = await ticketList.json();
  assert.equal(ticketList.status, 200);
  assert.equal(ticketListBody.find((row) => row.code === "first_mover").paymentsOpen, true);
  assert.equal(ticketListBody.find((row) => row.code === "early_bird").feeBearer, "shoulder");
  const passed = await fetch(`${base}/api/admin/tickets`, {
    method: "PATCH",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ code: "early_bird", feeBearer: "pass" }),
  });
  const passedBody = await passed.json();
  assert.equal(passed.status, 200);
  assert.equal(passedBody.find((row) => row.code === "early_bird").feeBearer, "pass");
  const feeOptions = await fetch(`${base}/api/registration-options`);
  const feeOptionsBody = await feeOptions.json();
  assert.equal(feeOptionsBody.tickets.find((row) => row.code === "early_bird").feeBearer, "pass");
  const badBearer = await fetch(`${base}/api/admin/tickets`, {
    method: "PATCH",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ code: "early_bird", feeBearer: "buyer" }),
  });
  assert.equal(badBearer.status, 400);
  const shouldered = await fetch(`${base}/api/admin/tickets`, {
    method: "PATCH",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ code: "early_bird", feeBearer: "shoulder" }),
  });
  assert.equal(shouldered.status, 200);
  const savedFee = await fetch(`${base}/api/admin/payment-channels`, {
    method: "PATCH",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ hitpay_qr: { feePercent: "1", feeFixed: "20", enabled: true } }),
  });
  const savedFeeBody = await savedFee.json();
  assert.equal(savedFee.status, 200);
  assert.equal(savedFeeBody.channels.find((row) => row.code === "hitpay_qr").feePercentBps, 1000);
  assert.equal(savedFeeBody.channels.find((row) => row.code === "hitpay_qr").feeFixedCents, 2000);
  const bpiSaved = await fetch(`${base}/api/admin/payment-channels`, {
    method: "PATCH",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ paynamicsMethods: { bpi_online: { feePercent: "1.904", feeFixed: "28" } } }),
  });
  const bpiSavedBody = await bpiSaved.json();
  assert.equal(bpiSaved.status, 200);
  const bpiMethod = bpiSavedBody.paynamicsMethods.find((row) => row.code === "bpi_online");
  assert.equal(bpiMethod.feePercentBps, 1904);
  assert.equal(bpiMethod.feeFixedCents, 2800);
  const bpiRejected = await fetch(`${base}/api/admin/payment-channels`, {
    method: "PATCH",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ paynamicsMethods: { bpi_online: { feePercent: "1.9041" } } }),
  });
  assert.equal(bpiRejected.status, 400);
  const publicFees = await fetch(`${base}/api/payment-channels`);
  const publicFeesBody = await publicFees.json();
  assert.equal(publicFeesBody.channels.find((row) => row.code === "hitpay_qr").feeFixedCents, 2000);
  const locked = await fetch(`${base}/api/admin/tickets`, {
    method: "PATCH",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ code: "first_mover", paymentsOpen: false }),
  });
  const lockedBody = await locked.json();
  assert.equal(locked.status, 200);
  assert.equal(lockedBody.find((row) => row.code === "first_mover").paymentsOpen, false);
  const publicLocked = await fetch(`${base}/api/registration-options`);
  const publicLockedBody = await publicLocked.json();
  assert.equal(publicLockedBody.tickets.find((row) => row.code === "first_mover").paymentsOpen, false);
  const denied = await fetch(`${base}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      productCode: "first_mover",
      paymentPlan: "full",
      fullName: "Locked Buyer",
      email: "locked.buyer@example.com",
      mobile: "09170000991",
      attendeeType: "member",
    }),
  });
  const deniedBody = await denied.json();
  assert.equal(denied.status, 400);
  assert.match(deniedBody.error, /not open for payment/);
  const gateDb = openDatabase(file);
  gateDb.prepare("UPDATE ticket_products SET sales_start = '2099-01-01', sales_end = '2099-12-31', payments_open = 0 WHERE code = 'early_bird'").run();
  gateDb.close();
  const earlyLocked = await fetch(`${base}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      productCode: "early_bird",
      paymentPlan: "full",
      fullName: "Early Locked",
      email: "early.locked@example.com",
      mobile: "09170000992",
      attendeeType: "member",
    }),
  });
  assert.equal(earlyLocked.status, 400);
  const opened = await fetch(`${base}/api/admin/tickets`, {
    method: "PATCH",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ code: "early_bird", paymentsOpen: true }),
  });
  const openedBody = await opened.json();
  assert.equal(opened.status, 200);
  assert.equal(openedBody.find((row) => row.code === "early_bird").paymentsOpen, true);
  const early = await fetch(`${base}/api/registrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      productCode: "early_bird",
      paymentPlan: "full",
      fullName: "Early Buyer",
      email: "early.buyer@example.com",
      mobile: "09170000993",
      attendeeType: "member",
    }),
  });
  assert.equal(early.status, 201);
  const unknownTicket = await fetch(`${base}/api/admin/tickets`, {
    method: "PATCH",
    headers: { cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ code: "test_100", paymentsOpen: true }),
  });
  assert.equal(unknownTicket.status, 400);

  await fetch(`${base}/api/admin/logout`, { method: "POST", headers: { cookie } });
  const afterLogout = await fetch(`${base}/api/admin/me`, { headers: { cookie } });
  assert.equal(afterLogout.status, 401);

  const check = openDatabase(file);
  const audit = check.prepare("SELECT action, target, amount_cents, admin_id FROM admin_audit ORDER BY id").all();
  assert.ok(audit.some((row) => row.action === "registration.payment" && row.target === body.reference && row.amount_cents === 1_200_000 && row.admin_id));
  assert.ok(audit.some((row) => row.action === "registration.list" && row.target === "registrations"));
  assert.ok(audit.some((row) => row.action === "admin.create" && row.target === "door@example.com"));
  assert.ok(audit.some((row) => row.action === "ticket.payments_open" && row.target === "first_mover:locked"));
  assert.ok(audit.some((row) => row.action === "ticket.payments_open" && row.target === "early_bird:open"));
  const payment = check.prepare("SELECT admin_user_id, method FROM payments WHERE registration_id = ?").get(registrationId);
  assert.equal(payment.method, "admin");
  assert.equal(payment.admin_user_id, audit.find((row) => row.action === "registration.payment").admin_id);
  check.close();
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(file, { force: true });
  fs.rmSync(`${file}-wal`, { force: true });
  fs.rmSync(`${file}-shm`, { force: true });
  global.fetch = realFetch;
}

console.log("Payment checks passed.");
