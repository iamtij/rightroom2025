import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { currentTotp } from "./auth.js";
import { openDatabase } from "./db.js";
import { createRemittance, deleteRemittance, financeReport } from "./finance.js";
import { savePaymentChannels, savePaynamicsMethods } from "./payment-channels.js";
import { cancelRegistration, createRegistration, recordPayment } from "./registrations.js";

delete process.env.ALLOW_TEST_TICKET;

const JUNE = "2026-06-02 02:00:00";
const JANUARY = "2026-01-01 02:00:00";

function pesos(report) {
  const row = report.currencies.find((item) => item.currency === "PHP");
  assert.ok(row, "missing peso totals");
  return row;
}

function dollars(report) {
  const row = report.currencies.find((item) => item.currency === "USD");
  assert.ok(row, "missing dollar totals");
  return row;
}

function typeRow(report, code, currency = "PHP") {
  const bucket = report.currencies.find((item) => item.currency === currency);
  return bucket?.rows.find((item) => item.code === code);
}

function expectMoney(row, expected) {
  assert.ok(row, `missing ${expected.code || "row"}`);
  for (const [key, value] of Object.entries(expected)) assert.equal(row[key], value, key);
}

function prepare(db) {
  db.prepare("UPDATE ticket_products SET sales_start = '2020-01-01', sales_end = '2027-12-31', payments_open = 1").run();
  savePaymentChannels(db, {
    upay: { feePercent: "1" },
    hitpay_qr: { feePercent: "1.5" },
    hitpay_online: { feePercent: "2" },
    hitpay_card: { feePercent: "3.5", feeFixed: "15" },
  });
  savePaynamicsMethods(db, {
    gc: { feePercent: "2" },
    creditcard: { feePercent: "3.5", feeFixed: "10" },
  });
}

function signup(db, email, mobile, productCode = "first_mover") {
  return createRegistration(db, {
    productCode,
    paymentPlan: "full",
    fullName: email,
    email,
    mobile,
    registeredOn: "2026-11-12",
  });
}

function insertPayment(db, registration, { amount, method, external, at }) {
  db.prepare(`
    INSERT INTO payments (
      registration_id, installment_id, amount_cents, currency, method, external_reference, recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(registration.id, registration.installments[0].id, amount, registration.currency, method, external, at);
}

function pay(db, registration, { amount, method, external, at }) {
  recordPayment(db, {
    registrationId: registration.id,
    amountCents: amount,
    method,
    externalReference: external,
  });
  db.prepare("UPDATE payments SET recorded_at = ? WHERE external_reference = ?").run(at, external);
}

function insertHitpay(db, registration, { session, channel, gross, fee, at }) {
  db.prepare(`
    INSERT INTO hitpay_payments (
      registration_id, installment_id, session_id, amount_cents, fee_cents, currency, channel, status, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'PHP', ?, 'paid', ?)
  `).run(registration.id, registration.installments[0].id, session, gross, fee, channel, at);
}

function seed(db) {
  prepare(db);
  const qr = signup(db, "qr@example.com", "09172000001");
  pay(db, qr, { amount: 100_000, method: "hitpay:qr", external: "sess-qr", at: JUNE });
  insertHitpay(db, qr, { session: "sess-qr", channel: "qr", gross: 103_000, fee: 3_000, at: JUNE });

  const online = signup(db, "online@example.com", "09172000002");
  pay(db, online, { amount: 10_000, method: "hitpay:online", external: "sess-online", at: JANUARY });
  insertHitpay(db, online, { session: "sess-online", channel: "online", gross: 10_000, fee: 0, at: JANUARY });

  const card = signup(db, "card@example.com", "09172000003");
  insertPayment(db, card, { amount: 30_000, method: "hitpay:card", external: "sess-split:1", at: JUNE });
  insertPayment(db, card, { amount: 20_000, method: "hitpay:card", external: "sess-split:2", at: JUNE });
  insertHitpay(db, card, { session: "sess-split", channel: "card", gross: 51_500, fee: 1_500, at: JUNE });

  const gcash = signup(db, "gcash@example.com", "09172000004");
  pay(db, gcash, { amount: 20_000, method: "paynamics", external: "pn-gcash", at: JUNE });
  db.prepare(`
    INSERT INTO paynamics_payments (
      registration_id, installment_id, request_id, amount_cents, fee_cents, currency, status, payment_channel, updated_at
    ) VALUES (?, ?, 'pn-gcash', 20400, 400, 'PHP', 'paid', 'GCash', ?)
  `).run(gcash.id, gcash.installments[0].id, JUNE);

  const upay = signup(db, "upay@example.com", "09172000005");
  pay(db, upay, { amount: 100_000, method: "upay:instapay", external: "IBMCUPAY1", at: JUNE });
  db.prepare(`
    INSERT INTO upay_payments (
      registration_id, installment_id, sender_ref_id, amount_cents, fee_cents, currency, payment_method, status, updated_at
    ) VALUES (?, ?, 'IBMCUPAY1', 101000, 1000, 'PHP', 'instapay', 'paid', ?)
  `).run(upay.id, upay.installments[0].id, JUNE);

  const admin = signup(db, "admin@example.com", "09172000006");
  pay(db, admin, { amount: 8_000, method: "admin", external: "admin-1", at: JUNE });
  const transfer = signup(db, "transfer@example.com", "09172000007");
  pay(db, transfer, { amount: 4_000, method: "bank transfer", external: "bank-1", at: JUNE });

  const intl = signup(db, "intl@example.com", "09172000008", "intl_early_bird");
  pay(db, intl, { amount: 10_000, method: "admin", external: "admin-usd", at: JUNE });

  const cancelled = signup(db, "cancelled@example.com", "09172000009");
  pay(db, cancelled, { amount: 50_000, method: "upay:instapay", external: "IBMC-CANCEL", at: JUNE });
  db.prepare(`
    INSERT INTO upay_payments (
      registration_id, installment_id, sender_ref_id, amount_cents, fee_cents, currency, payment_method, status, updated_at
    ) VALUES (?, ?, 'IBMC-CANCEL', 999999, 0, 'PHP', 'instapay', 'paid', ?)
  `).run(cancelled.id, cancelled.installments[0].id, JUNE);
  cancelRegistration(db, cancelled.id);

  createRemittance(db, { remittedOn: "2026-01-15", amount: "50.00", bankName: "BDO", bankAccount: "001234567890", reference: "JAN-CARD" });
  createRemittance(db, { remittedOn: "2026-06-10", amount: "400.00", bankName: "BPI", bankAccount: "009876543210", reference: "JUN-QR" });
  createRemittance(db, { remittedOn: "2026-06-10", amount: "100.00", bankName: "UnionBank", bankAccount: "101122334455", reference: "JUN-UPAY" });
}

function assertScenario(db) {
  const report = financeReport(db);
  const php = pesos(report);
  assert.equal(php.grossCents, 285_900);
  assert.equal(php.feeCents, 5_900);
  assert.equal(php.netCents, 280_000);
  assert.equal(php.remittedCents, 55_000);
  assert.equal(php.balanceCents, 225_000);
  assert.equal(php.count, 5);
  assert.equal(php.recordedNetCents, 12_000);

  expectMoney(typeRow(report, "hitpay:qr"), {
    count: 1, grossCents: 103_000, feeCents: 3_000, netCents: 100_000, feeRate: "1.5%", inTotals: true,
  });
  expectMoney(typeRow(report, "hitpay:online"), {
    count: 1, grossCents: 10_000, feeCents: 0, netCents: 10_000, feeRate: "2%", inTotals: true,
  });
  expectMoney(typeRow(report, "hitpay:card"), {
    count: 1, grossCents: 51_500, feeCents: 1_500, netCents: 50_000, feeRate: "3.5% or ₱15", inTotals: true,
  });
  expectMoney(typeRow(report, "paynamics:gc"), {
    label: "GCash", count: 1, grossCents: 20_400, feeCents: 400, netCents: 20_000, feeRate: "2%", inTotals: true,
  });
  expectMoney(typeRow(report, "upay:instapay"), {
    count: 1, grossCents: 101_000, feeCents: 1_000, netCents: 100_000, feeRate: "1%", inTotals: true,
  });
  expectMoney(typeRow(report, "admin"), {
    count: 1, grossCents: 8_000, feeCents: 0, netCents: 8_000, feeRate: "—", inTotals: false,
  });
  expectMoney(typeRow(report, "other:bank transfer"), {
    label: "Bank Transfer", netCents: 4_000, inTotals: false,
  });
  expectMoney(typeRow(report, "admin", "USD"), {
    count: 1, grossCents: 10_000, netCents: 10_000, inTotals: false,
  });
  assert.equal(dollars(report).grossCents, 0);
  assert.equal(dollars(report).recordedNetCents, 10_000);
  assert.equal(report.options.find((option) => option.code === "paynamics:creditcard").feeRate, "3.5% or ₱10");
  assert.equal(typeRow(report, "paynamics:creditcard"), undefined);
  assert.deepEqual(php.rows.map((row) => row.code), [
    "upay:instapay", "hitpay:qr", "hitpay:online", "hitpay:card", "paynamics:gc", "admin", "other:bank transfer",
  ]);

  const june = financeReport(db, { from: "2026-06-01" });
  const junePhp = pesos(june);
  assert.equal(junePhp.grossCents, 275_900);
  assert.equal(junePhp.feeCents, 5_900);
  assert.equal(junePhp.netCents, 270_000);
  assert.equal(junePhp.remittedCents, 50_000);
  assert.equal(junePhp.balanceCents, 220_000);
  assert.equal(typeRow(june, "hitpay:online"), undefined);
  assert.equal(june.remittances.length, 2);
  assert.equal(june.remittances.find((row) => row.reference === "JUN-QR").bankName, "BPI");
  assert.equal(june.remittances.find((row) => row.reference === "JUN-QR").bankAccount, "009876543210");

  const picked = financeReport(db, { types: ["hitpay:qr", "paynamics:gc"] });
  const pickedPhp = pesos(picked);
  assert.equal(pickedPhp.grossCents, 123_400);
  assert.equal(pickedPhp.feeCents, 3_400);
  assert.equal(pickedPhp.netCents, 120_000);
  assert.equal(pickedPhp.remittedCents, 55_000);
  assert.equal(pickedPhp.balanceCents, 65_000);
  assert.equal(picked.remittances.length, 3);
  assert.deepEqual(pickedPhp.rows.map((row) => row.code), ["hitpay:qr", "paynamics:gc"]);

  const emptyOnline = financeReport(db, { from: "2026-06-01", types: ["hitpay:online"] });
  expectMoney(typeRow(emptyOnline, "hitpay:online"), { count: 0, grossCents: 0, feeCents: 0, netCents: 0 });
  assert.equal(pesos(emptyOnline).grossCents, 0);

  const recorded = financeReport(db, { types: ["admin"] });
  assert.equal(pesos(recorded).grossCents, 8_000);
  assert.equal(pesos(recorded).netCents, 8_000);
  assert.equal(typeRow(recorded, "admin").inTotals, true);
  assert.equal(dollars(recorded).grossCents, 10_000);
  assert.equal(dollars(recorded).netCents, 10_000);

  const cardOnly = financeReport(db, { types: ["paynamics:creditcard"] });
  expectMoney(typeRow(cardOnly, "paynamics:creditcard"), { count: 0, feeRate: "3.5% or ₱10", inTotals: true });

  assert.throws(() => financeReport(db, { from: "June" }), /Start date must be a date/);
  assert.throws(() => financeReport(db, { from: "2026-07-02", to: "2026-06-01" }), /start date must be on or before/);
  assert.throws(() => financeReport(db, { types: ["nope"] }), /Choose a payment type/);

  assert.equal(createRemittance(db, { remittedOn: "2026-06-01", amount: "0", bankName: "BDO", bankAccount: "001234567890" }).error, "Enter a remitted amount.");
  assert.equal(createRemittance(db, { remittedOn: "yesterday", amount: "10", bankName: "BDO", bankAccount: "001234567890" }).error, "Enter the date this was remitted.");
  assert.equal(createRemittance(db, { remittedOn: "2026-06-01", amount: "10", bankAccount: "001234567890" }).error, "Enter the bank name.");
  assert.equal(createRemittance(db, { remittedOn: "2026-06-01", amount: "10", bankName: "BDO" }).error, "Enter the bank account.");
  assert.equal(createRemittance(db, { remittedOn: "2026-06-01", amount: "10", bankName: "BDO", bankAccount: "001234567890", notes: "x".repeat(401) }).error, "Notes must be 400 characters or fewer.");

  const created = createRemittance(db, {
    remittedOn: "2026-06-11",
    amount: "1,000.50",
    currency: "PHP",
    bankName: "BDO",
    bankAccount: "001234567890",
    reference: "OR-1",
    notes: "Test payout",
  }, 7);
  assert.equal(created.remittance.amountCents, 100_050);
  assert.equal(created.remittance.bankName, "BDO");
  assert.equal(created.remittance.bankAccount, "001234567890");
  assert.equal(created.remittance.reference, "OR-1");
  assert.equal(pesos(financeReport(db)).remittedCents, 155_050);
  const removed = deleteRemittance(db, created.remittance.id);
  assert.equal(removed.remittance.reference, "OR-1");
  assert.equal(pesos(financeReport(db)).remittedCents, 55_000);
  assert.equal(deleteRemittance(db, created.remittance.id).status, 404);
}

const db = openDatabase(":memory:");
seed(db);
assertScenario(db);

async function cookieFrom(response) {
  const list = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie") || ""];
  const raw = list.find((item) => item.includes("ibmc_admin=")) || "";
  const match = raw.match(/ibmc_admin=([^;]+)/);
  assert.ok(match, "missing admin session");
  return `ibmc_admin=${match[1]}`;
}

async function checkHttp() {
  const file = path.join(os.tmpdir(), `ibmc-finance-${process.pid}.sqlite`);
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
  process.env.IBMC_DB_PATH = file;
  process.env.ADMIN_EMAIL = "finance-test@example.com";
  process.env.ADMIN_PASSWORD = "finance-test-password";
  process.env.ADMIN_SESSION_SECRET ||= "ibmc-finance-test-session";

  const seeded = openDatabase(file);
  prepare(seeded);
  const qr = signup(seeded, "http-qr@example.com", "09173000001");
  insertPayment(seeded, qr, { amount: 100_000, method: "hitpay:qr", external: "http-qr", at: JUNE });
  insertHitpay(seeded, qr, { session: "http-qr", channel: "qr", gross: 103_000, fee: 3_000, at: JUNE });
  const comp = signup(seeded, "http-comp@example.com", "09173000002");
  insertPayment(seeded, comp, { amount: 5_000, method: "comp", external: "http-comp", at: JUNE });
  createRemittance(seeded, { remittedOn: "2026-06-10", amount: "200.00", bankName: "BDO", bankAccount: "001234567890", reference: "HTTP-QR" });

  const { createApi } = await import("./api.js");
  const app = createApi();
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const denied = await fetch(`${base}/api/admin/finance`);
    assert.equal(denied.status, 401);

    const login = await fetch(`${base}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "finance-test@example.com", password: "finance-test-password" }),
    });
    const setup = await login.json();
    assert.equal(login.status, 200);
    assert.ok(setup.setupToken);
    const confirm = await fetch(`${base}/api/admin/mfa/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ setupToken: setup.setupToken, code: currentTotp(setup.secret) }),
    });
    assert.equal(confirm.status, 200);
    const cookie = await cookieFrom(confirm);

    const first = await fetch(`${base}/api/admin/finance`, { headers: { Cookie: cookie } });
    const report = await first.json();
    assert.equal(first.status, 200);
    assert.equal(pesos(report).grossCents, 103_000);
    assert.equal(pesos(report).feeCents, 3_000);
    assert.equal(pesos(report).netCents, 100_000);
    assert.equal(pesos(report).remittedCents, 20_000);
    assert.equal(pesos(report).balanceCents, 80_000);
    assert.equal(pesos(report).recordedNetCents, 5_000);
    assert.equal(typeRow(report, "comp").inTotals, false);

    const rejected = await fetch(`${base}/api/admin/finance/remittances`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ remittedOn: "2026-06-12", amount: "0", bankName: "BDO", bankAccount: "001234567890" }),
    });
    assert.equal(rejected.status, 400);

    const posted = await fetch(`${base}/api/admin/finance/remittances`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        remittedOn: "2026-06-12",
        amount: "50.00",
        currency: "PHP",
        bankName: "BPI",
        bankAccount: "009876543210",
        reference: "HTTP-2",
        notes: "Second payout",
      }),
    });
    const created = await posted.json();
    assert.equal(posted.status, 201);
    assert.equal(created.amountCents, 5_000);
    assert.equal(created.bankName, "BPI");
    assert.equal(created.bankAccount, "009876543210");

    const filtered = await fetch(`${base}/api/admin/finance?types=${encodeURIComponent("hitpay:qr,paynamics:creditcard")}`, {
      headers: { Cookie: cookie },
    });
    const narrow = await filtered.json();
    assert.equal(filtered.status, 200);
    assert.equal(pesos(narrow).grossCents, 103_000);
    assert.equal(pesos(narrow).remittedCents, 25_000);
    assert.equal(pesos(narrow).balanceCents, 75_000);
    assert.deepEqual(pesos(narrow).rows.map((row) => row.code), ["hitpay:qr", "paynamics:creditcard"]);
    expectMoney(typeRow(narrow, "paynamics:creditcard"), { count: 0, grossCents: 0, feeRate: "3.5% or ₱10" });

    const removed = await fetch(`${base}/api/admin/finance/remittances/${created.id}`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    assert.equal(removed.status, 200);
    const after = await fetch(`${base}/api/admin/finance`, { headers: { Cookie: cookie } });
    assert.equal(pesos(await after.json()).remittedCents, 20_000);
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 400));
    seeded.close();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
  }
}

await checkHttp();
console.log("finance ok");
