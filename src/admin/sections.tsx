import { Fragment, forwardRef, useEffect, useImperativeHandle, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Finance } from "./Finance";
import { Pencil, Ticket, UserPlus } from "lucide-react";
import { formatFeePercentInput, formatFeePesoInput } from "../../server/convenience-fee.js";
import { previewTemplate, smsCreditCount } from "../../server/templates.js";

const field = "rounded-[10px] border border-[#D9D5CF] bg-white px-3 py-2.5 text-sm font-normal text-[#141416]";
const labelClass = "flex flex-col gap-1 text-[13px] font-semibold text-[#3A3A40]";
const buttonClass = "rounded-full bg-[#D0202E] px-4 py-2.5 text-sm font-bold text-white disabled:bg-[#E4A0A6]";
const iconButton = "inline-flex h-8 w-8 items-center justify-center rounded-full text-[#A8131F] hover:bg-[#F5E8E9] disabled:opacity-40";

type Product = { code: string; name: string; allows_installment: number; currency: string };
type Template = { id: number; name: string; channel: "email" | "sms"; subject: string | null; body: string; system_key: string | null };
type Schedule = {
  id: number;
  name: string;
  template_id: number;
  template_name: string;
  channel: string;
  trigger: string;
  days_offset: number;
  start_on: string | null;
  send_time: string;
  frequency: string;
  ends_on: string | null;
  ends_after: number | null;
  audience: string;
  enabled: number;
  system_key: string | null;
};
type Coupon = {
  id: number;
  code: string;
  discount_type: string;
  discount_value: number;
  currency: string | null;
  ticket_code: string | null;
  email: string | null;
  usage_limit: number | null;
  usage_count: number;
  expires_on: string | null;
};
type Member = {
  id: number;
  fullName: string;
  email: string;
  mobile: string;
  chapter: string;
  category: string;
  businessName: string;
  ticketType: string;
  regStatus: "updated" | "delayed" | "cancelled";
  country: string;
  goldClub: boolean;
  sponsors2026: number | null;
  sponsorsAugDec2026: number | null;
  sponsorDataAsOf: string;
  goldReward: string;
  trainingRole?: string;
  registeredAt?: string;
  registrationReference?: string | null;
};
type MemberRegisterQuote = {
  productCode: string;
  productName: string;
  currency: "PHP" | "USD";
  paymentPlan: string;
  allowsInstallment: boolean;
  goldReward: string;
  listCents: number;
  totalCents: number;
  dueTodayCents: number;
  discountCents: number;
  appliedRate?: string;
  appliedLabel?: string;
  rows?: { label: string; dueOn: string | null; amountCents: number }[];
};
type MemberRegisterProduct = {
  code: string;
  name: string;
  currency: "PHP" | "USD";
  allowsInstallment: boolean;
  inSalesWindow: boolean;
  salesStart: string;
  salesEnd: string;
  full: MemberRegisterQuote | null;
  installment: MemberRegisterQuote | null;
  installmentJan15: MemberRegisterQuote | null;
};
type MemberRegisterOptions = {
  member: Member;
  registration: { reference: string; balanceCents: number; plan: string; tierName: string } | null;
  defaultProductCode: string;
  goldReward: string;
  today: string;
  products: MemberRegisterProduct[];
};
type MessageTag = { id: number; slug: string; label: string; color: string; managed?: boolean };
type MessageGroup = { id: number; name: string; sources: "members" | "registrations" | "both"; tagIds: number[] };
type MessageBlast = {
  id: number;
  channel: "email" | "sms";
  groupId: number | null;
  audience: { sources?: string; tagIds?: number[]; groupName?: string | null; eligible?: number; missingContact?: number };
  templateId: number | null;
  subject: string | null;
  body: string;
  status: string;
  total: number;
  sent: number;
  failed: number;
  skipped: number;
  createdAt: string;
  completedAt: string | null;
  error: string | null;
};
type BlastDelivery = {
  id: number;
  source: string;
  sourceId: number;
  fullName: string;
  contact: string;
  status: string;
  providerId: string | null;
  error: string | null;
  sentAt: string | null;
};
type AudiencePreview = {
  eligible: number;
  missingContact: number;
  total: number;
  sample: { fullName: string; contact: string; source: string }[];
};

const goldRewards = [
  { value: "GOLD_FREE", label: "Free" },
  { value: "GOLD_50", label: "50" },
  { value: "GOLD_3000", label: "3,000" },
];
type Payment = { label: string; dueOn: string; amountCents: number; amountPaidCents?: number; status: "paid" | "due" | "upcoming" | "covered" | "closed" };
type LedgerTransaction = {
  at: string;
  provider: string;
  channel: string;
  status: string;
  amountCents: number;
  reference: string;
  gateway: string;
  recorded: boolean;
};
type Registration = {
  reference: string;
  status: string;
  registeredOn?: string;
  createdAt?: string | null;
  paidAt?: string | null;
  attendee: { fullName: string; email: string; mobile: string; business?: string; industry?: string; chapter?: string };
  tierName: string;
  plan: string;
  currency: "PHP" | "USD";
  totalCents: number;
  balanceCents: number;
  planStatus: string;
  late?: boolean;
  qrReady: boolean;
  payments: Payment[];
  transactions?: LedgerTransaction[];
};

async function api(path: string, options: RequestInit = {}) {
  const response = await fetch(path, {
    credentials: "include",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || "Request failed");
  return payload;
}

const tableClass = "w-full min-w-[760px] border-collapse text-left text-sm";
const thClass = "whitespace-nowrap px-3 py-2.5 text-[12px] font-semibold text-[#5C5C63]";
const tdClass = "border-t border-[#F0EDE8] px-3 py-3 align-middle";
const linkButton = "font-semibold text-[#A8131F]";
const ghostButton = "rounded-full border border-[#D9D5CF] bg-white px-4 py-2.5 text-sm font-semibold text-[#3A3A40]";

function money(cents: number, currency: "PHP" | "USD") {
  const amount = (cents / 100).toLocaleString(currency === "USD" ? "en-US" : "en-PH", { maximumFractionDigits: 0 });
  return currency === "USD" ? `USD ${amount}` : `₱${amount}`;
}

function matches(query: string, parts: Array<string | number | null | undefined>) {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return parts.filter((part) => part !== null && part !== undefined && String(part) !== "").join(" ").toLowerCase().includes(needle);
}

function titleCase(value: string) {
  return value.replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function pesoInput(cents: number) {
  return (cents / 100).toLocaleString("en-US", { maximumFractionDigits: 2, useGrouping: false });
}

function formatDateTime(value?: string | null) {
  if (!value) return "";
  const raw = String(value).trim();
  const date = raw.includes("T") ? new Date(raw) : new Date(`${raw.replace(" ", "T")}Z`);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Manila",
    month: "numeric",
    day: "numeric",
    year: "2-digit",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(date);
}

function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (value: string) => void; placeholder: string }) {
  return <input className={`${field} w-full`} value={value} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} />;
}

function DataTable({ columns, children, empty }: { columns: string[]; children: ReactNode; empty: string }) {
  return (
    <div className="overflow-x-auto rounded-[14px] border border-[#E4E1DC] bg-white">
      {empty ? <p className="m-0 px-3 py-4 text-sm text-[#5C5C63]">{empty}</p> : (
        <table className={tableClass}>
          <thead>
            <tr>{columns.map((column) => <th key={column} className={thClass}>{column}</th>)}</tr>
          </thead>
          <tbody>{children}</tbody>
        </table>
      )}
    </div>
  );
}

type DashboardData = {
  signups: {
    total: number;
    confirmed: number;
    unpaidHold: number;
    cancelled: number;
    firstMovers: number;
    firstMoversFullyPaid: number;
    firstMoversInstallment: number;
    firstMoversCancelled: number;
    firstMoverPercent: number | null;
  };
  tickets: { code: string; name: string; currency: "PHP" | "USD"; signups: number; unpaidHold: number; cancelled: number; fullyPaid: number; fullyPaidCents: number; installmentSeats: number; installmentCents: number; collectedCents: number; bookedCents: number }[];
  plans: { payInFull: number; installment: number; fullyPaid: number; owing: number };
  delayed: { count: number; percent: number | null };
  money: { currency: "PHP" | "USD"; collectedCents: number; outstandingCents: number }[];
  byDay: { day: string; signups: number }[];
  dueSoon: { through: string; rows: { currency: "PHP" | "USD"; count: number; cents: number }[] };
  roster: { goldClub: number };
  paymentMethods: {
    channel: string;
    label: string;
    currency: string;
    count: number;
    cents: number;
    methods: { code: string; label: string; count: number; cents: number }[];
  }[];
};

const chartColors = { updated: "#141416", delayed: "#D0202E", cancelled: "#B7B3AD", confirmed: "#D0202E", track: "#F0EDE8", installment: "#FF4D5A" };

function share(value: number | null) {
  return value === null ? "—" : `${value}%`;
}

function shortDate(iso: string) {
  const [year, month, day] = iso.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1, day)));
}

function utcDate(iso: string) {
  const [year, month, day] = iso.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

function addIsoDays(iso: string, days: number) {
  const date = utcDate(iso);
  if (Number.isNaN(date.getTime())) return iso;
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function manilaToday() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Manila",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date()).map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function startOfWeek(iso: string) {
  const day = utcDate(iso).getUTCDay();
  return addIsoDays(iso, day === 0 ? -6 : 1 - day);
}

function monthShort(iso: string) {
  return new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" }).format(utcDate(iso));
}

const signupRanges = [
  ["all", "All"],
  ["week", "This week"],
  ["last-week", "Last week"],
  ["7", "7 days"],
  ["30", "30 days"],
  ["month", "This month"],
  ["last-month", "Last month"],
] as const;

type SignupRange = (typeof signupRanges)[number][0] | "custom";

function signupRangeBounds(preset: SignupRange, today: string, first: string, last: string, customFrom: string, customTo: string) {
  if (preset === "week") return { from: startOfWeek(today), to: today };
  if (preset === "last-week") {
    const from = addIsoDays(startOfWeek(today), -7);
    return { from, to: addIsoDays(from, 6) };
  }
  if (preset === "7") return { from: addIsoDays(today, -6), to: today };
  if (preset === "30") return { from: addIsoDays(today, -29), to: today };
  if (preset === "month") return { from: `${today.slice(0, 7)}-01`, to: today };
  if (preset === "last-month") {
    const end = addIsoDays(`${today.slice(0, 7)}-01`, -1);
    return { from: `${end.slice(0, 7)}-01`, to: end };
  }
  if (preset === "custom") {
    const from = customFrom || first;
    const to = customTo || last;
    return from <= to ? { from, to } : { from: to, to: from };
  }
  return { from: first, to: last };
}

function daysInRange(from: string, to: string) {
  const days: string[] = [];
  let cursor = from;
  while (cursor <= to && days.length < 400) {
    days.push(cursor);
    const next = addIsoDays(cursor, 1);
    if (next <= cursor) break;
    cursor = next;
  }
  return days;
}

function Peso({ cents }: { cents: number }) {
  const amount = (cents / 100).toLocaleString("en-PH", { maximumFractionDigits: 0 });
  return (
    <span>
      <span className="font-sans font-semibold" style={{ fontStretch: "100%" }}>₱</span>
      {amount}
    </span>
  );
}

function Kpi({ label, value, note, accent }: { label: string; value: ReactNode; note: string; accent?: boolean }) {
  return (
    <article className="rounded-[14px] border border-[#E4E1DC] bg-white p-4">
      <p className="m-0 text-[12px] font-semibold uppercase tracking-[0.04em] text-[#5C5C63]">{label}</p>
      <p className={`m-0 mt-2 font-archivo text-[34px] font-extrabold leading-none ${accent ? "text-[#D0202E]" : ""}`}>{value}</p>
      <p className="m-0 mt-2 min-h-5 text-[13px] text-[#5C5C63]">{note}</p>
    </article>
  );
}

function Panel({ title, children, className = "" }: { title: string; children: ReactNode; className?: string }) {
  return (
    <section className={`flex flex-col gap-4 rounded-[14px] border border-[#E4E1DC] bg-white p-4 ${className}`}>
      <h2 className="m-0 text-[15px] font-bold">{title}</h2>
      {children}
    </section>
  );
}

function Donut({ slices, center, caption }: { slices: { label: string; value: number; color: string }[]; center: string; caption: string }) {
  const total = slices.reduce((sum, slice) => sum + slice.value, 0);
  const radius = 42;
  const circumference = 2 * Math.PI * radius;
  let cursor = 0;
  const arcs = total === 0 ? [] : slices.filter((slice) => slice.value > 0).map((slice) => {
    const length = (slice.value / total) * circumference;
    const arc = { ...slice, length, offset: cursor };
    cursor += length;
    return arc;
  });
  return (
    <div className="flex flex-wrap items-center gap-5">
      <svg viewBox="0 0 120 120" className="h-36 w-36 shrink-0" role="img" aria-label={caption}>
        <circle cx="60" cy="60" r={radius} fill="none" stroke={chartColors.track} strokeWidth="14" />
        {arcs.length === 1 ? <circle cx="60" cy="60" r={radius} fill="none" stroke={arcs[0].color} strokeWidth="14" /> : arcs.map((arc) => (
          <circle
            key={arc.label}
            cx="60"
            cy="60"
            r={radius}
            fill="none"
            stroke={arc.color}
            strokeWidth="14"
            strokeDasharray={`${arc.length} ${circumference - arc.length}`}
            strokeDashoffset={-arc.offset}
            transform="rotate(-90 60 60)"
          />
        ))}
        <text x="60" y="58" textAnchor="middle" fill="#141416" fontSize="22" fontWeight="800">{center}</text>
        <text x="60" y="74" textAnchor="middle" fill="#5C5C63" fontSize="10">{caption}</text>
      </svg>
      <ul className="m-0 flex list-none flex-col gap-2 p-0 text-sm">
        {slices.map((slice) => (
          <li key={slice.label} className="flex items-center justify-between gap-4">
            <span className="flex items-center gap-2"><span className="h-2.5 w-2.5 rounded-full" style={{ background: slice.color }} />{slice.label}</span>
            <span className="font-semibold">{slice.value}{total ? ` · ${Math.round((slice.value / total) * 100)}%` : ""}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function StackedBars({ rows }: { rows: { label: string; detail: string; parts: { value: number; color: string; name: string }[] }[] }) {
  const max = Math.max(...rows.map((row) => row.parts.reduce((sum, part) => sum + part.value, 0)), 1);
  return (
    <div className="flex flex-col gap-3">
      {rows.map((row) => (
        <div key={row.label}>
          <div className="mb-1 flex items-baseline justify-between gap-3 text-sm">
            <span>{row.label}</span>
            <span className="text-right text-[#5C5C63]">{row.detail}</span>
          </div>
          <div className="flex h-3 overflow-hidden rounded-full bg-[#F0EDE8]" role="img" aria-label={`${row.label}: ${row.detail}`}>
            {row.parts.map((part) => (
              <span key={part.name} className="h-3" style={{ width: `${(part.value / max) * 100}%`, background: part.color }} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function paymentCount(count: number) {
  if (!count) return "No payments";
  return count === 1 ? "1 payment" : `${count} payments`;
}

function currencyName(currency: string) {
  if (currency === "PHP") return "Pesos";
  if (currency === "USD") return "US dollars";
  return currency;
}

function MethodAmount({ cents, currency }: { cents: number; currency: string }) {
  if (currency === "PHP") return <Peso cents={cents} />;
  if (currency === "USD") return <>{money(cents, "USD")}</>;
  const amount = (cents / 100).toLocaleString("en-US", { maximumFractionDigits: 0 });
  return <>{currency} {amount}</>;
}

function MethodRow({ label, detail, summary, cents, max, nested }: { label: string; detail: ReactNode; summary: string; cents: number; max: number; nested?: boolean }) {
  const width = max > 0 ? Math.max(cents > 0 ? 2 : 0, Math.round((cents / max) * 100)) : 0;
  return (
    <div className={nested ? "pl-4" : ""}>
      <div className="mb-1 flex items-baseline justify-between gap-3 text-sm">
        <span className={`min-w-0 ${nested ? "" : "font-semibold"}`}>{label}</span>
        <span className="shrink-0 text-right text-[#5C5C63]">{detail}</span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-[#F0EDE8]" role="img" aria-label={summary}>
        <div className={`h-2 rounded-full ${nested ? "bg-[#FF4D5A]" : "bg-[#D0202E]"}`} style={{ width: `${width}%` }} />
      </div>
    </div>
  );
}

const dateField = "rounded-[10px] border border-[#D9D5CF] bg-white px-2 py-1.5 text-[13px] font-normal text-[#141416]";

function SignupDateChart({ days }: { days: { day: string; signups: number }[] }) {
  const today = manilaToday();
  const sorted = [...days].sort((left, right) => left.day.localeCompare(right.day));
  const first = sorted[0]?.day || today;
  const last = sorted.at(-1)?.day || today;
  const [preset, setPreset] = useState<SignupRange>("all");
  const [customFrom, setCustomFrom] = useState(first);
  const [customTo, setCustomTo] = useState(last);
  const range = signupRangeBounds(preset, today, first, last, customFrom, customTo);
  const counts = new Map(days.map((day) => [day.day, day.signups]));
  const rows = daysInRange(range.from, range.to).map((day) => ({ day, signups: counts.get(day) || 0 }));
  const total = rows.reduce((sum, row) => sum + row.signups, 0);
  const max = Math.max(...rows.map((row) => row.signups), 1);
  const roomy = rows.length > 0 && rows.length <= 10;
  const rangeLabel = range.from === range.to ? shortDate(range.from) : `${shortDate(range.from)} – ${shortDate(range.to)}`;
  const latest = last > today ? last : today;

  function chooseCustom(from: string, to: string) {
    if (!from || !to) return;
    setCustomFrom(from);
    setCustomTo(to);
    setPreset("custom");
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-1.5">
        {signupRanges.map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={`rounded-full px-3 py-1 text-[12px] font-semibold ${preset === id ? "bg-[#141416] text-white" : "bg-[#F6F4F1] text-[#3A3A40]"}`}
            onClick={() => setPreset(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-[12px] font-semibold text-[#3A3A40]">
          From
          <input
            className={dateField}
            type="date"
            value={range.from}
            max={range.to || latest}
            onChange={(event) => chooseCustom(event.target.value, event.target.value > range.to ? event.target.value : range.to)}
          />
        </label>
        <label className="flex flex-col gap-1 text-[12px] font-semibold text-[#3A3A40]">
          To
          <input
            className={dateField}
            type="date"
            value={range.to}
            min={range.from}
            max={latest}
            onChange={(event) => chooseCustom(event.target.value < range.from ? event.target.value : range.from, event.target.value)}
          />
        </label>
        <p className="m-0 pb-1.5 text-[13px] text-[#5C5C63]">{total} {total === 1 ? "signup" : "signups"} · {rangeLabel}</p>
      </div>
      {(days.length === 0 && preset === "all") || rows.length === 0 ? <p className="m-0 text-sm text-[#5C5C63]">Confirmed signups will show here by date.</p> : (
        <div className="overflow-x-auto" role="img" aria-label={`${total} signups from ${rangeLabel}`}>
          <div
            className="flex min-w-full items-end gap-1"
            style={{ width: `max(100%, ${rows.length * (roomy ? 52 : 32)}px)` }}
          >
            {rows.map((row, index) => {
              const showMonth = index === 0 || row.day.slice(0, 7) !== rows[index - 1].day.slice(0, 7);
              const height = row.signups === 0 ? 0 : Math.max(8, Math.round((row.signups / max) * 100));
              const caption = `${shortDate(row.day)}, ${row.signups} ${row.signups === 1 ? "signup" : "signups"}`;
              return (
                <div key={row.day} className="flex min-w-0 flex-1 flex-col items-center gap-1" title={caption}>
                  <span className="h-4 text-[11px] font-semibold leading-4">{row.signups || ""}</span>
                  <div className="flex h-28 w-full items-end rounded-t-[6px] bg-[#F6F4F1]" aria-hidden="true">
                    <div className="w-full rounded-t-[6px] bg-[#D0202E]" style={{ height: `${height}%` }} />
                  </div>
                  {roomy ? (
                    <span className="text-center text-[11px] leading-tight text-[#5C5C63]">{shortDate(row.day)}</span>
                  ) : (
                    <>
                      <span className="text-[11px] font-medium leading-none text-[#141416]">{Number(row.day.slice(8, 10))}</span>
                      <span className="h-3 text-[10px] leading-none text-[#5C5C63]">{showMonth ? monthShort(row.day) : ""}</span>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function seatLabel(count: number) {
  return count === 1 ? "1 seat" : `${count} seats`;
}

function TicketAmount({ cents, currency }: { cents: number; currency: "PHP" | "USD" }) {
  if (currency === "PHP") return <Peso cents={cents} />;
  return <>{money(cents, currency)}</>;
}

function TicketSplit({ ticket }: { ticket: DashboardData["tickets"][number] }) {
  if (!ticket.signups && !ticket.cancelled && !ticket.unpaidHold) {
    return (
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="font-semibold">{ticket.name}</span>
        <span className="text-[#5C5C63]">No seats yet</span>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="m-0 text-sm font-bold">{ticket.name}</h3>
        <p className="m-0 text-right text-[13px] text-[#5C5C63]">{ticket.signups} paid{ticket.unpaidHold ? ` · ${ticket.unpaidHold} unpaid / on hold` : ""}</p>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div className="rounded-[10px] border border-[#E4E1DC] px-3 py-2">
          <p className="m-0 text-[11px] font-semibold uppercase tracking-[0.04em] text-[#5C5C63]">Full paid</p>
          <p className="m-0 mt-1 font-archivo text-[22px] font-extrabold leading-none"><TicketAmount cents={ticket.fullyPaidCents} currency={ticket.currency} /></p>
          <p className="m-0 mt-1 text-[13px] text-[#5C5C63]">{seatLabel(ticket.fullyPaid)}</p>
        </div>
        <div className="rounded-[10px] border border-[#E4E1DC] px-3 py-2">
          <p className="m-0 text-[11px] font-semibold uppercase tracking-[0.04em] text-[#5C5C63]">Installments</p>
          <p className="m-0 mt-1 font-archivo text-[22px] font-extrabold leading-none"><TicketAmount cents={ticket.installmentCents} currency={ticket.currency} /></p>
          <p className="m-0 mt-1 text-[13px] text-[#5C5C63]">{seatLabel(ticket.installmentSeats)}</p>
        </div>
      </div>
    </div>
  );
}

async function fetchRegistrationPoster() {
  const response = await fetch("/api/admin/registration-poster.jpg", { credentials: "include" });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload.error || "Could not load the registration poster");
  }
  const blob = await response.blob();
  const header = response.headers.get("content-disposition") || "";
  const matched = /filename="([^"]+)"/i.exec(header);
  return {
    blob,
    filename: matched?.[1] || "IBMC-2027-registration-update.jpg",
  };
}

function RegistrationPosterPanel({ onError }: { onError: (message: string) => void }) {
  const [revision, setRevision] = useState(() => Date.now());
  const [previewReady, setPreviewReady] = useState(false);
  const [busy, setBusy] = useState<"download" | "share" | "">("");
  const [note, setNote] = useState("");
  const [canShareFiles, setCanShareFiles] = useState(false);
  const filename = "IBMC-2027-registration-update.jpg";
  const previewSrc = `/api/admin/registration-poster.jpg?t=${revision}`;

  useEffect(() => {
    try {
      const probe = new File([new Uint8Array([0xff, 0xd8])], "probe.jpg", { type: "image/jpeg" });
      setCanShareFiles(Boolean(navigator.canShare?.({ files: [probe] })));
    } catch {
      setCanShareFiles(false);
    }
  }, []);

  function refreshPoster() {
    setNote("");
    setPreviewReady(false);
    setRevision(Date.now());
  }

  async function downloadPoster() {
    setBusy("download");
    setNote("");
    try {
      const poster = await fetchRegistrationPoster();
      const url = URL.createObjectURL(poster.blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = poster.filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setNote("Downloaded. Attach it in your group chat.");
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not download the poster");
    } finally {
      setBusy("");
    }
  }

  async function sharePoster() {
    setBusy("share");
    setNote("");
    try {
      const poster = await fetchRegistrationPoster();
      const file = new File([poster.blob], poster.filename, { type: "image/jpeg" });
      if (canShareFiles && navigator.canShare?.({ files: [file] })) {
        await navigator.share({
          files: [file],
          title: "IBMC 2027 Registration update",
          text: "IBMC 2027 registration update",
        });
        setNote("Shared.");
        return;
      }
      const url = URL.createObjectURL(poster.blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = poster.filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setNote("Download ready — attach the image in your group chat.");
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      onError(error instanceof Error ? error.message : "Could not share the poster");
    } finally {
      setBusy("");
    }
  }

  return (
    <Panel title="Registration poster">
      <p className="m-0 text-[13px] leading-normal text-[#5C5C63]">Live count poster for chapter group chats. Download or share the image as-is.</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={buttonClass} disabled={Boolean(busy)} onClick={() => { sharePoster().catch(() => undefined); }}>
          {busy === "share" ? "Sharing…" : canShareFiles ? "Share to chats" : "Download for chats"}
        </button>
        <button type="button" className={ghostButton} disabled={Boolean(busy)} onClick={() => { downloadPoster().catch(() => undefined); }}>
          {busy === "download" ? "Downloading…" : "Download JPG"}
        </button>
        <button type="button" className={ghostButton} disabled={Boolean(busy)} onClick={refreshPoster}>
          Refresh
        </button>
      </div>
      {note ? <p className="m-0 text-sm font-semibold">{note}</p> : null}
      {!previewReady ? <p className="m-0 text-sm text-[#5C5C63]">Rendering poster…</p> : null}
      <img
        key={previewSrc}
        src={previewSrc}
        alt="IBMC 2027 registration update poster"
        className={`w-full max-w-[800px] rounded-[12px] border border-[#E4E1DC] bg-[#F3F4F6] ${previewReady ? "" : "hidden"}`}
        onLoad={() => setPreviewReady(true)}
        onError={() => {
          setPreviewReady(false);
          onError("Could not load the registration poster");
        }}
      />
      {previewReady ? <p className="m-0 text-[12px] text-[#5C5C63]">{filename}</p> : null}
    </Panel>
  );
}

function Dashboard({ onError }: { onError: (message: string) => void }) {
  const [data, setData] = useState<DashboardData | null>(null);
  useEffect(() => { api("/api/admin/dashboard").then(setData).catch((error) => onError(error.message)); }, []);
  if (!data) return <p className="m-0 text-sm text-[#5C5C63]">Loading dashboard…</p>;
  const pesos = data.money.find((row) => row.currency === "PHP");
  const paidBreakdown = `${data.plans.fullyPaid} fully paid · ${data.plans.owing} installment`;
  const firstMoverNote = data.signups.firstMovers
    ? `${data.signups.firstMoversFullyPaid} fully paid · ${data.signups.firstMoversInstallment} installment`
    : (data.signups.firstMoversCancelled ? `${data.signups.firstMoversCancelled} cancelled` : "No paid first movers yet");
  const delayed = data.delayed || { count: 0, percent: null };
  return (
    <section className="flex flex-col gap-4">
      <h1 className="m-0 font-archivo text-[28px] font-extrabold">Dashboard</h1>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        <Kpi label="Paid signups" value={data.signups.confirmed} note={paidBreakdown} />
        <Kpi label="Unpaid / on hold" value={data.signups.unpaidHold} note="Registered, waiting on first payment" accent />
        <Kpi label="Fully paid" value={data.plans.fullyPaid} note={data.signups.confirmed ? `${Math.round((data.plans.fullyPaid / data.signups.confirmed) * 100)}% of paid` : "No paid signups yet"} />
        <Kpi label="First movers" value={data.signups.firstMovers} note={firstMoverNote} />
        <Kpi label="Delayed" value={share(delayed.percent)} note={`${delayed.count} of ${data.signups.confirmed} paid`} accent />
        <Kpi label="Collected" value={<Peso cents={pesos?.collectedCents ?? 0} />} note="Paid registrations, pesos" />
        <Kpi label="Still due" value={<Peso cents={pesos?.outstandingCents ?? 0} />} note={data.dueSoon.rows.length === 0 ? `Nothing due through ${shortDate(data.dueSoon.through)}` : data.dueSoon.rows.map((row) => `${money(row.cents, row.currency)} by ${shortDate(data.dueSoon.through)}`).join(" · ")} accent />
      </div>
      <Panel title="Signups by ticket">
        <p className="m-0 text-[13px] leading-normal text-[#5C5C63]">Paid seats only. Installment seats have paid at least the first amount but are not fully paid yet.</p>
        <div className="flex flex-col gap-4">
          {data.tickets.filter((ticket) => !ticket.code.startsWith("test")).map((ticket) => <TicketSplit key={ticket.code} ticket={ticket} />)}
        </div>
      </Panel>
      <Panel title="Payments by method">
        <p className="m-0 text-[13px] leading-normal text-[#5C5C63]">Recorded payments on confirmed registrations. A channel line is the sum of its methods. Bar lengths compare amounts in the same currency.</p>
        <div className="flex flex-col gap-4">
          {[...(data.paymentMethods ?? [])].sort((left, right) => {
            if (left.currency === right.currency) return 0;
            if (left.currency === "PHP") return -1;
            if (right.currency === "PHP") return 1;
            return left.currency.localeCompare(right.currency);
          }).map((channel, index, rows) => {
            const max = Math.max(...rows.filter((row) => row.currency === channel.currency).map((row) => row.cents), 1);
            const showCurrency = new Set(rows.map((row) => row.currency)).size > 1 && rows[index - 1]?.currency !== channel.currency;
            return (
              <div key={`${channel.channel}-${channel.currency}`} className="flex flex-col gap-2">
                {showCurrency ? <h3 className="m-0 text-[12px] font-semibold uppercase tracking-[0.04em] text-[#5C5C63]">{currencyName(channel.currency)}</h3> : null}
                <MethodRow
                  label={channel.label}
                  cents={channel.cents}
                  max={max}
                  summary={`${channel.label}, ${channel.currency} ${channel.cents / 100}, ${paymentCount(channel.count)}`}
                  detail={<><MethodAmount cents={channel.cents} currency={channel.currency} /> · {paymentCount(channel.count)}</>}
                />
                {channel.methods.map((method) => (
                  <MethodRow
                    key={method.code}
                    nested
                    label={method.label}
                    cents={method.cents}
                    max={max}
                    summary={`${method.label}, ${channel.currency} ${method.cents / 100}, ${paymentCount(method.count)}`}
                    detail={<><MethodAmount cents={method.cents} currency={channel.currency} /> · {paymentCount(method.count)}</>}
                  />
                ))}
              </div>
            );
          })}
        </div>
      </Panel>
      <div className="grid items-start gap-3 lg:grid-cols-5">
        <Panel className="lg:col-span-2" title="Payments">
          <Donut
            slices={[
              { label: "Fully paid", value: data.plans.fullyPaid, color: chartColors.updated },
              { label: "Still owing", value: data.plans.owing, color: chartColors.delayed },
            ]}
            center={String(data.signups.confirmed)}
            caption="Paid"
          />
          <StackedBars rows={[
            ...data.money.map((row) => ({
              label: row.currency === "USD" ? "US dollars" : "Pesos",
              detail: `${money(row.collectedCents, row.currency)} collected · ${money(row.outstandingCents, row.currency)} still due`,
              parts: [
                { value: row.collectedCents, color: chartColors.confirmed, name: "collected" },
                { value: row.outstandingCents, color: chartColors.cancelled, name: "still due" },
              ],
            })),
            {
              label: "Plan",
              detail: `${data.plans.payInFull} pay in full · ${data.plans.installment} installment`,
              parts: [
                { value: data.plans.payInFull, color: chartColors.updated, name: "pay in full" },
                { value: data.plans.installment, color: chartColors.installment, name: "installment" },
              ],
            },
          ]} />
        </Panel>
        <Panel className="lg:col-span-3" title="Signups by date">
          <SignupDateChart days={data.byDay} />
        </Panel>
      </div>
      <RegistrationPosterPanel onError={onError} />
    </section>
  );
}

function CheckIn({ onError }: { onError: (message: string) => void }) {
  const [token, setToken] = useState("");
  const [result, setResult] = useState("");
  const [duplicate, setDuplicate] = useState(false);
  const [busy, setBusy] = useState(false);

  async function scan(override = false) {
    setBusy(true);
    setResult("");
    if (!override) setDuplicate(false);
    try {
      const response = await fetch("/api/admin/passes/check-in", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, override }),
      });
      const payload = await response.json();
      if (response.status === 409) {
        setDuplicate(true);
        setResult(payload.pass ? `${payload.pass.fullName} · ${payload.pass.reference} was already scanned.` : "This ticket was already scanned.");
        return;
      }
      if (!response.ok) throw new Error(payload.error || "This QR ticket isn't valid.");
      setDuplicate(false);
      setResult(`${payload.result === "override" ? "Override admitted" : "Admitted"} ${payload.pass.fullName} · ${payload.pass.reference}`);
      setToken("");
    } catch (error) {
      onError(error instanceof Error ? error.message : "Check-in failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="flex max-w-[520px] flex-col gap-3">
      <h1 className="m-0 font-archivo text-[28px] font-extrabold">Check-in</h1>
      <p className="m-0 text-sm text-[#5C5C63]">Paste the pass link or token. A second scan needs an override.</p>
      <form className="flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); scan(false); }}>
        <input className={field} value={token} placeholder="Pass link or token" onChange={(event) => setToken(event.target.value)} />
        <div className="flex gap-2">
          <button type="submit" className={buttonClass} disabled={busy || !token.trim()}>Admit</button>
          {duplicate ? <button type="button" className={ghostButton} disabled={busy} onClick={() => scan(true)}>Override</button> : null}
        </div>
      </form>
      {result ? <p className="m-0 text-sm font-semibold">{result}</p> : null}
    </section>
  );
}

type AdminAccount = {
  id: number;
  email: string;
  role: "super" | "admin";
  authenticator: boolean;
  createdAt: string;
};

function Admins({ onError }: { onError: (message: string) => void }) {
  const [rows, setRows] = useState<AdminAccount[]>([]);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [adding, setAdding] = useState(false);
  async function load() { setRows(await api("/api/admin/admins")); }
  useEffect(() => { load().catch((error) => onError(error.message)); }, []);
  async function save(event: FormEvent) {
    event.preventDefault();
    onError("");
    setAdding(true);
    try {
      await api("/api/admin/admins", { method: "POST", body: JSON.stringify({ email, password }) });
      setEmail("");
      setPassword("");
      await load();
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not add the admin");
    } finally {
      setAdding(false);
    }
  }
  return (
    <section className="flex flex-col gap-3">
      <h1 className="m-0 font-archivo text-[28px] font-extrabold">Admins</h1>
      <p className="m-0 max-w-[640px] text-sm leading-normal text-[#5C5C63]">People you add can use every section except this one. They set up an authenticator code the first time they sign in.</p>
      <form className="flex flex-wrap items-end gap-3 rounded-[14px] border border-[#E4E1DC] bg-white p-4" onSubmit={save}>
        <Field label="Email"><input className={field} type="email" required autoComplete="off" value={email} onChange={(event) => setEmail(event.target.value)} /></Field>
        <Field label="Password"><input className={field} type="password" required minLength={8} autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} /></Field>
        <button type="submit" className={buttonClass} disabled={adding}>{adding ? "Adding" : "Add admin"}</button>
        <p className="m-0 w-full text-[13px] text-[#5C5C63]">Use at least 8 characters. This person is an admin, not a super admin.</p>
      </form>
      <DataTable columns={["Email", "Access", "Authenticator", "Added"]} empty={rows.length === 0 ? "No admins yet." : ""}>
        {rows.map((row) => (
          <tr key={row.id}>
            <td className={`${tdClass} font-semibold`}>{row.email}</td>
            <td className={tdClass}>{row.role === "super" ? "Super admin" : "Admin"}</td>
            <td className={tdClass}>{row.authenticator ? "Ready" : "Waiting for first sign-in"}</td>
            <td className={tdClass}>{row.createdAt?.slice(0, 10) || ""}</td>
          </tr>
        ))}
      </DataTable>
    </section>
  );
}

export function AdminSections() {
  const [section, setSection] = useState("Dashboard");
  const [error, setError] = useState("");
  const [role, setRole] = useState<"super" | "admin" | "">("");
  const [focusReference, setFocusReference] = useState<string | null>(null);
  const [focusMemberId, setFocusMemberId] = useState<number | null>(null);
  useEffect(() => {
    api("/api/admin/me").then((me) => setRole(me.role === "super" ? "super" : "admin")).catch(() => setRole("admin"));
  }, []);
  const sections = ["Dashboard", "Finance", "Registrations", "Check-in", "Coupons", "Schedule", "Templates", "Messaging", "Members", "Chapters", "Settings", ...(role === "super" ? ["Admins"] : [])];
  return (
    <div className="flex flex-col gap-5">
      <nav className="flex flex-wrap gap-2">
        {sections.map((item) => (
          <button
            key={item}
            type="button"
            className={`rounded-full px-4 py-2 text-sm font-semibold ${section === item ? "bg-[#141416] text-white" : "bg-white text-[#3A3A40]"}`}
            onClick={() => { setSection(item); setError(""); }}
          >
            {item}
          </button>
        ))}
      </nav>
      {error ? <p className="m-0 text-sm text-[#A8131F]">{error}</p> : null}
      {section === "Dashboard" ? <Dashboard onError={setError} /> : null}
      {section === "Finance" ? <Finance onError={setError} /> : null}
      {section === "Registrations" ? <Registrations onError={setError} focusReference={focusReference} onFocused={() => setFocusReference(null)} /> : null}
      {section === "Check-in" ? <CheckIn onError={setError} /> : null}
      {section === "Coupons" ? <Coupons onError={setError} /> : null}
      {section === "Schedule" ? <Schedules onError={setError} /> : null}
      {section === "Templates" ? <Templates onError={setError} /> : null}
      {section === "Messaging" ? <Messaging onError={setError} /> : null}
      {section === "Members" ? (
        <Members
          onError={setError}
          focusMemberId={focusMemberId}
          onFocusedMember={() => setFocusMemberId(null)}
          onOpenRegistration={(reference) => { setFocusReference(reference); setSection("Registrations"); }}
        />
      ) : null}
      {section === "Chapters" ? (
        <Chapters
          onError={setError}
          onOpenRegistration={(reference) => { setFocusReference(reference); setSection("Registrations"); }}
          onEditMember={(id) => { setFocusMemberId(id); setSection("Members"); }}
        />
      ) : null}
      {section === "Settings" ? <PaymentSettingsScreen role={role} onError={setError} /> : null}
      {section === "Admins" && role === "super" ? <Admins onError={setError} /> : null}
    </div>
  );
}

const emptyRegistration = { fullName: "", email: "", mobile: "", business: "", industry: "", chapter: "", productCode: "first_mover", paymentPlan: "full" };

function registrationListStatus(row: Registration) {
  if (row.status === "cancelled") return "cancelled";
  if (row.balanceCents === 0) return "fully_paid";
  if (!row.paidAt) return "pending";
  if (row.late) return "late";
  return "active";
}

function registrationStatusLabel(row: Registration) {
  const status = registrationListStatus(row);
  if (status === "fully_paid") return "Fully paid";
  if (status === "cancelled") return "Cancelled";
  if (status === "pending") return "Pending";
  if (status === "late") return "Late";
  return "Active";
}

function planPlace(row: Registration) {
  if (row.status === "cancelled") return "This registration is cancelled.";
  const total = row.payments.length;
  const paidCount = row.payments.filter((item) => item.status === "paid").length;
  const due = row.payments.find((item) => item.status === "due");
  if (!due && row.balanceCents === 0) return `Paid in full. ${paidCount} of ${total} payments are complete.`;
  if (due) return `Payment ${paidCount + 1} of ${total} is due. ${money(row.balanceCents, row.currency)} is still left.`;
  return `${paidCount} of ${total} payments are recorded. ${money(row.balanceCents, row.currency)} is still left.`;
}

const emptyBankPayment = {
  bankReference: "",
  paidOn: "",
  amountReceived: "",
  notes: "",
  sendEmail: true,
  shareReference: false,
};

function BankPaymentDialog({
  row,
  onClose,
  onSaved,
}: {
  row: Registration | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState(emptyBankPayment);
  const due = row?.payments.find((item) => item.status === "due") || null;
  const remaining = due ? due.amountCents - (due.amountPaidCents || 0) : 0;
  const step = row && due ? row.payments.indexOf(due) + 1 : 0;

  useEffect(() => {
    if (!row || !due) {
      setConfirm(false);
      setBusy(false);
      setError("");
      setDraft(emptyBankPayment);
      return;
    }
    setConfirm(false);
    setBusy(false);
    setError("");
    setDraft({
      bankReference: "",
      paidOn: manilaToday(),
      amountReceived: pesoInput(remaining),
      notes: "",
      sendEmail: true,
      shareReference: false,
    });
  }, [row?.reference, due?.label, remaining]);

  if (!row || !due || remaining <= 0) return null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!row || !confirm) return;
    setBusy(true);
    setError("");
    try {
      const amountText = draft.amountReceived.trim();
      const amountReceivedCents = amountText === "" ? null : Math.round(Number(amountText) * 100);
      if (amountText !== "" && (!Number.isFinite(amountReceivedCents) || (amountReceivedCents ?? 0) < 0)) {
        throw new Error("Amount received must be a valid number.");
      }
      await api(`/api/admin/registrations/${row.reference}/payments`, {
        method: "POST",
        body: JSON.stringify({
          bankReference: draft.bankReference.trim(),
          paidOn: draft.paidOn,
          amountReceivedCents,
          notes: draft.notes.trim(),
          sendEmail: draft.sendEmail,
          shareReference: draft.shareReference,
        }),
      });
      onSaved();
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "Could not record the payment");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#141416]/45 px-4" role="dialog" aria-modal="true" aria-labelledby="bank-payment-title">
      <form className="max-h-[90vh] w-full max-w-[520px] overflow-y-auto rounded-[16px] border border-[#E4E1DC] bg-[#FDFCFA] p-5 shadow-[0_18px_50px_rgba(20,20,22,0.18)]" onSubmit={submit}>
        <p className="m-0 text-xs font-bold tracking-[0.16em] text-[#A8131F] uppercase">IBMC 2027 · Bank payment</p>
        <h2 id="bank-payment-title" className="m-0 mt-2 font-archivo text-[26px] leading-tight font-extrabold">Record a bank payment?</h2>
        <p className="m-0 mt-2 text-sm leading-normal text-[#5C5C63]">
          Records payment {step} of {row.payments.length} for {row.attendee.fullName}, the same way as the opening bank payment.
        </p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <Field label="Bank reference">
            <input
              className={field}
              required
              value={draft.bankReference}
              onChange={(event) => setDraft({ ...draft, bankReference: event.target.value })}
              placeholder="Deposit / transfer reference"
            />
          </Field>
          <Field label="Date paid">
            <input className={field} type="date" value={draft.paidOn} onChange={(event) => setDraft({ ...draft, paidOn: event.target.value })} />
          </Field>
          <Field label="Amount received">
            <input
              className={field}
              inputMode="decimal"
              value={draft.amountReceived}
              onChange={(event) => setDraft({ ...draft, amountReceived: event.target.value })}
              placeholder={pesoInput(remaining)}
            />
          </Field>
          <Field label="Notes">
            <input
              className={field}
              value={draft.notes}
              onChange={(event) => setDraft({ ...draft, notes: event.target.value })}
              placeholder="Optional bank details"
            />
          </Field>
        </div>
        <div className="mt-3 rounded-[12px] border border-[#E4E1DC] bg-white px-3 py-3 text-sm text-[#3A3A40]">
          <p className="m-0 font-semibold">{row.reference} · {row.tierName}</p>
          <p className="m-0 mt-1">
            Payment {step} of {row.payments.length} · {due.label} · {money(remaining, row.currency)}
          </p>
          <p className="m-0 mt-1 text-[13px] text-[#5C5C63]">
            {row.balanceCents - remaining > 0
              ? `${money(row.balanceCents - remaining, row.currency)} remains on the plan.`
              : "The ticket is paid in full with this payment."}
          </p>
          <p className="m-0 mt-1 text-[13px] text-[#5C5C63]">
            Settlement uses the schedule amount above. Amount received is kept in the payment notes for audit.
          </p>
        </div>
        <label className="mt-3 flex items-start gap-2 text-sm font-semibold">
          <input type="checkbox" className="mt-0.5 h-5 w-5 accent-[#D0202E]" checked={draft.shareReference} onChange={(event) => setDraft({ ...draft, shareReference: event.target.checked })} />
          <span>Shared bank reference. This deposit reference is already used on another payment.</span>
        </label>
        <label className="mt-3 flex items-center gap-2 text-sm font-semibold">
          <input type="checkbox" className="h-5 w-5 accent-[#D0202E]" checked={draft.sendEmail} onChange={(event) => setDraft({ ...draft, sendEmail: event.target.checked })} />
          Send payment confirmation / entry pass email
        </label>
        <label className="mt-3 flex items-start gap-2 text-sm font-semibold">
          <input type="checkbox" className="mt-0.5 h-5 w-5 accent-[#D0202E]" checked={confirm} onChange={(event) => setConfirm(event.target.checked)} />
          <span>I confirmed this bank payment and want to record it now.</span>
        </label>
        {error ? <p className="m-0 mt-3 text-sm text-[#A8131F]">{error}</p> : null}
        <div className="mt-5 flex flex-wrap gap-2">
          <button type="submit" className={buttonClass} disabled={busy || !confirm}>
            {busy ? "Recording…" : "Record bank payment"}
          </button>
          <button type="button" className={ghostButton} disabled={busy} onClick={onClose}>Cancel</button>
        </div>
      </form>
    </div>
  );
}

function RegistrationView({
  row,
  editing,
  draft,
  setDraft,
  chapters,
  onSave,
  onEdit,
  onCloseEdit,
  onClose,
  onCancel,
  onError,
  onPaymentRecorded,
}: {
  row: Registration;
  editing: boolean;
  draft: typeof emptyRegistration;
  setDraft: (value: typeof emptyRegistration) => void;
  chapters: Chapter[];
  onSave: () => void;
  onEdit: () => void;
  onCloseEdit: () => void;
  onClose: () => void;
  onCancel: () => void;
  onError: (message: string) => void;
  onPaymentRecorded: () => void | Promise<unknown>;
}) {
  const [tags, setTags] = useState<MessageTag[]>([]);
  const [selectedTagIds, setSelectedTagIds] = useState<number[]>([]);
  const [savingTags, setSavingTags] = useState(false);
  const [addingPayment, setAddingPayment] = useState(false);
  const duePayment = row.payments.find((item) => item.status === "due");
  const canAddPayment = row.status !== "cancelled" && Boolean(duePayment);

  useEffect(() => {
    Promise.all([
      api("/api/admin/message-tags"),
      api(`/api/admin/registrations/${row.reference}/tags`),
    ]).then(([catalog, assigned]) => {
      setTags(catalog);
      setSelectedTagIds(assigned.map((tag: MessageTag) => tag.id));
    }).catch((error) => onError(error.message));
  }, [row.reference]);

  async function createTag(label: string) {
    try {
      const tag = await api("/api/admin/message-tags", { method: "POST", body: JSON.stringify({ label }) });
      setTags((current) => current.some((row) => row.id === tag.id) ? current : [...current, tag]);
      return tag as MessageTag;
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not create tag");
      return null;
    }
  }

  async function saveTags(nextIds: number[]) {
    setSelectedTagIds(nextIds);
    setSavingTags(true);
    try {
      const saved = await api(`/api/admin/registrations/${row.reference}/tags`, {
        method: "PUT",
        body: JSON.stringify({ tagIds: nextIds }),
      });
      setSelectedTagIds(saved.map((tag: MessageTag) => tag.id));
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not save tags");
    } finally {
      setSavingTags(false);
    }
  }

  const details = [
    ["Name", row.attendee.fullName],
    ["Email", row.attendee.email],
    ["Mobile", row.attendee.mobile],
    ["Business", row.attendee.business || ""],
    ["Category", row.attendee.industry || ""],
    ["Chapter", row.attendee.chapter || ""],
    ["Ticket", row.tierName],
    ["Reference", row.reference],
    ["Registered", row.registeredOn || ""],
    ["Paid at", row.paidAt ? formatDateTime(row.paidAt) : ""],
    ["Status", registrationStatusLabel(row)],
  ];
  return (
    <section className="flex flex-col gap-4 rounded-[14px] border border-[#E4E1DC] bg-white p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="m-0 text-xs font-bold tracking-[0.16em] text-[#A8131F] uppercase">Registration</p>
          <h2 className="m-0 mt-1 font-archivo text-[24px] leading-tight font-extrabold">{row.attendee.fullName}</h2>
          <p className="m-0 mt-1 text-sm text-[#5C5C63]">{row.reference} · {row.tierName}</p>
        </div>
        <button type="button" className={ghostButton} onClick={onClose}>Close</button>
      </div>
      <p className="m-0 rounded-[10px] bg-[#F6F4F1] px-3 py-2 text-sm font-semibold">{planPlace(row)}</p>
      {editing ? (
        <form className="grid gap-3 sm:grid-cols-2" onSubmit={(event) => { event.preventDefault(); onSave(); }}>
          <Field label="Name"><input className={field} required value={draft.fullName} onChange={(event) => setDraft({ ...draft, fullName: event.target.value })} /></Field>
          <Field label="Email"><input className={field} type="email" required value={draft.email} onChange={(event) => setDraft({ ...draft, email: event.target.value })} /></Field>
          <Field label="Mobile"><input className={field} required value={draft.mobile} onChange={(event) => setDraft({ ...draft, mobile: event.target.value })} /></Field>
          <Field label="Business"><input className={field} value={draft.business} onChange={(event) => setDraft({ ...draft, business: event.target.value })} /></Field>
          <Field label="Category"><input className={field} value={draft.industry} onChange={(event) => setDraft({ ...draft, industry: event.target.value })} /></Field>
          <Field label="Chapter">
            <select className={field} value={draft.chapter} onChange={(event) => setDraft({ ...draft, chapter: event.target.value })}>
              <option value="">Select a chapter</option>
              {draft.chapter && !chapters.some((chapter) => chapter.name.toLowerCase() === draft.chapter.toLowerCase()) ? <option value={draft.chapter}>{draft.chapter}</option> : null}
              {chapters.map((chapter) => <option key={chapter.id} value={chapter.name}>{chapter.name}</option>)}
            </select>
          </Field>
          <div className="flex flex-wrap gap-2 sm:col-span-2">
            <button type="submit" className={buttonClass}>Save edits</button>
            <button type="button" className={ghostButton} onClick={onCloseEdit}>Done</button>
          </div>
        </form>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {details.map(([label, value]) => (
            <div key={label} className="flex flex-col gap-0.5">
              <span className="text-[12px] font-semibold text-[#5C5C63]">{label}</span>
              <span className="text-sm">{value || "—"}</span>
            </div>
          ))}
        </div>
      )}
      <div className="flex flex-col gap-2">
        <h3 className="m-0 text-[15px] font-bold">Messaging tags</h3>
        <TagPicker tags={tags} selectedIds={selectedTagIds} onChange={(ids) => { saveTags(ids).catch(() => undefined); }} onCreate={createTag} lockManaged />
        {savingTags ? <p className="m-0 text-[13px] text-[#5C5C63]">Saving tags…</p> : null}
      </div>
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="m-0 text-[15px] font-bold">Payment plan</h3>
          {canAddPayment ? <button type="button" className={buttonClass} onClick={() => setAddingPayment(true)}>Add bank payment</button> : null}
        </div>
        <p className="m-0 text-sm text-[#5C5C63]">{row.planStatus === "frozen" ? "Installment ended · Regular balance" : row.plan === "installment" ? "Installment" : "Paid in full"} · {money(row.totalCents, row.currency)} total · {money(row.totalCents - row.balanceCents, row.currency)} paid</p>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr>{["Step", "Due", "Amount", "Paid", "Place"].map((column) => <th key={column} className={thClass}>{column}</th>)}</tr>
            </thead>
            <tbody>
              {row.payments.map((item, index) => (
                <tr key={`${item.dueOn}-${index}`}>
                  <td className={tdClass}>{index + 1}</td>
                  <td className={tdClass}>{item.label}</td>
                  <td className={tdClass}>{money(item.amountCents, row.currency)}</td>
                  <td className={tdClass}>{money(item.amountPaidCents || 0, row.currency)}</td>
                  <td className={tdClass}>{item.status === "due" ? "Due now" : item.status === "paid" ? "Paid" : item.status === "closed" ? "Closed" : item.status === "covered" ? "Covered" : "Upcoming"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <div className="flex flex-col gap-2">
        <h3 className="m-0 text-[15px] font-bold">Transactions</h3>
        {(row.transactions || []).length === 0 ? <p className="m-0 text-sm text-[#5C5C63]">No payment attempts yet.</p> : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] border-collapse text-left text-sm">
              <thead>
                <tr>{["When", "Provider", "Channel", "Status", "Amount", "Reference", "Gateway", "On the record"].map((column) => <th key={column} className={thClass}>{column}</th>)}</tr>
              </thead>
              <tbody>
                {(row.transactions || []).map((item) => (
                  <tr key={`${item.provider}-${item.reference}-${item.at}`}>
                    <td className={tdClass}>{item.at ? formatDateTime(item.at) || "—" : "—"}</td>
                    <td className={tdClass}>{item.provider}</td>
                    <td className={tdClass}>{item.channel || "—"}</td>
                    <td className={tdClass}>{titleCase(item.status || "")}</td>
                    <td className={tdClass}>{money(item.amountCents, row.currency)}</td>
                    <td className={`${tdClass} font-mono text-[12px]`}>{item.reference || "—"}</td>
                    <td className={tdClass}>{item.gateway || "—"}</td>
                    <td className={tdClass}>{item.recorded ? "Yes" : "No"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        {editing ? null : <button type="button" className={buttonClass} onClick={onEdit}>Edit</button>}
        {row.status !== "cancelled" ? <button type="button" className="rounded-full border border-[#D0202E] px-4 py-2.5 text-sm font-bold text-[#A8131F]" onClick={onCancel}>Cancel registration</button> : null}
      </div>
      <BankPaymentDialog
        row={addingPayment ? row : null}
        onClose={() => setAddingPayment(false)}
        onSaved={() => {
          setAddingPayment(false);
          Promise.resolve(onPaymentRecorded()).catch((error) => onError(error instanceof Error ? error.message : "Could not refresh the registration"));
        }}
      />
    </section>
  );
}

function Registrations({
  onError,
  focusReference = null,
  onFocused,
}: {
  onError: (message: string) => void;
  focusReference?: string | null;
  onFocused?: () => void;
}) {
  const [rows, setRows] = useState<Registration[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [editor, setEditor] = useState<null | "add" | Registration>(null);
  const [viewing, setViewing] = useState<Registration | null>(null);
  const [editingDetails, setEditingDetails] = useState(false);
  const [draft, setDraft] = useState(emptyRegistration);
  const [cancelTarget, setCancelTarget] = useState<null | { reference: string; name: string }>(null);
  const [exporting, setExporting] = useState(false);

  async function load() {
    const [registrations, ticketProducts, chapterRows] = await Promise.all([
      api("/api/admin/registrations"),
      api("/api/admin/products"),
      api("/api/admin/chapters"),
    ]);
    setRows(registrations);
    setProducts(ticketProducts);
    setChapters(chapterRows);
    setViewing((current) => current ? registrations.find((row: Registration) => row.reference === current.reference) || null : null);
    return registrations as Registration[];
  }

  function openView(row: Registration) {
    setViewing(row);
    setEditingDetails(false);
    setDraft({
      fullName: row.attendee.fullName,
      email: row.attendee.email,
      mobile: row.attendee.mobile,
      business: row.attendee.business || "",
      industry: row.attendee.industry || "",
      chapter: row.attendee.chapter || "",
      productCode: "first_mover",
      paymentPlan: row.plan,
    });
  }
  useEffect(() => { load().catch((error) => onError(error.message)); }, []);
  useEffect(() => {
    if (!focusReference) return;
    load()
      .then((registrations) => {
        const row = registrations.find((item) => item.reference === focusReference);
        if (row) openView(row);
        else onError(`Registration ${focusReference} was not found.`);
        onFocused?.();
      })
      .catch((error) => onError(error.message));
  }, [focusReference]);

  async function addManual(event: FormEvent) {
    event.preventDefault();
    try {
      await api("/api/admin/registrations", { method: "POST", body: JSON.stringify(draft) });
      setEditor(null);
      setDraft(emptyRegistration);
      await load();
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not add the registration");
    }
  }

  async function save(event?: FormEvent) {
    event?.preventDefault();
    if (!viewing) return;
    try {
      await api(`/api/admin/registrations/${viewing.reference}`, { method: "PATCH", body: JSON.stringify(draft) });
      setEditingDetails(false);
      await load();
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not save");
    }
  }

  async function confirmCancel() {
    if (!cancelTarget) return;
    const reference = cancelTarget.reference;
    setCancelTarget(null);
    try {
      await api(`/api/admin/registrations/${reference}/cancel`, { method: "POST" });
      if (viewing?.reference === reference) setViewing(null);
      await load();
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not cancel");
    }
  }

  async function exportCsv() {
    setExporting(true);
    try {
      const response = await fetch("/api/admin/registrations/export.csv", { credentials: "include" });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.error || "Could not export registrations");
      }
      const blob = await response.blob();
      const header = response.headers.get("content-disposition") || "";
      const matched = /filename="([^"]+)"/i.exec(header);
      const filename = matched?.[1] || `ibmc-registrations-${new Date().toISOString().slice(0, 10)}.csv`;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not export registrations");
    } finally {
      setExporting(false);
    }
  }

  const visible = rows.filter((row) => {
    if (statusFilter && registrationListStatus(row) !== statusFilter) return false;
    return matches(query, [row.attendee.fullName, row.attendee.email, row.attendee.mobile, row.reference, row.tierName, row.attendee.business, row.attendee.chapter, row.status]);
  });
  const empty = rows.length === 0 ? "No registrations yet." : visible.length === 0 ? "No registrations match those filters." : "";

  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="m-0 font-archivo text-[28px] font-extrabold">Registrations</h1>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={ghostButton} disabled={exporting} onClick={() => { exportCsv().catch(() => {}); }}>
            {exporting ? "Exporting…" : "Export CSV"}
          </button>
          <button type="button" className={buttonClass} onClick={() => { setEditor("add"); setDraft(emptyRegistration); }}>Add manual</button>
        </div>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-[240px] flex-1">
          <SearchBox value={query} onChange={setQuery} placeholder="Search name, email, mobile, or reference" />
        </div>
        <Field label="Status">
          <select className={`${field} min-w-[160px]`} value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
            <option value="">All</option>
            <option value="pending">Pending</option>
            <option value="active">Active</option>
            <option value="late">Late</option>
            <option value="fully_paid">Fully paid</option>
            <option value="cancelled">Cancelled</option>
          </select>
        </Field>
      </div>
      {editor === "add" ? (
        <form className="grid gap-3 rounded-[14px] border border-[#E4E1DC] bg-white p-4 sm:grid-cols-2" onSubmit={addManual}>
          <Field label="Name"><input className={field} required value={draft.fullName} onChange={(event) => setDraft({ ...draft, fullName: event.target.value })} /></Field>
          <Field label="Email"><input className={field} type="email" required value={draft.email} onChange={(event) => setDraft({ ...draft, email: event.target.value })} /></Field>
          <Field label="Mobile"><input className={field} required value={draft.mobile} onChange={(event) => setDraft({ ...draft, mobile: event.target.value })} /></Field>
          <Field label="Business"><input className={field} value={draft.business} onChange={(event) => setDraft({ ...draft, business: event.target.value })} /></Field>
          <Field label="Ticket">
            <select className={field} value={draft.productCode} onChange={(event) => setDraft({ ...draft, productCode: event.target.value })}>
              {products.map((product) => <option key={product.code} value={product.code}>{product.name}</option>)}
            </select>
          </Field>
          <Field label="Plan">
            <select className={field} value={draft.paymentPlan} onChange={(event) => setDraft({ ...draft, paymentPlan: event.target.value })}>
              <option value="full">Pay in full</option>
              <option value="installment">Installment</option>
            </select>
          </Field>
          <div className="flex gap-2 sm:col-span-2">
            <button type="submit" className={buttonClass}>Save registration</button>
            <button type="button" className={ghostButton} onClick={() => setEditor(null)}>Back</button>
          </div>
        </form>
      ) : null}
      {viewing ? <RegistrationView row={viewing} editing={editingDetails} draft={draft} setDraft={setDraft} chapters={chapters} onSave={save} onEdit={() => setEditingDetails(true)} onCloseEdit={() => setEditingDetails(false)} onClose={() => { setViewing(null); setEditingDetails(false); }} onCancel={() => setCancelTarget({ reference: viewing.reference, name: viewing.attendee.fullName })} onError={onError} onPaymentRecorded={load} /> : null}
      <DataTable columns={["Date / time", "Name", "Email", "Mobile", "Reference", "Ticket", "Paid", "Left", "Paid at", "Status", ""]} empty={empty}>
        {visible.map((row) => (
          <tr key={row.reference}>
            <td className={`${tdClass} whitespace-nowrap`}>{formatDateTime(row.createdAt || row.registeredOn)}</td>
            <td className={`${tdClass} font-semibold`}>{row.attendee.fullName}</td>
            <td className={tdClass}>{row.attendee.email}</td>
            <td className={tdClass}>{row.attendee.mobile}</td>
            <td className={tdClass}>{row.reference}</td>
            <td className={tdClass}>{row.tierName}</td>
            <td className={tdClass}>{money(row.totalCents - row.balanceCents, row.currency)}</td>
            <td className={tdClass}>{money(row.balanceCents, row.currency)}</td>
            <td className={`${tdClass} whitespace-nowrap`}>{row.paidAt ? formatDateTime(row.paidAt) : "—"}</td>
            <td className={tdClass}>{registrationStatusLabel(row)}</td>
            <td className={`${tdClass} whitespace-nowrap text-right`}>
              <button type="button" className={linkButton} onClick={() => openView(row)}>View</button>
            </td>
          </tr>
        ))}
      </DataTable>
      {cancelTarget ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#141416]/45 px-4" role="dialog" aria-modal="true" aria-labelledby="cancel-registration-title">
          <div className="w-full max-w-[420px] rounded-[16px] border border-[#E4E1DC] bg-[#FDFCFA] p-5 shadow-[0_18px_50px_rgba(20,20,22,0.18)]">
            <p className="m-0 text-xs font-bold tracking-[0.16em] text-[#A8131F] uppercase">IBMC 2027 · AMPLIFY</p>
            <h2 id="cancel-registration-title" className="m-0 mt-2 font-archivo text-[26px] leading-tight font-extrabold">Cancel this registration?</h2>
            <p className="m-0 mt-2 text-sm leading-normal text-[#5C5C63]">
              {cancelTarget.name} · {cancelTarget.reference}. The seat is released. This does not refund a payment that already went through.
            </p>
            <div className="mt-5 flex flex-wrap gap-2">
              <button type="button" className={buttonClass} onClick={confirmCancel}>Cancel registration</button>
              <button type="button" className={ghostButton} onClick={() => setCancelTarget(null)}>Keep it</button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

const emptyCoupon = { code: "", discountType: "percent", discountValue: "", ticketCode: "", email: "", usageLimit: "", expiresOn: "" };

function couponDraft(row: Coupon) {
  return {
    code: row.code,
    discountType: row.discount_type,
    discountValue: String(row.discount_value),
    ticketCode: row.ticket_code || "",
    email: row.email || "",
    usageLimit: row.usage_limit ? String(row.usage_limit) : "",
    expiresOn: row.expires_on || "",
  };
}

function couponPayload(form: typeof emptyCoupon) {
  return { ...form, discountValue: Number(form.discountValue), usageLimit: form.usageLimit ? Number(form.usageLimit) : null, ticketCode: form.ticketCode || null, email: form.email || null, expiresOn: form.expiresOn || null };
}

function Coupons({ onError }: { onError: (message: string) => void }) {
  const [rows, setRows] = useState<Coupon[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [form, setForm] = useState(emptyCoupon);
  const [editor, setEditor] = useState<null | "add" | number>(null);
  async function load() {
    const [coupons, ticketProducts] = await Promise.all([api("/api/admin/coupons"), api("/api/admin/products")]);
    setRows(coupons);
    setProducts(ticketProducts);
  }
  useEffect(() => { load().catch((error) => onError(error.message)); }, []);
  async function save(event: FormEvent) {
    event.preventDefault();
    try {
      const path = editor === "add" ? "/api/admin/coupons" : `/api/admin/coupons/${editor}`;
      await api(path, { method: editor === "add" ? "POST" : "PATCH", body: JSON.stringify(couponPayload(form)) });
      setForm(emptyCoupon);
      setEditor(null);
      await load();
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not save the coupon");
    }
  }
  function ticketName(code: string | null) {
    if (!code) return "Any ticket";
    return products.find((product) => product.code === code)?.name || code;
  }
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="m-0 font-archivo text-[28px] font-extrabold">Coupons</h1>
        <button type="button" className={buttonClass} onClick={() => { setEditor("add"); setForm(emptyCoupon); }}>Add</button>
      </div>
      {editor !== null ? (
        <form className="grid gap-3 rounded-[14px] border border-[#E4E1DC] bg-white p-4 sm:grid-cols-2" onSubmit={save}>
          <Field label="Code"><input className={field} required value={form.code} onChange={(event) => setForm({ ...form, code: event.target.value })} /></Field>
          <Field label="Rule">
            <select className={field} value={form.discountType} onChange={(event) => setForm({ ...form, discountType: event.target.value })}>
              <option value="percent">Percent off</option>
              <option value="fixed">Fixed amount off</option>
            </select>
          </Field>
          <Field label={form.discountType === "percent" ? "Percent" : "Amount"}><input className={field} required type="number" min="1" value={form.discountValue} onChange={(event) => setForm({ ...form, discountValue: event.target.value })} /></Field>
          <Field label="Ticket">
            <select className={field} value={form.ticketCode} onChange={(event) => setForm({ ...form, ticketCode: event.target.value })}>
              <option value="">Any ticket</option>
              {products.map((product) => <option key={product.code} value={product.code}>{product.name}</option>)}
            </select>
          </Field>
          <Field label="Email limit"><input className={field} type="email" placeholder="Blank means any email" value={form.email} onChange={(event) => setForm({ ...form, email: event.target.value })} /></Field>
          <Field label="Usage limit"><input className={field} type="number" min="1" placeholder="Blank means unlimited" value={form.usageLimit} onChange={(event) => setForm({ ...form, usageLimit: event.target.value })} /></Field>
          <Field label="Expiry"><input className={field} type="date" value={form.expiresOn} onChange={(event) => setForm({ ...form, expiresOn: event.target.value })} /></Field>
          <div className="flex gap-2 sm:col-span-2">
            <button type="submit" className={buttonClass}>{editor === "add" ? "Create coupon" : "Save coupon"}</button>
            <button type="button" className={ghostButton} onClick={() => setEditor(null)}>Back</button>
          </div>
        </form>
      ) : null}
      <DataTable columns={["Code", "Rule", "Ticket", "Email", "Usage", "Expiry", ""]} empty={rows.length === 0 ? "No coupons yet." : ""}>
        {rows.map((row) => (
          <tr key={row.id}>
            <td className={`${tdClass} font-semibold`}>{row.code}</td>
            <td className={tdClass}>{row.discount_type === "percent" ? `${row.discount_value}% off` : `${row.currency === "USD" ? "USD " : "₱"}${Number(row.discount_value).toLocaleString()} off`}</td>
            <td className={tdClass}>{ticketName(row.ticket_code)}</td>
            <td className={tdClass}>{row.email || "Any email"}</td>
            <td className={tdClass}>{`${row.usage_count}${row.usage_limit ? ` of ${row.usage_limit}` : ""}`}</td>
            <td className={tdClass}>{row.expires_on || "No expiry"}</td>
            <td className={`${tdClass} text-right`}><button type="button" className={linkButton} onClick={() => { setEditor(row.id); setForm(couponDraft(row)); }}>Edit</button></td>
          </tr>
        ))}
      </DataTable>
    </section>
  );
}

const emptyTemplate = { name: "", channel: "email", subject: "", body: "" };

function TemplatePreview({ channel, subject, body, systemKey }: { channel: string; subject: string; body: string; systemKey: string }) {
  const preview = previewTemplate({ channel, subject, body, systemKey });
  const email = channel === "email";
  const sms = email ? null : smsCreditCount(preview.body);
  const creditLabel = sms && sms.credits === 1 ? "credit" : "credits";
  return (
    <div className="flex flex-col gap-3 rounded-[14px] border border-[#E4E1DC] bg-white p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="m-0 text-sm font-bold">Preview</h2>
        <p className="m-0 text-[13px] text-[#5C5C63]">Maria Santos · First Mover · payment 2 of 7</p>
      </div>
      {email ? <p className="m-0 text-sm"><span className="font-semibold">Subject </span>{preview.subject || "—"}</p> : null}
      {email ? (
        <iframe title="Email preview" sandbox="" srcDoc={preview.html} className="h-[640px] w-full rounded-[10px] border border-[#E4E1DC] bg-[#F6F4F1]" />
      ) : (
        <div className="rounded-[18px] bg-[#F6F4F1] px-4 py-6">
          <p className="m-0 max-w-[320px] whitespace-pre-wrap rounded-[18px] bg-white px-4 py-3 text-sm leading-relaxed">{preview.body || "The message shows here."}</p>
          <p className="m-0 mt-3 text-[13px] font-semibold text-[#141416]">{sms?.characters.toLocaleString()} characters · {sms?.credits} {creditLabel}</p>
          <p className="m-0 text-[13px] text-[#5C5C63]">Semaphore charges 161 characters per credit.</p>
        </div>
      )}
    </div>
  );
}

function TagPicker({
  tags,
  selectedIds,
  onChange,
  onCreate,
  lockManaged = false,
}: {
  tags: MessageTag[];
  selectedIds: number[];
  onChange: (ids: number[]) => void;
  onCreate?: (label: string) => Promise<MessageTag | null>;
  lockManaged?: boolean;
}) {
  const [draft, setDraft] = useState("");
  async function createTag() {
    const label = draft.trim();
    if (!label || !onCreate) return;
    const tag = await onCreate(label);
    setDraft("");
    if (tag && !selectedIds.includes(tag.id)) onChange([...selectedIds, tag.id]);
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        {tags.length === 0 ? <p className="m-0 text-sm text-[#5C5C63]">No tags yet.</p> : null}
        {tags.map((tag) => {
          const on = selectedIds.includes(tag.id);
          const locked = lockManaged && Boolean(tag.managed);
          return (
            <button
              key={tag.id}
              type="button"
              disabled={locked}
              title={locked ? "Assigned automatically from payment status" : undefined}
              className={`rounded-full border px-3 py-1.5 text-sm font-semibold ${on ? "border-[#141416] bg-[#141416] text-white" : "border-[#D9D5CF] bg-white text-[#3A3A40]"} ${locked ? "cursor-default opacity-80" : ""}`}
              onClick={() => {
                if (locked) return;
                onChange(on ? selectedIds.filter((id) => id !== tag.id) : [...selectedIds, tag.id]);
              }}
            >
              <span className="mr-1.5 inline-block h-2 w-2 rounded-full" style={{ background: tag.color }} />
              {tag.label}
            </button>
          );
        })}
      </div>
      {onCreate ? (
        <div className="flex flex-wrap gap-2">
          <input className={`${field} min-w-[180px] flex-1`} value={draft} placeholder="New tag label" onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); createTag().catch(() => undefined); } }} />
          <button type="button" className={ghostButton} onClick={() => { createTag().catch(() => undefined); }}>Add tag</button>
        </div>
      ) : null}
    </div>
  );
}

function Messaging({ onError }: { onError: (message: string) => void }) {
  const [tab, setTab] = useState<"compose" | "groups" | "history">("compose");
  const [tags, setTags] = useState<MessageTag[]>([]);
  const [groups, setGroups] = useState<MessageGroup[]>([]);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [blasts, setBlasts] = useState<MessageBlast[]>([]);
  const [report, setReport] = useState<{ blast: MessageBlast; deliveries: BlastDelivery[] } | null>(null);
  const [groupForm, setGroupForm] = useState({ id: 0, name: "", sources: "both" as MessageGroup["sources"], tagIds: [] as number[] });
  const [compose, setCompose] = useState({
    groupId: "",
    sources: "both" as MessageGroup["sources"],
    tagIds: [] as number[],
    channel: "email" as "email" | "sms",
    templateId: "",
    subject: "",
    body: "",
  });
  const [preview, setPreview] = useState<AudiencePreview | null>(null);
  const [confirming, setConfirming] = useState<AudiencePreview | null>(null);
  const [sending, setSending] = useState(false);

  async function load() {
    const [tagRows, groupRows, templateRows, blastRows] = await Promise.all([
      api("/api/admin/message-tags"),
      api("/api/admin/message-groups"),
      api("/api/admin/templates"),
      api("/api/admin/message-blasts"),
    ]);
    setTags(tagRows);
    setGroups(groupRows);
    setTemplates(templateRows);
    setBlasts(blastRows);
  }

  useEffect(() => { load().catch((error) => onError(error.message)); }, []);

  async function createTag(label: string) {
    try {
      const tag = await api("/api/admin/message-tags", { method: "POST", body: JSON.stringify({ label }) });
      setTags((current) => {
        if (current.some((row) => row.id === tag.id)) return current.map((row) => row.id === tag.id ? tag : row);
        return [...current, tag].sort((a, b) => a.label.localeCompare(b.label));
      });
      return tag as MessageTag;
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not create tag");
      return null;
    }
  }

  async function saveGroup(event: FormEvent) {
    event.preventDefault();
    try {
      const path = groupForm.id ? `/api/admin/message-groups/${groupForm.id}` : "/api/admin/message-groups";
      await api(path, {
        method: groupForm.id ? "PATCH" : "POST",
        body: JSON.stringify({ name: groupForm.name, sources: groupForm.sources, tagIds: groupForm.tagIds }),
      });
      setGroupForm({ id: 0, name: "", sources: "both", tagIds: [] });
      await load();
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not save group");
    }
  }

  async function removeGroup(id: number) {
    try {
      await api(`/api/admin/message-groups/${id}`, { method: "DELETE" });
      await load();
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not delete group");
    }
  }

  function applyTemplate(templateId: string) {
    const template = templates.find((row) => String(row.id) === templateId);
    if (!template) return;
    setCompose((current) => ({
      ...current,
      channel: template.channel,
      templateId,
      subject: template.channel === "email" ? (template.subject || "") : "",
      body: template.body || "",
    }));
    setPreview(null);
  }

  function audiencePayload() {
    return compose.groupId
      ? { channel: compose.channel, groupId: Number(compose.groupId) }
      : { channel: compose.channel, sources: compose.sources, tagIds: compose.tagIds };
  }

  async function runPreview() {
    try {
      const result = await api("/api/admin/message-blasts/preview", { method: "POST", body: JSON.stringify(audiencePayload()) });
      setPreview(result);
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not preview audience");
    }
  }

  async function sendBlast(event: FormEvent) {
    event.preventDefault();
    setSending(true);
    try {
      const result = await api("/api/admin/message-blasts/preview", { method: "POST", body: JSON.stringify(audiencePayload()) });
      setPreview(result);
      setConfirming(result);
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not check the audience");
    } finally {
      setSending(false);
    }
  }

  async function confirmSend() {
    if (!confirming || confirming.eligible < 1) return;
    setSending(true);
    try {
      const blast = await api("/api/admin/message-blasts", {
        method: "POST",
        body: JSON.stringify({
          ...audiencePayload(),
          subject: compose.subject,
          body: compose.body,
          templateId: compose.templateId ? Number(compose.templateId) : null,
          confirmText: "SEND",
        }),
      });
      setConfirming(null);
      setTab("history");
      await load();
      setReport(await api(`/api/admin/message-blasts/${blast.id}`));
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not send blast");
    } finally {
      setSending(false);
    }
  }

  async function openReport(id: number) {
    try {
      setReport(await api(`/api/admin/message-blasts/${id}`));
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not load report");
    }
  }

  const contactLabel = compose.channel === "sms" ? "mobile number" : "email address";

  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="m-0 font-archivo text-[28px] font-extrabold">Messaging</h1>
        <div className="flex flex-wrap gap-2">
          {(["compose", "groups", "history"] as const).map((item) => (
            <button
              key={item}
              type="button"
              className={`rounded-full px-4 py-2 text-sm font-semibold ${tab === item ? "bg-[#141416] text-white" : "bg-white text-[#3A3A40] border border-[#D9D5CF]"}`}
              onClick={() => setTab(item)}
            >
              {item === "compose" ? "Compose" : item === "groups" ? "Groups" : "History"}
            </button>
          ))}
        </div>
      </div>

      {tab === "compose" ? (
        <form className="grid gap-3 rounded-[14px] border border-[#E4E1DC] bg-white p-4" onSubmit={sendBlast}>
          <p className="m-0 text-sm text-[#5C5C63]">Send email or SMS to a saved group, or pick sources and tags for an ad-hoc audience.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Saved group">
              <select
                className={field}
                value={compose.groupId}
                onChange={(event) => {
                  const groupId = event.target.value;
                  const group = groups.find((row) => String(row.id) === groupId);
                  setCompose((current) => ({
                    ...current,
                    groupId,
                    sources: group?.sources || current.sources,
                    tagIds: group?.tagIds || [],
                  }));
                  setPreview(null);
                }}
              >
                <option value="">Ad-hoc (sources + tags)</option>
                {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
              </select>
            </Field>
            <Field label="Channel">
              <select
                className={field}
                value={compose.channel}
                onChange={(event) => {
                  const channel = event.target.value as "email" | "sms";
                  setCompose((current) => ({ ...current, channel, templateId: "", subject: "", body: "" }));
                  setPreview(null);
                }}
              >
                <option value="email">Email</option>
                <option value="sms">SMS</option>
              </select>
            </Field>
          </div>
          {!compose.groupId ? (
            <>
              <Field label="Sources">
                <select className={field} value={compose.sources} onChange={(event) => { setCompose({ ...compose, sources: event.target.value as MessageGroup["sources"] }); setPreview(null); }}>
                  <option value="both">Members + registrations</option>
                  <option value="members">Members only</option>
                  <option value="registrations">Registrations only</option>
                </select>
              </Field>
              <div className="flex flex-col gap-1">
                <span className="text-[13px] font-semibold text-[#3A3A40]">Tags</span>
                <p className="m-0 text-[13px] text-[#5C5C63]">Select a tag to send only to people who have it. Leave every tag off to include everyone in the sources.</p>
                <TagPicker tags={tags} selectedIds={compose.tagIds} onChange={(tagIds) => { setCompose({ ...compose, tagIds }); setPreview(null); }} />
              </div>
            </>
          ) : null}
          <Field label="Template">
            <select
              className={field}
              value={compose.templateId}
              onChange={(event) => {
                const templateId = event.target.value;
                if (!templateId) {
                  setCompose({ ...compose, templateId: "" });
                  return;
                }
                applyTemplate(templateId);
              }}
            >
              <option value="">Custom message</option>
              {templates.map((template) => (
                <option key={template.id} value={template.id}>
                  {template.name} · {template.channel === "sms" ? "SMS" : "Email"}{template.system_key ? " · Built-in" : ""}
                </option>
              ))}
            </select>
          </Field>
          {compose.channel === "email" ? (
            <Field label="Subject">
              <input className={field} required value={compose.subject} onChange={(event) => setCompose({ ...compose, subject: event.target.value })} />
            </Field>
          ) : null}
          <Field label="Message">
            <textarea className={`${field} min-h-28`} required value={compose.body} onChange={(event) => setCompose({ ...compose, body: event.target.value })} />
          </Field>
          <p className="m-0 text-[13px] text-[#5C5C63]">Placeholders: {"{{first_name}}"} {"{{full_name}}"} {"{{email}}"} {"{{mobile}}"} {"{{chapter}}"} {"{{reference}}"} {"{{product}}"}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={ghostButton} onClick={() => { runPreview().catch(() => undefined); }}>Preview audience</button>
            <button type="submit" className={buttonClass} disabled={sending}>{sending ? "Checking…" : "Send blast"}</button>
          </div>
          <p className="m-0 text-[13px] text-[#5C5C63]">Preview audience counts who would receive this message. It does not send.</p>
          {preview ? (
            <div className="rounded-[10px] bg-[#F6F4F1] px-3 py-3 text-sm">
              <p className="m-0 font-semibold">{preview.eligible} would receive it · {preview.missingContact} missing a {contactLabel} · {preview.total} in the audience</p>
              {preview.sample?.length ? (
                <ul className="m-0 mt-2 list-disc pl-5 text-[#5C5C63]">
                  {preview.sample.map((row) => (
                    <li key={`${row.source}-${row.contact}`}>{row.fullName} · {row.contact} · {row.source}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </form>
      ) : null}
      {confirming ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#141416]/45 px-4" role="dialog" aria-modal="true" aria-labelledby="blast-confirm-title">
          <div className="w-full max-w-[460px] rounded-[16px] border border-[#E4E1DC] bg-[#FDFCFA] p-5 shadow-[0_18px_50px_rgba(20,20,22,0.18)]">
            <p className="m-0 text-xs font-bold tracking-[0.16em] text-[#A8131F] uppercase">IBMC 2027 · AMPLIFY</p>
            <h2 id="blast-confirm-title" className="m-0 mt-2 font-archivo text-[26px] leading-tight font-extrabold">
              {confirming.eligible > 0 ? `Send this ${compose.channel === "sms" ? "SMS" : "email"} to ${confirming.eligible} ${confirming.eligible === 1 ? "person" : "people"}?` : `No one would receive this ${compose.channel === "sms" ? "SMS" : "email"}.`}
            </h2>
            <p className="m-0 mt-2 text-sm leading-normal text-[#5C5C63]">
              {confirming.total} in the audience. {confirming.missingContact > 0
                ? `${confirming.missingContact} ${confirming.missingContact === 1 ? "person has" : "people have"} no ${contactLabel} and will be skipped.`
                : `Everyone in the audience has a ${contactLabel}.`}
            </p>
            {confirming.sample?.length ? (
              <ul className="m-0 mt-3 list-disc pl-5 text-sm text-[#3A3A40]">
                {confirming.sample.map((row) => (
                  <li key={`${row.source}-${row.contact}`}>{row.fullName} · {row.contact}</li>
                ))}
              </ul>
            ) : null}
            <div className="mt-5 flex flex-wrap gap-2">
              {confirming.eligible > 0 ? (
                <button type="button" className={buttonClass} disabled={sending} onClick={() => { confirmSend().catch(() => undefined); }}>
                  {sending ? "Sending…" : `Send to ${confirming.eligible} ${confirming.eligible === 1 ? "person" : "people"}`}
                </button>
              ) : null}
              <button type="button" className={ghostButton} disabled={sending} onClick={() => setConfirming(null)}>Back</button>
            </div>
          </div>
        </div>
      ) : null}

      {tab === "groups" ? (
        <div className="flex flex-col gap-3">
          <form className="grid gap-3 rounded-[14px] border border-[#E4E1DC] bg-white p-4" onSubmit={saveGroup}>
            <h2 className="m-0 text-[18px] font-bold">{groupForm.id ? "Edit group" : "New group"}</h2>
            <Field label="Name"><input className={field} required value={groupForm.name} onChange={(event) => setGroupForm({ ...groupForm, name: event.target.value })} /></Field>
            <Field label="Sources">
              <select className={field} value={groupForm.sources} onChange={(event) => setGroupForm({ ...groupForm, sources: event.target.value as MessageGroup["sources"] })}>
                <option value="both">Members + registrations</option>
                <option value="members">Members only</option>
                <option value="registrations">Registrations only</option>
              </select>
            </Field>
            <div className="flex flex-col gap-1">
              <span className="text-[13px] font-semibold text-[#3A3A40]">Tags (empty = everyone in the sources)</span>
              <TagPicker tags={tags} selectedIds={groupForm.tagIds} onChange={(tagIds) => setGroupForm({ ...groupForm, tagIds })} onCreate={createTag} />
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="submit" className={buttonClass}>{groupForm.id ? "Save group" : "Add group"}</button>
              {groupForm.id ? <button type="button" className={ghostButton} onClick={() => setGroupForm({ id: 0, name: "", sources: "both", tagIds: [] })}>Cancel</button> : null}
            </div>
          </form>
          <DataTable columns={["Name", "Sources", "Tags", ""]} empty={groups.length === 0 ? "No groups yet." : ""}>
            {groups.map((group) => (
              <tr key={group.id}>
                <td className={`${tdClass} font-semibold`}>{group.name}</td>
                <td className={tdClass}>{titleCase(group.sources)}</td>
                <td className={tdClass}>{group.tagIds.length ? group.tagIds.map((id) => tags.find((tag) => tag.id === id)?.label || id).join(", ") : "Everyone"}</td>
                <td className={`${tdClass} whitespace-nowrap text-right`}>
                  <button type="button" className={linkButton} onClick={() => setGroupForm({ id: group.id, name: group.name, sources: group.sources, tagIds: group.tagIds })}>Edit</button>
                  {" · "}
                  <button type="button" className={linkButton} onClick={() => { removeGroup(group.id).catch(() => undefined); }}>Delete</button>
                </td>
              </tr>
            ))}
          </DataTable>
        </div>
      ) : null}

      {tab === "history" ? (
        <div className="flex flex-col gap-3">
          <DataTable columns={["When", "Channel", "Audience", "Status", "Sent", "Failed", "Skipped", ""]} empty={blasts.length === 0 ? "No blasts yet." : ""}>
            {blasts.map((blast) => (
              <tr key={blast.id}>
                <td className={tdClass}>{String(blast.createdAt || "").slice(0, 16).replace("T", " ")}</td>
                <td className={tdClass}>{blast.channel.toUpperCase()}</td>
                <td className={tdClass}>{blast.audience?.groupName || titleCase(blast.audience?.sources || "audience")}</td>
                <td className={tdClass}>{titleCase(blast.status)}</td>
                <td className={tdClass}>{blast.sent}</td>
                <td className={tdClass}>{blast.failed}</td>
                <td className={tdClass}>{blast.skipped}</td>
                <td className={`${tdClass} text-right`}><button type="button" className={linkButton} onClick={() => { openReport(blast.id).catch(() => undefined); }}>Report</button></td>
              </tr>
            ))}
          </DataTable>
          {report ? (
            <div className="flex flex-col gap-3 rounded-[14px] border border-[#E4E1DC] bg-white p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="m-0 font-archivo text-[22px] font-extrabold">Blast #{report.blast.id}</h2>
                  <p className="m-0 mt-1 text-sm text-[#5C5C63]">
                    {report.blast.channel.toUpperCase()} · {titleCase(report.blast.status)} · {report.blast.sent} sent · {report.blast.failed} failed · {report.blast.skipped} skipped
                  </p>
                  {report.blast.error ? <p className="m-0 mt-1 text-sm text-[#A8131F]">{report.blast.error}</p> : null}
                </div>
                <button type="button" className={ghostButton} onClick={() => setReport(null)}>Close</button>
              </div>
              <DataTable columns={["Name", "Contact", "Source", "Status", "Error"]} empty={report.deliveries.length === 0 ? "No deliveries." : ""}>
                {report.deliveries.map((row) => (
                  <tr key={row.id}>
                    <td className={`${tdClass} font-semibold`}>{row.fullName}</td>
                    <td className={tdClass}>{row.contact}</td>
                    <td className={tdClass}>{row.source}</td>
                    <td className={tdClass}>{titleCase(row.status)}</td>
                    <td className={tdClass}>{row.error || ""}</td>
                  </tr>
                ))}
              </DataTable>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function Templates({ onError }: { onError: (message: string) => void }) {
  const [rows, setRows] = useState<Template[]>([]);
  const [form, setForm] = useState(emptyTemplate);
  const [editor, setEditor] = useState<null | "add" | number>(null);
  const editing = typeof editor === "number" ? rows.find((row) => row.id === editor) : null;
  async function load() { setRows(await api("/api/admin/templates")); }
  useEffect(() => { load().catch((error) => onError(error.message)); }, []);
  async function save(event: FormEvent) {
    event.preventDefault();
    try {
      const path = editor === "add" ? "/api/admin/templates" : `/api/admin/templates/${editor}`;
      await api(path, { method: editor === "add" ? "POST" : "PATCH", body: JSON.stringify(form) });
      setForm(emptyTemplate);
      setEditor(null);
      await load();
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not save the template");
    }
  }
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="m-0 font-archivo text-[28px] font-extrabold">Templates</h1>
        <button type="button" className={buttonClass} onClick={() => { setEditor("add"); setForm(emptyTemplate); }}>Add</button>
      </div>
      {editor !== null ? (
        <div className="grid items-start gap-3 lg:grid-cols-2">
        <form className="flex flex-col gap-3 rounded-[14px] border border-[#E4E1DC] bg-white p-4" onSubmit={save}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Name"><input className={field} required value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} /></Field>
            <Field label="Channel">
              <select className={field} value={form.channel} disabled={Boolean(editing?.system_key)} onChange={(event) => setForm({ ...form, channel: event.target.value })}>
                <option value="email">Email</option>
                <option value="sms">SMS</option>
              </select>
            </Field>
          </div>
          {form.channel === "email" ? (
            <Field label="Subject">
              <input className={field} required placeholder="IBMC 2027 · ₱2,000 due in 3 days · {{installment}}" value={form.subject} onChange={(event) => setForm({ ...form, subject: event.target.value })} />
            </Field>
          ) : null}
          <Field label="Message">
            <textarea className={`${field} min-h-28`} required value={form.body} onChange={(event) => setForm({ ...form, body: event.target.value })} />
          </Field>
          <p className="m-0 text-[13px] text-[#5C5C63]">Placeholders: {"{{first_name}}"} {"{{amount}}"} {"{{due_date}}"} {"{{when}}"} {"{{pay_url}}"} {"{{reference}}"} {"{{pass_url}}"} {"{{installment}}"} {"{{product}}"} {"{{plan_note}}"}</p>
          <p className="m-0 text-[13px] text-[#5C5C63]">{"{{when}}"} is due today, due tomorrow, or due in 7 days. {"{{installment}}"} is the payment number, such as 2 of 7. {"{{pass_url}}"} fills in after the seat is fully paid.</p>
          <p className="m-0 text-[13px] text-[#5C5C63]">{"{{plan_note}}"} is the ₱200 test schedule. The preview includes it. Other tickets leave it blank.</p>
          {editing?.system_key ? (
            <p className="m-0 text-[13px] text-[#5C5C63]">
              {editing.system_key.startsWith("entry_pass")
                ? "Built-in QR ticket. The next send uses this message. The email still includes the QR code."
                : "Built-in payment reminder. The next send uses this message. The email still includes the amount and the pay button."}
            </p>
          ) : null}
          <div className="flex gap-2">
            <button type="submit" className={buttonClass}>{editor === "add" ? "Create template" : "Save template"}</button>
            <button type="button" className={ghostButton} onClick={() => setEditor(null)}>Back</button>
          </div>
        </form>
        <TemplatePreview channel={form.channel} subject={form.subject} body={form.body} systemKey={editing?.system_key || ""} />
        </div>
      ) : null}
      <DataTable columns={["Name", "Channel", "Subject", "Message", ""]} empty={rows.length === 0 ? "No templates yet." : ""}>
        {rows.map((row) => (
          <tr key={row.id}>
            <td className={`${tdClass} font-semibold`}>{row.name}{row.system_key ? <span className="ml-2 text-[12px] font-bold uppercase tracking-wide text-[#A8131F]">Built-in</span> : null}</td>
            <td className={tdClass}>{row.channel === "email" ? "Email" : "SMS"}</td>
            <td className={tdClass}>{row.subject || "—"}</td>
            <td className={`${tdClass} max-w-[360px] truncate`}>{row.body}</td>
            <td className={`${tdClass} text-right`}>
              <button type="button" className={linkButton} onClick={() => { setEditor(row.id); setForm({ name: row.name, channel: row.channel, subject: row.subject || "", body: row.body }); }}>Edit</button>
            </td>
          </tr>
        ))}
      </DataTable>
    </section>
  );
}

const emptySchedule = { name: "", templateId: "", trigger: "before_due", daysOffset: "7", startOn: "", sendTime: "09:00", frequency: "once", endsOn: "", endsAfter: "", audience: "unpaid" };

function scheduleDraft(row: Schedule): typeof emptySchedule {
  return {
    name: row.name,
    templateId: String(row.template_id),
    trigger: row.trigger,
    daysOffset: String(row.days_offset),
    startOn: row.start_on || "",
    sendTime: String(row.send_time).slice(0, 5),
    frequency: row.frequency,
    endsOn: row.ends_on || "",
    endsAfter: row.ends_after ? String(row.ends_after) : "",
    audience: row.audience,
  };
}

function schedulePayload(form: typeof emptySchedule) {
  return { ...form, templateId: Number(form.templateId), daysOffset: Number(form.daysOffset), endsAfter: form.endsAfter ? Number(form.endsAfter) : null, endsOn: form.endsOn || null, startOn: form.startOn || null };
}

function whenLabel(row: Schedule) {
  if (row.trigger === "fully_paid") return "When fully paid";
  if (row.trigger === "on_date") return row.start_on || "On a date";
  if (row.trigger === "before_due" && row.days_offset === 0) return "Due today";
  const days = `${row.days_offset} day${row.days_offset === 1 ? "" : "s"}`;
  return row.trigger === "after_registration" ? `${days} after registration` : `${days} before due`;
}

function Schedules({ onError }: { onError: (message: string) => void }) {
  const [rows, setRows] = useState<Schedule[]>([]);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [form, setForm] = useState(emptySchedule);
  const [editor, setEditor] = useState<null | "add" | number>(null);
  const editing = typeof editor === "number" ? rows.find((row) => row.id === editor) : null;
  const systemSchedule = editing?.system_key ? editing : null;
  const templateChoices = systemSchedule ? templates.filter((template) => template.channel === systemSchedule.channel) : templates;
  async function load() {
    const [schedules, messageTemplates] = await Promise.all([api("/api/admin/schedules"), api("/api/admin/templates")]);
    setRows(schedules);
    setTemplates(messageTemplates);
  }
  useEffect(() => { load().catch((error) => onError(error.message)); }, []);
  async function save(event: FormEvent) {
    event.preventDefault();
    try {
      const path = editor === "add" ? "/api/admin/schedules" : `/api/admin/schedules/${editor}`;
      await api(path, { method: editor === "add" ? "POST" : "PATCH", body: JSON.stringify(schedulePayload(form)) });
      setForm(emptySchedule);
      setEditor(null);
      await load();
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not save the schedule");
    }
  }
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="m-0 font-archivo text-[28px] font-extrabold">Schedule</h1>
        <button type="button" className={buttonClass} onClick={() => { const first = templates.find((template) => !template.system_key) || templates[0]; setEditor("add"); setForm({ ...emptySchedule, templateId: first ? String(first.id) : "" }); }}>Add</button>
      </div>
      {editor !== null ? (
        <form className="grid gap-3 rounded-[14px] border border-[#E4E1DC] bg-white p-4 sm:grid-cols-2" onSubmit={save}>
          <Field label="Name"><input className={field} required value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} /></Field>
          <Field label="Template">
            <select className={field} required value={form.templateId} onChange={(event) => setForm({ ...form, templateId: event.target.value })}>
              <option value="">Choose a template</option>
              {templateChoices.map((template) => <option key={template.id} value={template.id}>{template.name} · {template.channel}</option>)}
            </select>
          </Field>
          <Field label="When to send">
            <select className={field} value={form.trigger} disabled={Boolean(systemSchedule)} onChange={(event) => setForm({ ...form, trigger: event.target.value })}>
              {form.trigger === "fully_paid" ? <option value="fully_paid">When fully paid</option> : null}
              <option value="before_due">Before a due date</option>
              <option value="after_registration">After registration</option>
              <option value="on_date">On a date</option>
            </select>
          </Field>
          {form.trigger === "fully_paid" ? (
            <p className="m-0 self-end pb-3 text-[13px] text-[#5C5C63]">Sends when the seat is fully paid.</p>
          ) : form.trigger === "on_date" ? (
            <Field label="Date"><input className={field} type="date" required value={form.startOn} onChange={(event) => setForm({ ...form, startOn: event.target.value })} /></Field>
          ) : (
            <Field label="Days"><input className={field} type="number" min="0" value={form.daysOffset} onChange={(event) => setForm({ ...form, daysOffset: event.target.value })} /></Field>
          )}
          {form.trigger === "fully_paid" ? null : <Field label="Send time"><input className={field} type="time" value={form.sendTime} onChange={(event) => setForm({ ...form, sendTime: event.target.value })} /></Field>}
          <Field label="Frequency">
            <select className={field} value={form.frequency} disabled={Boolean(systemSchedule)} onChange={(event) => setForm({ ...form, frequency: event.target.value })}>
              <option value="once">Once</option>
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
            </select>
          </Field>
          <Field label="Who">
            <select className={field} value={form.audience} disabled={Boolean(systemSchedule)} onChange={(event) => setForm({ ...form, audience: event.target.value })}>
              <option value="unpaid">Unpaid balances</option>
              <option value="fully_paid">Fully paid</option>
              <option value="all">Everyone confirmed</option>
            </select>
          </Field>
          <Field label="End date"><input className={field} type="date" disabled={Boolean(systemSchedule)} value={form.endsOn} onChange={(event) => setForm({ ...form, endsOn: event.target.value })} /></Field>
          <Field label="Stop after"><input className={field} type="number" min="1" disabled={Boolean(systemSchedule)} placeholder="Number of sends" value={form.endsAfter} onChange={(event) => setForm({ ...form, endsAfter: event.target.value })} /></Field>
          {systemSchedule ? (
            <p className="m-0 text-[13px] text-[#5C5C63] sm:col-span-2">
              {systemSchedule.trigger === "fully_paid"
                ? "Built-in QR ticket. You can change the message. It sends when the seat is fully paid."
                : "Built-in payment reminder. You can change the message, how many days before the due date it sends, and the send time."}
            </p>
          ) : null}
          <div className="flex gap-2 sm:col-span-2">
            <button type="submit" className={buttonClass}>{editor === "add" ? "Create schedule" : "Save schedule"}</button>
            <button type="button" className={ghostButton} onClick={() => setEditor(null)}>Back</button>
          </div>
        </form>
      ) : null}
      <DataTable columns={["Name", "Template", "When", "Frequency", "Who", "Ends", ""]} empty={rows.length === 0 ? "No schedules yet." : ""}>
        {rows.map((row) => (
          <tr key={row.id}>
            <td className={`${tdClass} font-semibold`}>{row.name}{row.system_key ? <span className="ml-2 text-[12px] font-bold uppercase tracking-wide text-[#A8131F]">Built-in</span> : null}</td>
            <td className={tdClass}>{row.template_name} · {row.channel === "email" ? "Email" : "SMS"}</td>
            <td className={tdClass}>{row.trigger === "fully_paid" ? whenLabel(row) : `${whenLabel(row)} · ${String(row.send_time).slice(0, 5)}`}</td>
            <td className={tdClass}>{titleCase(row.frequency)}</td>
            <td className={tdClass}>{titleCase(row.audience)}</td>
            <td className={tdClass}>{[row.ends_on, row.ends_after ? `after ${row.ends_after}` : ""].filter(Boolean).join(" · ") || "—"}</td>
            <td className={`${tdClass} text-right`}><button type="button" className={linkButton} onClick={() => { setEditor(row.id); setForm(scheduleDraft(row)); }}>Edit</button></td>
          </tr>
        ))}
      </DataTable>
    </section>
  );
}

const emptyMember = { fullName: "", email: "", mobile: "", chapter: "", category: "", businessName: "", ticketType: "", regStatus: "updated" as Member["regStatus"], country: "", goldClub: false, sponsors2026: null as number | null, sponsorsAugDec2026: null as number | null, sponsorDataAsOf: "", goldReward: "", trainingRole: "" };

const trainingRoles = [
  { value: "director", label: "Training Director · 25%" },
  { value: "regional", label: "Regional Training Director · 50%" },
  { value: "national", label: "National Training Director · 75%" },
];

function trainingRoleLabel(role: string | undefined) {
  return trainingRoles.find((item) => item.value === role)?.label || "";
}

type Chapter = { id: number; name: string };

type RegisterMemberTarget = { id: number; fullName: string };

function quoteForPlan(product: MemberRegisterProduct, paymentPlan: string) {
  if (paymentPlan === "jan15") return product.installmentJan15;
  if (paymentPlan === "installment") return product.installment;
  return product.full;
}

function availablePlan(product: MemberRegisterProduct | undefined, paymentPlan: string) {
  if (paymentPlan === "jan15" && product?.installmentJan15) return "jan15";
  if ((paymentPlan === "installment" || paymentPlan === "jan15") && product?.allowsInstallment) return "installment";
  return "full";
}

function registerPlanLabel(paymentPlan: string) {
  if (paymentPlan === "jan15") return "Installment from Jan 15";
  if (paymentPlan === "installment") return "Installment";
  return "Full";
}

const emptyRegisterDraft = {
  productCode: "first_mover",
  paymentPlan: "full",
  bankReference: "",
  paidOn: "",
  amountReceived: "",
  notes: "",
  sendEmail: true,
  shareReference: false,
};

function MemberBankRegisterDialog({
  target,
  onClose,
  onError,
  onRegistered,
  onAlreadyRegistered,
}: {
  target: RegisterMemberTarget | null;
  onClose: () => void;
  onError: (message: string) => void;
  onRegistered: (reference: string) => void;
  onAlreadyRegistered?: (reference: string) => void;
}) {
  const [options, setOptions] = useState<MemberRegisterOptions | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [draft, setDraft] = useState(emptyRegisterDraft);

  useEffect(() => {
    if (!target) {
      setOptions(null);
      setConfirm(false);
      setBusy(false);
      setDraft(emptyRegisterDraft);
      return;
    }
    let cancelled = false;
    setBusy(true);
    setConfirm(false);
    setOptions(null);
    api(`/api/admin/members/${target.id}/register-options`)
      .then((payload: MemberRegisterOptions) => {
        if (cancelled) return;
        if (payload.registration?.reference) {
          onClose();
          onAlreadyRegistered?.(payload.registration.reference);
          return;
        }
        const productCode = payload.defaultProductCode || payload.products[0]?.code || "first_mover";
        const product = payload.products.find((item) => item.code === productCode) || payload.products[0];
        const paymentPlan = product?.allowsInstallment ? "installment" : "full";
        const quote = paymentPlan === "installment" ? product?.installment : product?.full;
        setOptions(payload);
        setDraft({
          productCode,
          paymentPlan,
          bankReference: "",
          paidOn: payload.today || "",
          amountReceived: quote ? String(quote.dueTodayCents / 100) : "",
          notes: "",
          sendEmail: true,
          shareReference: false,
        });
      })
      .catch((error) => {
        if (cancelled) return;
        onClose();
        onError(error instanceof Error ? error.message : "Could not load registration options");
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => { cancelled = true; };
  }, [target?.id]);

  if (!target) return null;

  const product = options?.products.find((item) => item.code === draft.productCode) || null;
  const quote = product ? quoteForPlan(product, draft.paymentPlan) : null;

  function updatePlan(productCode: string, paymentPlan: string) {
    const nextProduct = options?.products.find((item) => item.code === productCode);
    const plan = availablePlan(nextProduct, paymentPlan);
    const nextQuote = nextProduct ? quoteForPlan(nextProduct, plan) : null;
    setDraft((current) => ({
      ...current,
      productCode,
      paymentPlan: plan,
      amountReceived: nextQuote ? String(nextQuote.dueTodayCents / 100) : current.amountReceived,
    }));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!target || !confirm || !quote) return;
    setBusy(true);
    try {
      const amountText = draft.amountReceived.trim();
      const amountReceivedCents = amountText === "" ? null : Math.round(Number(amountText) * 100);
      if (amountText !== "" && (!Number.isFinite(amountReceivedCents) || (amountReceivedCents ?? 0) < 0)) {
        throw new Error("Amount received must be a valid number.");
      }
      const created = await api(`/api/admin/members/${target.id}/register`, {
        method: "POST",
        body: JSON.stringify({
          productCode: draft.productCode,
          paymentPlan: draft.paymentPlan === "jan15" ? "installment" : draft.paymentPlan,
          installmentSchedule: draft.paymentPlan === "jan15" ? "jan15" : undefined,
          bankReference: draft.bankReference.trim(),
          paidOn: draft.paidOn,
          amountReceivedCents,
          notes: draft.notes.trim(),
          sendEmail: draft.sendEmail,
          shareReference: draft.shareReference,
        }),
      });
      onClose();
      if (created?.reference) onRegistered(created.reference);
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not register the member");
    } finally {
      setBusy(false);
    }
  }

  if (!options) {
    return busy ? (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#141416]/45 px-4" role="status" aria-live="polite">
        <p className="m-0 rounded-[14px] border border-[#E4E1DC] bg-[#FDFCFA] px-4 py-3 text-sm text-[#5C5C63]">Loading registration…</p>
      </div>
    ) : null;
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#141416]/45 px-4" role="dialog" aria-modal="true" aria-labelledby="member-register-title">
      <form className="max-h-[90vh] w-full max-w-[520px] overflow-y-auto rounded-[16px] border border-[#E4E1DC] bg-[#FDFCFA] p-5 shadow-[0_18px_50px_rgba(20,20,22,0.18)]" onSubmit={submit}>
        <p className="m-0 text-xs font-bold tracking-[0.16em] text-[#A8131F] uppercase">IBMC 2027 · Bank register</p>
        <h2 id="member-register-title" className="m-0 mt-2 font-archivo text-[26px] leading-tight font-extrabold">Register {target.fullName}?</h2>
        <p className="m-0 mt-2 text-sm leading-normal text-[#5C5C63]">
          Creates a registration and records the opening bank payment. Ask first, then confirm below.
        </p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <Field label="Ticket">
            <select className={field} value={draft.productCode} onChange={(event) => updatePlan(event.target.value, draft.paymentPlan)}>
              {options.products.map((item) => (
                <option key={item.code} value={item.code}>
                  {item.name}{item.inSalesWindow ? " · active" : ""}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Payment plan">
            <select className={field} value={draft.paymentPlan} onChange={(event) => updatePlan(draft.productCode, event.target.value)}>
              <option value="full">Full payment</option>
              {product?.allowsInstallment ? <option value="installment">Installment</option> : null}
              {product?.installmentJan15 ? <option value="jan15">Installment from Jan 15</option> : null}
            </select>
          </Field>
          <Field label="Bank reference">
            <input
              className={field}
              required={(quote?.dueTodayCents || 0) > 0}
              value={draft.bankReference}
              onChange={(event) => setDraft({ ...draft, bankReference: event.target.value })}
              placeholder="Deposit / transfer reference"
            />
          </Field>
          <Field label="Date paid">
            <input className={field} type="date" value={draft.paidOn} onChange={(event) => setDraft({ ...draft, paidOn: event.target.value })} />
          </Field>
          <Field label="Amount received">
            <input
              className={field}
              inputMode="decimal"
              value={draft.amountReceived}
              onChange={(event) => setDraft({ ...draft, amountReceived: event.target.value })}
              placeholder={quote ? String(quote.dueTodayCents / 100) : ""}
            />
          </Field>
          <Field label="Notes">
            <input
              className={field}
              value={draft.notes}
              onChange={(event) => setDraft({ ...draft, notes: event.target.value })}
              placeholder="Optional bank details"
            />
          </Field>
        </div>
        <div className="mt-3 rounded-[12px] border border-[#E4E1DC] bg-white px-3 py-3 text-sm text-[#3A3A40]">
          {quote ? (
            <>
              <p className="m-0 font-semibold">{quote.productName} · {registerPlanLabel(draft.paymentPlan)}</p>
              <p className="m-0 mt-1">
                Due today {money(quote.dueTodayCents, quote.currency)}
                {quote.discountCents > 0 ? ` · Gold saves ${money(quote.discountCents, quote.currency)}` : ""}
                {" · "}Ticket total {money(quote.totalCents, quote.currency)}
              </p>
              {quote.rows?.length ? (
                <ul className="m-0 mt-2 flex list-none flex-col gap-1 p-0 text-[13px] text-[#5C5C63]">
                  {quote.rows.map((row) => (
                    <li key={`${row.label}-${row.amountCents}`}>{row.label} · {money(row.amountCents, quote.currency)}</li>
                  ))}
                </ul>
              ) : null}
              {draft.paymentPlan === "jan15" ? (
                <p className="m-0 mt-2 text-[13px] text-[#5C5C63]">This records the ₱1,000 already paid to the bank. The dates above are what is still due.</p>
              ) : null}
              {quote.appliedLabel ? <p className="m-0 mt-1 text-[#5C5C63]">Lowest rate: {quote.appliedLabel}</p> : null}
              {quote.goldReward && quote.goldReward !== "GOLD_NONE" ? (
                <p className="m-0 mt-1 text-[#5C5C63]">Gold reward: {quote.goldReward.replace("GOLD_", "")}</p>
              ) : null}
              <p className="m-0 mt-1 text-[13px] text-[#5C5C63]">
                Settlement uses the schedule amount above. Amount received is kept in the payment notes for audit.
              </p>
            </>
          ) : (
            <p className="m-0 text-[#A8131F]">This ticket/plan is not available.</p>
          )}
        </div>
        <label className="mt-3 flex items-start gap-2 text-sm font-semibold">
          <input type="checkbox" className="mt-0.5 h-5 w-5 accent-[#D0202E]" checked={draft.shareReference} onChange={(event) => setDraft({ ...draft, shareReference: event.target.checked })} />
          <span>Shared bank reference. This deposit reference is already used on another payment.</span>
        </label>
        <label className="mt-3 flex items-center gap-2 text-sm font-semibold">
          <input type="checkbox" className="h-5 w-5 accent-[#D0202E]" checked={draft.sendEmail} onChange={(event) => setDraft({ ...draft, sendEmail: event.target.checked })} />
          Send payment confirmation / entry pass email
        </label>
        <label className="mt-3 flex items-start gap-2 text-sm font-semibold">
          <input type="checkbox" className="mt-0.5 h-5 w-5 accent-[#D0202E]" checked={confirm} onChange={(event) => setConfirm(event.target.checked)} />
          <span>I confirmed this bank payment and want to register {target.fullName} now.</span>
        </label>
        <div className="mt-5 flex flex-wrap gap-2">
          <button type="submit" className={buttonClass} disabled={busy || !confirm || !quote}>
            {busy ? "Registering…" : "Register with bank payment"}
          </button>
          <button type="button" className={ghostButton} disabled={busy} onClick={onClose}>Cancel</button>
        </div>
      </form>
    </div>
  );
}

type ChapterProgressMember = {
  id: number;
  fullName: string;
  email: string;
  mobile: string;
  registered: boolean;
  reference: string | null;
  plan: "full" | "installment" | null;
  planLabel: string;
  fullyPaid: boolean;
  registeredAt: string | null;
};

type ChapterProgress = {
  id: number | null;
  name: string;
  total: number;
  registered: number;
  percent: number | null;
  members: ChapterProgressMember[];
};

function Chapters({
  onError,
  onOpenRegistration,
  onEditMember,
}: {
  onError: (message: string) => void;
  onOpenRegistration?: (reference: string) => void;
  onEditMember?: (id: number) => void;
}) {
  const [rows, setRows] = useState<Chapter[]>([]);
  const [progress, setProgress] = useState<ChapterProgress[]>([]);
  const [name, setName] = useState("");
  const [editor, setEditor] = useState<null | "add" | number>(null);
  const [managing, setManaging] = useState(false);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [registerTarget, setRegisterTarget] = useState<RegisterMemberTarget | null>(null);

  async function load() {
    const [chapterRows, progressRows] = await Promise.all([
      api("/api/admin/chapters"),
      api("/api/admin/chapters/progress"),
    ]);
    setRows(chapterRows);
    setProgress(progressRows);
  }
  useEffect(() => { load().catch((error) => onError(error.message)); }, []);

  async function save(event: FormEvent) {
    event.preventDefault();
    try {
      const path = editor === "add" ? "/api/admin/chapters" : `/api/admin/chapters/${editor}`;
      await api(path, { method: editor === "add" ? "POST" : "PATCH", body: JSON.stringify({ name }) });
      setName("");
      setEditor(null);
      await load();
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not save the chapter");
    }
  }

  async function upload(file: File) {
    const csv = await file.text();
    try {
      const payload = await api("/api/admin/chapters/upload", { method: "POST", body: JSON.stringify({ csv }) });
      setRows(payload.chapters);
      setProgress(await api("/api/admin/chapters/progress"));
    } catch (error) {
      onError(error instanceof Error ? error.message : "Upload failed");
    }
  }

  const visibleProgress = progress.filter((row) => matches(query, [row.name, ...row.members.flatMap((member) => [member.fullName, member.email, member.reference, member.planLabel])]));
  const visibleChapters = rows.filter((row) => matches(query, [row.name]));
  const progressEmpty = progress.length === 0 ? "No chapters yet." : visibleProgress.length === 0 ? "No chapters match that search." : "";
  const manageEmpty = rows.length === 0 ? "No chapters yet." : visibleChapters.length === 0 ? "No chapters match that search." : "";
  const registeredTotal = progress.reduce((sum, row) => sum + row.registered, 0);
  const memberTotal = progress.reduce((sum, row) => sum + row.total, 0);

  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="m-0 font-archivo text-[28px] font-extrabold">Chapters</h1>
          <p className="m-0 mt-1 text-sm text-[#5C5C63]">
            Registered members over roster size. Expand a chapter to see the full roster, sorted by name.
            {memberTotal ? ` ${registeredTotal} of ${memberTotal} registered overall.` : ""}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={ghostButton}
            onClick={() => {
              setManaging((current) => !current);
              setEditor(null);
              setName("");
            }}
          >
            {managing ? "Back to progress" : "Manage chapters"}
          </button>
          {managing ? (
            <>
              <label className={ghostButton}>
                Upload chapters
                <input className="sr-only" type="file" accept=".csv,text/csv,.txt,text/plain" onChange={(event) => { const file = event.target.files?.[0]; if (file) upload(file); event.target.value = ""; }} />
              </label>
              <button type="button" className={buttonClass} onClick={() => { setEditor("add"); setName(""); }}>Add</button>
            </>
          ) : null}
        </div>
      </div>
      <SearchBox value={query} onChange={setQuery} placeholder={managing ? "Search chapters" : "Search chapters or members"} />
      {managing && editor !== null ? (
        <form className="flex flex-wrap items-end gap-3 rounded-[14px] border border-[#E4E1DC] bg-white p-4" onSubmit={save}>
          <Field label="Chapter name"><input className={field} required value={name} onChange={(event) => setName(event.target.value)} /></Field>
          <button type="submit" className={buttonClass}>{editor === "add" ? "Add chapter" : "Save chapter"}</button>
          <button type="button" className={ghostButton} onClick={() => setEditor(null)}>Back</button>
          <p className="m-0 w-full text-[13px] text-[#5C5C63]">Upload one chapter name per line. A header named chapter or name is optional.</p>
        </form>
      ) : null}
      {managing ? (
        <DataTable columns={["Chapter", ""]} empty={manageEmpty}>
          {visibleChapters.map((row) => (
            <tr key={row.id}>
              <td className={`${tdClass} font-semibold`}>{row.name}</td>
              <td className={`${tdClass} text-right`}><button type="button" className={linkButton} onClick={() => { setEditor(row.id); setName(row.name); }}>Edit</button></td>
            </tr>
          ))}
        </DataTable>
      ) : (
        <div className="overflow-x-auto rounded-[14px] border border-[#E4E1DC] bg-white">
          {progressEmpty ? <p className="m-0 px-3 py-4 text-sm text-[#5C5C63]">{progressEmpty}</p> : (
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>Chapter</th>
                  <th className={`${thClass} text-right`}>Registered</th>
                  <th className={`${thClass} text-right`}>%</th>
                  <th className={thClass} />
                </tr>
              </thead>
              <tbody>
                {visibleProgress.map((row) => {
                  const key = row.id == null ? `name:${row.name}` : String(row.id);
                  const open = Boolean(expanded[key]);
                  return (
                    <Fragment key={key}>
                      <tr>
                        <td className={`${tdClass} font-semibold`}>{row.name}</td>
                        <td className={`${tdClass} whitespace-nowrap text-right`}>{row.registered} / {row.total}</td>
                        <td className={`${tdClass} whitespace-nowrap text-right font-semibold`}>{row.percent === null ? "—" : `${row.percent}%`}</td>
                        <td className={`${tdClass} whitespace-nowrap text-right`}>
                          <button
                            type="button"
                            className={linkButton}
                            onClick={() => setExpanded((current) => ({ ...current, [key]: !open }))}
                          >
                            {open ? "Collapse" : "Expand"}
                          </button>
                        </td>
                      </tr>
                      {open ? (
                        <tr>
                          <td className={`${tdClass} bg-[#FDFCFA]`} colSpan={4}>
                            {row.members.length === 0 ? (
                              <p className="m-0 text-sm text-[#5C5C63]">No members on this chapter roster yet.</p>
                            ) : (
                              <div className="flex flex-col gap-2">
                                {row.members.map((member) => (
                                  <div key={member.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-[#F0EDE8] pb-2 last:border-b-0 last:pb-0">
                                    <div className="flex min-w-0 items-start gap-1">
                                      <div className="flex shrink-0 items-center gap-0.5 pt-0.5">
                                        {member.reference ? (
                                          <button type="button" className={iconButton} title="View registration" aria-label="View registration" onClick={() => onOpenRegistration?.(member.reference!)}>
                                            <Ticket className="h-4 w-4" strokeWidth={2.25} />
                                          </button>
                                        ) : (
                                          <button
                                            type="button"
                                            className={iconButton}
                                            title="Register"
                                            aria-label="Register"
                                            onClick={() => setRegisterTarget({ id: member.id, fullName: member.fullName })}
                                          >
                                            <UserPlus className="h-4 w-4" strokeWidth={2.25} />
                                          </button>
                                        )}
                                        <button type="button" className={iconButton} title="Edit" aria-label="Edit" onClick={() => onEditMember?.(member.id)}>
                                          <Pencil className="h-4 w-4" strokeWidth={2.25} />
                                        </button>
                                      </div>
                                      <div className="min-w-0">
                                        <p className="m-0 font-semibold">{member.fullName}</p>
                                        <p className="m-0 text-[13px] text-[#5C5C63]">{member.email} · {member.mobile}</p>
                                        {member.registered && member.registeredAt ? (
                                          <p className="m-0 text-[13px] text-[#5C5C63]">Registered {formatDateTime(member.registeredAt)}</p>
                                        ) : null}
                                      </div>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-3 text-right">
                                      <span className="text-sm text-[#5C5C63]">{member.planLabel}</span>
                                      {member.reference ? (
                                        <button type="button" className={linkButton} onClick={() => onOpenRegistration?.(member.reference!)}>
                                          {member.reference}
                                        </button>
                                      ) : null}
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )}
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}
      <MemberBankRegisterDialog
        target={registerTarget}
        onClose={() => setRegisterTarget(null)}
        onError={onError}
        onAlreadyRegistered={(reference) => onOpenRegistration?.(reference)}
        onRegistered={async () => {
          try {
            setProgress(await api("/api/admin/chapters/progress"));
          } catch (error) {
            onError(error instanceof Error ? error.message : "Could not refresh chapter progress");
          }
        }}
      />
    </section>
  );
}

const memberPageSize = 20;

function Members({
  onError,
  onOpenRegistration,
  focusMemberId = null,
  onFocusedMember,
}: {
  onError: (message: string) => void;
  onOpenRegistration?: (reference: string) => void;
  focusMemberId?: number | null;
  onFocusedMember?: () => void;
}) {
  const [rows, setRows] = useState<Member[]>([]);
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [tags, setTags] = useState<MessageTag[]>([]);
  const [memberTags, setMemberTags] = useState<Record<number, number[]>>({});
  const [form, setForm] = useState(emptyMember);
  const [editor, setEditor] = useState<null | "add" | number>(null);
  const [selectedTagIds, setSelectedTagIds] = useState<number[]>([]);
  const [query, setQuery] = useState("");
  const [goldFilter, setGoldFilter] = useState("all");
  const [rewardFilter, setRewardFilter] = useState("");
  const [page, setPage] = useState(1);
  const [registerTarget, setRegisterTarget] = useState<RegisterMemberTarget | null>(null);
  const [loaded, setLoaded] = useState(false);

  async function load() {
    const [members, chapterRows, tagRows, assignments] = await Promise.all([
      api("/api/admin/members"),
      api("/api/admin/chapters"),
      api("/api/admin/message-tags"),
      api("/api/admin/message-tag-assignments"),
    ]);
    setRows(members);
    setChapters(chapterRows);
    setTags(tagRows);
    setMemberTags(assignments.members || {});
    setLoaded(true);
  }
  useEffect(() => { load().catch((error) => onError(error.message)); }, []);

  async function createTag(label: string) {
    try {
      const tag = await api("/api/admin/message-tags", { method: "POST", body: JSON.stringify({ label }) });
      setTags((current) => current.some((row) => row.id === tag.id) ? current : [...current, tag]);
      return tag as MessageTag;
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not create tag");
      return null;
    }
  }

  async function saveTags(nextIds: number[]) {
    setSelectedTagIds(nextIds);
    if (!editor || editor === "add") return;
    try {
      await api(`/api/admin/members/${editor}/tags`, { method: "PUT", body: JSON.stringify({ tagIds: nextIds }) });
      setMemberTags((current) => ({ ...current, [editor]: nextIds }));
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not save tags");
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    try {
      if (editor && editor !== "add") {
        await api(`/api/admin/members/${editor}`, { method: "PATCH", body: JSON.stringify(form) });
        await api(`/api/admin/members/${editor}/tags`, { method: "PUT", body: JSON.stringify({ tagIds: selectedTagIds }) });
      } else {
        const created = await api("/api/admin/members", { method: "POST", body: JSON.stringify(form) });
        if (created?.id && selectedTagIds.length) {
          await api(`/api/admin/members/${created.id}/tags`, { method: "PUT", body: JSON.stringify({ tagIds: selectedTagIds }) });
        }
      }
      setForm(emptyMember);
      setSelectedTagIds([]);
      setEditor(null);
      await load();
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not save the member");
    }
  }

  async function upload(file: File) {
    const csv = await file.text();
    try {
      const payload = await api("/api/admin/members/upload", { method: "POST", body: JSON.stringify({ csv }) });
      setRows(payload.members);
    } catch (error) {
      onError(error instanceof Error ? error.message : "Upload failed");
    }
  }

  useEffect(() => {
    if (!focusMemberId || !loaded) return;
    const row = rows.find((member) => member.id === focusMemberId);
    if (!row) {
      onError("That member was not found.");
      onFocusedMember?.();
      return;
    }
    setEditor(row.id);
    setForm(row);
    setSelectedTagIds(memberTags[row.id] || []);
    onFocusedMember?.();
  }, [focusMemberId, loaded, rows]);

  const visible = rows.filter((row) => {
    if (goldFilter === "gold" && !row.goldClub) return false;
    if (rewardFilter && row.goldReward !== rewardFilter) return false;
    return matches(query, [row.fullName, row.email, row.mobile, row.chapter, row.category, row.businessName, row.ticketType, row.regStatus, row.country, row.registrationReference]);
  });
  const pageCount = Math.max(1, Math.ceil(visible.length / memberPageSize));
  const currentPage = Math.min(page, pageCount);
  const pageStart = (currentPage - 1) * memberPageSize;
  const pageRows = visible.slice(pageStart, pageStart + memberPageSize);
  const empty = rows.length === 0 ? "No members yet." : visible.length === 0 ? "No members match that search." : "";

  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="m-0 font-archivo text-[28px] font-extrabold">Members</h1>
        <div className="flex flex-wrap gap-2">
          <label className={ghostButton}>
            Upload roster
            <input className="sr-only" type="file" accept=".csv,text/csv" onChange={(event) => { const file = event.target.files?.[0]; if (file) upload(file); event.target.value = ""; }} />
          </label>
          <button type="button" className={buttonClass} onClick={() => { setEditor("add"); setForm(emptyMember); setSelectedTagIds([]); }}>Add</button>
        </div>
      </div>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="min-w-0 flex-1">
          <SearchBox value={query} onChange={(value) => { setQuery(value); setPage(1); }} placeholder="Search name, email, mobile, chapter, or business" />
        </div>
        <select className={`${field} sm:w-44`} value={goldFilter} onChange={(event) => { setGoldFilter(event.target.value); setPage(1); }}>
          <option value="all">All members</option>
          <option value="gold">Gold club</option>
        </select>
        <select className={`${field} sm:w-44`} value={rewardFilter} onChange={(event) => { setRewardFilter(event.target.value); setPage(1); }}>
          <option value="">All rewards</option>
          {goldRewards.map((reward) => <option key={reward.value} value={reward.value}>{reward.label}</option>)}
        </select>
      </div>
      {visible.length > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="m-0 text-sm text-[#5C5C63]">{pageStart + 1}–{pageStart + pageRows.length} of {visible.length}</p>
          <div className="flex items-center gap-2">
            <button type="button" className={`${ghostButton} px-3 py-2 disabled:opacity-40`} disabled={currentPage <= 1} onClick={() => setPage(currentPage - 1)}>Previous</button>
            <span className="text-sm text-[#5C5C63]">Page {currentPage} of {pageCount}</span>
            <button type="button" className={`${ghostButton} px-3 py-2 disabled:opacity-40`} disabled={currentPage >= pageCount} onClick={() => setPage(currentPage + 1)}>Next</button>
          </div>
        </div>
      ) : null}
      {editor !== null ? (
        <form className="grid gap-3 rounded-[14px] border border-[#E4E1DC] bg-white p-4 sm:grid-cols-2" onSubmit={save}>
          <Field label="Name"><input className={field} required value={form.fullName} onChange={(event) => setForm({ ...form, fullName: event.target.value })} /></Field>
          <Field label="Email"><input className={field} type="email" required value={form.email} onChange={(event) => setForm({ ...form, email: event.target.value })} /></Field>
          <Field label="Mobile"><input className={field} required value={form.mobile} onChange={(event) => setForm({ ...form, mobile: event.target.value })} /></Field>
          <Field label="Chapter">
            <select className={field} value={form.chapter} onChange={(event) => setForm({ ...form, chapter: event.target.value })}>
              <option value="">Select a chapter</option>
              {form.chapter && !chapters.some((chapter) => chapter.name.toLowerCase() === form.chapter.toLowerCase()) ? <option value={form.chapter}>{form.chapter}</option> : null}
              {chapters.map((chapter) => <option key={chapter.id} value={chapter.name}>{chapter.name}</option>)}
            </select>
          </Field>
          <Field label="Category"><input className={field} value={form.category} onChange={(event) => setForm({ ...form, category: event.target.value })} /></Field>
          <Field label="Business name"><input className={field} value={form.businessName} onChange={(event) => setForm({ ...form, businessName: event.target.value })} /></Field>
          <Field label="Ticket type"><input className={field} value={form.ticketType} onChange={(event) => setForm({ ...form, ticketType: event.target.value })} /></Field>
          <Field label="Reg status">
            <select className={field} value={form.regStatus} onChange={(event) => setForm({ ...form, regStatus: event.target.value as Member["regStatus"] })}>
              <option value="updated">Updated</option>
              <option value="delayed">Delayed</option>
              <option value="cancelled">Cancelled</option>
            </select>
          </Field>
          <Field label="Country"><input className={field} value={form.country} onChange={(event) => setForm({ ...form, country: event.target.value })} /></Field>
          <label className="flex items-center gap-2 text-sm font-semibold sm:col-span-2">
            <input type="checkbox" className="h-5 w-5 accent-[#D0202E]" checked={form.goldClub} onChange={(event) => setForm({ ...form, goldClub: event.target.checked })} />
            Gold club member
          </label>
          <Field label="Sponsors 2026"><input className={field} type="number" min="0" value={form.sponsors2026 ?? ""} onChange={(event) => setForm({ ...form, sponsors2026: event.target.value === "" ? null : Number(event.target.value) })} /></Field>
          <Field label="Sponsors Aug–Dec 2026"><input className={field} type="number" min="0" value={form.sponsorsAugDec2026 ?? ""} onChange={(event) => setForm({ ...form, sponsorsAugDec2026: event.target.value === "" ? null : Number(event.target.value) })} /></Field>
          <Field label="Sponsor data as of"><input className={field} type="date" value={form.sponsorDataAsOf} onChange={(event) => setForm({ ...form, sponsorDataAsOf: event.target.value })} /></Field>
          <Field label="Training director">
            <select className={field} value={form.trainingRole || ""} onChange={(event) => setForm({ ...form, trainingRole: event.target.value })}>
              <option value="">None</option>
              {trainingRoles.map((role) => <option key={role.value} value={role.value}>{role.label}</option>)}
            </select>
          </Field>
          <Field label="Gold reward">
            <select className={field} value={form.goldReward} onChange={(event) => setForm({ ...form, goldReward: event.target.value })}>
              <option value="">None</option>
              {goldRewards.map((reward) => <option key={reward.value} value={reward.value}>{reward.label}</option>)}
              {form.goldReward && !goldRewards.some((reward) => reward.value === form.goldReward) ? <option value={form.goldReward}>{form.goldReward}</option> : null}
            </select>
          </Field>
          <div className="flex flex-col gap-1 sm:col-span-2">
            <span className="text-[13px] font-semibold text-[#3A3A40]">Messaging tags</span>
            <TagPicker tags={tags} selectedIds={selectedTagIds} onChange={(ids) => { saveTags(ids).catch(() => undefined); }} onCreate={createTag} lockManaged />
            <p className="m-0 text-[13px] text-[#5C5C63]">{editor === "add" ? "Tags are saved when you add the member." : "Clicking a tag saves it on this member. Payment tags update automatically."}</p>
          </div>
          <p className="m-0 text-[13px] text-[#5C5C63] sm:col-span-2">CSV columns: name, email, mobile, chapter, category, business name, ticket type, reg status, country, gold club member, training director.</p>
          <div className="flex gap-2 sm:col-span-2">
            <button type="submit" className={buttonClass}>{editor === "add" ? "Add member" : "Save member"}</button>
            <button type="button" className={ghostButton} onClick={() => { setEditor(null); setSelectedTagIds([]); }}>Back</button>
          </div>
        </form>
      ) : null}
      <DataTable columns={["", "Date / time", "Name", "Email", "Mobile", "Chapter", "Category", "Business", "Ticket", "Status", "Country", "Gold club", "Director", "Tags"]} empty={empty}>
        {pageRows.map((row) => (
          <tr key={row.id}>
            <td className={`${tdClass} whitespace-nowrap`}>
              <div className="flex items-center gap-0.5">
                {row.registrationReference ? (
                  <button type="button" className={iconButton} title="View registration" aria-label="View registration" onClick={() => onOpenRegistration?.(row.registrationReference!)}>
                    <Ticket className="h-4 w-4" strokeWidth={2.25} />
                  </button>
                ) : (
                  <button
                    type="button"
                    className={iconButton}
                    title="Register"
                    aria-label="Register"
                    onClick={() => setRegisterTarget({ id: row.id, fullName: row.fullName })}
                  >
                    <UserPlus className="h-4 w-4" strokeWidth={2.25} />
                  </button>
                )}
                <button
                  type="button"
                  className={iconButton}
                  title="Edit"
                  aria-label="Edit"
                  onClick={() => { setEditor(row.id); setForm(row); setSelectedTagIds(memberTags[row.id] || []); }}
                >
                  <Pencil className="h-4 w-4" strokeWidth={2.25} />
                </button>
              </div>
            </td>
            <td className={`${tdClass} whitespace-nowrap`}>{row.registrationReference ? formatDateTime(row.registeredAt) : ""}</td>
            <td className={`${tdClass} font-semibold`}>{row.fullName}</td>
            <td className={tdClass}>{row.email}</td>
            <td className={tdClass}>{row.mobile}</td>
            <td className={tdClass}>{row.chapter}</td>
            <td className={tdClass}>{row.category}</td>
            <td className={tdClass}>{row.businessName}</td>
            <td className={tdClass}>{row.ticketType}</td>
            <td className={tdClass}>{titleCase(row.regStatus)}</td>
            <td className={tdClass}>{row.country}</td>
            <td className={tdClass}>{row.goldClub ? "Yes" : ""}</td>
            <td className={tdClass}>{trainingRoleLabel(row.trainingRole)}</td>
            <td className={tdClass}>{(memberTags[row.id] || []).map((id) => tags.find((tag) => tag.id === id)?.label).filter(Boolean).join(", ")}</td>
          </tr>
        ))}
      </DataTable>
      <MemberBankRegisterDialog
        target={registerTarget}
        onClose={() => setRegisterTarget(null)}
        onError={onError}
        onAlreadyRegistered={(reference) => onOpenRegistration?.(reference)}
        onRegistered={async (reference) => {
          try {
            await load();
          } catch (error) {
            onError(error instanceof Error ? error.message : "Could not refresh members");
          }
          onOpenRegistration?.(reference);
        }}
      />
    </section>
  );
}

type PaymentChannelSetting = {
  code: string;
  label: string;
  customLabel?: string;
  detail: string;
  note: string;
  customNote?: string;
  enabled: boolean;
  feePercentBps?: number | null;
  feeFixedCents?: number | null;
};

type PaynamicsMethodSetting = {
  code: string;
  label: string;
  group: string;
  detail: string;
  preset: "available" | "other" | string;
  enabled: boolean;
  feePercentBps?: number | null;
  feeFixedCents?: number | null;
};

type PaymentChannelPayload = {
  channels?: PaymentChannelSetting[];
  paynamicsMethods?: PaynamicsMethodSetting[];
  hitpayConfigured?: boolean;
  paynamicsConfigured?: boolean;
  paynamics?: { liveRealChargeWarning?: boolean; checkoutMode?: string };
};

function FeePair({
  percent,
  pesos,
  disabled,
  percentLabel,
  pesosLabel,
  onPercent,
  onPesos,
}: {
  percent: string;
  pesos: string;
  disabled?: boolean;
  percentLabel: string;
  pesosLabel: string;
  onPercent: (value: string) => void;
  onPesos: (value: string) => void;
}) {
  return (
    <div className="ml-8 flex flex-wrap items-end gap-2">
      <label className="flex w-28 flex-col gap-1 text-[12px] font-semibold text-[#5C5C63]">
        %
        <input
          className={`${field} w-full text-right tabular-nums disabled:bg-[#F6F4F1]`}
          inputMode="decimal"
          aria-label={percentLabel}
          value={percent}
          disabled={disabled}
          onChange={(event) => onPercent(event.target.value)}
        />
      </label>
      <span className="pb-2 text-[13px] text-[#5C5C63]">or</span>
      <label className="flex w-28 flex-col gap-1 text-[12px] font-semibold text-[#5C5C63]">
        Pesos
        <input
          className={`${field} w-full text-right tabular-nums disabled:bg-[#F6F4F1]`}
          inputMode="decimal"
          aria-label={pesosLabel}
          value={pesos}
          disabled={disabled}
          onChange={(event) => onPesos(event.target.value)}
        />
      </label>
    </div>
  );
}

function PaynamicsMethodChecks({
  methods,
  locked = false,
  grouped = false,
  feePercents,
  feePesos,
  onToggle,
  onPercent,
  onPesos,
}: {
  methods: PaynamicsMethodSetting[];
  locked?: boolean;
  grouped?: boolean;
  feePercents: Record<string, string>;
  feePesos: Record<string, string>;
  onToggle: (code: string, enabled: boolean) => void;
  onPercent: (code: string, value: string) => void;
  onPesos: (code: string, value: string) => void;
}) {
  if (!methods.length) return null;
  let group = "";
  return (
    <div className="overflow-hidden rounded-[14px] border border-[#D9D5CF]">
      {methods.map((method) => {
        const showGroup = grouped && method.group !== group;
        if (grouped) group = method.group;
        return (
          <div key={method.code} className={`flex flex-col gap-3 border-t border-[#E4E1DC] px-4 py-3 first:border-t-0 ${method.enabled ? "bg-[#FBE9EA]" : ""}`}>
            <label className="flex items-start gap-3">
              <input
                type="checkbox"
                className="mt-1 h-5 w-5 accent-[#D0202E]"
                checked={method.enabled}
                disabled={locked}
                onChange={(event) => onToggle(method.code, event.target.checked)}
              />
              <span className="flex flex-col gap-0.5">
                {showGroup ? <span className="text-xs font-bold tracking-[0.12em] text-[#A8131F] uppercase">{method.group}</span> : null}
                <span className="text-[15px] font-semibold">{method.label}</span>
                <span className="text-[13px] font-normal leading-snug text-[#5C5C63]">{method.detail}</span>
              </span>
            </label>
            <FeePair
              percent={feePercents[method.code] ?? ""}
              pesos={feePesos[method.code] ?? ""}
              disabled={locked}
              percentLabel={`${method.label} convenience fee percent`}
              pesosLabel={`${method.label} convenience fee in pesos`}
              onPercent={(value) => onPercent(method.code, value)}
              onPesos={(value) => onPesos(method.code, value)}
            />
          </div>
        );
      })}
    </div>
  );
}

type TicketGate = {
  code: string;
  name: string;
  currency: "PHP" | "USD";
  fullPriceCents: number;
  salesStart: string;
  salesEnd: string;
  paymentsOpen: boolean;
  feeBearer: "pass" | "shoulder";
};

function saleDate(iso: string) {
  const [year, month, day] = iso.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1, day)));
}

type SettingsHandle = {
  changes: () => string[];
  save: () => Promise<void>;
  reset: () => void;
};

const TicketPaymentSettings = forwardRef<SettingsHandle, { onError: (message: string) => void; editing: boolean }>(function TicketPaymentSettings({ onError, editing }, ref) {
  const [tickets, setTickets] = useState<TicketGate[]>([]);
  const savedRef = useRef<TicketGate[]>([]);

  async function load() {
    const next = await api("/api/admin/tickets") as TicketGate[];
    savedRef.current = next;
    setTickets(next);
  }

  useEffect(() => {
    load().catch((error) => onError(error.message));
  }, []);

  useImperativeHandle(ref, () => ({
    changes() {
      return tickets.flatMap((ticket) => {
        const saved = savedRef.current.find((item) => item.code === ticket.code);
        if (!saved) return [];
        const lines = [];
        if (saved.paymentsOpen !== ticket.paymentsOpen) lines.push(`${ticket.name}: ${ticket.paymentsOpen ? "open for payment" : "locked"}`);
        if ((saved.feeBearer === "pass") !== (ticket.feeBearer === "pass")) {
          lines.push(`${ticket.name}: convenience fee ${ticket.feeBearer === "pass" ? "passed on" : "shouldered"}`);
        }
        return lines;
      });
    },
    async save() {
      for (const ticket of tickets) {
        const saved = savedRef.current.find((item) => item.code === ticket.code);
        if (!saved) continue;
        const body: { code: string; paymentsOpen?: boolean; feeBearer?: TicketGate["feeBearer"] } = { code: ticket.code };
        if (saved.paymentsOpen !== ticket.paymentsOpen) body.paymentsOpen = ticket.paymentsOpen;
        if ((saved.feeBearer === "pass") !== (ticket.feeBearer === "pass")) body.feeBearer = ticket.feeBearer === "pass" ? "pass" : "shoulder";
        if (body.paymentsOpen === undefined && body.feeBearer === undefined) continue;
        await api("/api/admin/tickets", { method: "PATCH", body: JSON.stringify(body) });
      }
      await load();
    },
    reset() {
      setTickets(savedRef.current.map((ticket) => ({ ...ticket })));
    },
  }), [tickets]);

  return (
    <div className="flex max-w-[640px] flex-col gap-4 rounded-[14px] border border-[#E4E1DC] bg-white p-4">
      <div className="flex flex-col gap-1">
        <h2 className="m-0 text-[17px] font-bold">Tickets</h2>
        <p className="m-0 text-[13px] leading-normal text-[#5C5C63]">Open means buyers can pay for that ticket now. Locked means payment stays closed. Sale dates stay as a label. Pass on adds the channel’s convenience fee to the amount due. Shouldered means IBMC absorbs that fee.</p>
      </div>
      <div className="overflow-hidden rounded-[14px] border border-[#D9D5CF]">
        {tickets.map((ticket) => (
          <div key={ticket.code} className={`flex flex-col gap-3 border-t border-[#E4E1DC] px-4 py-4 first:border-t-0 ${ticket.paymentsOpen ? "bg-[#FBE9EA]" : ""}`}>
            <label className="flex items-start gap-3">
              <input
                type="checkbox"
                className="mt-1 h-5 w-5 accent-[#D0202E]"
                checked={ticket.paymentsOpen}
                disabled={!editing}
                onChange={(event) => setTickets((current) => current.map((item) => item.code === ticket.code ? { ...item, paymentsOpen: event.target.checked } : item))}
              />
              <span className="flex flex-col gap-0.5">
                <span className="text-[15px] font-semibold">{ticket.name}</span>
                <span className="text-[13px] font-normal leading-snug text-[#5C5C63]">
                  {money(ticket.fullPriceCents, ticket.currency)} · {saleDate(ticket.salesStart)} – {saleDate(ticket.salesEnd)}
                </span>
                <span className="text-[13px] font-semibold leading-snug text-[#3A3A40]">{ticket.paymentsOpen ? "Open for payment" : "Locked"}</span>
              </span>
            </label>
            <fieldset className="ml-8 border-0 p-0">
              <legend className="mb-1 text-[12px] font-semibold text-[#5C5C63]">Convenience fee</legend>
              <div className="flex flex-wrap gap-x-4 gap-y-2">
                <label className="flex items-center gap-2 text-sm font-semibold">
                  <input type="radio" className="h-5 w-5 accent-[#D0202E]" name={`fee-${ticket.code}`} checked={ticket.feeBearer === "pass"} disabled={!editing} onChange={() => setTickets((current) => current.map((item) => item.code === ticket.code ? { ...item, feeBearer: "pass" } : item))} />
                  Pass on
                </label>
                <label className="flex items-center gap-2 text-sm font-semibold">
                  <input type="radio" className="h-5 w-5 accent-[#D0202E]" name={`fee-${ticket.code}`} checked={ticket.feeBearer !== "pass"} disabled={!editing} onChange={() => setTickets((current) => current.map((item) => item.code === ticket.code ? { ...item, feeBearer: "shoulder" } : item))} />
                  Shouldered
                </label>
              </div>
            </fieldset>
          </div>
        ))}
      </div>
    </div>
  );
});

function tidy(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

function feePhrase(percent: string, pesos: string) {
  const parts = [];
  if (percent.trim()) parts.push(`${percent.trim()}%`);
  if (pesos.trim()) parts.push(`₱${pesos.trim()}`);
  return parts.length ? parts.join(" or ") : "none";
}

const PaymentSettings = forwardRef<SettingsHandle, { onError: (message: string) => void; editing: boolean }>(function PaymentSettings({ onError, editing }, ref) {
  const [channels, setChannels] = useState<PaymentChannelSetting[]>([]);
  const [paynamicsMethods, setPaynamicsMethods] = useState<PaynamicsMethodSetting[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [feePercents, setFeePercents] = useState<Record<string, string>>({});
  const [feePesos, setFeePesos] = useState<Record<string, string>>({});
  const [hitpayConfigured, setHitpayConfigured] = useState(true);
  const [paynamicsConfigured, setPaynamicsConfigured] = useState(true);
  const [paynamicsLiveWarning, setPaynamicsLiveWarning] = useState(false);
  const [paynamicsCheckoutMode, setPaynamicsCheckoutMode] = useState<"sandbox" | "live" | "off">("off");
  const draftsRef = useRef<Record<string, string>>({});
  const noteDraftsRef = useRef<Record<string, string>>({});
  const feePercentsRef = useRef<Record<string, string>>({});
  const feePesosRef = useRef<Record<string, string>>({});
  const channelsRef = useRef<PaymentChannelSetting[]>([]);
  const methodsRef = useRef<PaynamicsMethodSetting[]>([]);
  const availableAllRef = useRef<HTMLInputElement>(null);

  function fillDrafts(nextChannels: PaymentChannelSetting[], nextMethods: PaynamicsMethodSetting[]) {
    const labels: Record<string, string> = {};
    const notes: Record<string, string> = {};
    const percents: Record<string, string> = {};
    const pesos: Record<string, string> = {};
    for (const item of [...nextChannels, ...nextMethods]) {
      percents[item.code] = formatFeePercentInput(item.feePercentBps);
      pesos[item.code] = formatFeePesoInput(item.feeFixedCents);
    }
    for (const item of nextChannels) {
      labels[item.code] = item.customLabel || "";
      notes[item.code] = item.customNote || "";
    }
    draftsRef.current = labels;
    noteDraftsRef.current = notes;
    feePercentsRef.current = percents;
    feePesosRef.current = pesos;
    setDrafts(labels);
    setNoteDrafts(notes);
    setFeePercents(percents);
    setFeePesos(pesos);
  }

  function applyPayload(payload: PaymentChannelPayload) {
    const next = payload.channels || [];
    const nextMethods = Array.isArray(payload.paynamicsMethods) ? payload.paynamicsMethods : [];
    channelsRef.current = next;
    methodsRef.current = nextMethods;
    setChannels(next);
    setPaynamicsMethods(nextMethods);
    fillDrafts(next, nextMethods);
    setHitpayConfigured(Boolean(payload.hitpayConfigured));
    setPaynamicsConfigured(Boolean(payload.paynamicsConfigured));
    setPaynamicsLiveWarning(Boolean(payload.paynamics?.liveRealChargeWarning));
    setPaynamicsCheckoutMode(payload.paynamics?.checkoutMode === "live" || payload.paynamics?.checkoutMode === "sandbox" ? payload.paynamics.checkoutMode : "off");
  }

  async function load() {
    applyPayload(await api("/api/admin/payment-channels"));
  }

  useEffect(() => {
    load().catch((error) => onError(error.message));
  }, []);

  const availableMethods = paynamicsMethods.filter((item) => item.preset === "available");
  const otherMethods = paynamicsMethods.filter((item) => item.preset !== "available");
  const availableAllOn = availableMethods.length > 0 && availableMethods.every((item) => item.enabled);
  const availableSomeOn = availableMethods.some((item) => item.enabled);
  useEffect(() => {
    if (availableAllRef.current) availableAllRef.current.indeterminate = availableSomeOn && !availableAllOn;
  }, [availableSomeOn, availableAllOn]);

  function toggle(code: string, enabled: boolean) {
    setChannels((current) => current.map((item) => (item.code === code ? { ...item, enabled } : item)));
  }

  function setMethodEnabled(patch: Record<string, boolean>) {
    setPaynamicsMethods((current) => current.map((item) => (
      Object.prototype.hasOwnProperty.call(patch, item.code) ? { ...item, enabled: patch[item.code] } : item
    )));
  }

  function togglePaynamicsMethod(code: string, enabled: boolean) {
    setMethodEnabled({ [code]: enabled });
  }

  function toggleAvailablePaynamics(enabled: boolean) {
    setMethodEnabled(Object.fromEntries(availableMethods.map((item) => [item.code, enabled])));
  }

  function channelChanges() {
    return channels.flatMap((channel) => {
      const saved = channelsRef.current.find((item) => item.code === channel.code);
      if (!saved) return [];
      const lines = [];
      if (saved.enabled !== channel.enabled) lines.push(`${channel.label}: ${channel.enabled ? "turned on" : "turned off"}`);
      const label = tidy(drafts[channel.code] ?? "");
      if (label !== (saved.customLabel || "")) lines.push(`${channel.label}: buyer label ${label ? `“${label}”` : "cleared"}`);
      const note = tidy(noteDrafts[channel.code] ?? "");
      if (note !== (saved.customNote || "")) lines.push(`${channel.label}: checkout note updated`);
      if (channel.code !== "paynamics") {
        const percent = (feePercents[channel.code] ?? "").trim();
        const pesos = (feePesos[channel.code] ?? "").trim();
        if (percent !== formatFeePercentInput(saved.feePercentBps) || pesos !== formatFeePesoInput(saved.feeFixedCents)) {
          lines.push(`${channel.label}: convenience fee ${feePhrase(percent, pesos)}`);
        }
      }
      return lines;
    });
  }

  function methodChanges() {
    return paynamicsMethods.flatMap((method) => {
      const saved = methodsRef.current.find((item) => item.code === method.code);
      if (!saved) return [];
      const lines = [];
      if (saved.enabled !== method.enabled) lines.push(`${method.label}: ${method.enabled ? "turned on" : "turned off"}`);
      const percent = (feePercents[method.code] ?? "").trim();
      const pesos = (feePesos[method.code] ?? "").trim();
      if (percent !== formatFeePercentInput(saved.feePercentBps) || pesos !== formatFeePesoInput(saved.feeFixedCents)) {
        lines.push(`${method.label}: convenience fee ${feePhrase(percent, pesos)}`);
      }
      return lines;
    });
  }

  useImperativeHandle(ref, () => ({
    changes: () => [...channelChanges(), ...methodChanges()],
    async save() {
      const body: Record<string, unknown> = {};
      for (const channel of channels) {
        const saved = channelsRef.current.find((item) => item.code === channel.code);
        if (!saved) continue;
        const patch: Record<string, unknown> = {};
        if (saved.enabled !== channel.enabled) patch.enabled = channel.enabled;
        const label = tidy(drafts[channel.code] ?? "");
        if (label !== (saved.customLabel || "")) patch.label = label;
        const note = tidy(noteDrafts[channel.code] ?? "");
        if (note !== (saved.customNote || "")) patch.note = note;
        if (channel.code !== "paynamics") {
          const percent = (feePercents[channel.code] ?? "").trim();
          const pesos = (feePesos[channel.code] ?? "").trim();
          if (percent !== formatFeePercentInput(saved.feePercentBps) || pesos !== formatFeePesoInput(saved.feeFixedCents)) {
            patch.feePercent = percent;
            patch.feeFixed = pesos;
          }
        }
        if (Object.keys(patch).length) body[channel.code] = patch;
      }
      const methods: Record<string, unknown> = {};
      for (const method of paynamicsMethods) {
        const saved = methodsRef.current.find((item) => item.code === method.code);
        if (!saved) continue;
        const patch: Record<string, unknown> = {};
        if (saved.enabled !== method.enabled) patch.enabled = method.enabled;
        const percent = (feePercents[method.code] ?? "").trim();
        const pesos = (feePesos[method.code] ?? "").trim();
        if (percent !== formatFeePercentInput(saved.feePercentBps) || pesos !== formatFeePesoInput(saved.feeFixedCents)) {
          patch.feePercent = percent;
          patch.feeFixed = pesos;
        }
        if (Object.keys(patch).length) methods[method.code] = patch;
      }
      if (Object.keys(methods).length) body.paynamicsMethods = methods;
      if (Object.keys(body).length) {
        applyPayload(await api("/api/admin/payment-channels", { method: "PATCH", body: JSON.stringify(body) }));
      }
    },
    reset() {
      setChannels(channelsRef.current.map((item) => ({ ...item })));
      setPaynamicsMethods(methodsRef.current.map((item) => ({ ...item })));
      fillDrafts(channelsRef.current, methodsRef.current);
    },
  }), [channels, paynamicsMethods, drafts, noteDrafts, feePercents, feePesos]);

  return (
    <section className="flex flex-col gap-3">
      <div className="flex max-w-[640px] flex-col gap-4 rounded-[14px] border border-[#E4E1DC] bg-white p-4">
        <div className="flex flex-col gap-1">
          <h2 className="m-0 text-[17px] font-bold">Payment channels</h2>
          <p className="m-0 text-[13px] leading-normal text-[#5C5C63]">Checked channels are the ones a buyer can use when paying. Convenience fee can be a percent, a peso amount, or both. HitPay can be 1% or ₱20. When both are filled in, the buyer pays the higher amount. Buyer label is the name on checkout. Leave it blank to keep the name above. Checkout note is the line shown after a buyer selects that channel. Leave it blank to keep the original note. Under Paynamics, set the fee on each option.</p>
        </div>
        <div className="overflow-hidden rounded-[14px] border border-[#D9D5CF]">
          {channels.map((channel) => (
            <div key={channel.code} className={`flex flex-col gap-3 border-t border-[#E4E1DC] px-4 py-4 first:border-t-0 ${channel.enabled ? "bg-[#FBE9EA]" : ""}`}>
              <label className="flex items-start gap-3">
                <input
                  type="checkbox"
                  className="mt-1 h-5 w-5 accent-[#D0202E]"
                  checked={channel.enabled}
                  disabled={!editing}
                  onChange={(event) => toggle(channel.code, event.target.checked)}
                />
                <span className="flex flex-col gap-0.5">
                  <span className="text-[15px] font-semibold">{channel.label}</span>
                  <span className="text-[13px] font-normal leading-snug text-[#5C5C63]">{channel.detail}</span>
                </span>
              </label>
              {channel.code === "paynamics" ? (
                <p className="m-0 ml-8 text-[13px] leading-snug text-[#5C5C63]">Set the convenience fee on each Paynamics option below.</p>
              ) : (
                <FeePair
                  percent={feePercents[channel.code] ?? ""}
                  pesos={feePesos[channel.code] ?? ""}
                  disabled={!editing}
                  percentLabel={`${channel.label} convenience fee percent`}
                  pesosLabel={`${channel.label} convenience fee in pesos`}
                  onPercent={(value) => {
                    feePercentsRef.current = { ...feePercentsRef.current, [channel.code]: value };
                    setFeePercents(feePercentsRef.current);
                  }}
                  onPesos={(value) => {
                    feePesosRef.current = { ...feePesosRef.current, [channel.code]: value };
                    setFeePesos(feePesosRef.current);
                  }}
                />
              )}
              <label className="ml-8 flex flex-col gap-1 text-[12px] font-semibold text-[#5C5C63]">
                Buyer label
                <input
                  className={`${field} w-full`}
                  value={drafts[channel.code] ?? ""}
                  placeholder={channel.label}
                  maxLength={80}
                  autoComplete="off"
                  disabled={!editing}
                  onChange={(event) => {
                    draftsRef.current = { ...draftsRef.current, [channel.code]: event.target.value };
                    setDrafts(draftsRef.current);
                  }}
                />
              </label>
              <label className="ml-8 flex flex-col gap-1 text-[12px] font-semibold text-[#5C5C63]">
                Checkout note
                <textarea
                  className={`${field} min-h-20 w-full resize-y`}
                  value={noteDrafts[channel.code] ?? ""}
                  placeholder={channel.note}
                  maxLength={400}
                  rows={3}
                  disabled={!editing}
                  onChange={(event) => {
                    noteDraftsRef.current = { ...noteDraftsRef.current, [channel.code]: event.target.value };
                    setNoteDrafts(noteDraftsRef.current);
                  }}
                />
                <span className="font-normal leading-snug">Buyers see: {(noteDrafts[channel.code] || "").replace(/\s+/g, " ").trim() || channel.note}</span>
              </label>
              {channel.code === "paynamics" ? (
                <div className="ml-8 flex flex-col gap-3">
                  <div className="flex flex-col gap-1">
                    <span className="text-[12px] font-semibold text-[#5C5C63]">Paynamics options</span>
                    <span className="text-[12px] font-normal leading-snug text-[#5C5C63]">Buyers only see checked options after they choose Paynamics. Turn on another channel only if Paynamics has activated it for this merchant.</span>
                  </div>
                  <label className={`flex items-start gap-3 rounded-[14px] border border-[#D9D5CF] px-4 py-3 ${availableAllOn ? "bg-[#FBE9EA]" : ""}`}>
                    <input
                      ref={availableAllRef}
                      type="checkbox"
                      className="mt-1 h-5 w-5 accent-[#D0202E]"
                      checked={availableAllOn}
                      disabled={!editing || availableMethods.length === 0}
                      onChange={(event) => toggleAvailablePaynamics(event.target.checked)}
                    />
                    <span className="flex flex-col gap-0.5">
                      <span className="text-[15px] font-semibold">All available channels</span>
                      <span className="text-[13px] font-normal leading-snug text-[#5C5C63]">Turns Maya, GrabPay, BPI, UnionBank Online, and Landbank on or off together.</span>
                    </span>
                  </label>
                  <PaynamicsMethodChecks
                    methods={availableMethods}
                    locked={!editing}
                    feePercents={feePercents}
                    feePesos={feePesos}
                    onToggle={togglePaynamicsMethod}
                    onPercent={(code, value) => {
                      feePercentsRef.current = { ...feePercentsRef.current, [code]: value };
                      setFeePercents(feePercentsRef.current);
                    }}
                    onPesos={(code, value) => {
                      feePesosRef.current = { ...feePesosRef.current, [code]: value };
                      setFeePesos(feePesosRef.current);
                    }}
                  />
                  <span className="text-[12px] font-semibold text-[#5C5C63]">Other channels</span>
                  <PaynamicsMethodChecks
                    methods={otherMethods}
                    locked={!editing}
                    grouped
                    feePercents={feePercents}
                    feePesos={feePesos}
                    onToggle={togglePaynamicsMethod}
                    onPercent={(code, value) => {
                      feePercentsRef.current = { ...feePercentsRef.current, [code]: value };
                      setFeePercents(feePercentsRef.current);
                    }}
                    onPesos={(code, value) => {
                      feePesosRef.current = { ...feePesosRef.current, [code]: value };
                      setFeePesos(feePesosRef.current);
                    }}
                  />
                </div>
              ) : null}
            </div>
          ))}
        </div>
        {hitpayConfigured ? null : (
          <p className="m-0 text-[13px] leading-normal text-[#5C5C63]">
            HitPay QR, hosted QR Ph, GCash, online banking, and card need HITPAY_API_KEY and HITPAY_SALT on the server before a buyer can be charged.
          </p>
        )}
        {paynamicsLiveWarning ? (
          <p className="m-0 rounded-[10px] border border-[#E8B4B8] bg-[#FBE9EA] px-3 py-2 text-[13px] font-semibold leading-normal text-[#A8131F]">
            Staging live Paynamics is armed ({paynamicsCheckoutMode}): successful buyer checkouts are real charges. Registration marks paid only after a signed Paynamics GR001 (webhook or query).
          </p>
        ) : null}
        {paynamicsConfigured ? null : (
          <p className="m-0 text-[13px] leading-normal text-[#5C5C63]">
            Paynamics Workflow needs confirmed PAYNAMICS_API_BASE_URL, PAYNAMICS_API_ACCOUNT_CONFIRMED, Basic auth, and merchant ID/key before checkout can start.
          </p>
        )}
      </div>
    </section>
  );
});

function PaymentSettingsScreen({ role, onError }: { role: "super" | "admin" | ""; onError: (message: string) => void }) {
  const ticketsRef = useRef<SettingsHandle>(null);
  const channelsRef = useRef<SettingsHandle>(null);
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState<string[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const canEdit = role === "super";
  const locked = !editing || Boolean(confirming) || saving;

  function askSave() {
    setSaveError("");
    const changes = [...(ticketsRef.current?.changes() || []), ...(channelsRef.current?.changes() || [])];
    if (!changes.length) {
      setEditing(false);
      return;
    }
    setConfirming(changes);
  }

  async function confirmSave() {
    setSaving(true);
    setSaveError("");
    try {
      await ticketsRef.current?.save();
      await channelsRef.current?.save();
      setConfirming(null);
      setEditing(false);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Settings were not saved";
      setSaveError(message);
      onError(message);
    } finally {
      setSaving(false);
    }
  }

  function cancel() {
    ticketsRef.current?.reset();
    channelsRef.current?.reset();
    setConfirming(null);
    setEditing(false);
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex max-w-[640px] flex-wrap items-center justify-between gap-3">
        <h1 className="m-0 font-archivo text-[28px] font-extrabold">Settings</h1>
        {canEdit && !editing ? <button type="button" className={buttonClass} onClick={() => setEditing(true)}>Edit settings</button> : null}
        {canEdit && editing && !confirming ? (
          <div className="flex gap-2">
            <button type="button" className={buttonClass} onClick={askSave}>Save</button>
            <button type="button" className={ghostButton} onClick={cancel}>Cancel</button>
          </div>
        ) : null}
      </div>
      {canEdit ? null : <p className="m-0 max-w-[640px] text-sm text-[#5C5C63]">Only a super admin can change payment settings.</p>}
      {confirming ? (
        <div className="flex max-w-[640px] flex-col gap-3 rounded-[14px] border border-[#E8B4B8] bg-[#FBE9EA] p-4">
          <h2 className="m-0 text-[17px] font-bold">Save these changes?</h2>
          <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-sm">
            {confirming.map((line) => <li key={line}>{line}</li>)}
          </ul>
          <div className="flex gap-2">
            <button type="button" className={buttonClass} disabled={saving} onClick={confirmSave}>{saving ? "Saving" : "Confirm save"}</button>
            <button type="button" className={ghostButton} disabled={saving} onClick={() => { setConfirming(null); setSaveError(""); }}>Back</button>
          </div>
          {saveError ? <p className="m-0 text-sm text-[#A8131F]">{saveError}</p> : null}
        </div>
      ) : null}
      <TicketPaymentSettings ref={ticketsRef} onError={onError} editing={!locked} />
      <PaymentSettings ref={channelsRef} onError={onError} editing={!locked} />
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className={labelClass}>{label}{children}</label>;
}
