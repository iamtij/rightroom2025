import crypto from "crypto";
import { claimCoupon, priceCoupon } from "./coupons.js";
import { registrationBalance, testTicketEnabled } from "./db.js";
import { goldOnRegular, hitpayRewardPurpose, pricePlan, resolveGoldReward, scheduleNoteFromInstallments } from "./gold-club.js";
import { syncRosterTickets } from "./members.js";
import { stagingTestRegistrationAllowed } from "./staging-early-payments.js";
import { applyInstallmentFreeze } from "./installment-freeze.js";
import { addDays, manilaParts } from "./time.js";
import { REGULAR_CENTS, buildComparison, discountBaseCents, trainingApplies, trainingOffer, usesRegularDiscount } from "./training-director.js";

function januaryStartError() {
  const error = new Error("January start is only for First Mover installment");
  error.status = 400;
  return error;
}

export { hitpayRewardPurpose, scheduleNoteFromInstallments };

function dueOnFor(item, registeredOn) {
  if (item.kind === "days_after") return addDays(registeredOn, Number(item.days_after) || 0);
  if (item.kind === "on_registration" || item.kind === "full") return registeredOn;
  return item.due_on;
}

function reference() {
  return `IBMC27-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
}

function token() {
  return crypto.randomBytes(18).toString("base64url");
}

/** Last 10 digits for PH mobile linkage; empty string when input is not a valid phone query. */
export function registrationPhoneKey(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (digits.length < 10) return "";
  return digits.slice(-10);
}

/** True only when stored mobile normalizes to the query key (ignores stale phone_key column). */
export function registrationMobileMatchesPhoneQuery(mobile, queryKey) {
  const key = String(queryKey || "").trim();
  if (!key) return false;
  const mobileKey = registrationPhoneKey(mobile);
  return mobileKey !== "" && mobileKey === key;
}

function phoneKey(value) {
  return registrationPhoneKey(value);
}

/**
 * Resolve a registration by email, mobile, or reference. Fails closed on ambiguous mobile matches.
 */
export function resolveRegistrationByContact(db, query) {
  const raw = String(query || "").trim();
  if (!raw) return { registration: null };
  const byReference = db
    .prepare("SELECT id, status FROM registrations WHERE lower(reference) = ? ORDER BY id DESC")
    .all(raw.toLowerCase());
  if (byReference.length) {
    const chosen = byReference.find((row) => row.status !== "cancelled") || byReference[0];
    return { registration: getRegistration(db, chosen.id) };
  }
  const value = raw.toLowerCase();
  if (value.includes("@")) {
    const rows = db.prepare("SELECT id, status FROM registrations WHERE lower(email) = ? ORDER BY id DESC").all(value);
    if (!rows.length) return { registration: null };
    const chosen = rows.find((row) => row.status !== "cancelled") || rows[0];
    return { registration: getRegistration(db, chosen.id) };
  }
  const key = registrationPhoneKey(raw);
  if (!key) return { registration: null };
  const active = db
    .prepare("SELECT id, status, lower(email) AS email, mobile, phone_key FROM registrations WHERE mobile IS NOT NULL AND trim(mobile) != ''")
    .all()
    .filter((row) => row.status !== "cancelled" && registrationMobileMatchesPhoneQuery(row.mobile, key))
    .sort((a, b) => b.id - a.id);
  if (!active.length) return { registration: null };
  const distinctEmails = [...new Set(active.map((row) => row.email).filter(Boolean))];
  if (distinctEmails.length > 1) {
    return {
      registration: null,
      error: "More than one registration uses this mobile. Use your email or registration reference instead.",
      status: 409,
    };
  }
  return { registration: getRegistration(db, active[0].id) };
}

export function findRegistrationByContact(db, query) {
  return resolveRegistrationByContact(db, query).registration;
}

/** SQL predicate: registration alias `r` has at least one successful payment. */
export const HAS_RECORDED_PAYMENT_SQL = `(
  r.fully_paid_at IS NOT NULL
  OR EXISTS (SELECT 1 FROM payments pay WHERE pay.registration_id = r.id)
  OR EXISTS (
    SELECT 1 FROM registration_installments ri
    WHERE ri.registration_id = r.id AND (ri.amount_paid_cents > 0 OR ri.status = 'paid')
  )
)`;

/** True once any installment/full payment has been recorded for this registration. */
export function registrationHasRecordedPayment(db, registrationId) {
  const id = Number(registrationId);
  if (!id) return false;
  const payment = db.prepare("SELECT 1 AS ok FROM payments WHERE registration_id = ? LIMIT 1").get(id);
  if (payment) return true;
  const installment = db.prepare(`
    SELECT 1 AS ok FROM registration_installments
    WHERE registration_id = ? AND (amount_paid_cents > 0 OR status = 'paid')
    LIMIT 1
  `).get(id);
  if (installment) return true;
  const row = db.prepare("SELECT fully_paid_at FROM registrations WHERE id = ?").get(id);
  return Boolean(row?.fully_paid_at);
}

/** Timestamp of the first successful payment, or null when none. */
export function firstPaidAt(db, registrationId) {
  const id = Number(registrationId);
  if (!id) return null;
  const fromPayments = db.prepare(`
    SELECT MIN(recorded_at) AS at FROM payments WHERE registration_id = ?
  `).get(id);
  if (fromPayments?.at) return fromPayments.at;
  const fromInstallments = db.prepare(`
    SELECT MIN(paid_at) AS at FROM registration_installments
    WHERE registration_id = ? AND paid_at IS NOT NULL
  `).get(id);
  if (fromInstallments?.at) return fromInstallments.at;
  const row = db.prepare("SELECT fully_paid_at FROM registrations WHERE id = ?").get(id);
  return row?.fully_paid_at || null;
}

export function getRegistration(db, id) {
  applyInstallmentFreeze(db, id);
  const registration = db.prepare(`
    SELECT r.*, p.name AS product_name, p.code AS product_code, p.fee_bearer AS fee_bearer
    FROM registrations r
    JOIN ticket_products p ON p.id = r.product_id
    WHERE r.id = ?
  `).get(id);
  if (!registration) return null;
  const installments = db.prepare(`
    SELECT * FROM registration_installments
    WHERE registration_id = ?
    ORDER BY sequence
  `).all(id);
  return {
    ...registration,
    first_paid_at: firstPaidAt(db, id),
    balance_cents: registrationBalance(db, id),
    installment_count: installments.length,
    installments,
  };
}

export function resumeTokenMatches(registration, token) {
  const given = String(token || "");
  const expected = String(registration?.resume_token || "");
  if (!given || !expected || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

export function ensureResumeToken(db, registration) {
  if (!registration) return null;
  if (registration.resume_token) return registration;
  const value = token();
  db.prepare("UPDATE registrations SET resume_token = ? WHERE id = ? AND resume_token IS NULL").run(value, registration.id);
  return getRegistration(db, registration.id);
}

const TEST_ENTRY_PASS_PRODUCTS = new Set(["test", "test_50", "test_100", "test_200"]);

export function entryPassProductAllowed(productCode) {
  if (!TEST_ENTRY_PASS_PRODUCTS.has(productCode)) return true;
  return stagingTestRegistrationAllowed();
}

export function entryPassEligible(registration) {
  if (!registration) return false;
  if (registration.status !== "confirmed" || !registration.fully_paid_at) return false;
  if (registration.balance_cents !== 0 || !registration.qr_token) return false;
  return entryPassProductAllowed(registration.product_code);
}

export function getEntryPass(db, qrToken) {
  const value = String(qrToken || "").trim();
  if (!value) return null;
  const row = db.prepare("SELECT id FROM registrations WHERE qr_token = ?").get(value);
  if (!row) return null;
  const registration = getRegistration(db, row.id);
  if (!entryPassEligible(registration)) return null;
  return {
    fullName: registration.full_name,
    tierName: registration.product_name,
    reference: registration.reference,
    event: "June 16–17, 2027 · Newport Performing Arts Theater, Pasay City",
  };
}

function stampTraining(db, registrationId, member, appliedRate) {
  const training = trainingOffer(member);
  if (!training) return;
  db.prepare(`
    UPDATE registrations
    SET training_role = ?, training_rate_cents = ?, applied_rate = ?
    WHERE id = ?
  `).run(training.role, training.rateCents, appliedRate, registrationId);
}

function trainingDecision(db, input, product, member) {
  if (!trainingApplies(product, member)) return null;
  const training = trainingOffer(member);
  const goldReward = resolveGoldReward(member);
  const fullSchedule = [{ kind: "full", due_on: input.registeredOn || null, amount_cents: discountBaseCents(product) }];
  const gold = goldReward === "GOLD_NONE" ? null : pricePlan(fullSchedule, goldReward, product.currency);
  const comparison = buildComparison({
    promoCents: product.full_price_cents,
    promoLabel: product.name,
    training,
    gold: gold ? { code: goldReward, totalCents: gold.totalCents } : null,
  });
  const couponCode = String(input.couponCode || "").trim();
  if (couponCode) {
    const quoted = priceCoupon(db, {
      code: couponCode,
      productCode: product.code,
      paymentPlan: "full",
      email: input.email,
      today: input.registeredOn,
      registeredOn: input.registeredOn,
    });
    if (quoted.error) return { error: quoted.error };
    if (quoted.code && quoted.totalCents < comparison.totalCents) {
      return { mode: "coupon", comparison, training, goldReward, quoted };
    }
  }
  if (comparison.applied === "promo") return { mode: "promo", comparison, training, goldReward };
  if (comparison.applied === "gold") {
    return {
      mode: "gold",
      comparison,
      training,
      goldReward,
      gold,
      amounts: gold.rows.map((row, index) => ({
        ...fullSchedule[index],
        amount_cents: row.amountCents,
        list_amount_cents: row.listAmountCents,
        covered: row.covered,
      })),
      totalCents: gold.totalCents,
    };
  }
  return {
    mode: "training",
    comparison,
    training,
    goldReward,
    amounts: [{
      kind: "full",
      due_on: input.registeredOn || null,
      amount_cents: training.rateCents,
      list_amount_cents: REGULAR_CENTS,
      covered: false,
    }],
    totalCents: training.rateCents,
  };
}

function memberForInput(db, input) {
  if (input.member?.id) return input.member;
  const email = String(input.email || "").trim().toLowerCase();
  if (email) {
    const byEmail = db.prepare("SELECT * FROM members WHERE email = ?").get(email);
    if (byEmail) return byEmail;
  }
  const key = phoneKey(input.mobile);
  if (!key) return null;
  const byPhone = db.prepare("SELECT * FROM members WHERE phone_key = ?").all(key);
  return byPhone.length === 1 ? byPhone[0] : null;
}

export function createRegistration(db, input) {
  const run = db.transaction(() => {
    if (input.productCode === "test" && !testTicketEnabled()) throw new Error("Unknown ticket");
    if (
      (input.productCode === "test_50" || input.productCode === "test_100" || input.productCode === "test_200")
      && !stagingTestRegistrationAllowed()
    ) {
      throw new Error("Unknown ticket");
    }
    const clash = registrationContactClash(db, { email: input.email, mobile: input.mobile });
    if (clash) {
      const error = new Error(clash);
      error.status = 400;
      throw error;
    }
    const product = db.prepare("SELECT * FROM ticket_products WHERE code = ? AND active = 1").get(input.productCode);
    if (!product) throw new Error("Unknown ticket");
    const januaryStart = input.installmentSchedule === "jan15";
    if (januaryStart && (input.productCode !== "first_mover" || input.paymentPlan !== "installment")) {
      throw januaryStartError();
    }
    if (input.paymentPlan === "installment" && !product.allows_installment) {
      throw new Error("This ticket is paid in full");
    }
    const plan = input.paymentPlan === "installment"
      ? db.prepare("SELECT * FROM installment_plan_items WHERE product_id = ? ORDER BY sequence").all(product.id)
      : [];
    if (input.paymentPlan === "installment" && plan.length === 0) {
      throw new Error("This ticket has no installment schedule");
    }
    const member = memberForInput(db, input);
    const decision = member ? trainingDecision(db, input, product, member) : null;
    if (decision?.error) throw new Error(decision.error);
    const replaced = decision && decision.mode !== "promo" ? decision : null;
    let paymentPlan = replaced ? "full" : input.paymentPlan;
    if (januaryStart && replaced) throw januaryStartError();
    const goldReward = replaced ? decision.goldReward : member ? resolveGoldReward(member) : "GOLD_NONE";
    const scheduleInput = januaryStart && paymentPlan === "installment" ? { installmentSchedule: "jan15" } : {};
    let priced = replaced?.mode === "coupon" ? null : replaced ? { code: "", amounts: decision.amounts } : null;
    if (replaced?.mode === "coupon") {
      priced = claimCoupon(db, {
        code: input.couponCode,
        productCode: input.productCode,
        paymentPlan: "full",
        email: input.email,
        today: input.registeredOn,
        registeredOn: input.registeredOn,
      });
      if (priced.error) throw new Error(priced.error);
    }
    if (!priced) {
      priced = goldReward !== "GOLD_NONE"
        ? priceCoupon(db, {
          productCode: input.productCode,
          paymentPlan,
          registeredOn: input.registeredOn,
          ...scheduleInput,
        })
        : input.couponCode
          ? claimCoupon(db, {
            code: input.couponCode,
            productCode: input.productCode,
            paymentPlan,
            email: input.email,
            today: input.registeredOn,
            registeredOn: input.registeredOn,
            ...scheduleInput,
          })
          : priceCoupon(db, {
            productCode: input.productCode,
            paymentPlan,
            registeredOn: input.registeredOn,
            ...scheduleInput,
          });
    }
    if (priced.error) throw new Error(priced.error);
    const regularGold = !replaced && usesRegularDiscount(product) ? goldOnRegular(product, goldReward) : null;
    const goldBeatsPlan = Boolean(regularGold && regularGold.totalCents <= priced.totalCents);
    if (goldBeatsPlan) paymentPlan = "full";
    if (januaryStart && paymentPlan !== "installment") throw januaryStartError();
    const gold = replaced
      ? (decision.mode === "gold" ? decision.gold : null)
      : goldBeatsPlan
        ? regularGold
        : goldReward === "GOLD_NONE" || usesRegularDiscount(product)
          ? null
          : pricePlan(priced.amounts, goldReward, product.currency);
    const amounts = replaced
      ? (decision.mode === "coupon"
        ? priced.amounts
        : decision.amounts)
      : gold && usesRegularDiscount(product)
        ? [{
          kind: "full",
          due_on: input.registeredOn || null,
          amount_cents: gold.totalCents,
          list_amount_cents: gold.listCents,
          covered: gold.totalCents === 0,
        }]
        : gold
          ? gold.rows.map((row, index) => ({
            ...priced.amounts[index],
            amount_cents: row.amountCents,
            list_amount_cents: row.listAmountCents,
            covered: row.covered,
          }))
          : priced.amounts;
    const totalCents = replaced
      ? (decision.mode === "coupon" ? priced.totalCents : decision.totalCents)
      : gold ? gold.totalCents : priced.totalCents;
    if (totalCents === 0 && goldReward !== "GOLD_FREE") {
      const error = new Error("That coupon can't cover the full ticket.");
      error.status = 400;
      throw error;
    }
    const result = db.prepare(`
      INSERT INTO registrations (
        reference, product_id, payment_plan, full_name, email, mobile, phone_key,
        amount_due_cents, currency, status, registered_on,
        attendee_type, business, industry, chapter, invited_by, plan_status, coupon_code, resume_token,
        gold_club, gold_reward_at, gold_reward_current, gold_reward_status, gold_list_cents, gold_discount_cents
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      reference(),
      product.id,
      paymentPlan,
      input.fullName.trim(),
      input.email.trim().toLowerCase(),
      input.mobile.trim(),
      phoneKey(input.mobile) || null,
      totalCents,
      product.currency,
      input.registeredOn,
      input.attendeeType || "guest",
      input.business?.trim() || null,
      input.industry?.trim() || null,
      input.chapter?.trim() || null,
      input.invitedBy?.trim() || null,
      gold ? null : priced.code || null,
      token(),
      member && Number(member.gold_club) ? 1 : 0,
      member ? goldReward : null,
      member ? goldReward : null,
      member && Number(member.gold_club) ? "provisional" : null,
      gold ? gold.listCents : null,
      gold ? gold.discountCents : null,
    );
    const insertItem = db.prepare(`
      INSERT INTO registration_installments (
        registration_id, sequence, kind, due_on, days_after, amount_cents, list_amount_cents, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    amounts.forEach((item, index) => {
      const covered = Boolean(item.covered);
      if (item.amount_cents <= 0 && index > 0 && !covered) return;
      insertItem.run(
        result.lastInsertRowid,
        index + 1,
        item.kind,
        dueOnFor(item, input.registeredOn),
        item.kind === "days_after" ? Number(item.days_after) || 0 : null,
        item.amount_cents,
        item.list_amount_cents ?? item.amount_cents,
        covered ? "waived" : "due",
      );
    });
    if (decision) {
      const appliedRate = replaced ? decision.mode : (priced.code ? "coupon" : "promo");
      stampTraining(db, result.lastInsertRowid, member, appliedRate);
    }
    if (goldReward === "GOLD_FREE" && (!replaced || decision.mode === "gold")) {
      db.prepare(`
        UPDATE registrations
        SET qr_token = ?, fully_paid_at = ?, plan_status = 'fully_paid'
        WHERE id = ?
      `).run(token(), new Date().toISOString(), result.lastInsertRowid);
    }
    return result.lastInsertRowid;
  });
  const registration = getRegistration(db, run());
  syncRosterTickets(db, { email: registration.email, mobile: registration.mobile });
  import("./messaging.js").then(({ syncRegistrationAudienceTags }) => {
    syncRegistrationAudienceTags(db, registration.id);
  }).catch((error) => {
    console.error("[messaging] audience tag sync failed", error);
  });
  if (
    input.notify !== false
    && registration.gold_reward_current === "GOLD_FREE"
    && registration.qr_token
    && registration.balance_cents === 0
  ) {
    import("./reminders.js").then(({ queueEntryPassAfterPayment }) => {
      queueEntryPassAfterPayment(db, registration.id);
    });
  }
  return registration;
}

export function registrationContactClash(db, { email, mobile, excludeId = 0 }) {
  const nextEmail = String(email || "").trim().toLowerCase();
  if (nextEmail) {
    const emailOwner = db.prepare(`
      SELECT id FROM registrations
      WHERE lower(email) = ? AND id != ? AND status != 'cancelled'
    `).get(nextEmail, excludeId);
    if (emailOwner) return "That email is already on a registration.";
  }
  const key = phoneKey(mobile);
  if (!key) return "";
  const owner = db.prepare(`
    SELECT id FROM registrations WHERE phone_key = ? AND id != ? AND status != 'cancelled'
  `).get(key, excludeId);
  if (owner) return "That mobile number is already on a registration.";
  return "";
}

function sameMobile(left, right) {
  const a = String(left || "").replace(/\D/g, "");
  const b = String(right || "").replace(/\D/g, "");
  if (!a || !b) return false;
  const aKey = phoneKey(a);
  const bKey = phoneKey(b);
  if (aKey && bKey) return aKey === bKey;
  return a === b;
}

export function updateBadge(db, id, input) {
  const fullName = String(input.fullName || "").trim();
  const business = String(input.business || "").trim();
  if (!fullName || !business) {
    const error = new Error("Add the name and company name for your badge.");
    error.status = 400;
    throw error;
  }
  db.prepare("UPDATE registrations SET full_name = ?, business = ? WHERE id = ?").run(fullName, business, id);
  return getRegistration(db, id);
}

export function updateRegistration(db, id, input) {
  const previous = db.prepare("SELECT email, mobile FROM registrations WHERE id = ?").get(id);
  const email = input.email.trim().toLowerCase();
  const mobile = input.mobile.trim();
  const clash = registrationContactClash(db, { email, mobile, excludeId: id });
  if (clash) throw new Error(clash);
  db.prepare(`
    UPDATE registrations
    SET full_name = ?, email = ?, mobile = ?, phone_key = ?, business = ?, industry = ?, chapter = ?
    WHERE id = ?
  `).run(
    input.fullName.trim(),
    email,
    mobile,
    phoneKey(mobile) || null,
    input.business?.trim() || null,
    input.industry?.trim() || null,
    input.chapter?.trim() || null,
    id,
  );
  if (previous) syncRosterTickets(db, previous, { clear: true });
  syncRosterTickets(db, { email, mobile }, { clear: true });
  return getRegistration(db, id);
}

export function cancelRegistration(db, id) {
  const current = db.prepare("SELECT email, mobile FROM registrations WHERE id = ?").get(id);
  db.prepare("UPDATE registrations SET status = 'cancelled' WHERE id = ? AND status != 'cancelled'").run(id);
  if (current) syncRosterTickets(db, current, { clear: true });
  import("./messaging.js").then(({ syncRegistrationAudienceTags }) => {
    syncRegistrationAudienceTags(db, id);
  }).catch((error) => {
    console.error("[messaging] audience tag sync failed", error);
  });
  return getRegistration(db, id);
}

export function discardUnopenedRegistration(db, id) {
  const row = db.prepare("SELECT id, coupon_code, email, mobile FROM registrations WHERE id = ?").get(id);
  if (!row) return false;
  const paid = db.prepare("SELECT COUNT(*) AS n FROM payments WHERE registration_id = ?").get(id).n;
  if (paid) return false;
  const remove = db.transaction(() => {
    if (row.coupon_code) {
      db.prepare("UPDATE coupons SET usage_count = MAX(usage_count - 1, 0) WHERE code = ?").run(row.coupon_code);
    }
    for (const table of ["upay_payments", "hitpay_payments", "paynamics_payments", "pass_scans", "reminder_dispatches", "schedule_sends", "payments", "registration_installments"]) {
      db.prepare(`DELETE FROM ${table} WHERE registration_id = ?`).run(id);
    }
    db.prepare("DELETE FROM registrations WHERE id = ?").run(id);
  });
  remove();
  syncRosterTickets(db, { email: row.email, mobile: row.mobile }, { clear: true });
  return true;
}

export function payInFullEligible(registration) {
  if (!registration || registration.payment_plan !== "installment") return false;
  if (registration.balance_cents <= 0) return false;
  if (registration.plan_status === "frozen") return true;
  const open = registration.installments.filter((item) => item.status !== "paid" && item.status !== "waived");
  return open.length > 1;
}

/** Apply one gateway payment across every open installment (idempotent on externalReference). */
export function recordPayInFullFromGateway(db, input) {
  const externalReference = String(input.externalReference || "").trim();
  if (!externalReference) throw new Error("Missing payment reference");
  const prefix = `${externalReference}:`;
  const existing = db.prepare("SELECT id FROM payments WHERE external_reference LIKE ? LIMIT 1").get(`${prefix}%`);
  if (existing) return getRegistration(db, input.registrationId);

  const registration = getRegistration(db, input.registrationId);
  if (!registration || registration.status !== "confirmed") throw new Error("Registration is not payable");
  if (input.amountCents !== registration.balance_cents) {
    throw new Error("Payment does not match the amount still due");
  }
  let current = registration;
  let guard = 0;
  while (current.balance_cents > 0 && guard < 24) {
    const due = current.installments.find((item) => item.status === "due");
    if (!due) break;
    const remaining = due.amount_cents - due.amount_paid_cents;
    if (remaining <= 0) break;
    current = recordPayment(db, {
      registrationId: current.id,
      installmentId: due.id,
      amountCents: remaining,
      method: input.method || null,
      externalReference: `${externalReference}:${due.id}`,
    });
    guard += 1;
  }
  if (current.balance_cents !== 0) throw new Error("Payment allocation failed");
  return current;
}

function paymentError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

/** Bank-transfer details shared by the opening payment and later manual payments. */
export function bankPaymentDetails(input, today = "") {
  const bankReference = String(input?.bankReference || "").trim();
  const paidOn = String(input?.paidOn || "").trim() || today;
  const rawNotes = String(input?.notes || "").trim();
  const amountReceivedRaw = input?.amountReceivedCents;
  const amountReceivedCents = amountReceivedRaw === "" || amountReceivedRaw == null
    ? null
    : Number(amountReceivedRaw);
  if (amountReceivedCents != null && (!Number.isFinite(amountReceivedCents) || amountReceivedCents < 0)) {
    return { error: "Amount received must be a valid number.", status: 400 };
  }
  const noteParts = [];
  if (paidOn) noteParts.push(`Paid on ${paidOn}`);
  if (amountReceivedCents != null) {
    noteParts.push(`Amount received: ${(amountReceivedCents / 100).toLocaleString("en-PH", { maximumFractionDigits: 2 })}`);
  }
  if (rawNotes) noteParts.push(rawNotes);
  const shareReference = input?.shareReference === true;
  if (shareReference) noteParts.push("Shared bank reference");
  return {
    bankReference,
    paidOn,
    amountReceivedCents,
    rawNotes,
    notes: noteParts.join(". "),
    sendEmail: input?.sendEmail !== false,
    shareReference,
  };
}

/** Record the next due installment from a bank deposit, the same way as the opening payment. */
export function recordManualBankPayment(db, registration, input, adminUserId) {
  if (!registration || registration.status !== "confirmed") {
    throw paymentError("Registration is not payable");
  }
  const details = bankPaymentDetails(input, manilaParts().date);
  if (details.error) throw paymentError(details.error, details.status || 400);
  if (!details.bankReference) throw paymentError("Bank reference is required.");
  if (!details.shareReference) {
    const taken = db.prepare("SELECT id FROM payments WHERE external_reference = ?").get(details.bankReference);
    if (taken) throw paymentError("That bank reference is already recorded.", 409);
  }
  const due = registration.installments.find((item) => item.status === "due");
  const payAmount = due ? due.amount_cents - due.amount_paid_cents : 0;
  if (!due || payAmount <= 0) throw paymentError("Nothing is due");
  return recordPayment(db, {
    registrationId: registration.id,
    installmentId: due.id,
    amountCents: payAmount,
    method: "bank",
    externalReference: details.bankReference,
    notes: details.notes || null,
    adminUserId,
    notify: details.sendEmail,
    shareReference: details.shareReference,
  });
}

export function recordPayment(db, input) {
  const run = db.transaction(() => {
    const registration = getRegistration(db, input.registrationId);
    if (!registration || registration.status !== "confirmed") throw new Error("Registration is not payable");
    const target = input.installmentId
      ? registration.installments.find((item) => item.id === input.installmentId)
      : registration.installments.find((item) => item.status === "due");
    if (!target || target.status !== "due") throw new Error("No installment is due");
    const remaining = target.amount_cents - target.amount_paid_cents;
    if (input.amountCents <= 0 || input.amountCents > remaining) {
      throw new Error("Payment does not match the amount still due");
    }
    if (registration.plan_status === "frozen" && input.amountCents !== remaining && !input.allowPartial) {
      throw new Error("This installment plan has ended. Pay the remaining Regular balance in full.");
    }
    const shareReference = input.method === "bank" && input.shareReference ? 1 : 0;
    const paymentInsert = db.prepare(`
      INSERT INTO payments (registration_id, installment_id, amount_cents, currency, method, external_reference, notes, admin_user_id, share_reference)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      registration.id,
      target.id,
      input.amountCents,
      registration.currency,
      input.method || null,
      input.externalReference || null,
      input.notes || null,
      input.adminUserId || null,
      shareReference,
    );
    const paymentId = paymentInsert.lastInsertRowid;
    if (input.adminUserId) {
      const action = input.method === "comp" ? "registration.comp" : "registration.payment";
      db.prepare(`
        INSERT INTO admin_audit (admin_id, action, target, amount_cents)
        VALUES (?, ?, ?, ?)
      `).run(input.adminUserId, action, registration.reference, input.amountCents);
    }
    const paid = target.amount_paid_cents + input.amountCents;
    const settled = paid >= target.amount_cents;
    db.prepare(`
      UPDATE registration_installments
      SET amount_paid_cents = ?, status = ?, paid_at = ?
      WHERE id = ?
    `).run(paid, settled ? "paid" : "due", settled ? new Date().toISOString() : null, target.id);
    if (settled && target.sequence === 1 && target.kind === "on_registration") {
      const paidOn = manilaParts().date;
      const later = db.prepare(`
        SELECT id, days_after FROM registration_installments
        WHERE registration_id = ? AND kind = 'days_after' AND days_after IS NOT NULL AND status != 'paid'
      `).all(registration.id);
      const updateDue = db.prepare("UPDATE registration_installments SET due_on = ? WHERE id = ?");
      for (const item of later) updateDue.run(addDays(paidOn, item.days_after), item.id);
    }
    const balance = registrationBalance(db, registration.id);
    if (balance === 0) {
      db.prepare(`
        UPDATE registrations
        SET qr_token = COALESCE(qr_token, ?), fully_paid_at = COALESCE(fully_paid_at, ?), plan_status = 'fully_paid'
        WHERE id = ?
      `).run(token(), new Date().toISOString(), registration.id);
    }
    return { registrationId: registration.id, paymentId };
  });
  const { registrationId, paymentId } = run();
  const updated = getRegistration(db, registrationId);
  import("./messaging.js").then(({ syncRegistrationAudienceTags }) => {
    syncRegistrationAudienceTags(db, registrationId);
  }).catch((error) => {
    console.error("[messaging] audience tag sync failed", error);
  });
  if (input.notify !== false) {
    import("./reminders.js").then(({ queuePaymentConfirmationAfterPayment, queueEntryPassAfterPayment }) => {
      queuePaymentConfirmationAfterPayment(db, registrationId, paymentId);
      if (updated.balance_cents === 0 && updated.fully_paid_at && updated.qr_token) {
        queueEntryPassAfterPayment(db, registrationId);
      }
    });
  }
  return updated;
}

export function compRegistration(db, registrationId, adminUserId) {
  let current = getRegistration(db, registrationId);
  if (!current || current.status !== "confirmed") {
    const error = new Error("Registration is not payable");
    error.status = 400;
    throw error;
  }
  let guard = 0;
  while (current.balance_cents > 0 && guard < 12) {
    const due = current.installments.find((item) => item.status === "due");
    if (!due) break;
    current = recordPayment(db, {
      registrationId: current.id,
      installmentId: due.id,
      amountCents: due.amount_cents - due.amount_paid_cents,
      method: "comp",
      adminUserId,
    });
    guard += 1;
  }
  return current;
}

export function admitPass(db, qrToken, adminId, override) {
  const value = String(qrToken || "").trim();
  const pass = getEntryPass(db, value);
  if (!pass) return { error: "This QR ticket isn't valid.", status: 404 };
  const registration = db.prepare("SELECT id, reference FROM registrations WHERE qr_token = ?").get(value);
  const existing = db.prepare(`
    SELECT created_at FROM pass_scans
    WHERE registration_id = ? AND result IN ('admitted', 'override')
    ORDER BY id DESC LIMIT 1
  `).get(registration.id);
  if (existing && !override) {
    return { error: "This ticket was already scanned.", status: 409, scannedAt: existing.created_at, pass };
  }
  const result = existing ? "override" : "admitted";
  db.prepare("INSERT INTO pass_scans (registration_id, result, admin_id) VALUES (?, ?, ?)").run(registration.id, result, adminId);
  return { pass, result, reference: registration.reference };
}
