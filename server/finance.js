import { feeRuleLabel } from "./convenience-fee.js";
import { PAYNAMICS_METHODS, listPaymentChannels, listPaynamicsMethods } from "./payment-channels.js";
import { manilaParts } from "./time.js";

const GROUP_LABEL = {
  upay: "U Pay · UnionBank",
  hitpay: "HitPay",
  paynamics: "Paynamics",
  recorded: "Recorded in admin",
};

const GROUP_ORDER = { upay: 0, hitpay: 1, paynamics: 2, recorded: 3 };

const UPAY_METHODS = [
  { code: "instapay", label: "InstaPay" },
  { code: "UB Online", label: "UnionBank Online" },
  { code: "paygate", label: "Other banks" },
];

const HITPAY_METHODS = [
  { code: "qr", label: "HitPay QR", channel: "hitpay_qr" },
  { code: "qr_hosted", label: "HitPay QR hosted", channel: "hitpay_qr_hosted" },
  { code: "gcash", label: "HitPay GCash", channel: "hitpay_gcash" },
  { code: "online", label: "HitPay online banking", channel: "hitpay_online" },
  { code: "card", label: "HitPay card", channel: "hitpay_card" },
];

const RECORDED_METHODS = [
  { code: "admin", label: "Marked in admin" },
  { code: "comp", label: "Complimentary" },
  { code: "manual", label: "Manual" },
  { code: "bank", label: "Bank" },
];

const PAYNAMICS_ALIASES = {
  gcash: "gc",
  maya: "paymaya_ph",
  paymaya: "paymaya_ph",
  grabpay: "grabpay_ph",
  card: "creditcard",
  creditcard: "creditcard",
  qrph: "ubp_qr_ph",
  "qr ph": "ubp_qr_ph",
  bpi: "bpi_online",
  unionbank: "ubp_online",
  landbank: "br_landbank_ph",
};

const TYPE_CODE = /^[A-Za-z0-9_:. -]{1,80}$/;

function titleLabel(value) {
  return String(value || "")
    .replaceAll("_", " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function fail(message, status = 400) {
  return { error: message, status };
}

function reject(message) {
  const error = new Error(message);
  error.status = 400;
  throw error;
}

function manilaDate(value) {
  if (!value) return "";
  const raw = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const date = raw.includes("T") ? new Date(raw) : new Date(`${raw.replace(" ", "T")}Z`);
  if (Number.isNaN(date.getTime())) return "";
  return manilaParts(date).date;
}

function currencyOf(value) {
  const code = String(value || "PHP").trim().toUpperCase();
  return code || "PHP";
}

function splitCharge(gross, fee) {
  const grossCents = Math.max(0, Math.round(Number(gross) || 0));
  let feeCents = Math.max(0, Math.round(Number(fee) || 0));
  if (feeCents > grossCents) feeCents = grossCents;
  return { grossCents, feeCents, netCents: grossCents - feeCents };
}

function paynamicsMethod(detail) {
  const raw = String(detail || "").trim().toLowerCase();
  if (!raw) return null;
  const code = PAYNAMICS_ALIASES[raw] || raw;
  return PAYNAMICS_METHODS.find((method) => method.code === code || method.pchannel === code || method.label.toLowerCase() === raw) || null;
}

function classifyPaynamics(detail) {
  const method = paynamicsMethod(detail);
  if (method) {
    return { code: `paynamics:${method.code}`, label: method.label, group: "paynamics", methodCode: method.code };
  }
  const raw = String(detail || "").trim().toLowerCase();
  if (!raw) return { code: "paynamics", label: "Not reported", group: "paynamics" };
  return { code: `paynamics:${raw}`, label: titleLabel(raw), group: "paynamics" };
}

function classifyHitpay(channel) {
  const known = HITPAY_METHODS.find((method) => method.code === channel);
  if (!known) {
    const name = String(channel || "").trim();
    return { code: `hitpay:${name || "unknown"}`, label: titleLabel(name) || "HitPay", group: "hitpay" };
  }
  return { code: `hitpay:${known.code}`, label: known.label, group: "hitpay", channelCode: known.channel };
}

function classifyUpay(method) {
  const name = String(method || "").trim();
  const known = UPAY_METHODS.find((item) => item.code === name);
  return { code: `upay:${name || "unknown"}`, label: known?.label || titleLabel(name) || "U Pay", group: "upay" };
}

function classifyMethod(method, detail) {
  const value = String(method || "").trim();
  if (value.startsWith("upay:")) return classifyUpay(value.slice(5));
  if (value.startsWith("hitpay:")) return classifyHitpay(value.slice(7));
  if (value === "paynamics") return classifyPaynamics(detail);
  const recorded = RECORDED_METHODS.find((item) => item.code === value);
  if (recorded) return { code: recorded.code, label: recorded.label, group: "recorded" };
  const name = value || "unknown";
  return { code: `other:${name}`, label: value ? titleLabel(value) : "Unspecified", group: "recorded" };
}

function feeRates(db) {
  return {
    channels: new Map(listPaymentChannels(db).map((channel) => [channel.code, feeRuleLabel(channel.feePercentBps, channel.feeFixedCents)])),
    methods: new Map(listPaynamicsMethods(db).map((method) => [method.code, feeRuleLabel(method.feePercentBps, method.feeFixedCents)])),
  };
}

function feeRateLabel(option, rates) {
  if (option.group === "recorded") return "—";
  if (option.group === "upay") return rates.channels.get("upay") || "Not set";
  if (option.group === "hitpay") return rates.channels.get(option.channelCode) || "Not set";
  if (option.group === "paynamics" && option.methodCode) return rates.methods.get(option.methodCode) || "Not set";
  if (option.group === "paynamics") return "Not set";
  return "—";
}

function catalog() {
  const map = new Map();
  function add(option) {
    if (map.has(option.code)) return;
    map.set(option.code, {
      channelCode: "",
      methodCode: "",
      ...option,
      groupLabel: GROUP_LABEL[option.group] || GROUP_LABEL.recorded,
      order: map.size,
    });
  }
  for (const method of UPAY_METHODS) add({ code: `upay:${method.code}`, label: method.label, group: "upay" });
  for (const method of HITPAY_METHODS) {
    add({ code: `hitpay:${method.code}`, label: method.label, group: "hitpay", channelCode: method.channel });
  }
  for (const method of PAYNAMICS_METHODS) {
    add({ code: `paynamics:${method.code}`, label: method.label, group: "paynamics", methodCode: method.code });
  }
  for (const method of RECORDED_METHODS) add({ code: method.code, label: method.label, group: "recorded" });
  return map;
}

function remember(map, type) {
  if (!type?.code || map.has(type.code)) return;
  const group = GROUP_LABEL[type.group] ? type.group : "recorded";
  map.set(type.code, {
    code: type.code,
    label: type.label || type.code,
    group,
    groupLabel: GROUP_LABEL[group],
    channelCode: type.channelCode || "",
    methodCode: type.methodCode || "",
    order: 1000 + map.size,
  });
}

function compareOptions(left, right) {
  const group = (GROUP_ORDER[left.group] ?? 9) - (GROUP_ORDER[right.group] ?? 9);
  if (group) return group;
  return left.order - right.order || left.label.localeCompare(right.label);
}

function presentOption(option, rates) {
  return {
    code: option.code,
    label: option.label,
    group: option.group,
    groupLabel: option.groupLabel,
    feeRate: feeRateLabel(option, rates),
  };
}

function readDate(value, label) {
  const text = String(value || "").trim();
  if (!text) return "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) reject(`${label} must be a date.`);
  return text;
}

function readTypes(value) {
  const parts = Array.isArray(value) ? value : String(value || "").split(",");
  return parts.map((part) => String(part).trim()).filter(Boolean);
}

function inRange(day, from, to) {
  if (!day) return !from && !to;
  if (from && day < from) return false;
  if (to && day > to) return false;
  return true;
}

function gatewayKey(registrationId, ref) {
  return `${registrationId}\n${ref}`;
}

function earliestPaymentDate(paymentsByRegistration, registrationId, ref, fallback) {
  const rows = paymentsByRegistration.get(registrationId) || [];
  let bestRaw = "";
  let best = "";
  for (const row of rows) {
    const external = String(row.external_reference || "");
    if (external !== ref && !external.startsWith(`${ref}:`)) continue;
    const raw = String(row.recorded_at || "");
    if (!raw || (bestRaw && raw >= bestRaw)) continue;
    bestRaw = raw;
    best = manilaDate(raw);
  }
  return best || manilaDate(fallback);
}

function loadCharges(db) {
  const payments = db.prepare(`
    SELECT p.registration_id, p.amount_cents, p.currency, p.method, p.external_reference, p.recorded_at
    FROM payments p
    JOIN registrations r ON r.id = p.registration_id
    WHERE r.status != 'cancelled'
  `).all();
  const paymentsByRegistration = new Map();
  for (const payment of payments) {
    const list = paymentsByRegistration.get(payment.registration_id) || [];
    list.push(payment);
    paymentsByRegistration.set(payment.registration_id, list);
  }
  const covered = new Set();
  const charges = [];

  function addGateway(row, type) {
    covered.add(gatewayKey(row.registration_id, row.ref));
    charges.push({
      type,
      currency: currencyOf(row.currency),
      ...splitCharge(row.gross_cents, row.fee_cents),
      collectedOn: earliestPaymentDate(paymentsByRegistration, row.registration_id, row.ref, row.updated_at),
    });
  }

  const hitpay = db.prepare(`
    SELECT h.registration_id, h.session_id AS ref, h.channel, h.amount_cents AS gross_cents,
           h.fee_cents, h.currency, h.updated_at
    FROM hitpay_payments h
    JOIN registrations r ON r.id = h.registration_id
    WHERE h.status = 'paid' AND r.status != 'cancelled'
  `).all();
  for (const row of hitpay) addGateway(row, classifyHitpay(row.channel));

  const paynamics = db.prepare(`
    SELECT p.registration_id, p.request_id AS ref, p.payment_channel, p.amount_cents AS gross_cents,
           p.fee_cents, p.currency, p.updated_at
    FROM paynamics_payments p
    JOIN registrations r ON r.id = p.registration_id
    WHERE p.status = 'paid' AND r.status != 'cancelled'
  `).all();
  for (const row of paynamics) addGateway(row, classifyPaynamics(row.payment_channel));

  const upay = db.prepare(`
    SELECT u.registration_id, u.sender_ref_id AS ref, u.payment_method, u.amount_cents AS gross_cents,
           u.fee_cents, u.currency, u.updated_at
    FROM upay_payments u
    JOIN registrations r ON r.id = u.registration_id
    WHERE u.status = 'paid' AND r.status != 'cancelled'
  `).all();
  for (const row of upay) addGateway(row, classifyUpay(row.payment_method));

  const paynamicsChannels = new Map(
    db.prepare("SELECT request_id, payment_channel FROM paynamics_payments").all()
      .map((row) => [row.request_id, row.payment_channel]),
  );

  for (const payment of payments) {
    const external = String(payment.external_reference || "");
    if (external && covered.has(gatewayKey(payment.registration_id, external))) continue;
    const split = external.lastIndexOf(":");
    if (split > 0 && covered.has(gatewayKey(payment.registration_id, external.slice(0, split)))) continue;
    let detail = "";
    if (String(payment.method || "").trim() === "paynamics") {
      detail = paynamicsChannels.get(external) || (split > 0 ? paynamicsChannels.get(external.slice(0, split)) : "") || "";
    }
    charges.push({
      type: classifyMethod(payment.method, detail),
      currency: currencyOf(payment.currency),
      ...splitCharge(payment.amount_cents, 0),
      collectedOn: manilaDate(payment.recorded_at),
    });
  }
  return charges;
}

function loadRemittanceRows(db) {
  return db.prepare(`
    SELECT id, remitted_on, amount_cents, currency, type_code, bank_name, bank_account, reference, notes, created_at
    FROM remittances
    ORDER BY remitted_on DESC, id DESC
  `).all();
}

function blankRow(option, currency) {
  return {
    code: option.code,
    label: option.label,
    group: option.group,
    groupLabel: option.groupLabel,
    feeRate: option.feeRate,
    currency,
    count: 0,
    grossCents: 0,
    feeCents: 0,
    netCents: 0,
    inTotals: option.group !== "recorded",
  };
}

function presentRemittance(row, options) {
  const typeCode = row.type_code || "";
  return {
    id: row.id,
    remittedOn: row.remitted_on,
    amountCents: row.amount_cents,
    currency: row.currency,
    bankName: row.bank_name || "",
    bankAccount: row.bank_account || "",
    typeCode,
    typeLabel: typeCode ? (options.get(typeCode)?.label || typeCode) : "",
    reference: row.reference || "",
    notes: row.notes || "",
    createdAt: row.created_at,
  };
}

function rememberCode(map, code) {
  if (!code || map.has(code)) return;
  if (code.startsWith("other:")) {
    remember(map, { code, label: titleLabel(code.slice(6)) || code, group: "recorded" });
    return;
  }
  const classified = classifyMethod(code, "");
  remember(map, classified.code === code ? classified : { code, label: code, group: "recorded" });
}

function optionMapFor(charges = [], remittances = []) {
  const map = catalog();
  for (const charge of charges) remember(map, charge.type);
  for (const row of remittances) rememberCode(map, row.type_code);
  return map;
}

export function financeReport(db, query = {}) {
  const from = readDate(query.from, "Start date");
  const to = readDate(query.to, "End date");
  if (from && to && from > to) reject("The start date must be on or before the end date.");
  const requested = readTypes(query.types);
  for (const code of requested) {
    if (!TYPE_CODE.test(code)) reject("Choose a payment type.");
  }

  const rates = feeRates(db);
  const charges = loadCharges(db);
  const remittanceRows = loadRemittanceRows(db);
  const stored = optionMapFor(charges, remittanceRows);
  for (const code of requested) {
    if (!stored.has(code)) reject("Choose a payment type.");
  }
  const ordered = [...stored.values()].sort(compareOptions);
  const options = ordered.map((option) => presentOption(option, rates));
  const optionByCode = new Map(options.map((option) => [option.code, option]));
  const sortByCode = new Map(ordered.map((option) => [option.code, option]));
  const selected = new Set(requested);
  const recordedOnly = requested.length > 0 && requested.every((code) => optionByCode.get(code)?.group === "recorded");

  const buckets = new Map();
  function bucketFor(code, currency) {
    const key = `${code}\n${currency}`;
    if (!buckets.has(key)) {
      const option = optionByCode.get(code);
      buckets.set(key, blankRow(option || { code, label: code, group: "recorded", groupLabel: GROUP_LABEL.recorded, feeRate: "—" }, currency));
    }
    return buckets.get(key);
  }

  for (const charge of charges) {
    if (!inRange(charge.collectedOn, from, to)) continue;
    if (selected.size && !selected.has(charge.type.code)) continue;
    const row = bucketFor(charge.type.code, charge.currency);
    row.count += 1;
    row.grossCents += charge.grossCents;
    row.feeCents += charge.feeCents;
    row.netCents += charge.netCents;
  }

  const visibleRemittances = [];
  for (const remittance of remittanceRows) {
    if (!inRange(remittance.remitted_on, from, to)) continue;
    visibleRemittances.push(remittance);
  }

  if (selected.size) {
    for (const code of requested) {
      const exists = [...buckets.values()].some((row) => row.code === code);
      if (!exists) buckets.set(`${code}\nPHP`, blankRow(optionByCode.get(code), "PHP"));
    }
  }

  const rows = [...buckets.values()];
  for (const row of rows) row.inTotals = recordedOnly || row.group !== "recorded";
  rows.sort((left, right) => {
    if (left.currency !== right.currency) return left.currency.localeCompare(right.currency);
    return compareOptions(sortByCode.get(left.code) || left, sortByCode.get(right.code) || right);
  });

  const currencies = new Map();
  for (const row of rows) {
    const current = currencies.get(row.currency) || {
      currency: row.currency,
      grossCents: 0,
      feeCents: 0,
      netCents: 0,
      remittedCents: 0,
      balanceCents: 0,
      count: 0,
      recordedNetCents: 0,
      rows: [],
    };
    if (row.inTotals) {
      current.grossCents += row.grossCents;
      current.feeCents += row.feeCents;
      current.netCents += row.netCents;
      current.count += row.count;
    } else {
      current.recordedNetCents += row.netCents;
    }
    current.rows.push(row);
    currencies.set(row.currency, current);
  }
  for (const remittance of visibleRemittances) {
    const currency = currencyOf(remittance.currency);
    const current = currencies.get(currency) || {
      currency,
      grossCents: 0,
      feeCents: 0,
      netCents: 0,
      remittedCents: 0,
      balanceCents: 0,
      count: 0,
      recordedNetCents: 0,
      rows: [],
    };
    current.remittedCents += Math.max(0, Math.round(Number(remittance.amount_cents) || 0));
    currencies.set(currency, current);
  }
  let currencyList = [...currencies.values()];
  for (const currency of currencyList) currency.balanceCents = currency.netCents - currency.remittedCents;
  if (!currencyList.length) {
    currencyList = [{
      currency: "PHP",
      grossCents: 0,
      feeCents: 0,
      netCents: 0,
      remittedCents: 0,
      balanceCents: 0,
      count: 0,
      recordedNetCents: 0,
      rows: [],
    }];
  }
  currencyList.sort((left, right) => {
    if (left.currency === right.currency) return 0;
    if (left.currency === "PHP") return -1;
    if (right.currency === "PHP") return 1;
    if (left.currency === "USD") return -1;
    if (right.currency === "USD") return 1;
    return left.currency.localeCompare(right.currency);
  });

  return {
    from,
    to,
    types: requested,
    options,
    currencies: currencyList,
    remittances: visibleRemittances.map((row) => presentRemittance(row, optionByCode)),
  };
}

function parseAmountCents(value) {
  const text = String(value ?? "").trim().replace(/,/g, "");
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(text)) return null;
  const [whole, frac = ""] = text.split(".");
  return Number(whole) * 100 + Number((frac + "00").slice(0, 2));
}

function cleanText(value, max, label) {
  const text = String(value ?? "").replace(/[\u0000-\u001F\u007F]/g, "").replace(/\s+/g, " ").trim();
  if (text.length > max) return fail(`${label} must be ${max} characters or fewer.`);
  return { value: text };
}

export function createRemittance(db, input = {}, adminUserId = null) {
  const remittedOn = String(input.remittedOn || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(remittedOn)) return fail("Enter the date this was remitted.");
  const amountCents = parseAmountCents(input.amount);
  if (!amountCents) return fail("Enter a remitted amount.");
  const currency = String(input.currency || "PHP").trim().toUpperCase();
  if (currency !== "PHP" && currency !== "USD") return fail("Currency must be pesos or US dollars.");
  const bankName = cleanText(input.bankName, 80, "Bank name");
  if (bankName.error) return bankName;
  if (!bankName.value) return fail("Enter the bank name.");
  const bankAccount = cleanText(input.bankAccount, 40, "Bank account");
  if (bankAccount.error) return bankAccount;
  if (!bankAccount.value) return fail("Enter the bank account.");
  const reference = cleanText(input.reference, 120, "Reference");
  if (reference.error) return reference;
  const notes = cleanText(input.notes, 400, "Notes");
  if (notes.error) return notes;
  const result = db.prepare(`
    INSERT INTO remittances (
      remitted_on, amount_cents, currency, type_code, bank_name, bank_account, reference, notes, admin_user_id
    ) VALUES (?, ?, ?, '', ?, ?, ?, ?, ?)
  `).run(
    remittedOn,
    amountCents,
    currency,
    bankName.value,
    bankAccount.value,
    reference.value || null,
    notes.value || null,
    adminUserId || null,
  );
  const saved = db.prepare(`
    SELECT id, remitted_on, amount_cents, currency, type_code, bank_name, bank_account, reference, notes, created_at
    FROM remittances WHERE id = ?
  `).get(result.lastInsertRowid);
  return { remittance: presentRemittance(saved, optionMapFor(loadCharges(db), [])) };
}

export function deleteRemittance(db, rawId) {
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) return fail("Remittance not found", 404);
  const saved = db.prepare(`
    SELECT id, remitted_on, amount_cents, currency, type_code, bank_name, bank_account, reference, notes, created_at
    FROM remittances WHERE id = ?
  `).get(id);
  if (!saved) return fail("Remittance not found", 404);
  db.prepare("DELETE FROM remittances WHERE id = ?").run(id);
  const options = optionMapFor([], [{ type_code: saved.type_code }]);
  return { remittance: presentRemittance(saved, options) };
}
