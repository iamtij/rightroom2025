import "dotenv/config";
import express from "express";
import { randomBytes } from "crypto";
import { openDatabase, testTicketEnabled } from "./db.js";
import { assessStagingLiveDeploymentIdentity } from "./deployment-identity.js";
import {
  assessStagingEarlyPayments,
  stagingTestRegistrationAllowed,
} from "./staging-early-payments.js";
import { beginMfaSetup, clearSessionCookie, cookieValue, createAdmin, listAdmins, readMfaSetup, readSession, revokeSession, seedAdmin, sessionCookie, signSession, verifyPassword, verifyTotp } from "./auth.js";
import { admitPass, cancelRegistration, compRegistration, createRegistration, discardUnopenedRegistration, ensureResumeToken, entryPassEligible, findRegistrationByContact, getEntryPass, getRegistration, payInFullEligible, recordManualBankPayment, recordPayment, resumeTokenMatches, scheduleNoteFromInstallments, updateBadge, updateRegistration } from "./registrations.js";
import { buildRegistrationsCsv, registrationsCsvFilename } from "./registration-csv.js";
import { installmentCutoffOn } from "./installment-freeze.js";
import { assignFirstPaymentHold, expireRegistrationHold, firstPaymentHoldEnabled, HOLD_EXPIRED_MESSAGE } from "./payment-hold.js";
import { listFirstPaymentBackfillTargets } from "./backfill-payment-confirmations.js";
import { sendEntryPassForRegistration, sendPaymentConfirmation, syncBuiltinSchedule } from "./reminders.js";
import { dashboardStats } from "./dashboard.js";
import { createRemittance, deleteRemittance, financeReport } from "./finance.js";
import { buildRegistrationPoster, renderRegistrationPoster } from "./registration-poster.js";
import { importChapters, listChapterProgress, listChapters, parseChapterCsv, saveChapter } from "./chapters.js";
import { listMembers, lookupMember, memberContactClash, memberFromProof, memberOwnedRegistration, memberPreview, memberRegisterOptions, memberRequiresOtp, parseMemberCsv, registerMemberByAdmin, saveMember, toPublicMember, updateMemberProfile, updateMemberRecord } from "./members.js";
import { presentCoupon, priceCoupon } from "./coupons.js";
import { parseLookupContact } from "./contact.js";
import { maskEmail, memberEditToken, readMemberEditToken, sendMemberOtp, sendRegistrationOtp, verifyMemberOtp, verifyRegistrationOtp } from "./otp.js";
import { rateLimit } from "./limits.js";
import { formatLongDate, manilaParts } from "./time.js";
import { handleUpayCallback, refreshUpayPayment, startUpayPayment, upayPublicCheckoutInfo } from "./upay.js";
import { handleHitpayWebhook, hitpayBuyerChannel, refreshHitpayPayment, refreshHitpayQr, startHitpayPayment } from "./hitpay.js";
import { handlePaynamicsNotification, paynamicsCheckoutChannel, paynamicsPublicCheckoutInfo, refreshPaynamicsPayment, startPaynamicsPayment } from "./paynamics.js";
import { buyerPaymentChannels, buyerPaynamicsMethods, hitpayConfigured, listPaymentChannels, listPaynamicsMethods, paynamicsConfigured, paynamicsMethodByCode, savePaymentChannels, savePaynamicsMethods } from "./payment-channels.js";
import { entryQrPng } from "./templates.js";
import { recordSecurityEvent } from "./alerts.js";
import { railwaySignalsPresent } from "./deployment-identity.js";
import {
  createBlast,
  deleteMessageGroup,
  deleteMessageTag,
  getBlastReport,
  listBlasts,
  listMessageGroups,
  listMessageTags,
  memberTagMap,
  previewAudience,
  registrationTagMap,
  saveMessageGroup,
  setMemberTags,
  setRegistrationTags,
  installmentIsLate,
  syncAudienceTags,
  tagsForMember,
  tagsForRegistration,
  upsertMessageTag,
} from "./messaging.js";

// Cloudflare's published test widget. It loads on any hostname, including localhost.
// The configured sitekey is for the public site and shows "Invalid sitekey" on local dev.
const LOCAL_TURNSTILE_SITE_KEY = "1x00000000000000000000AA";
const LOCAL_TURNSTILE_SECRET_KEY = "1x0000000000000000000000000000000AA";

function turnstileCredentials(req) {
  const siteKey = String(process.env.TURNSTILE_SITE_KEY || "").trim();
  const secret = String(process.env.TURNSTILE_SECRET_KEY || "").trim();
  if (!siteKey || !secret) return { siteKey: "", secret: "" };
  const host = String(req.hostname || "").toLowerCase();
  const local = host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (local && !railwaySignalsPresent()) {
    return { siteKey: LOCAL_TURNSTILE_SITE_KEY, secret: LOCAL_TURNSTILE_SECRET_KEY };
  }
  return { siteKey, secret };
}

let database;

function db() {
  if (!database) {
    database = openDatabase();
    seedAdmin(database);
  }
  return database;
}

function channelLabel(value) {
  const method = paynamicsMethodByCode(value);
  if (method) return method.label;
  const labels = {
    qr: "QR Ph",
    qr_hosted: "QR Ph hosted",
    gcash: "GCash",
    online: "Online banking",
    instapay: "InstaPay",
    paygate: "Other banks",
    "UB Online": "UnionBank Online",
    bank: "Bank",
  };
  const key = String(value || "").trim();
  return labels[key] || key.replaceAll("_", " ");
}

function adminPaymentSettings(database) {
  return {
    channels: listPaymentChannels(database),
    paynamicsMethods: listPaynamicsMethods(database),
    hitpayConfigured: hitpayConfigured(),
    paynamicsConfigured: paynamicsConfigured(),
    paynamics: paynamicsPublicCheckoutInfo(),
  };
}

function registrationTransactions(database, registrationId) {
  const ledger = database.prepare(`
    SELECT amount_cents, method, external_reference, share_reference, recorded_at
    FROM payments WHERE registration_id = ? ORDER BY id
  `).all(registrationId);
  const recorded = new Set(ledger.map((item) => item.external_reference).filter(Boolean));
  const rows = [];
  for (const item of database.prepare(`
    SELECT request_id, amount_cents, status, gateway_response_code, gateway_message, payment_channel, created_at, updated_at
    FROM paynamics_payments WHERE registration_id = ? ORDER BY id
  `).all(registrationId)) {
    rows.push({
      at: item.updated_at || item.created_at,
      provider: "Paynamics",
      channel: channelLabel(item.payment_channel),
      status: item.status,
      amountCents: item.amount_cents,
      reference: item.request_id,
      gateway: [item.gateway_response_code, item.gateway_message].filter(Boolean).join(" · "),
      recorded: recorded.has(item.request_id),
    });
  }
  for (const item of database.prepare(`
    SELECT session_id, gateway_ref, amount_cents, channel, status, gateway_status, created_at, updated_at
    FROM hitpay_payments WHERE registration_id = ? ORDER BY id
  `).all(registrationId)) {
    rows.push({
      at: item.updated_at || item.created_at,
      provider: "HitPay",
      channel: channelLabel(item.channel),
      status: item.status,
      amountCents: item.amount_cents,
      reference: item.gateway_ref || item.session_id,
      gateway: item.gateway_status || "",
      recorded: recorded.has(item.session_id),
    });
  }
  for (const item of database.prepare(`
    SELECT sender_ref_id, amount_cents, payment_method, status, unionbank_code, unionbank_state, transaction_id, created_at, updated_at
    FROM upay_payments WHERE registration_id = ? ORDER BY id
  `).all(registrationId)) {
    rows.push({
      at: item.updated_at || item.created_at,
      provider: "U Pay",
      channel: channelLabel(item.payment_method),
      status: item.status,
      amountCents: item.amount_cents,
      reference: item.transaction_id || item.sender_ref_id,
      gateway: [item.unionbank_code, item.unionbank_state].filter(Boolean).join(" · "),
      recorded: recorded.has(item.sender_ref_id),
    });
  }
  const gatewayReferences = new Set(rows.map((row) => row.reference).filter(Boolean));
  for (const item of ledger) {
    if (item.external_reference && gatewayReferences.has(item.external_reference)) continue;
    rows.push({
      at: item.recorded_at,
      provider: "Recorded",
      channel: channelLabel(item.method),
      status: "paid",
      amountCents: item.amount_cents,
      reference: item.external_reference || "",
      gateway: item.share_reference ? "Shared reference" : "",
      recorded: true,
    });
  }
  return rows;
}

function present(registration, options = {}) {
  const contact = options.contact !== false;
  let opened = false;
  const payments = registration.installments.map((item) => {
    let status = "upcoming";
    if (item.status === "waived" || (item.amount_cents === 0 && (item.list_amount_cents || 0) > item.amount_cents)) {
      status = registration.plan_status === "frozen" ? "closed" : "covered";
    }
    else if (item.status === "paid") status = "paid";
    else if (!opened) {
      status = "due";
      opened = true;
    }
    const slot = item.kind === "on_registration" || item.kind === "full";
    const dayLabel = item.kind === "days_after" && item.days_after
      ? `${formatLongDate(item.due_on)} · day ${item.days_after}`
      : "";
    return {
      id: item.id,
      label: dayLabel || (slot ? "Today · secure your seat" : formatLongDate(item.due_on)),
      dueOn: item.due_on,
      amountCents: item.amount_cents,
      listAmountCents: item.list_amount_cents ?? item.amount_cents,
      amountPaidCents: item.amount_paid_cents,
      status,
    };
  });
  return {
    reference: registration.reference,
    attendee: {
      fullName: contact ? registration.full_name : "",
      email: contact ? registration.email : "",
      mobile: contact ? registration.mobile : "",
      business: contact ? registration.business || "" : "",
      industry: contact ? registration.industry || "" : "",
      chapter: contact ? registration.chapter || "" : "",
      type: registration.attendee_type,
    },
    tierName: registration.product_name,
    productCode: registration.product_code,
    feeBearer: registration.fee_bearer === "pass" ? "pass" : "shoulder",
    plan: registration.payment_plan,
    currency: registration.currency,
    totalCents: registration.amount_due_cents,
    balanceCents: registration.balance_cents,
    canPayInFull: payInFullEligible(registration),
    goldClub: Boolean(registration.gold_club),
    goldReward: registration.gold_reward_current || "",
    goldRewardAt: registration.gold_reward_at || "",
    goldRewardStatus: registration.gold_reward_status || "",
    goldListCents: registration.gold_list_cents || 0,
    goldDiscountCents: registration.gold_discount_cents || 0,
    refundDue: Boolean(registration.refund_due),
    refundAmountCents: registration.refund_amount_cents || 0,
    scheduleNote: registration.plan_status === "frozen" ? "" : scheduleNoteFromInstallments(registration.installments || []),
    status: registration.status,
    planStatus: registration.status === "cancelled" ? "cancelled" : registration.balance_cents === 0 ? "fully_paid" : registration.plan_status || "active",
    installmentFrozen: registration.plan_status === "frozen" && registration.balance_cents > 0,
    installmentCutoffOn: (() => {
      const due = registration.installments.find((item) => item.status === "due" && item.kind !== "on_registration");
      return due?.due_on ? installmentCutoffOn(due.due_on) : null;
    })(),
    late: installmentIsLate(registration),
    qrReady: entryPassEligible(registration),
    registeredOn: registration.registered_on,
    createdAt: registration.created_at || null,
    paidAt: registration.first_paid_at || null,
    paymentHoldUntil: registration.payment_hold_until || null,
    payments,
    ...(options.transactions ? { transactions: options.transactions } : {}),
    ...(options.resume && registration.resume_token ? { resumeToken: registration.resume_token } : {}),
    ...(options.resume && entryPassEligible(registration) ? { qrToken: registration.qr_token } : {}),
  };
}

function readCoupon(body) {
  const code = String(body.code || "").trim().toUpperCase();
  const discountType = body.discountType === "fixed" ? "fixed" : "percent";
  const discountValue = Number(body.discountValue);
  if (!code || !Number.isFinite(discountValue) || discountValue <= 0) return { error: "Add a code and a discount" };
  if (discountType === "percent" && discountValue > 100) return { error: "Percent discount cannot pass 100" };
  return {
    code,
    discountType,
    discountValue: Math.round(discountValue),
    currency: body.currency || null,
    ticketCode: body.ticketCode || null,
    email: body.email ? String(body.email).trim().toLowerCase() : null,
    usageLimit: body.usageLimit ? Number(body.usageLimit) : null,
    expiresOn: body.expiresOn || null,
  };
}

function readTemplate(body) {
  const channel = body.channel === "sms" ? "sms" : "email";
  const name = String(body.name || "").trim();
  const message = String(body.body || "").trim();
  const subject = String(body.subject || "").trim();
  if (!name || !message) return { error: "Add a name and a message" };
  if (channel === "email" && !subject) return { error: "Email templates need a subject" };
  return { name, channel, subject: channel === "email" ? subject : null, body: message };
}

function readSchedule(database, body) {
  const template = database.prepare("SELECT id FROM message_templates WHERE id = ?").get(Number(body.templateId));
  if (!template) return { error: "Choose a template" };
  const name = String(body.name || "").trim();
  if (!name) return { error: "Add a schedule name" };
  return {
    name,
    templateId: template.id,
    trigger: ["before_due", "on_date", "after_registration"].includes(body.trigger) ? body.trigger : "before_due",
    frequency: ["once", "daily", "weekly"].includes(body.frequency) ? body.frequency : "once",
    audience: ["unpaid", "all", "fully_paid"].includes(body.audience) ? body.audience : "unpaid",
    daysOffset: Number(body.daysOffset) || 0,
    startOn: body.startOn || null,
    sendTime: body.sendTime || "09:00",
    endsOn: body.endsOn || null,
    endsAfter: body.endsAfter ? Number(body.endsAfter) : null,
    enabled: body.enabled === false ? 0 : 1,
  };
}

const scheduleQuery = `
  SELECT s.*, t.name AS template_name, t.channel
  FROM message_schedules s
  JOIN message_templates t ON t.id = s.template_id
`;

function clientError(error, fallback) {
  const message = String(error?.message || "");
  console.error(message);
  if (message.includes("UNIQUE")) return "That already exists";
  const safe = [
    "Unknown ticket",
    "is not on sale",
    "is not open for payment",
    "This ticket is paid in full",
    "This ticket has no installment schedule",
    "Add a code",
    "Percent discount",
    "Add a name",
    "Email templates",
    "Choose a template",
    "Add a schedule",
    "Registration is not payable",
    "No installment is due",
    "Payment does not match",
    "Nothing is due",
    "Bank reference is required.",
    "Amount received must be a valid number.",
    "That bank reference is already recorded.",
    "That coupon",
    "That email is already",
    "That mobile number is already",
    "for your badge",
    "Add your name, business",
  ];
  return safe.find((item) => message.includes(item)) ? message : fallback;
}

function requireAdmin(req, res, next) {
  const token = cookieValue(req.headers.cookie, "ibmc_admin");
  const session = readSession(db(), token);
  const admin = session && db().prepare("SELECT id, email, role FROM admin_users WHERE id = ?").get(session.id);
  if (!admin) {
    res.status(401).json({ error: "Sign in required" });
    return;
  }
  req.admin = { id: admin.id, email: admin.email, role: admin.role === "super" ? "super" : "admin" };
  next();
}

function requireSuperAdminMessage(message) {
  return (req, res, next) => {
    requireAdmin(req, res, () => {
      if (req.admin.role !== "super") {
        res.status(403).json({ error: message });
        return;
      }
      next();
    });
  };
}

function requireSuperAdmin(req, res, next) {
  requireSuperAdminMessage("Only a super admin can manage admins.")(req, res, next);
}

const requirePaymentSettings = requireSuperAdminMessage("Only a super admin can change payment settings.");

function writeAudit(database, adminId, action, target, amountCents = null) {
  database.prepare(`
    INSERT INTO admin_audit (admin_id, action, target, amount_cents)
    VALUES (?, ?, ?, ?)
  `).run(adminId, action, target, amountCents);
}

function resumeCredential(req) {
  return req.get("x-resume-token") || cookieValue(req.headers.cookie, "ibmc_resume");
}

function resumeCookie(token) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `ibmc_resume=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure}`;
}

function attachResume(res, registration) {
  if (registration?.resume_token) res.append("Set-Cookie", resumeCookie(registration.resume_token));
}

const PUBLIC_TICKETS = ["first_mover", "early_bird", "regular", "intl_early_bird", "intl_regular"];

function publicTicketGates(database) {
  const rows = database.prepare(`
    SELECT code, name, currency, full_price_cents, sales_start, sales_end, payments_open, fee_bearer
    FROM ticket_products
    WHERE code IN (${PUBLIC_TICKETS.map(() => "?").join(", ")})
    ORDER BY sales_start, id
  `).all(...PUBLIC_TICKETS);
  return rows.map((row) => ({
    code: row.code,
    name: row.name,
    currency: row.currency,
    fullPriceCents: row.full_price_cents,
    salesStart: row.sales_start,
    salesEnd: row.sales_end,
    paymentsOpen: row.payments_open === 1,
    feeBearer: row.fee_bearer === "pass" ? "pass" : "shoulder",
  }));
}

function saveTicketPayment(database, body) {
  const code = String(body.code || "");
  if (!PUBLIC_TICKETS.includes(code)) {
    const error = new Error("Unknown ticket");
    error.status = 400;
    throw error;
  }
  const hasOpen = Object.prototype.hasOwnProperty.call(body, "paymentsOpen");
  const hasBearer = Object.prototype.hasOwnProperty.call(body, "feeBearer");
  if (!hasOpen && !hasBearer) {
    const error = new Error("Choose open or locked");
    error.status = 400;
    throw error;
  }
  if (hasOpen && typeof body.paymentsOpen !== "boolean") {
    const error = new Error("Choose open or locked");
    error.status = 400;
    throw error;
  }
  if (hasBearer && body.feeBearer !== "pass" && body.feeBearer !== "shoulder") {
    const error = new Error("Choose pass on or shouldered");
    error.status = 400;
    throw error;
  }
  const existing = database.prepare("SELECT code FROM ticket_products WHERE code = ?").get(code);
  if (!existing) {
    const error = new Error("Unknown ticket");
    error.status = 400;
    throw error;
  }
  if (hasOpen && hasBearer) {
    database.prepare("UPDATE ticket_products SET payments_open = ?, fee_bearer = ? WHERE code = ?").run(body.paymentsOpen ? 1 : 0, body.feeBearer, code);
  } else if (hasOpen) {
    database.prepare("UPDATE ticket_products SET payments_open = ? WHERE code = ?").run(body.paymentsOpen ? 1 : 0, code);
  } else {
    database.prepare("UPDATE ticket_products SET fee_bearer = ? WHERE code = ?").run(body.feeBearer, code);
  }
}

export function createApi() {
  const app = express();
  const router = express.Router();
  app.set("trust proxy", 1);
  app.use((_req, res, next) => {
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
    next();
  });
  app.use((req, res, next) => {
    const url = req.originalUrl || req.url || "";
    if (url.includes("/payments/upay/callback") || url.includes("/webhooks/hitpay") || url.includes("/webhooks/paynamics")) return next();
    express.json({ limit: "2mb" })(req, res, next);
  });
  const loginLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 8, bucket: "login", db });
  const registerLimit = rateLimit({ windowMs: 60 * 60 * 1000, max: 10, bucket: "register", db });
  const lookupLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, bucket: "lookup", db });
  const memberLookupLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, bucket: "member-lookup", db });
  const otpLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 8, bucket: "otp", db });
  const passLimit = rateLimit({ windowMs: 60 * 1000, max: 120, bucket: "pass", db });

  function stagingTurnstileBypassed() {
    return (
      process.env.IBMC_STAGING_SKIP_TURNSTILE_CHECKOUT === "true"
      && assessStagingLiveDeploymentIdentity().allowed
    );
  }

  router.get("/chapters", (_req, res) => {
    res.json(listChapters(db()));
  });

  router.get("/payment-channels", (_req, res) => {
    res.json({
      channels: buyerPaymentChannels(db()),
      upay: upayPublicCheckoutInfo(),
      paynamics: {
        ...paynamicsPublicCheckoutInfo(),
        methods: buyerPaynamicsMethods(db()),
      },
    });
  });

  router.get("/registration-options", (req, res) => {
    const { siteKey, secret } = turnstileCredentials(req);
    const stagingEarly = assessStagingEarlyPayments();
    const skipTurnstileCheckout = stagingTurnstileBypassed();
    res.json({
      tests: stagingTestRegistrationAllowed(),
      testTicket: testTicketEnabled(),
      stagingEarlyPayments: { enabled: stagingEarly.allowed, reason: stagingEarly.reason },
      turnstileConfigured: Boolean(siteKey && secret),
      turnstileSiteKey: siteKey && secret && !skipTurnstileCheckout ? siteKey : "",
      turnstileRequiredForCheckout: Boolean(siteKey && secret && !skipTurnstileCheckout),
      firstPaymentHold: firstPaymentHoldEnabled(),
      tickets: [
        ...publicTicketGates(db()).map((ticket) => ({ code: ticket.code, paymentsOpen: ticket.paymentsOpen, feeBearer: ticket.feeBearer })),
        ...db().prepare(`
          SELECT code, fee_bearer FROM ticket_products
          WHERE code NOT IN (${PUBLIC_TICKETS.map(() => "?").join(", ")})
        `).all(...PUBLIC_TICKETS).map((ticket) => ({
          code: ticket.code,
          paymentsOpen: false,
          feeBearer: ticket.fee_bearer === "pass" ? "pass" : "shoulder",
        })),
      ],
    });
  });

  router.get("/challenge", (_req, res) => {
    const token = randomBytes(24).toString("base64url");
    db().prepare("INSERT INTO form_challenges (token, expires_at) VALUES (?, ?)").run(token, Date.now() + 15 * 60 * 1000);
    res.json({ token });
  });

  async function rejectBot(req, res) {
    if (String(req.body?.companyWebsite || "").trim()) {
      res.status(400).json({ error: "Registration was not saved" });
      return true;
    }
    const token = String(req.body?.challenge || "");
    const row = token ? db().prepare("SELECT expires_at FROM form_challenges WHERE token = ?").get(token) : null;
    if (!row || row.expires_at < Date.now()) {
      res.status(400).json({ error: "Refresh the page and try again.", code: "form_challenge_invalid" });
      return true;
    }
    db().prepare("DELETE FROM form_challenges WHERE token = ?").run(token);
    const { secret } = turnstileCredentials(req);
    if (secret && !stagingTurnstileBypassed()) {
      const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret, response: String(req.body?.turnstileToken || ""), remoteip: req.ip }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!payload.success) {
        res.status(400).json({ error: "Confirm you are a person and try again.", code: "turnstile_rejected" });
        return true;
      }
    }
    return false;
  }

  router.get("/members/lookup", memberLookupLimit, (_req, res) => {
    res.json({ ok: true });
  });

  router.post("/members/preview", memberLookupLimit, (req, res) => {
    const contact = parseLookupContact(req.body?.query || req.body?.email);
    if (contact.error) {
      res.status(contact.status || 400).json({ error: contact.error });
      return;
    }
    const preview = memberPreview(db(), contact.value);
    if (!preview) {
      res.json({ ok: true, found: false });
      return;
    }
    const member = lookupMember(db(), contact.value);
    res.json({
      ok: true,
      found: true,
      firstName: preview.firstName,
      chapter: preview.chapter,
      maskedEmail: maskEmail(preview.email),
      requiresOtp: member ? memberRequiresOtp(db(), member) : false,
    });
  });

  function presentMemberAccess(res, member, owned) {
    const registered = Boolean(owned);
    const { id, ...visible } = member;
    const body = {
      ok: true,
      editToken: memberEditToken(String(member.email || "").trim().toLowerCase()),
      member: { ...visible, registered, memberToken: toPublicMember(member, registered).memberToken },
    };
    if (owned) {
      const registration = ensureResumeToken(db(), owned);
      attachResume(res, registration);
      body.registration = present(registration, { resume: true });
    }
    return body;
  }

  router.post("/members/claim", memberLookupLimit, (req, res) => {
    const contact = parseLookupContact(req.body?.query || req.body?.email);
    if (contact.error) {
      res.status(contact.status || 400).json({ error: contact.error });
      return;
    }
    const member = lookupMember(db(), contact.value);
    if (!member) {
      res.status(404).json({ error: "We couldn't find that membership" });
      return;
    }
    const owned = memberOwnedRegistration(db(), member);
    if (owned && memberRequiresOtp(db(), member)) {
      res.status(401).json({
        error: "Confirm the code we emailed you.",
        requiresOtp: true,
        maskedEmail: maskEmail(String(member.email || "").trim().toLowerCase()),
      });
      return;
    }
    res.json(presentMemberAccess(res, member, owned));
  });

  router.post("/members/otp", otpLimit, async (req, res) => {
    const result = await sendMemberOtp(db(), req.body?.query || req.body?.email);
    if (result.error) {
      if (result.status !== 404 && result.status !== 400) console.error("Member code was not sent");
      res.status(result.status || 400).json({ error: result.error });
      return;
    }
    if (result.waited) {
      res.json({ ok: true, maskedEmail: result.maskedEmail, waited: true });
      return;
    }
    res.json({ ok: true, maskedEmail: result.maskedEmail });
  });

  router.post("/members/otp/verify", otpLimit, (req, res) => {
    const result = verifyMemberOtp(db(), req.body?.query || req.body?.email, req.body?.code);
    if (result.error) {
      res.status(400).json({ error: "That code is wrong." });
      return;
    }
    const member = lookupMember(db(), result.email);
    if (!member) {
      res.status(400).json({ error: "That code is wrong." });
      return;
    }
    const owned = memberOwnedRegistration(db(), member);
    const body = presentMemberAccess(res, member, owned);
    body.editToken = result.editToken;
    res.json(body);
  });

  router.post("/members/details", otpLimit, (req, res) => {
    const email = readMemberEditToken(req.body?.editToken);
    if (!email) {
      res.status(401).json({ error: "Confirm your code again before saving." });
      return;
    }
    const result = updateMemberProfile(db(), email, req.body || {});
    if (result.error) {
      res.status(result.status || 400).json({ error: result.error });
      return;
    }
    res.json(result.member);
  });

  router.post("/coupons/quote", lookupLimit, (req, res) => {
    const body = req.body || {};
    const priced = priceCoupon(db(), {
      code: body.code,
      productCode: body.productCode,
      paymentPlan: body.paymentPlan,
      email: body.email,
      today: manilaParts().date,
    });
    if (priced.error) {
      res.status(priced.status || 400).json({ error: priced.error });
      return;
    }
    if (!priced.code) {
      res.status(400).json({ error: "That coupon code isn't valid." });
      return;
    }
    if (priced.totalCents === 0) {
      res.status(400).json({ error: "That coupon can't cover the full ticket." });
      return;
    }
    res.json(presentCoupon(priced));
  });

  function createPublicRegistration(body) {
    const today = manilaParts().date;
    const testProduct = body.productCode === "test" || body.productCode === "test_50" || body.productCode === "test_100" || body.productCode === "test_200";
    if (testProduct && !(body.productCode === "test" ? testTicketEnabled() : stagingTestRegistrationAllowed())) {
      const error = new Error("Unknown ticket");
      error.status = 400;
      throw error;
    }
    const product = db().prepare("SELECT * FROM ticket_products WHERE code = ? AND active = 1").get(body.productCode);
    if (!product) {
      const error = new Error("Unknown ticket");
      error.status = 400;
      throw error;
    }
    if (!testProduct && product.payments_open !== 1) {
      const error = new Error(`${product.name} is not open for payment`);
      error.status = 400;
      throw error;
    }
    if (testProduct && (today < product.sales_start || today > product.sales_end)) {
      const error = new Error(`${product.name} is not on sale today`);
      error.status = 400;
      throw error;
    }
    if (
      body.productCode !== "test"
      && body.productCode !== "test_50"
      && body.productCode !== "test_100"
      && body.productCode !== "test_200"
      && body.attendeeType === "guest"
      && today < "2027-02-01"
    ) {
      const error = new Error("Guest registration opens February 1, 2027");
      error.status = 400;
      throw error;
    }
    const proved = memberFromProof(db(), body.memberToken);
    if (proved) {
      const ready = lookupMember(db(), proved.email);
      if (!ready?.profileReady) {
        const error = new Error("Add your name, business, industry, chapter, email, and mobile number.");
        error.status = 400;
        throw error;
      }
    }
    return createRegistration(db(), {
      productCode: body.productCode,
      paymentPlan: body.paymentPlan,
      fullName: body.fullName || proved?.full_name || "",
      email: proved?.email || body.email || "",
      mobile: proved?.mobile || body.mobile || "",
      registeredOn: today,
      attendeeType: body.attendeeType,
      business: body.business || proved?.business_name,
      industry: body.industry || proved?.category,
      chapter: body.chapter || proved?.chapter,
      invitedBy: body.invitedBy,
      couponCode: body.couponCode,
    });
  }

  function sendHitpay(res, result, created) {
    if (result.resume) attachResume(res, result.registration);
    const body = {
      error: result.error,
      registration: result.registration ? present(result.registration, { contact: result.contact !== false, resume: result.resume === true }) : undefined,
      hitpay: result.hitpay || undefined,
    };
    if (result.error) {
      res.status(result.status || 502).json(body);
      return;
    }
    res.status(created ? 201 : 200).json(body);
  }

  function sendPaynamics(res, result, created) {
    if (result.resume) attachResume(res, result.registration);
    const body = {
      error: result.error,
      registration: result.registration ? present(result.registration, { contact: result.contact !== false, resume: result.resume === true }) : undefined,
      paynamics: result.paynamics || undefined,
    };
    if (result.error) {
      res.status(result.status || 502).json(body);
      return;
    }
    res.status(created ? 201 : 200).json(body);
  }

  function sendUpay(res, result, created) {
    if (result.error) {
      res.status(result.status || 502).json({
        error: result.error,
        registration: result.registration ? present(result.registration, { contact: result.contact !== false, resume: result.resume === true }) : undefined,
        upay: result.upay || undefined,
      });
      return;
    }
    if (result.resume) attachResume(res, result.registration);
    res.status(created ? 201 : 200).json({
      registration: present(result.registration, { contact: result.contact !== false, resume: result.resume === true }),
      upay: result.upay,
    });
  }

  function hostedCheckoutStarted(result) {
    if (!result || result.error) return false;
    if (result.paynamics) return Boolean(result.paynamics.paymentUrl);
    if (result.hitpay) return Boolean(result.hitpay.sessionId);
    if (result.upay) return Boolean(result.upay.senderRefId);
    return false;
  }

  function finishNewCheckout(res, send, registration, result) {
    if (hostedCheckoutStarted(result)) {
      assignFirstPaymentHold(db(), registration.id);
      const held = getRegistration(db(), registration.id) || registration;
      send(res, { ...result, registration: held, resume: true }, true);
      return;
    }
    discardUnopenedRegistration(db(), registration.id);
    send(res, { ...result, registration: undefined, resume: false, error: result.error || "Payment did not start. Nothing was saved." }, true);
  }

  function ownerAccess(registration, token) {
    const allowed = resumeTokenMatches(registration, token);
    return { contact: allowed, resume: allowed };
  }

  router.post("/registrations", registerLimit, async (req, res) => {
    if (await rejectBot(req, res)) return;
    try {
      const registration = createPublicRegistration(req.body || {});
      attachResume(res, registration);
      res.status(201).json(present(registration, { resume: true }));
    } catch (error) {
      res.status(error.status || 400).json({ error: clientError(error, "Registration was not saved") });
    }
  });

  router.post("/registrations/upay", registerLimit, async (req, res) => {
    if (await rejectBot(req, res)) return;
    let registration;
    try {
      registration = createPublicRegistration(req.body || {});
      const result = await startUpayPayment(db(), registration, req.body?.paymentMethod);
      finishNewCheckout(res, sendUpay, registration, result);
    } catch (error) {
      if (registration) discardUnopenedRegistration(db(), registration.id);
      res.status(error.status || 400).json({ error: clientError(error, "Registration was not saved") });
    }
  });

  router.post("/registrations/hitpay", registerLimit, async (req, res) => {
    if (await rejectBot(req, res)) return;
    const channel = hitpayBuyerChannel(req.body?.channel);
    if (!channel) {
      res.status(400).json({ error: "Choose a payment option." });
      return;
    }
    let registration;
    try {
      registration = createPublicRegistration(req.body || {});
      const result = await startHitpayPayment(db(), registration, channel, { payInFull: Boolean(req.body?.payInFull) });
      finishNewCheckout(res, sendHitpay, registration, result);
    } catch (error) {
      if (registration) discardUnopenedRegistration(db(), registration.id);
      res.status(error.status || 400).json({ error: clientError(error, "Registration was not saved") });
    }
  });

  router.post("/registrations/:reference/hitpay", registerLimit, async (req, res) => {
    const channel = hitpayBuyerChannel(req.body?.channel);
    if (!channel) {
      res.status(400).json({ error: "Choose a payment option." });
      return;
    }
    const row = db().prepare("SELECT id FROM registrations WHERE reference = ?").get(req.params.reference);
    if (!row) {
      res.status(404).json({ error: "Registration not found" });
      return;
    }
    expireRegistrationHold(db(), row.id);
    const registration = getRegistration(db(), row.id);
    if (!registration || registration.status !== "confirmed") {
      res.status(400).json({ error: registration?.payment_hold_cancelled_at ? HOLD_EXPIRED_MESSAGE : "Registration is not payable" });
      return;
    }
    const result = await startHitpayPayment(db(), registration, channel, { payInFull: Boolean(req.body?.payInFull) });
    sendHitpay(res, { ...result, ...ownerAccess(registration, resumeCredential(req)) }, false);
  });

  router.post("/registrations/:reference/upay", registerLimit, async (req, res) => {
    const row = db().prepare("SELECT id FROM registrations WHERE reference = ?").get(req.params.reference);
    if (!row) {
      res.status(404).json({ error: "Registration not found" });
      return;
    }
    expireRegistrationHold(db(), row.id);
    const registration = getRegistration(db(), row.id);
    if (!registration || registration.status !== "confirmed") {
      res.status(400).json({ error: registration?.payment_hold_cancelled_at ? HOLD_EXPIRED_MESSAGE : "Registration is not payable" });
      return;
    }
    const result = await startUpayPayment(db(), registration, req.body?.paymentMethod, { payInFull: Boolean(req.body?.payInFull) });
    sendUpay(res, { ...result, ...ownerAccess(registration, resumeCredential(req)) }, false);
  });

  router.post("/registrations/paynamics", registerLimit, async (req, res) => {
    if (await rejectBot(req, res)) return;
    const selection = paynamicsCheckoutChannel(req.body?.pchannel);
    if (!selection) {
      res.status(400).json({ error: "Choose a Paynamics option." });
      return;
    }
    let registration;
    try {
      registration = createPublicRegistration(req.body || {});
      const result = await startPaynamicsPayment(db(), registration, selection.code, { payInFull: Boolean(req.body?.payInFull) });
      finishNewCheckout(res, sendPaynamics, registration, result);
    } catch (error) {
      if (registration) discardUnopenedRegistration(db(), registration.id);
      res.status(error.status || 400).json({ error: clientError(error, "Registration was not saved") });
    }
  });

  router.post("/registrations/:reference/paynamics", registerLimit, async (req, res) => {
    const selection = paynamicsCheckoutChannel(req.body?.pchannel);
    if (!selection) {
      res.status(400).json({ error: "Choose a Paynamics option." });
      return;
    }
    const row = db().prepare("SELECT id FROM registrations WHERE reference = ?").get(req.params.reference);
    if (!row) {
      res.status(404).json({ error: "Registration not found" });
      return;
    }
    expireRegistrationHold(db(), row.id);
    const registration = getRegistration(db(), row.id);
    if (!registration || registration.status !== "confirmed") {
      res.status(400).json({ error: registration?.payment_hold_cancelled_at ? HOLD_EXPIRED_MESSAGE : "Registration is not payable" });
      return;
    }
    const result = await startPaynamicsPayment(db(), registration, selection.code, { payInFull: Boolean(req.body?.payInFull) });
    sendPaynamics(res, { ...result, ...ownerAccess(registration, resumeCredential(req)) }, false);
  });

  const upayPollLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 240, bucket: "upay-poll", db });

  router.get("/payments/upay/:senderRefId", upayPollLimit, async (req, res) => {
    const result = await refreshUpayPayment(db(), req.params.senderRefId);
    if (!result.registration) {
      res.status(result.status || 404).json({ error: result.error || "Payment not found" });
      return;
    }
    res.status(result.status && result.status !== 200 ? result.status : 200).json({
      registration: present(result.registration, ownerAccess(result.registration, resumeCredential(req))),
      upay: result.upay,
      error: result.error,
    });
  });

  const hitpayPollLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 240, bucket: "hitpay-poll", db });
  const hitpayRefreshLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 12, bucket: "hitpay-refresh", db });

  router.get("/payments/hitpay/:sessionId", hitpayPollLimit, async (req, res) => {
    const result = await refreshHitpayPayment(db(), req.params.sessionId);
    if (!result.registration) {
      res.status(result.status || 404).json({ error: result.error || "Payment not found" });
      return;
    }
    res.status(result.status && result.status !== 200 ? result.status : 200).json({
      registration: present(result.registration, ownerAccess(result.registration, resumeCredential(req))),
      hitpay: result.hitpay,
      error: result.error,
    });
  });

  router.post("/payments/hitpay/:sessionId/refresh-qr", hitpayRefreshLimit, async (req, res) => {
    const result = await refreshHitpayQr(db(), req.params.sessionId);
    if (!result.registration) {
      res.status(result.status || 404).json({ error: result.error || "Payment not found" });
      return;
    }
    sendHitpay(res, { ...result, ...ownerAccess(result.registration, resumeCredential(req)) }, false);
  });

  const paynamicsPollLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 240, bucket: "paynamics-poll", db });

  router.get("/payments/paynamics/:requestId", paynamicsPollLimit, async (req, res) => {
    const result = await refreshPaynamicsPayment(db(), req.params.requestId);
    if (!result.registration) {
      res.status(result.status || 404).json({ error: result.error || "Payment not found" });
      return;
    }
    res.status(result.status && result.status !== 200 ? result.status : 200).json({
      registration: present(result.registration, ownerAccess(result.registration, resumeCredential(req))),
      paynamics: result.paynamics,
      error: result.error,
    });
  });

  router.post("/webhooks/hitpay", express.text({ type: "*/*", limit: "1mb" }), async (req, res) => {
    const result = await handleHitpayWebhook(db(), String(req.body || ""), req.get("hitpay-signature"), {
      eventType: req.get("hitpay-event-type"),
      eventObject: req.get("hitpay-event-object"),
    });
    res.status(result.status).json(result.body);
  });

  const paynamicsNotifyLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 120, bucket: "paynamics-notify", db });

  router.post(
    "/webhooks/paynamics",
    paynamicsNotifyLimit,
    express.json({ limit: "1mb" }),
    express.urlencoded({ extended: false, limit: "1mb" }),
    express.text({ type: "*/*", limit: "1mb" }),
    async (req, res) => {
      const payload = req.body && typeof req.body === "object" ? req.body : String(req.body || "");
      const result = await handlePaynamicsNotification(db(), payload);
      recordSecurityEvent(db(), "paynamics.notify", result.status === 200 ? "accepted" : "rejected");
      res.status(result.status).type("text/plain").send(result.body);
    },
  );

  const upayCallbackLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 60, bucket: "upay-callback", db });

  router.post("/payments/upay/callback", upayCallbackLimit, express.text({ type: "*/*", limit: "2mb" }), async (req, res) => {
    let body = req.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        body = { payload: body };
      }
    }
    const result = await handleUpayCallback(db(), body);
    recordSecurityEvent(db(), "upay.callback", result.ok ? "accepted" : "rejected");
    res.status(result.status || 200).json({ ok: result.ok });
  });

  router.get("/registrations/lookup", lookupLimit, (_req, res) => {
    res.json({ ok: true });
  });

  router.post("/registrations/otp", otpLimit, async (req, res) => {
    const query = String(req.body?.query || "").trim();
    if (!query) {
      res.status(400).json({ error: "Add your email or mobile number." });
      return;
    }
    const result = await sendRegistrationOtp(db(), query);
    if (result.error) {
      if (result.status !== 404 && result.status !== 400) console.error("Registration code was not sent");
      res.status(result.status || 400).json({ error: result.error });
      return;
    }
    if (result.waited) {
      res.json({ ok: true, maskedEmail: result.maskedEmail, waited: true });
      return;
    }
    res.json({ ok: true, maskedEmail: result.maskedEmail });
  });

  router.post("/registrations/otp/verify", otpLimit, (req, res) => {
    const query = String(req.body?.query || "").trim();
    const result = verifyRegistrationOtp(db(), query, req.body?.code);
    if (result.error) {
      const status = result.status || 400;
      const message = status === 400 ? "That code is wrong." : result.error;
      res.status(status).json({ error: message });
      return;
    }
    expireRegistrationHold(db(), result.registration.id);
    const registration = ensureResumeToken(db(), getRegistration(db(), result.registration.id));
    attachResume(res, registration);
    res.json(present(registration, { resume: true }));
  });

  router.get("/passes/:token/qr", passLimit, async (req, res) => {
    const token = String(req.params.token || "").trim();
    const pass = getEntryPass(db(), token);
    if (!pass) {
      res.status(404).json({ error: "This QR ticket isn't valid." });
      return;
    }
    const site = (process.env.SITE_URL || "https://ibmcph.com").replace(/\/$/, "");
    const png = await entryQrPng(`${site}/pass/${encodeURIComponent(token)}`);
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "private, no-store");
    res.send(png);
  });

  router.get("/passes/:token", passLimit, (req, res) => {
    const pass = getEntryPass(db(), req.params.token);
    if (!pass) {
      res.status(404).json({ error: "This QR ticket isn't valid." });
      return;
    }
    res.json(pass);
  });

  router.patch("/registrations/:reference/badge", lookupLimit, (req, res) => {
    const row = db().prepare("SELECT id FROM registrations WHERE reference = ?").get(req.params.reference);
    if (!row) {
      res.status(404).json({ error: "Registration not found" });
      return;
    }
    const registration = getRegistration(db(), row.id);
    if (!resumeTokenMatches(registration, resumeCredential(req))) {
      res.status(401).json({ error: "Sign in again to edit your badge." });
      return;
    }
    if (registration.status !== "confirmed") {
      res.status(400).json({ error: "This registration can't be edited." });
      return;
    }
    try {
      const updated = updateBadge(db(), registration.id, req.body || {});
      attachResume(res, updated);
      res.json(present(updated, { resume: true }));
    } catch (error) {
      res.status(error.status || 400).json({ error: clientError(error, "Badge was not saved") });
    }
  });

  router.get("/registrations/:reference", lookupLimit, (req, res) => {
    const row = db().prepare("SELECT id FROM registrations WHERE reference = ?").get(req.params.reference);
    if (!row) {
      res.status(404).json({ error: "Registration not found" });
      return;
    }
    expireRegistrationHold(db(), row.id);
    const registration = getRegistration(db(), row.id);
    const access = ownerAccess(registration, resumeCredential(req));
    if (access.resume) attachResume(res, registration);
    res.json(present(registration, access));
  });

  router.post("/admin/login", loginLimit, (req, res) => {
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    const admin = db().prepare("SELECT * FROM admin_users WHERE email = ?").get(email);
    if (!admin || !verifyPassword(password, admin.password_hash)) {
      recordSecurityEvent(db(), "admin.login.fail", "admin login failed");
      res.status(401).json({ error: "Email or password is wrong" });
      return;
    }
    if (!admin.totp_enabled) {
      res.json(beginMfaSetup(db(), admin));
      return;
    }
    if (!verifyTotp(admin.totp_secret, req.body?.code)) {
      res.status(401).json({ mfaRequired: true, error: req.body?.code ? "That code is wrong." : "Enter the code from your authenticator." });
      return;
    }
    res.setHeader("Set-Cookie", sessionCookie(signSession(db(), admin.id)));
    res.json({ email: admin.email });
  });

  router.post("/admin/mfa/confirm", loginLimit, (req, res) => {
    const setup = readMfaSetup(req.body?.setupToken);
    const admin = setup && db().prepare("SELECT * FROM admin_users WHERE id = ?").get(setup.id);
    if (!admin?.totp_secret || !verifyTotp(admin.totp_secret, req.body?.code)) {
      res.status(401).json({ error: "That code is wrong." });
      return;
    }
    db().prepare("UPDATE admin_users SET totp_enabled = 1 WHERE id = ?").run(admin.id);
    res.setHeader("Set-Cookie", sessionCookie(signSession(db(), admin.id)));
    res.json({ email: admin.email });
  });

  router.post("/admin/logout", (req, res) => {
    revokeSession(db(), cookieValue(req.headers.cookie, "ibmc_admin"));
    res.setHeader("Set-Cookie", clearSessionCookie());
    res.json({ ok: true });
  });

  router.get("/admin/me", requireAdmin, (req, res) => {
    res.json({ email: req.admin.email, role: req.admin.role });
  });

  router.get("/admin/admins", requireSuperAdmin, (_req, res) => {
    res.json(listAdmins(db()));
  });

  router.post("/admin/admins", requireSuperAdmin, (req, res) => {
    const result = createAdmin(db(), req.body || {});
    if (result.error) {
      res.status(result.status || 400).json({ error: result.error });
      return;
    }
    writeAudit(db(), req.admin.id, "admin.create", result.admin.email);
    recordSecurityEvent(db(), "admin.create", result.admin.email);
    res.status(201).json(result.admin);
  });

  router.get("/admin/payment-channels", requireAdmin, (_req, res) => {
    res.json(adminPaymentSettings(db()));
  });

  router.patch("/admin/payment-channels", requirePaymentSettings, (req, res) => {
    const body = req.body || {};
    try {
      savePaymentChannels(db(), body);
      if (Object.prototype.hasOwnProperty.call(body, "paynamicsMethods")) savePaynamicsMethods(db(), body.paynamicsMethods);
    } catch (error) {
      const status = error.status === 400 ? 400 : 500;
      res.status(status).json({ error: status === 400 ? error.message : "Payment channels were not saved." });
      return;
    }
    writeAudit(db(), req.admin.id, "payment_channel.update", "payment_channels");
    res.json(adminPaymentSettings(db()));
  });

  router.get("/admin/dashboard", requireAdmin, (_req, res) => {
    res.json(dashboardStats(db()));
  });

  router.get("/admin/finance", requireAdmin, (req, res) => {
    try {
      res.json(financeReport(db(), {
        from: req.query.from,
        to: req.query.to,
        types: req.query.types,
      }));
    } catch (error) {
      const status = error.status === 400 ? 400 : 500;
      res.status(status).json({ error: status === 400 ? error.message : "Finance report failed." });
    }
  });

  router.post("/admin/finance/remittances", requireAdmin, (req, res) => {
    const result = createRemittance(db(), req.body || {}, req.admin.id);
    if (result.error) {
      res.status(result.status || 400).json({ error: result.error });
      return;
    }
    writeAudit(db(), req.admin.id, "finance.remittance", result.remittance.bankName, result.remittance.amountCents);
    res.status(201).json(result.remittance);
  });

  router.delete("/admin/finance/remittances/:id", requireAdmin, (req, res) => {
    const result = deleteRemittance(db(), req.params.id);
    if (result.error) {
      res.status(result.status || 400).json({ error: result.error });
      return;
    }
    writeAudit(db(), req.admin.id, "finance.remittance.delete", result.remittance.bankName, result.remittance.amountCents);
    res.json({ ok: true });
  });

  router.get("/admin/registration-poster.jpg", requireAdmin, async (req, res) => {
    try {
      const rendered = await renderRegistrationPoster(buildRegistrationPoster(db()));
      writeAudit(db(), req.admin.id, "registration_poster.download", "registration_poster");
      res.setHeader("Content-Type", "image/jpeg");
      res.setHeader("Content-Disposition", `inline; filename="${rendered.filename}"`);
      res.setHeader("Cache-Control", "private, no-store");
      res.send(rendered.jpeg);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Could not render the poster." });
    }
  });

  router.get("/admin/registrations", requireAdmin, (req, res) => {
    const rows = db().prepare(`
      SELECT r.id
      FROM registrations r
      ORDER BY r.created_at DESC, r.id DESC
    `).all();
    writeAudit(db(), req.admin.id, "registration.list", "registrations");
    recordSecurityEvent(db(), "registration.list", "registration list");
    res.json(rows.map((row) => {
      const registration = getRegistration(db(), row.id);
      return present(registration, { transactions: registrationTransactions(db(), registration.id) });
    }));
  });

  router.get("/admin/registrations/export.csv", requireAdmin, (req, res) => {
    const csv = buildRegistrationsCsv(db());
    const filename = registrationsCsvFilename();
    writeAudit(db(), req.admin.id, "registration.export", "registrations");
    recordSecurityEvent(db(), "registration.export", "registration csv export");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(csv);
  });

  router.post("/admin/registrations/:reference/payments", requireAdmin, (req, res) => {
    const row = db().prepare("SELECT id FROM registrations WHERE reference = ?").get(req.params.reference);
    if (!row) {
      res.status(404).json({ error: "Registration not found" });
      return;
    }
    const registration = getRegistration(db(), row.id);
    const body = req.body || {};
    const manualBank = ["bankReference", "paidOn", "notes", "amountReceivedCents", "sendEmail", "shareReference"].some((key) => Object.prototype.hasOwnProperty.call(body, key));
    try {
      if (manualBank) {
        const updated = recordManualBankPayment(db(), registration, body, req.admin.id);
        res.json(present(updated, { transactions: registrationTransactions(db(), updated.id) }));
        return;
      }
      const due = registration.installments.find((item) => item.status === "due");
      if (!due) {
        res.status(400).json({ error: "Nothing is due" });
        return;
      }
      const updated = recordPayment(db(), {
        registrationId: registration.id,
        installmentId: due.id,
        amountCents: due.amount_cents - due.amount_paid_cents,
        method: "admin",
        adminUserId: req.admin.id,
      });
      res.json(present(updated));
    } catch (error) {
      res.status(error.status || 400).json({ error: clientError(error, "Payment was not recorded") });
    }
  });

  router.post("/admin/registrations/:reference/comp", requireAdmin, (req, res) => {
    const row = db().prepare("SELECT id FROM registrations WHERE reference = ?").get(req.params.reference);
    if (!row) {
      res.status(404).json({ error: "Registration not found" });
      return;
    }
    const admins = db().prepare("SELECT COUNT(*) AS n FROM admin_users").get().n;
    if (admins >= 2) {
      const pending = db().prepare("SELECT id, requested_by FROM comp_requests WHERE reference = ? AND status = 'pending'").get(req.params.reference);
      if (!pending) {
        db().prepare("INSERT INTO comp_requests (reference, requested_by) VALUES (?, ?)").run(req.params.reference, req.admin.id);
        recordSecurityEvent(db(), "registration.comp", `${req.params.reference} requested`);
        res.json({ pending: true, reference: req.params.reference });
        return;
      }
      if (pending.requested_by === req.admin.id) {
        res.status(409).json({ error: "Another admin has to approve this complimentary ticket.", pending: true });
        return;
      }
      db().prepare("UPDATE comp_requests SET status = 'approved' WHERE id = ?").run(pending.id);
    }
    try {
      const updated = compRegistration(db(), row.id, req.admin.id);
      recordSecurityEvent(db(), "registration.comp", req.params.reference);
      res.json(present(updated));
    } catch (error) {
      res.status(error.status || 400).json({ error: clientError(error, "The complimentary ticket was not saved") });
    }
  });

  router.get("/admin/backfill/payment-confirmations", requireAdmin, (_req, res) => {
    const targets = listFirstPaymentBackfillTargets(db());
    res.json({
      count: targets.length,
      targets: targets.map((row) => ({
        reference: row.reference,
        email: row.email,
        fullName: row.fullName,
        paymentId: row.paymentId,
      })),
    });
  });

  router.post("/admin/backfill/payment-confirmations", requireAdmin, async (req, res) => {
    const limit = Number(req.body?.limit);
    const sendAll = req.body?.confirm === true;
    if (!sendAll) {
      res.status(400).json({ error: "Set confirm: true to send backfill emails." });
      return;
    }
    let targets = listFirstPaymentBackfillTargets(db());
    const total = targets.length;
    if (Number.isFinite(limit) && limit > 0) targets = targets.slice(0, limit);
    const results = { sent: 0, failed: 0, skipped: 0, errors: [] };
    for (const target of targets) {
      const outcome = await sendPaymentConfirmation(db(), target.registrationId, target.paymentId);
      if (outcome.ok && outcome.skipped) results.skipped += 1;
      else if (outcome.ok) results.sent += 1;
      else {
        results.failed += 1;
        results.errors.push({ reference: target.reference, error: outcome.error || outcome.status });
      }
    }
    writeAudit(db(), req.admin.id, "backfill.payment_confirmation", `count:${total}`);
    res.json({ eligible: total, attempted: targets.length, results });
  });

  router.post("/admin/registrations/:reference/resend-entry-pass", requireAdmin, async (req, res) => {
    const row = db().prepare("SELECT id FROM registrations WHERE reference = ?").get(req.params.reference);
    if (!row) {
      res.status(404).json({ error: "Registration not found" });
      return;
    }
    const result = await sendEntryPassForRegistration(db(), row.id, { force: true });
    if (!result.ok) {
      res.status(result.error === "not_fully_paid" ? 400 : 502).json({ error: result.error || "QR ticket email was not sent", ...result });
      return;
    }
    writeAudit(db(), req.admin.id, "registration.entry_pass_resend", req.params.reference);
    res.json({ sent: true, reference: req.params.reference });
  });

  router.post("/admin/passes/check-in", requireAdmin, (req, res) => {
    const raw = String(req.body?.token || "").trim();
    const token = raw.includes("/pass/") ? decodeURIComponent(raw.split("/pass/").pop().split(/[?#]/)[0]) : raw;
    const result = admitPass(db(), token, req.admin.id, req.body?.override === true);
    if (result.error) {
      if (result.status === 409) recordSecurityEvent(db(), "pass.duplicate", result.pass?.reference || "");
      res.status(result.status || 400).json(result);
      return;
    }
    writeAudit(db(), req.admin.id, result.result === "override" ? "pass.override" : "pass.admit", result.reference);
    if (result.result === "override") recordSecurityEvent(db(), "pass.override", result.reference);
    res.json(result);
  });

  router.post("/admin/registrations", requireAdmin, (req, res) => {
    try {
      const body = req.body || {};
      const registration = createRegistration(db(), {
        productCode: body.productCode,
        paymentPlan: body.paymentPlan === "installment" ? "installment" : "full",
        fullName: body.fullName || "",
        email: body.email || "",
        mobile: body.mobile || "",
        registeredOn: manilaParts().date,
        attendeeType: body.attendeeType || "guest",
        business: body.business,
        industry: body.industry,
        chapter: body.chapter,
      });
      res.status(201).json(present(registration));
    } catch (error) {
      res.status(400).json({ error: clientError(error, "Registration was not saved") });
    }
  });

  router.patch("/admin/registrations/:reference", requireAdmin, (req, res) => {
    const row = db().prepare("SELECT id FROM registrations WHERE reference = ?").get(req.params.reference);
    if (!row) {
      res.status(404).json({ error: "Registration not found" });
      return;
    }
    try {
      const updated = updateRegistration(db(), row.id, req.body || {});
      writeAudit(db(), req.admin.id, "registration.update", req.params.reference);
      res.json(present(updated));
    } catch (error) {
      res.status(400).json({ error: clientError(error, "Registration was not saved") });
    }
  });

  router.post("/admin/registrations/:reference/cancel", requireAdmin, (req, res) => {
    const row = db().prepare("SELECT id FROM registrations WHERE reference = ?").get(req.params.reference);
    if (!row) {
      res.status(404).json({ error: "Registration not found" });
      return;
    }
    const updated = cancelRegistration(db(), row.id);
    writeAudit(db(), req.admin.id, "registration.cancel", req.params.reference);
    res.json(present(updated));
  });

  router.get("/admin/products", requireAdmin, (_req, res) => {
    res.json(db().prepare("SELECT code, name, allows_installment, currency FROM ticket_products WHERE active = 1 ORDER BY sales_start").all());
  });

  router.get("/admin/tickets", requireAdmin, (_req, res) => {
    res.json(publicTicketGates(db()));
  });

  router.patch("/admin/tickets", requirePaymentSettings, (req, res) => {
    const body = req.body || {};
    try {
      saveTicketPayment(db(), body);
    } catch (error) {
      const status = error.status === 400 ? 400 : 500;
      res.status(status).json({ error: status === 400 ? error.message : "Ticket was not saved" });
      return;
    }
    if (typeof body.paymentsOpen === "boolean") writeAudit(db(), req.admin.id, "ticket.payments_open", `${body.code}:${body.paymentsOpen ? "open" : "locked"}`);
    if (body.feeBearer === "pass" || body.feeBearer === "shoulder") writeAudit(db(), req.admin.id, "ticket.fee_bearer", `${body.code}:${body.feeBearer}`);
    res.json(publicTicketGates(db()));
  });

  router.get("/admin/coupons", requireAdmin, (_req, res) => {
    res.json(db().prepare("SELECT * FROM coupons ORDER BY id DESC").all());
  });

  router.post("/admin/coupons", requireAdmin, (req, res) => {
    const coupon = readCoupon(req.body || {});
    if (coupon.error) {
      res.status(400).json({ error: coupon.error });
      return;
    }
    try {
      const result = db().prepare(`
        INSERT INTO coupons (code, discount_type, discount_value, currency, ticket_code, email, usage_limit, expires_on)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(coupon.code, coupon.discountType, coupon.discountValue, coupon.currency, coupon.ticketCode, coupon.email, coupon.usageLimit, coupon.expiresOn);
      writeAudit(db(), req.admin.id, "coupon.create", coupon.code);
      res.status(201).json(db().prepare("SELECT * FROM coupons WHERE id = ?").get(result.lastInsertRowid));
    } catch (error) {
      res.status(400).json({ error: clientError(error, "Coupon was not saved") });
    }
  });

  router.patch("/admin/coupons/:id", requireAdmin, (req, res) => {
    const existing = db().prepare("SELECT id FROM coupons WHERE id = ?").get(req.params.id);
    if (!existing) {
      res.status(404).json({ error: "Coupon not found" });
      return;
    }
    const coupon = readCoupon(req.body || {});
    if (coupon.error) {
      res.status(400).json({ error: coupon.error });
      return;
    }
    try {
      db().prepare(`
        UPDATE coupons
        SET code = ?, discount_type = ?, discount_value = ?, currency = ?, ticket_code = ?, email = ?, usage_limit = ?, expires_on = ?
        WHERE id = ?
      `).run(coupon.code, coupon.discountType, coupon.discountValue, coupon.currency, coupon.ticketCode, coupon.email, coupon.usageLimit, coupon.expiresOn, existing.id);
      writeAudit(db(), req.admin.id, "coupon.update", coupon.code);
      res.json(db().prepare("SELECT * FROM coupons WHERE id = ?").get(existing.id));
    } catch (error) {
      res.status(400).json({ error: clientError(error, "Coupon was not saved") });
    }
  });

  router.get("/admin/templates", requireAdmin, (_req, res) => {
    res.json(db().prepare("SELECT * FROM message_templates ORDER BY system_key IS NULL, id").all());
  });

  router.post("/admin/templates", requireAdmin, (req, res) => {
    const template = readTemplate(req.body || {});
    if (template.error) {
      res.status(400).json({ error: template.error });
      return;
    }
    const result = db().prepare(`
      INSERT INTO message_templates (name, channel, subject, body) VALUES (?, ?, ?, ?)
    `).run(template.name, template.channel, template.subject, template.body);
    res.status(201).json(db().prepare("SELECT * FROM message_templates WHERE id = ?").get(result.lastInsertRowid));
  });

  router.patch("/admin/templates/:id", requireAdmin, (req, res) => {
    const existing = db().prepare("SELECT id, channel, system_key FROM message_templates WHERE id = ?").get(req.params.id);
    if (!existing) {
      res.status(404).json({ error: "Template not found" });
      return;
    }
    const template = readTemplate(req.body || {});
    if (template.error) {
      res.status(400).json({ error: template.error });
      return;
    }
    if (existing.system_key) {
      template.channel = existing.channel;
      template.subject = existing.channel === "email" ? template.subject : null;
    }
    db().prepare(`
      UPDATE message_templates SET name = ?, channel = ?, subject = ?, body = ? WHERE id = ?
    `).run(template.name, template.channel, template.subject, template.body, existing.id);
    res.json(db().prepare("SELECT * FROM message_templates WHERE id = ?").get(existing.id));
  });

  router.get("/admin/schedules", requireAdmin, (_req, res) => {
    res.json(db().prepare(`${scheduleQuery} ORDER BY s.system_key IS NULL, s.id`).all());
  });

  router.post("/admin/schedules", requireAdmin, (req, res) => {
    const schedule = readSchedule(db(), req.body || {});
    if (schedule.error) {
      res.status(400).json({ error: schedule.error });
      return;
    }
    const result = db().prepare(`
      INSERT INTO message_schedules (
        name, template_id, trigger, days_offset, start_on, send_time, frequency, ends_on, ends_after, audience, enabled
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(schedule.name, schedule.templateId, schedule.trigger, schedule.daysOffset, schedule.startOn, schedule.sendTime, schedule.frequency, schedule.endsOn, schedule.endsAfter, schedule.audience, schedule.enabled);
    res.status(201).json(db().prepare(`${scheduleQuery} WHERE s.id = ?`).get(result.lastInsertRowid));
  });

  router.patch("/admin/schedules/:id", requireAdmin, (req, res) => {
    const existing = db().prepare("SELECT * FROM message_schedules WHERE id = ?").get(req.params.id);
    if (!existing) {
      res.status(404).json({ error: "Schedule not found" });
      return;
    }
    if (existing.system_key) {
      const saved = syncBuiltinSchedule(db(), existing, req.body || {});
      if (saved.error) {
        res.status(400).json({ error: saved.error });
        return;
      }
      res.json(db().prepare(`${scheduleQuery} WHERE s.id = ?`).get(existing.id));
      return;
    }
    const schedule = readSchedule(db(), req.body || {});
    if (schedule.error) {
      res.status(400).json({ error: schedule.error });
      return;
    }
    db().prepare(`
      UPDATE message_schedules
      SET name = ?, template_id = ?, trigger = ?, days_offset = ?, start_on = ?, send_time = ?, frequency = ?, ends_on = ?, ends_after = ?, audience = ?, enabled = ?
      WHERE id = ?
    `).run(schedule.name, schedule.templateId, schedule.trigger, schedule.daysOffset, schedule.startOn, schedule.sendTime, schedule.frequency, schedule.endsOn, schedule.endsAfter, schedule.audience, schedule.enabled, existing.id);
    res.json(db().prepare(`${scheduleQuery} WHERE s.id = ?`).get(existing.id));
  });

  router.get("/admin/chapters", requireAdmin, (_req, res) => {
    res.json(listChapters(db()));
  });

  router.get("/admin/chapters/progress", requireAdmin, (_req, res) => {
    res.json(listChapterProgress(db()));
  });

  router.post("/admin/chapters", requireAdmin, (req, res) => {
    const result = saveChapter(db(), req.body || {});
    if (result.error) {
      res.status(result.status || 400).json({ error: result.error });
      return;
    }
    res.status(201).json(result.chapter);
  });

  router.patch("/admin/chapters/:id", requireAdmin, (req, res) => {
    const result = saveChapter(db(), { ...req.body, id: req.params.id });
    if (result.error) {
      res.status(result.status || 400).json({ error: result.error });
      return;
    }
    res.json(result.chapter);
  });

  router.post("/admin/chapters/upload", requireAdmin, (req, res) => {
    const names = parseChapterCsv(req.body?.csv || "");
    if (names.length === 0) {
      res.status(400).json({ error: "No chapters found. Use one chapter name per line." });
      return;
    }
    const saved = importChapters(db(), names);
    writeAudit(db(), req.admin.id, "chapter.import", String(saved));
    res.json({ saved, chapters: listChapters(db()) });
  });

  router.get("/admin/members", requireAdmin, (req, res) => {
    writeAudit(db(), req.admin.id, "member.list", "members");
    recordSecurityEvent(db(), "member.list", "member list");
    res.json(listMembers(db()));
  });

  router.post("/admin/members", requireAdmin, (req, res) => {
    const body = req.body || {};
    if (!body.fullName || !body.email || !body.mobile) {
      res.status(400).json({ error: "Name, email, and mobile are required" });
      return;
    }
    const clash = memberContactClash(db(), { email: body.email, mobile: body.mobile });
    if (clash) {
      res.status(400).json({ error: clash });
      return;
    }
    saveMember(db(), body);
    res.status(201).json(listMembers(db()).find((member) => member.email === String(body.email).trim().toLowerCase()));
  });

  router.post("/admin/members/upload", requireAdmin, (req, res) => {
    const members = parseMemberCsv(req.body?.csv || "");
    if (members.length === 0) {
      res.status(400).json({ error: "No member rows found. Include name, email, and mobile." });
      return;
    }
    const saveAll = db().transaction((rows) => {
      for (const member of rows) saveMember(db(), member);
    });
    saveAll(members);
    syncAudienceTags(db());
    writeAudit(db(), req.admin.id, "member.import", String(members.length));
    res.json({ saved: members.length, members: listMembers(db()) });
  });

  router.patch("/admin/members/:id", requireAdmin, (req, res) => {
    const result = updateMemberRecord(db(), req.params.id, req.body || {});
    if (result.error) {
      res.status(result.status || 400).json({ error: result.error });
      return;
    }
    res.json(result.member);
  });

  router.get("/admin/members/:id/register-options", requireAdmin, (req, res) => {
    const result = memberRegisterOptions(db(), req.params.id);
    if (result.error) {
      res.status(result.status || 400).json({ error: result.error });
      return;
    }
    res.json(result);
  });

  router.post("/admin/members/:id/register", requireAdmin, (req, res) => {
    const result = registerMemberByAdmin(db(), req.params.id, req.body || {}, req.admin.id);
    if (result.error) {
      res.status(result.status || 400).json({
        error: result.error,
        ...(result.reference ? { reference: result.reference } : {}),
      });
      return;
    }
    writeAudit(db(), req.admin.id, "member.register", result.registration.reference);
    res.status(201).json(present(result.registration));
  });

  router.get("/admin/message-tags", requireAdmin, (_req, res) => {
    res.json(listMessageTags(db()));
  });

  router.post("/admin/message-tags", requireAdmin, (req, res) => {
    const result = upsertMessageTag(db(), req.body || {});
    if (result.error) {
      res.status(result.status || 400).json({ error: result.error });
      return;
    }
    res.status(201).json(result.tag);
  });

  router.patch("/admin/message-tags/:id", requireAdmin, (req, res) => {
    const result = upsertMessageTag(db(), { ...(req.body || {}), id: req.params.id });
    if (result.error) {
      res.status(result.status || 400).json({ error: result.error });
      return;
    }
    res.json(result.tag);
  });

  router.delete("/admin/message-tags/:id", requireAdmin, (req, res) => {
    const result = deleteMessageTag(db(), req.params.id);
    if (result.error) {
      res.status(result.status || 400).json({ error: result.error });
      return;
    }
    res.json({ ok: true });
  });

  router.get("/admin/message-tag-assignments", requireAdmin, (_req, res) => {
    res.json({ members: memberTagMap(db()), registrations: registrationTagMap(db()) });
  });

  router.get("/admin/members/:id/tags", requireAdmin, (req, res) => {
    const member = db().prepare("SELECT id FROM members WHERE id = ?").get(req.params.id);
    if (!member) {
      res.status(404).json({ error: "Member not found" });
      return;
    }
    res.json(tagsForMember(db(), member.id));
  });

  router.put("/admin/members/:id/tags", requireAdmin, (req, res) => {
    const result = setMemberTags(db(), req.params.id, req.body?.tagIds ?? req.body?.tags);
    if (result.error) {
      res.status(result.status || 400).json({ error: result.error });
      return;
    }
    writeAudit(db(), req.admin.id, "member.tags", String(req.params.id));
    res.json(result.tags);
  });

  router.get("/admin/registrations/:reference/tags", requireAdmin, (req, res) => {
    const row = db().prepare("SELECT id FROM registrations WHERE reference = ?").get(req.params.reference);
    if (!row) {
      res.status(404).json({ error: "Registration not found" });
      return;
    }
    res.json(tagsForRegistration(db(), row.id));
  });

  router.put("/admin/registrations/:reference/tags", requireAdmin, (req, res) => {
    const row = db().prepare("SELECT id FROM registrations WHERE reference = ?").get(req.params.reference);
    if (!row) {
      res.status(404).json({ error: "Registration not found" });
      return;
    }
    const result = setRegistrationTags(db(), row.id, req.body?.tagIds ?? req.body?.tags);
    if (result.error) {
      res.status(result.status || 400).json({ error: result.error });
      return;
    }
    writeAudit(db(), req.admin.id, "registration.tags", req.params.reference);
    res.json(result.tags);
  });

  router.get("/admin/message-groups", requireAdmin, (_req, res) => {
    res.json(listMessageGroups(db()));
  });

  router.post("/admin/message-groups", requireAdmin, (req, res) => {
    const result = saveMessageGroup(db(), req.body || {});
    if (result.error) {
      res.status(result.status || 400).json({ error: result.error });
      return;
    }
    res.status(201).json(result.group);
  });

  router.patch("/admin/message-groups/:id", requireAdmin, (req, res) => {
    const result = saveMessageGroup(db(), { ...(req.body || {}), id: req.params.id });
    if (result.error) {
      res.status(result.status || 400).json({ error: result.error });
      return;
    }
    res.json(result.group);
  });

  router.delete("/admin/message-groups/:id", requireAdmin, (req, res) => {
    const result = deleteMessageGroup(db(), req.params.id);
    if (result.error) {
      res.status(result.status || 400).json({ error: result.error });
      return;
    }
    res.json({ ok: true });
  });

  router.post("/admin/message-blasts/preview", requireAdmin, (req, res) => {
    const result = previewAudience(db(), req.body || {});
    if (result.error) {
      res.status(result.status || 400).json({ error: result.error });
      return;
    }
    res.json(result);
  });

  router.get("/admin/message-blasts", requireAdmin, (req, res) => {
    res.json(listBlasts(db(), { limit: req.query.limit }));
  });

  router.get("/admin/message-blasts/:id", requireAdmin, (req, res) => {
    const result = getBlastReport(db(), req.params.id, { status: req.query.status });
    if (result.error) {
      res.status(result.status || 400).json({ error: result.error });
      return;
    }
    res.json(result);
  });

  router.post("/admin/message-blasts", requireAdmin, (req, res) => {
    const result = createBlast(db(), req.body || {}, { createdBy: req.admin.id });
    if (result.error) {
      res.status(result.status || 400).json({
        error: result.error,
        requiresConfirm: result.requiresConfirm || false,
        eligible: result.eligible,
      });
      return;
    }
    writeAudit(db(), req.admin.id, "message.blast", String(result.blast.id));
    res.status(201).json(result.blast);
  });

  app.use("/api", router);
  app.use((error, _req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    console.error(error);
    res.status(500).json({ error: "Something went wrong" });
  });
  return app;
}
