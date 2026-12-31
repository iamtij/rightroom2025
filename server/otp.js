import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomInt, timingSafeEqual } from "crypto";
import { parseLookupContact } from "./contact.js";
import { findMemberRow } from "./members.js";
import { sendEmail } from "./providers.js";
import { renderOtpEmail } from "./templates.js";
import { resolveRegistrationByContact } from "./registrations.js";

const OTP_TTL = 30 * 60 * 1000;
const RESEND_WAIT = 60 * 1000;
const MAX_ATTEMPTS = 5;

function purposeSecret(envName, purpose) {
  const dedicated = String(process.env[envName] || "").trim();
  if (dedicated) return dedicated;
  const root = String(process.env.ADMIN_SESSION_SECRET || "").trim();
  if (root) return createHmac("sha256", root).update(purpose).digest("hex");
  return "ibmc-dev-session";
}

function secret() {
  return purposeSecret("OTP_SECRET", "ibmc-otp-v1");
}

function editSecret() {
  return purposeSecret("MEMBER_EDIT_SECRET", "ibmc-member-edit-v1");
}

function hashCode(email, code) {
  return createHmac("sha256", secret()).update(`${email}:${code}`).digest("hex");
}

function hashRegistrationCode(email, code) {
  return createHmac("sha256", secret()).update(`registration:${email}:${code}`).digest("hex");
}

function otpKey() {
  return createHmac("sha256", secret()).update("ibmc-otp-enc-v1").digest();
}

function encryptCode(code) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", otpKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(code), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
}

function decryptCode(payload) {
  try {
    const buffer = Buffer.from(String(payload || ""), "base64url");
    if (buffer.length < 29) return "";
    const decipher = createDecipheriv("aes-256-gcm", otpKey(), buffer.subarray(0, 12));
    decipher.setAuthTag(buffer.subarray(12, 28));
    return Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}

function sameHash(actual, expected) {
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function latestOtp(db, table, email) {
  return db.prepare(`SELECT * FROM ${table} WHERE email = ? ORDER BY id DESC LIMIT 1`).get(email);
}

function reuseActiveOtp(db, table, email) {
  const row = latestOtp(db, table, email);
  if (!row || row.expires_at < Date.now() || row.attempts >= MAX_ATTEMPTS) return null;
  if (Date.now() - row.created_at < RESEND_WAIT) {
    return { maskedEmail: maskEmail(email), waited: true };
  }
  const code = decryptCode(row.code_enc);
  if (!/^\d{6}$/.test(code)) return null;
  const createdAt = Date.now();
  db.prepare(`UPDATE ${table} SET created_at = ? WHERE id = ?`).run(createdAt, row.id);
  return {
    id: row.id,
    email,
    code,
    createdAt,
    maskedEmail: maskEmail(email),
    reused: true,
  };
}

export function maskEmail(email) {
  const [name, domain] = String(email).split("@");
  const shown = name.slice(0, 2);
  return `${shown}${"*".repeat(Math.max(1, name.length - shown.length))}@${domain}`;
}

export function issueMemberOtp(db, query) {
  const contact = parseLookupContact(query);
  if (contact.error) return contact;
  const member = findMemberRow(db, contact.value);
  if (!member) return { error: "We couldn't find that membership", status: 404 };
  const normalized = member.email.trim().toLowerCase();
  const reused = reuseActiveOtp(db, "member_otps", normalized);
  if (reused) return reused;
  const code = String(randomInt(0, 1000000)).padStart(6, "0");
  const createdAt = Date.now();
  db.prepare("DELETE FROM member_otps WHERE email = ?").run(normalized);
  const result = db.prepare(`
    INSERT INTO member_otps (email, code_hash, code_enc, expires_at, created_at) VALUES (?, ?, ?, ?, ?)
  `).run(normalized, hashCode(normalized, code), encryptCode(code), createdAt + OTP_TTL, createdAt);
  return { id: Number(result.lastInsertRowid), email: normalized, code, createdAt, maskedEmail: maskEmail(normalized) };
}

export async function sendMemberOtp(db, email) {
  const issued = issueMemberOtp(db, email);
  if (issued.error || issued.waited) return issued;
  const rendered = renderOtpEmail({ code: issued.code, purpose: "member" });
  const delivery = await sendEmail({
    to: issued.email,
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    idempotencyKey: `member-otp/${issued.email}/${issued.createdAt}`,
    deliveryKind: "member_otp",
    headers: { "X-Entity-Ref-ID": `member-otp-${issued.createdAt}` },
  });
  if (delivery.status !== "sent") {
    if (!issued.reused) db.prepare("DELETE FROM member_otps WHERE id = ?").run(issued.id);
    return { error: "We couldn't send the code. Try again.", status: 502 };
  }
  return { maskedEmail: issued.maskedEmail };
}

export function verifyMemberOtp(db, query, code) {
  const contact = parseLookupContact(query);
  if (contact.error) return contact;
  const member = findMemberRow(db, contact.value);
  if (!member) return { error: "We couldn't find that membership", status: 404 };
  const normalized = member.email.trim().toLowerCase();
  const entered = String(code || "").replace(/\D/g, "");
  const row = db.prepare("SELECT * FROM member_otps WHERE email = ? ORDER BY id DESC LIMIT 1").get(normalized);
  if (!row || row.expires_at < Date.now() || row.attempts >= MAX_ATTEMPTS) {
    return { error: "That code has expired. Send a new one.", status: 400 };
  }
  if (!/^\d{6}$/.test(entered) || !sameHash(hashCode(normalized, entered), row.code_hash)) {
    db.prepare("UPDATE member_otps SET attempts = attempts + 1 WHERE id = ?").run(row.id);
    return { error: "That code is wrong.", status: 400 };
  }
  db.prepare("DELETE FROM member_otps WHERE email = ?").run(normalized);
  return { ok: true, editToken: memberEditToken(normalized), email: normalized };
}

const EDIT_WINDOW = 30 * 60 * 1000;

export function memberEditToken(email) {
  const payload = Buffer.from(JSON.stringify({ email, exp: Date.now() + EDIT_WINDOW })).toString("base64url");
  const signature = createHmac("sha256", editSecret()).update(`member-edit:${payload}`).digest("base64url");
  return `${payload}.${signature}`;
}

export function issueRegistrationOtp(db, query) {
  const contact = parseLookupContact(query, { reference: true });
  if (contact.error) return contact;
  const resolved = resolveRegistrationByContact(db, contact.value);
  if (resolved.error) return { error: resolved.error, status: resolved.status || 400 };
  const registration = resolved.registration;
  if (!registration) return { error: "We couldn't find a registration with that email or mobile.", status: 404 };
  const email = registration.email.trim().toLowerCase();
  const reused = reuseActiveOtp(db, "registration_otps", email);
  if (reused) return reused;
  const code = String(randomInt(0, 1000000)).padStart(6, "0");
  const createdAt = Date.now();
  db.prepare("DELETE FROM registration_otps WHERE email = ?").run(email);
  const result = db.prepare(`
    INSERT INTO registration_otps (email, code_hash, code_enc, expires_at, created_at) VALUES (?, ?, ?, ?, ?)
  `).run(email, hashRegistrationCode(email, code), encryptCode(code), createdAt + OTP_TTL, createdAt);
  return { id: Number(result.lastInsertRowid), email, code, createdAt, maskedEmail: maskEmail(email) };
}

export async function sendRegistrationOtp(db, query) {
  const issued = issueRegistrationOtp(db, query);
  if (issued.error || issued.waited) return issued;
  const rendered = renderOtpEmail({ code: issued.code, purpose: "registration" });
  const delivery = await sendEmail({
    to: issued.email,
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    idempotencyKey: `registration-otp/${issued.email}/${issued.createdAt}`,
    deliveryKind: "registration_otp",
    headers: { "X-Entity-Ref-ID": `registration-otp-${issued.createdAt}` },
  });
  if (delivery.status !== "sent") {
    if (!issued.reused) db.prepare("DELETE FROM registration_otps WHERE id = ?").run(issued.id);
    return { error: "We couldn't send the code. Try again.", status: 502 };
  }
  return { maskedEmail: issued.maskedEmail };
}

export function verifyRegistrationOtp(db, query, code) {
  const contact = parseLookupContact(query, { reference: true });
  if (contact.error) return contact;
  const resolved = resolveRegistrationByContact(db, contact.value);
  if (resolved.error) return { error: resolved.error, status: resolved.status || 400 };
  const registration = resolved.registration;
  if (!registration) return { error: "We couldn't find a registration with that email or mobile.", status: 404 };
  const email = registration.email.trim().toLowerCase();
  const entered = String(code || "").replace(/\D/g, "");
  const row = db.prepare("SELECT * FROM registration_otps WHERE email = ? ORDER BY id DESC LIMIT 1").get(email);
  if (!row || row.expires_at < Date.now() || row.attempts >= MAX_ATTEMPTS) {
    return { error: "That code has expired. Send a new one.", status: 400 };
  }
  if (!/^\d{6}$/.test(entered) || !sameHash(hashRegistrationCode(email, entered), row.code_hash)) {
    db.prepare("UPDATE registration_otps SET attempts = attempts + 1 WHERE id = ?").run(row.id);
    return { error: "That code is wrong.", status: 400 };
  }
  db.prepare("DELETE FROM registration_otps WHERE email = ?").run(email);
  return { ok: true, registration };
}

export function readMemberEditToken(token) {
  const [payload, signature] = String(token || "").split(".");
  if (!payload || !signature) return "";
  const expected = createHmac("sha256", editSecret()).update(`member-edit:${payload}`).digest("base64url");
  if (!sameHash(signature, expected)) return "";
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (!data?.email || Number(data.exp) < Date.now()) return "";
    return String(data.email);
  } catch {
    return "";
  }
}
