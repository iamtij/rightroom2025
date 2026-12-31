import crypto from "crypto";
import QRCode from "qrcode";
import { getRegistration, payInFullEligible, recordPayInFullFromGateway } from "./registrations.js";
import { HOLD_EXPIRED_MESSAGE, expireRegistrationHold, refreshHeldRegistration, sessionStartedBeforeHold, settleOpeningPayment } from "./payment-hold.js";
import { isChannelEnabled } from "./payment-channels.js";
import { paymentCharge, settlementBaseCents } from "./convenience-fee.js";

const METHODS = new Set(["instapay", "paygate", "UB Online"]);
let cachedToken = null;

function required(name) {
  const value = String(process.env[name] || "").trim();
  if (!value) throw new Error("UnionBank Upay is not configured.");
  return value;
}

function billerUuid() {
  return required("UPAY_BILLER_UUID");
}

function envPresent(name) {
  return Boolean(String(process.env[name] || "").trim());
}

/** Whitelabel biller page (live UnionBank checkout URL). */
export function upayBillerPageConfigured() {
  return envPresent("UPAY_BILLER_UUID");
}

/** Partner REST API (status polling after checkout). */
export function upayPartnerApiConfigured() {
  return (
    envPresent("UPAY_BASE_URL")
    && envPresent("UPAY_CLIENT_ID")
    && envPresent("UPAY_CLIENT_SECRET")
    && envPresent("UPAY_PARTNER_ID")
    && envPresent("UPAY_USERNAME")
    && envPresent("UPAY_PASSWORD")
  );
}

export function upayCallbackConfigured() {
  return upayBillerPageConfigured() && Boolean(aesKey()) && Boolean(callbackUrl());
}

export function upayPublicCheckoutInfo() {
  const biller = upayBillerPageConfigured();
  const partner = upayPartnerApiConfigured();
  const callback = upayCallbackConfigured();
  /** UnionBank SA CHECKOUT: biller Profile ID (UUID) arms merchant ingestion, not necessarily the bare whitelabel link. */
  const ingestionReady = biller;
  const whitelabelDirect = process.env.UPAY_WHITELABEL_DIRECT === "true";
  let checkoutMode = "off";
  if (partner) checkoutMode = "live";
  else if (biller && whitelabelDirect) checkoutMode = "biller_page";
  else if (biller) checkoutMode = "pending_partner_api";
  let settlementMode = "manual";
  if (callback) settlementMode = "callback";
  else if (partner) settlementMode = "poll";
  const reasons = [];
  if (!biller) reasons.push("missing_biller_uuid");
  if (biller && !partner && !whitelabelDirect) reasons.push("missing_partner_api");
  return {
    checkoutMode,
    ingestionReady,
    billerPageReady: biller,
    partnerApiReady: partner,
    callbackReady: callback,
    settlementMode,
    liveOnStaging: checkoutMode === "live" || checkoutMode === "biller_page",
    admissionReason: reasons.length ? reasons.join(",") : "",
  };
}

function aesKey() {
  const raw = String(process.env.UPAY_AES_KEY || "").trim();
  if (!raw) return null;
  if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, "hex");
  const utf8 = Buffer.from(raw, "utf8");
  if (utf8.length === 32) return utf8;
  return null;
}

function productionPageUrl() {
  return `${whitelabelBase()}/${encodeURIComponent(billerUuid())}`;
}

function callbackUrl() {
  const explicit = String(process.env.UPAY_CALLBACK_URL || "").trim();
  if (explicit) return explicit;
  const site = String(process.env.SITE_URL || "").replace(/\/$/, "");
  return site ? `${site}/api/payments/upay/callback` : "";
}

export function upayMobile(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if (digits.startsWith("63") && digits.length >= 12) digits = digits.slice(2);
  if (digits.startsWith("0")) digits = digits.slice(1);
  return digits;
}

export function tranRequestDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type)?.value || "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}.000`;
}

export function pesosFromCents(cents) {
  return Math.round(cents) / 100;
}

function valueForReference(name, input) {
  const label = String(name || "").toLowerCase();
  const names = input.fullName.trim().split(/\s+/).filter(Boolean);
  if (label.includes("email")) return input.email;
  if (label.includes("mobile") || label.includes("phone") || label.includes("contact")) return input.mobile;
  if (label.includes("last")) return names[names.length - 1] || input.fullName;
  if (label.includes("first")) return names[0] || input.fullName;
  if (label.includes("name") || label.includes("payor") || label.includes("customer")) return input.fullName;
  if (label.includes("amount")) return String(pesosFromCents(input.amountCents));
  return input.reference;
}

export function paymentReferences(fields, input) {
  const list = Array.isArray(fields) ? fields : [];
  const usable = list.filter((field) => {
    const rules = field.validations || {};
    const visible = rules.isVisible;
    const hidden = visible === false || visible === "false";
    return rules.isRequired || !hidden;
  });
  if (usable.length === 0) {
    return [
      { index: 1, value: input.fullName },
      { index: 2, value: input.reference },
      { index: 3, value: input.email },
      { index: 4, value: input.mobile },
    ];
  }
  return usable.map((field, position) => ({
    index: Number(field.index) || position + 1,
    value: String(valueForReference(field.name, input)).slice(0, Number(field.validations?.maxCharLength) || 100),
  }));
}

function unionbankMessage(body, status) {
  const info = body?.moreInformation || body?.httpMessage || body?.description || body?.message || body?.error;
  const text = Array.isArray(info) ? info.join(" ") : String(info || "");
  if (/not registered to plan/i.test(text)) {
    return "UnionBank refused this UPay request. Checkout uses the production biller page, not the sandbox partner app.";
  }
  if (text) return `UnionBank could not start the payment. ${text}`;
  return `UnionBank could not start the payment (${status}).`;
}

async function partnerToken() {
  const now = Date.now();
  if (cachedToken && cachedToken.expiresAt > now + 30_000) return cachedToken.value;
  const body = new URLSearchParams({
    grant_type: "password",
    client_id: required("UPAY_CLIENT_ID"),
    username: required("UPAY_USERNAME"),
    password: required("UPAY_PASSWORD"),
    scope: process.env.UPAY_SCOPE || "upay_payments",
  });
  const response = await fetch(`${String(process.env.UPAY_BASE_URL || "").replace(/\/$/, "")}/partners/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) {
    throw new Error(unionbankMessage(payload, response.status));
  }
  cachedToken = {
    value: payload.access_token,
    expiresAt: now + (Number(payload.expires_in) || 3600) * 1000,
  };
  return cachedToken.value;
}

async function upayFetch(path, token, options = {}) {
  const response = await fetch(`${String(process.env.UPAY_BASE_URL || "").replace(/\/$/, "")}${path}`, {
    method: options.method || "GET",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "x-ibm-client-id": required("UPAY_CLIENT_ID"),
      "x-ibm-client-secret": required("UPAY_CLIENT_SECRET"),
      "x-partner-id": required("UPAY_PARTNER_ID"),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const payload = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, body: payload };
}

function dueInstallment(registration) {
  return registration.installments.find((item) => item.status === "due") || null;
}

function senderRefId() {
  return `IBMC${crypto.randomBytes(6).toString("hex").toUpperCase()}`;
}

async function loadReferences(token, input) {
  const response = await upayFetch(`/upay/payments/v1/billers/${encodeURIComponent(billerUuid())}/references`, token);
  if (response.status === 404) {
    throw new Error("UnionBank does not have this biller on the payment page.");
  }
  if (!response.ok) throw new Error(unionbankMessage(response.body, response.status));
  return paymentReferences(response.body.references, input);
}

function qrText(body) {
  const value = body?.qr || body?.qrCode;
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function whitelabelBase() {
  return String(process.env.UPAY_PAGE_URL || "https://sith.unionbankph.com/UPAY/Whitelabel").replace(/\/$/, "");
}

function isWhitelabelUrl(value) {
  try {
    const url = new URL(value);
    const base = new URL(whitelabelBase());
    return url.origin === base.origin && url.pathname.replace(/\/$/, "").toLowerCase().startsWith(base.pathname.replace(/\/$/, "").toLowerCase());
  } catch {
    return false;
  }
}

function buyerPaymentUrl(row) {
  const url = row.payment_url || "";
  if (upayPartnerApiConfigured() && isWhitelabelUrl(url)) return "";
  return url;
}

function paymentLink(body) {
  for (const key of ["paymentUrl", "paymentLink", "redirectUrl", "url", "link"]) {
    const value = body?.[key];
    if (typeof value === "string" && /^https?:\/\//i.test(value) && !isWhitelabelUrl(value)) return value;
  }
  return "";
}

export function upayOutcome(body) {
  const rows = Array.isArray(body?.data) ? body.data : [];
  const latest = rows[rows.length - 1];
  if (latest) {
    const status = `${latest.status || ""} ${latest.billerPostStatus || ""}`.toUpperCase();
    if (/FAIL/.test(status)) return "failed";
    if (/(SUCCESS|PAID|POSTED|CREDITED|COMPLETED|\bTS\b)/.test(status)) return "paid";
    return "pending";
  }
  const code = String(body?.code || "").toUpperCase();
  if (code === "TS") return "paid";
  if (code === "TF") return "failed";
  return "pending";
}

function centsFrom(value) {
  const text = typeof value === "string" ? value.replace(/,/g, "").trim() : value;
  const number = Number(text);
  if (!Number.isFinite(number)) return null;
  return Math.round(number * 100);
}

const COLLECTED_AMOUNT_KEYS = ["amount", "paidAmount", "transactionAmount", "paid_amount"];

export function upayCollectedCents(body) {
  const rows = Array.isArray(body?.data) ? body.data : [];
  const latest = rows.length ? rows[rows.length - 1] : null;
  const source = latest || (body && typeof body === "object" ? body : null);
  if (!source) return null;
  const found = [];
  for (const key of COLLECTED_AMOUNT_KEYS) {
    if (source[key] == null || source[key] === "") continue;
    const cents = centsFrom(source[key]);
    if (cents == null) return null;
    found.push(cents);
  }
  if (!found.length) return null;
  return found.every((value) => value === found[0]) ? found[0] : null;
}

export function upaySettlement(body, expectedCents) {
  const outcome = upayOutcome(body);
  if (outcome !== "paid") return outcome;
  const collected = upayCollectedCents(body);
  if (collected == null || collected !== expectedCents) return "pending";
  return "paid";
}

async function presentUpay(row) {
  let qrDataUrl = "";
  if (row.qr) {
    try {
      qrDataUrl = await QRCode.toDataURL(row.qr, { margin: 1, width: 280 });
    } catch {
      qrDataUrl = "";
    }
  }
  return {
    senderRefId: row.sender_ref_id,
    paymentMethod: row.payment_method,
    status: row.status,
    state: row.unionbank_state || "",
    code: row.unionbank_code || "",
    qrDataUrl,
    paymentUrl: buyerPaymentUrl(row),
    billerName: process.env.UPAY_BILLER_NAME || "UnionBank UPay",
  };
}

function saveUpay(db, row, patch) {
  db.prepare(`
    UPDATE upay_payments
    SET status = ?, unionbank_code = ?, unionbank_state = ?, transaction_id = ?, transaction_uuid = ?,
        qr = ?, payment_url = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(
    patch.status || row.status,
    patch.code ?? row.unionbank_code,
    patch.state ?? row.unionbank_state,
    patch.transactionId ?? row.transaction_id,
    patch.transactionUuid ?? row.transaction_uuid,
    patch.qr ?? row.qr,
    patch.paymentUrl ?? row.payment_url,
    row.id,
  );
  return db.prepare("SELECT * FROM upay_payments WHERE id = ?").get(row.id);
}

function settle(db, row) {
  if (row.pay_in_full) {
    const prefix = `${row.sender_ref_id}:`;
    const already = db.prepare("SELECT id FROM payments WHERE external_reference LIKE ? LIMIT 1").get(`${prefix}%`);
    if (already) return getRegistration(db, row.registration_id);
    return recordPayInFullFromGateway(db, {
      registrationId: row.registration_id,
      amountCents: settlementBaseCents(row),
      method: `upay:${row.payment_method}`,
      externalReference: row.sender_ref_id,
    });
  }
  const registration = getRegistration(db, row.registration_id);
  const target = registration?.installments.find((item) => item.id === row.installment_id);
  if (registration?.status === "confirmed" && (!target || target.status !== "due")) return registration;
  return settleOpeningPayment(db, {
    registrationId: row.registration_id,
    installmentId: row.installment_id,
    amountCents: settlementBaseCents(row),
    method: `upay:${row.payment_method}`,
    externalReference: row.sender_ref_id,
    sessionCreatedAt: row.created_at,
  });
}

async function readStatus(row, token) {
  const attempts = [];
  if (row.transaction_uuid) {
    attempts.push(`/upay/payments/v1/transactions/${encodeURIComponent(row.transaction_uuid)}/status`);
  }
  attempts.push(`/upay/payments/v1/transactions/${encodeURIComponent(row.sender_ref_id)}/status`);
  attempts.push(`/upay/payments/v1/transactions/${encodeURIComponent(billerUuid())}/status?senderRefId=${encodeURIComponent(row.sender_ref_id)}`);
  let last = null;
  for (const path of attempts) {
    const response = await upayFetch(path, token);
    last = response;
    if (response.ok) return response;
    if (response.status !== 404) break;
  }
  return last;
}

export async function startUpayPayment(db, registration, paymentMethod, options = {}) {
  const payInFull = Boolean(options.payInFull);
  if (!isChannelEnabled(db, "upay")) {
    return { error: "UnionBank U Pay is not available.", status: 400, registration };
  }
  if (!METHODS.has(paymentMethod)) {
    return { error: "Choose UnionBank Online, InstaPay, or other banks.", status: 400, registration };
  }
  if (registration.currency !== "PHP") {
    return { error: "UnionBank Upay collects peso payments.", status: 400, registration };
  }
  const held = refreshHeldRegistration(db, registration);
  registration = held.registration;
  if (!registration) return { error: "Registration not found", status: 404 };
  if (held.decision === "closed") return { error: "Registration is not payable", status: 400, registration };
  const due = dueInstallment(registration);
  if (!due) return { registration, upay: null };
  if (payInFull && !payInFullEligible(registration)) {
    return { error: "Nothing left to pay in full.", status: 400, registration };
  }
  const baseCents = payInFull ? registration.balance_cents : due.amount_cents - due.amount_paid_cents;
  const quote = paymentCharge(db, registration, baseCents, { channel: "upay" });
  if (quote.baseCents <= 0) {
    return { registration, upay: null };
  }
  const open = payInFull
    ? db.prepare(`
        SELECT * FROM upay_payments
        WHERE registration_id = ? AND pay_in_full = 1 AND payment_method = ? AND status = 'pending'
        ORDER BY id DESC
        LIMIT 1
      `).get(registration.id, paymentMethod)
    : db.prepare(`
        SELECT * FROM upay_payments
        WHERE installment_id = ? AND payment_method = ? AND status = 'pending' AND pay_in_full = 0
        ORDER BY id DESC
        LIMIT 1
      `).get(due.id, paymentMethod);
  if (
    open
    && open.amount_cents === quote.totalCents
    && (open.fee_cents || 0) === quote.feeCents
    && (held.decision !== "expired" || sessionStartedBeforeHold(registration, open.created_at))
  ) {
    const refreshed = await refreshUpayPayment(db, open.sender_ref_id);
    if (refreshed.upay?.status === "pending" || refreshed.upay?.status === "paid") return refreshed;
  }
  if (held.decision === "expired") {
    return { error: HOLD_EXPIRED_MESSAGE, status: 400, registration };
  }
  const mobile = upayMobile(registration.mobile);
  if (mobile.length < 10) {
    return { error: "Add a Philippine mobile number so UnionBank can send the receipt.", status: 400, registration };
  }
  const input = {
    fullName: registration.full_name,
    email: registration.email,
    mobile,
    reference: registration.reference,
    amountCents: quote.totalCents,
  };
  if (upayPartnerApiConfigured()) {
    try {
      const token = await partnerToken();
      const references = await loadReferences(token, input);
      const sender = senderRefId();
      const created = await upayFetch("/upay/payments/v1/transactions", token, {
        method: "POST",
        body: {
          senderRefId: sender,
          tranRequestDate: tranRequestDate(),
          billerUuid: billerUuid(),
          emailAddress: registration.email,
          mobileNumber: mobile,
          amount: pesosFromCents(quote.totalCents),
          paymentMethod,
          callbackUrl: callbackUrl(),
          references,
        },
      });
      if (!created.ok) {
        return { error: unionbankMessage(created.body, created.status), status: created.status === 400 ? 400 : 502, registration };
      }
      const outcome = upayOutcome(created.body);
      const settlement = upaySettlement(created.body, quote.totalCents);
      if (outcome === "paid" && settlement !== "paid") {
        console.error(`UPay amount was not confirmed for ${sender}`);
      }
      const link = paymentLink(created.body);
      const result = db.prepare(`
        INSERT INTO upay_payments (
          registration_id, installment_id, sender_ref_id, amount_cents, fee_cents, currency, payment_method,
          status, unionbank_code, unionbank_state, transaction_id, transaction_uuid, qr, payment_url, pay_in_full
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        registration.id,
        due.id,
        sender,
        quote.totalCents,
        quote.feeCents,
        registration.currency,
        paymentMethod,
        settlement === "failed" ? "failed" : "pending",
        created.body.code || null,
        created.body.state || null,
        created.body.transactionId || null,
        created.body.uuid || null,
        qrText(created.body) || null,
        link,
        payInFull ? 1 : 0,
      );
      let row = db.prepare("SELECT * FROM upay_payments WHERE id = ?").get(result.lastInsertRowid);
      let current = registration;
      if (settlement === "paid") {
        current = settle(db, row);
        row = saveUpay(db, row, { status: "paid" });
      } else if (settlement === "failed") {
        row = saveUpay(db, row, { status: "failed" });
        return { error: created.body.state || "UnionBank declined the payment.", status: 402, registration: current, upay: await presentUpay(row) };
      }
      return { registration: current, upay: await presentUpay(row) };
    } catch (error) {
      const message = error instanceof Error ? error.message : "UnionBank could not start the payment.";
      return { error: message, status: 502, registration };
    }
  }
  if (process.env.UPAY_WHITELABEL_DIRECT === "true") {
    const sender = senderRefId();
    const page = productionPageUrl();
    const result = db.prepare(`
      INSERT INTO upay_payments (
        registration_id, installment_id, sender_ref_id, amount_cents, fee_cents, currency, payment_method,
        status, unionbank_code, unionbank_state, transaction_id, transaction_uuid, qr, payment_url, pay_in_full
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, NULL, ?, ?)
    `).run(
      registration.id,
      due.id,
      sender,
      quote.totalCents,
      quote.feeCents,
      registration.currency,
      paymentMethod,
      page,
      payInFull ? 1 : 0,
    );
    const row = db.prepare("SELECT * FROM upay_payments WHERE id = ?").get(result.lastInsertRowid);
    return { registration, upay: await presentUpay(row) };
  }
  return {
    error: "UnionBank UPay is not ready for checkout yet. The biller page alone returns a Processing Error — add UPAY_CLIENT_ID and UPAY_CLIENT_SECRET from the Developer Portal, or ask UnionBank to activate the whitelabel profile.",
    status: 503,
    registration,
  };
}

export async function refreshUpayPayment(db, senderRefIdValue) {
  const row = db.prepare("SELECT * FROM upay_payments WHERE sender_ref_id = ?").get(senderRefIdValue);
  if (row) expireRegistrationHold(db, row.registration_id);
  if (!row) return { error: "Payment not found", status: 404 };
  if (row.status === "paid") {
    return { registration: getRegistration(db, row.registration_id), upay: await presentUpay(row) };
  }
  if (!upayPartnerApiConfigured()) {
    return {
      registration: getRegistration(db, row.registration_id),
      upay: await presentUpay(row),
    };
  }
  try {
    const token = await partnerToken();
    const response = await readStatus(row, token);
    if (!response?.ok) {
      return {
        registration: getRegistration(db, row.registration_id),
        upay: await presentUpay(row),
        error: unionbankMessage(response?.body, response?.status || 502),
        status: 200,
      };
    }
    const outcome = upayOutcome(response.body);
    const settlement = upaySettlement(response.body, row.amount_cents);
    if (outcome === "paid" && settlement !== "paid") {
      console.error(`UPay amount was not confirmed for ${row.sender_ref_id}`);
    }
    let current = getRegistration(db, row.registration_id);
    const next = saveUpay(db, row, {
      status: settlement,
      code: response.body.code || row.unionbank_code,
      state: response.body.state || row.unionbank_state,
      transactionId: response.body.transactionId || row.transaction_id,
      transactionUuid: response.body.uuid || row.transaction_uuid,
      qr: qrText(response.body) || row.qr,
      paymentUrl: paymentLink(response.body) || buyerPaymentUrl(row),
    });
    if (settlement === "paid") current = settle(db, next);
    return { registration: current, upay: await presentUpay(next) };
  } catch (error) {
    return {
      registration: getRegistration(db, row.registration_id),
      upay: await presentUpay(row),
      error: error instanceof Error ? error.message : "UnionBank could not confirm the payment.",
      status: 200,
    };
  }
}

function decryptAes(encoded, key) {
  const bytes = Buffer.from(String(encoded).trim(), "base64");
  if (bytes.length <= 16) throw new Error("short");
  try {
    const iv = bytes.subarray(0, 16);
    const data = bytes.subarray(16);
    const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    const decipher = crypto.createDecipheriv("aes-256-ecb", key, null);
    return Buffer.concat([decipher.update(bytes), decipher.final()]).toString("utf8");
  }
}

export function readCallbackBody(body) {
  const encoded = typeof body === "string"
    ? body
    : body?.data || body?.payload || body?.encryptedData;
  const key = aesKey();
  if (!encoded || !key || (body && (body.senderRefId || body.sender_ref_id) && !body.data && !body.payload && !body.encryptedData)) {
    const error = new Error("Unsigned UPay callback");
    error.status = 401;
    throw error;
  }
  const text = decryptAes(encoded, key);
  return JSON.parse(text);
}

export async function handleUpayCallback(db, body) {
  let parsed;
  try {
    parsed = readCallbackBody(body);
  } catch {
    return { ok: false, status: 401 };
  }
  const sender = parsed?.senderRefId || parsed?.sender_ref_id;
  if (!sender) return { ok: false, status: 401 };
  await refreshUpayPayment(db, sender);
  return { ok: true, status: 200 };
}
