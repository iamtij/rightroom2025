import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { parseLookupContact } from "../../server/contact.js";
import { convenienceFeeCents, feeRuleLabel, hasFeeRate } from "../../server/convenience-fee.js";
import { LevNote, type LevPose } from "./Lev";
import {
  INDUSTRIES,
  addDays,
  formatLongDate,
  formatMonthDate,
  manilaDate,
  money,
  testInstallmentTier,
  test100PaymentTier,
  testPaymentTier,
  testTier,
  tierFor,
  type Currency,
  type PayPlan,
  type Tier,
} from "./plans";

function humanCheckPayError(message: string) {
  return (
    message.includes("Confirm you are a person")
    || message.includes("human-check")
    || message.includes("Refresh the page")
    || message.includes("security check expired")
  );
}

async function mintFormChallenge() {
  const response = await fetch("/api/challenge");
  if (!response.ok) throw new Error("Refresh the page and try again.");
  const payload = await response.json();
  const token = String(payload.token || "").trim();
  if (!token) throw new Error("Refresh the page and try again.");
  return token;
}

type TurnstileGlobal = {
  render: (node: HTMLElement, options: object) => string;
  remove?: (widgetId: string) => void;
};

function Turnstile({
  siteKey,
  onToken,
  onBlocked,
}: {
  siteKey: string;
  onToken: (token: string) => void;
  onBlocked?: (blocked: boolean) => void;
}) {
  const holder = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<string | null>(null);
  const onTokenRef = useRef(onToken);
  const onBlockedRef = useRef(onBlocked);
  onTokenRef.current = onToken;
  onBlockedRef.current = onBlocked;
  const [widgetError, setWidgetError] = useState(false);
  useEffect(() => {
    onBlockedRef.current?.(false);
    setWidgetError(false);
    let cancelled = false;
    const mountWidget = () => {
      const widget = (window as Window & { turnstile?: TurnstileGlobal }).turnstile;
      if (cancelled || !holder.current || !widget) return;
      if (widgetIdRef.current && widget.remove) {
        widget.remove(widgetIdRef.current);
        widgetIdRef.current = null;
      }
      widgetIdRef.current = widget.render(holder.current, {
        sitekey: siteKey,
        callback: (token: string) => {
          setWidgetError(false);
          onBlockedRef.current?.(false);
          onTokenRef.current(token);
        },
        "error-callback": () => {
          setWidgetError(true);
          onBlockedRef.current?.(true);
        },
        "expired-callback": () => {
          onTokenRef.current("");
          onBlockedRef.current?.(true);
        },
        "timeout-callback": () => {
          onTokenRef.current("");
          onBlockedRef.current?.(true);
        },
      });
    };
    const existing = document.querySelector("script[data-ibmc-turnstile]");
    if ((window as Window & { turnstile?: TurnstileGlobal }).turnstile) {
      mountWidget();
    } else if (existing) {
      existing.addEventListener("load", mountWidget);
    } else {
      const script = document.createElement("script");
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.async = true;
      script.dataset.ibmcTurnstile = "1";
      script.onload = mountWidget;
      document.head.appendChild(script);
    }
    return () => {
      cancelled = true;
      const widget = (window as Window & { turnstile?: TurnstileGlobal }).turnstile;
      if (widgetIdRef.current && widget?.remove) {
        widget.remove(widgetIdRef.current);
        widgetIdRef.current = null;
      }
    };
  }, [siteKey]);
  return (
    <div className="flex flex-col gap-2">
      <div ref={holder} />
      {widgetError ? (
        <p className="m-0 rounded-[10px] border border-[#E8B4B8] bg-[#FBE9EA] px-3 py-2 text-[13px] leading-normal text-[#A8131F]">
          The human-check widget did not load on this page. If you see “Invalid sitekey” above, the server’s{" "}
          <span className="font-semibold">TURNSTILE_SITE_KEY</span> may not be allowed for this hostname. For local dev you can leave{" "}
          <span className="font-semibold">TURNSTILE_SITE_KEY</span> and <span className="font-semibold">TURNSTILE_SECRET_KEY</span> empty (no widget), or use Turnstile keys configured for localhost in Cloudflare. Registration cannot continue until the check succeeds or Turnstile is disabled on the server.
        </p>
      ) : null}
    </div>
  );
}

type Audience = "member" | "guest" | "international";
type CheckoutPlan = PayPlan | "test";
type Step = "start" | "member" | "guest" | "confirm" | "reward" | "ticket" | "pay" | "paying" | "done" | "manage";
type UpayMethod = "instapay" | "paygate" | "UB Online";

type UpaySession = {
  senderRefId: string;
  paymentMethod: UpayMethod;
  status: "pending" | "paid" | "failed";
  state: string;
  qrDataUrl: string;
  paymentUrl: string;
  billerName: string;
};

const UPAY_METHODS: { id: UpayMethod; label: string; detail: string }[] = [
  { id: "instapay", label: "InstaPay", detail: "Bank or e-wallet. You get a QR to scan." },
  { id: "UB Online", label: "UnionBank Online", detail: "Pay from a UnionBank account." },
  { id: "paygate", label: "Other banks", detail: "Pay through PCHC Paygate." },
];

type PaynamicsMethodOption = {
  code: string;
  group: string;
  label: string;
  detail: string;
  feePercentBps?: number | null;
  feeFixedCents?: number | null;
};

function readOptionalCents(value: unknown) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number) : null;
}

function moneyExact(cents: number) {
  return new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP", minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(cents / 100);
}

function payFigure(cents: number, currency: Currency) {
  if (currency === "PHP" && cents % 100 !== 0) return moneyExact(cents);
  return money(cents, currency);
}

function readPaynamicsMethods(value: unknown): PaynamicsMethodOption[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    const code = String(row.code || "").trim();
    const label = String(row.label || "").trim();
    const group = String(row.group || "").trim();
    const detail = String(row.detail || "").trim();
    if (!code || !label) return [];
    return [{
      code,
      group: group || "Paynamics",
      label,
      detail,
      feePercentBps: readOptionalCents(row.feePercentBps),
      feeFixedCents: readOptionalCents(row.feeFixedCents),
    }];
  });
}

type PayChannelCode = "upay" | "hitpay_qr" | "hitpay_qr_hosted" | "hitpay_gcash" | "hitpay_online" | "hitpay_card" | "paynamics";

type PayChannel = {
  code: PayChannelCode;
  label: string;
  detail: string;
  note?: string;
  feePercentBps?: number | null;
  feeFixedCents?: number | null;
};

type FeeBearer = "pass" | "shoulder";

type HitpaySession = {
  sessionId: string;
  channel: "qr" | "qr_hosted" | "gcash" | "online" | "card";
  status: "pending" | "paid" | "failed" | "expired";
  amountCents?: number;
  feeCents?: number;
  qrDataUrl: string;
  paymentUrl: string;
  expiresAt: string;
  refreshesLeft: number;
  canRefresh: boolean;
};

type PaynamicsSession = {
  requestId: string;
  status: "pending" | "paid" | "failed" | "expired" | "cancelled";
  paymentUrl: string;
  gatewayResponseCode: string;
  gatewayMessage: string;
  expiresAt: string;
  settlementDisabled?: boolean;
  checkoutMode?: "sandbox" | "live" | "off";
};

function isPayChannel(value: string): value is PayChannelCode {
  return value === "upay" || value === "hitpay_qr" || value === "hitpay_qr_hosted" || value === "hitpay_gcash" || value === "hitpay_online" || value === "hitpay_card" || value === "paynamics";
}

function safeHitpayUrl(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return "";
    const host = url.hostname.toLowerCase();
    if (host !== "hit-pay.com" && !host.endsWith(".hit-pay.com")) return "";
    return url.toString();
  } catch {
    return "";
  }
}

function hitpayApiChannel(code: PayChannelCode) {
  if (code === "hitpay_qr") return "qr";
  if (code === "hitpay_qr_hosted") return "qr_hosted";
  if (code === "hitpay_gcash") return "gcash";
  if (code === "hitpay_online") return "online";
  if (code === "hitpay_card") return "card";
  return "";
}

function hitpayHosted(channel: string) {
  return channel === "qr_hosted" || channel === "gcash" || channel === "online" || channel === "card";
}

function safePaynamicsUrl(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return "";
    return url.toString();
  } catch {
    return "";
  }
}

function payActionLabel(channel: PayChannelCode | "", amount: string, busy: boolean, paynamicsLabel = "") {
  if (busy) return channel === "upay" || !channel ? "Opening UnionBank" : "Opening payment";
  if (channel === "hitpay_qr") return `Pay with QR · ${amount}`;
  if (channel === "hitpay_qr_hosted") return `Pay with QR Ph · ${amount}`;
  if (channel === "hitpay_gcash") return `Pay with GCash · ${amount}`;
  if (channel === "hitpay_online") return `Pay with online banking · ${amount}`;
  if (channel === "hitpay_card") return `Pay with card · ${amount}`;
  if (channel === "paynamics") return `Pay with ${paynamicsLabel || "Paynamics"} · ${amount}`;
  return `Pay with UnionBank · ${amount}`;
}

type PaynamicsCheckoutPublic = {
  checkoutMode: string;
  apiAdmissionAllowed?: boolean;
  apiAdmissionReason?: string;
};

type UpayCheckoutPublic = {
  checkoutMode: string;
  admissionReason?: string;
};

function usePaymentChannels() {
  const [channels, setChannels] = useState<PayChannel[] | null>(null);
  const [channel, setChannel] = useState<PayChannelCode | "">("");
  const [upayCheckout, setUpayCheckout] = useState<UpayCheckoutPublic>({ checkoutMode: "off" });
  const [paynamicsCheckout, setPaynamicsCheckout] = useState<PaynamicsCheckoutPublic>({ checkoutMode: "off" });
  const [paynamicsMethods, setPaynamicsMethods] = useState<PaynamicsMethodOption[]>([]);
  const [paynamicsChannel, setPaynamicsChannel] = useState("");
  useEffect(() => {
    let stop = false;
    fetch("/api/payment-channels")
      .then((response) => response.json())
      .then((payload) => {
        if (stop) return;
        const list = (Array.isArray(payload.channels) ? payload.channels : []).flatMap((item: PayChannel) => {
          if (!item || !isPayChannel(String(item.code))) return [];
          return [{
            code: item.code,
            label: String(item.label || ""),
            detail: String(item.detail || ""),
            note: String(item.note || ""),
            feePercentBps: readOptionalCents(item.feePercentBps),
            feeFixedCents: readOptionalCents(item.feeFixedCents),
          }];
        });
        setChannels(list);
        setChannel((current) => (current && list.some((item: PayChannel) => item.code === current) ? current : list[0]?.code || ""));
        const paynamics = payload.paynamics && typeof payload.paynamics === "object" ? payload.paynamics : {};
        const methods = readPaynamicsMethods(paynamics.methods);
        setPaynamicsMethods(methods);
        setPaynamicsChannel((current) => (current && methods.some((item) => item.code === current) ? current : methods[0]?.code || ""));
        setPaynamicsCheckout({
          checkoutMode: String(paynamics.checkoutMode || "off"),
          apiAdmissionAllowed: Boolean(paynamics.apiAdmissionAllowed),
          apiAdmissionReason: String(paynamics.apiAdmissionReason || ""),
        });
        const upay = payload.upay && typeof payload.upay === "object" ? payload.upay : {};
        setUpayCheckout({
          checkoutMode: String(upay.checkoutMode || "off"),
          admissionReason: String(upay.admissionReason || ""),
        });
      })
      .catch(() => {
        if (!stop) {
          setChannels([]);
          setPaynamicsMethods([]);
        }
      });
    return () => {
      stop = true;
    };
  }, []);
  return { channels, channel, setChannel, upayCheckout, paynamicsCheckout, paynamicsMethods, paynamicsChannel, setPaynamicsChannel };
}

type Attendee = {
  audience: Audience;
  fullName: string;
  business: string;
  industry: string;
  chapter: string;
  email: string;
  mobile: string;
  invitedBy: string;
  international: boolean;
};

type FoundMember = {
  fullName: string;
  business: string;
  industry: string;
  chapter: string;
  email?: string;
  mobile?: string;
  mobileMasked: string;
  registered?: boolean;
  profileReady?: boolean;
  missing?: string[];
  memberToken?: string;
  goldClub?: boolean;
  gold?: GoldOffer;
  training?: TrainingOffer | null;
};

type RateRow = { source: string; label: string; cents: number; applied: boolean };
type RateComparisonQuote = {
  applied: "promo" | "gold" | "training" | "coupon";
  totalCents: number;
  appliedLabel: string;
  allowsInstallment: boolean;
  rows: RateRow[];
};
type TrainingOffer = {
  role: string;
  label: string;
  percent: number;
  regularCents: number;
  rateCents: number;
  products: Record<string, RateComparisonQuote>;
};

type GoldTierCheck = { code: string; label: string; met: boolean; applied: boolean; progress: string };
type GoldPlanQuote = {
  listCents: number;
  totalCents: number;
  discountCents: number;
  scheduleNote: string;
  rows: { label: string; amountCents: number; listAmountCents: number; covered: boolean; kind: string; dueOn: string | null }[];
};
type GoldOffer = {
  club: boolean;
  code: string;
  label: string;
  shortLabel: string;
  reason: string;
  moreForFree: number;
  tiers: GoldTierCheck[];
  products: Record<string, { full: GoldPlanQuote; installment: GoldPlanQuote | null }>;
};

type StoredPayment = {
  label: string;
  dueOn: string;
  amountCents: number;
  listAmountCents?: number;
  amountPaidCents?: number;
  status: "paid" | "due" | "upcoming" | "covered" | "closed";
};

type AppliedCoupon = {
  code: string;
  label: string;
  discountCents: number;
  currency: Currency;
  listCents: number;
  totalCents: number;
  dueTodayCents: number;
  laterCount: number;
  laterEachCents: number | null;
  laterCents: number;
};

type StoredRegistration = {
  reference: string;
  resumeToken?: string;
  attendee: Attendee;
  tierName: string;
  productCode?: string;
  feeBearer?: FeeBearer;
  plan: PayPlan;
  currency: Currency;
  totalCents: number;
  balanceCents?: number;
  canPayInFull?: boolean;
  payments: StoredPayment[];
  status?: "pending" | "confirmed" | "cancelled";
  planStatus: "active" | "fully_paid" | "cancelled" | "frozen";
  installmentFrozen?: boolean;
  installmentCutoffOn?: string | null;
  paymentHoldUntil?: string | null;
  qrReady?: boolean;
  qrToken?: string;
  goldClub?: boolean;
  goldReward?: string;
  goldListCents?: number;
  goldDiscountCents?: number;
  refundDue?: boolean;
  refundAmountCents?: number;
  scheduleNote?: string;
};

function payInFullBalance(record: StoredRegistration) {
  if (typeof record.balanceCents === "number") return record.balanceCents;
  const paidOnSlots = record.payments
    .filter((item) => item.status === "paid")
    .reduce((sum, item) => sum + item.amountCents, 0);
  return Math.max(0, record.totalCents - paidOnSlots);
}

function showPayInFull(record: StoredRegistration) {
  if (record.plan !== "installment" || record.planStatus === "fully_paid" || record.currency !== "PHP") return false;
  if (record.planStatus === "frozen" || record.installmentFrozen) return true;
  if (typeof record.canPayInFull === "boolean") return record.canPayInFull;
  return record.payments.filter((item) => item.status !== "paid" && item.status !== "covered" && item.status !== "closed").length > 1;
}

function formatHoldDeadline(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Manila",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function holdCancelled(record: StoredRegistration) {
  return record.planStatus === "cancelled" || record.status === "cancelled";
}

const STORAGE_KEY = "ibmc2027-registration";
const RESUME_KEY = "ibmc2027-resume";
const MANAGE_OTP_KEY = "ibmc2027-manage-otp";
const MEMBER_OTP_KEY = "ibmc2027-member-otp";

type ManageOtpPending = {
  query: string;
  maskedEmail: string;
  sentAt: number;
};

type MemberPreview = { firstName: string; chapter: string; maskedEmail: string; requiresOtp: boolean };

type MemberOtpPending = {
  lookup: string;
  preview: MemberPreview | null;
  member: FoundMember | null;
  otpSentTo: string;
  editAfterCode: boolean;
  sentAt: number;
};

function rememberRegistration(record: { reference?: string; resumeToken?: string } | null) {
  if (!record?.reference || record.reference.startsWith("{")) return;
  localStorage.setItem(STORAGE_KEY, record.reference);
  localStorage.removeItem(RESUME_KEY);
}

function ownerRegistration(payload: StoredRegistration | null | undefined) {
  return Boolean(payload?.resumeToken && payload.attendee?.fullName);
}

function readSessionJson<T>(key: string): T | null {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeSessionJson(key: string, value: unknown) {
  sessionStorage.setItem(key, JSON.stringify(value));
}

function readManageOtpPending() {
  const pending = readSessionJson<ManageOtpPending>(MANAGE_OTP_KEY);
  if (!pending?.query || !pending.maskedEmail) return null;
  return pending;
}

function writeManageOtpPending(pending: ManageOtpPending) {
  writeSessionJson(MANAGE_OTP_KEY, pending);
}

function clearManageOtpPending() {
  sessionStorage.removeItem(MANAGE_OTP_KEY);
}

function readMemberOtpPending() {
  const pending = readSessionJson<MemberOtpPending>(MEMBER_OTP_KEY);
  if (!pending?.lookup) return null;
  return pending;
}

function writeMemberOtpPending(pending: MemberOtpPending) {
  writeSessionJson(MEMBER_OTP_KEY, pending);
}

function clearMemberOtpPending() {
  sessionStorage.removeItem(MEMBER_OTP_KEY);
}

function remainingResendSeconds(sentAt: number) {
  if (!sentAt) return 0;
  return Math.max(0, Math.ceil((sentAt + RESEND_WAIT_SECONDS * 1000 - Date.now()) / 1000));
}

function resumeHeaders(extra: Record<string, string> = {}, token = "") {
  const headers = { ...extra };
  if (token) headers["X-Resume-Token"] = token;
  return headers;
}

function mergeStored(current: StoredRegistration, next: StoredRegistration): StoredRegistration {
  const previous = current.attendee;
  const incoming = next.attendee;
  return {
    ...next,
    resumeToken: next.resumeToken || current.resumeToken,
    qrToken: next.qrToken || current.qrToken,
    attendee: {
      ...incoming,
      fullName: incoming.fullName || previous.fullName,
      email: incoming.email || previous.email,
      mobile: incoming.mobile || previous.mobile,
      business: incoming.business || previous.business,
      industry: incoming.industry || previous.industry,
      chapter: incoming.chapter || previous.chapter,
    },
  };
}
const CALENDAR_URL =
  "https://calendar.google.com/calendar/render?action=TEMPLATE&text=IBMC%202027&dates=20270616/20270618&location=Newport%20Performing%20Arts%20Theater%2C%20Pasay%20City&details=IBMC%202027%20%C2%B7%20June%2016%E2%80%9317";

const NETWORKING_SESSIONS = [
  "December 2026",
  "January 2027",
  "February 2027",
  "March 2027",
  "April 2027",
  "May 2027",
];

const inputClass =
  "w-full rounded-[10px] border border-[#D9D5CF] bg-white px-3.5 py-3 text-base font-normal text-[#141416] outline-none focus:border-[#D0202E]";

function MoneyText({ text, className = "" }: { text: string; className?: string }) {
  const parts = text.split(/(₱)/);
  return (
    <span className={className}>
      {parts.map((part, index) =>
        part === "₱" ? (
          <span key={index} className="font-sans" style={{ fontStretch: "100%" }}>
            ₱
          </span>
        ) : (
          <span key={index}>{part}</span>
        ),
      )}
    </span>
  );
}

/** Official BNI Red wordmark (1165×447). Clear-space “a” = I width + N–I gap = 194px → a/h ≈ 0.434. Asset has no built-in padding. */
const BNI_LOGO_CLEAR_RATIO = 194 / 447;
const BNI_LOGO_HEIGHT_PX = 28;
const BNI_LOGO_CLEAR_PX = Math.round(BNI_LOGO_HEIGHT_PX * BNI_LOGO_CLEAR_RATIO);
/** AMPLIFY wordmark is 904×132 — keep height fixed and width auto so it never stretches. */
const AMPLIFY_LOGO_HEIGHT_PX = 20;
const AMPLIFY_LOGO_WIDTH_PX = Math.round((904 / 132) * AMPLIFY_LOGO_HEIGHT_PX);

function EventHeader({ onManage, goldClub = false }: { onManage?: () => void; goldClub?: boolean }) {
  return (
    <header className="border-b border-[#C8C8C8] bg-white">
      <div
        className="mx-auto flex w-full max-w-[480px] flex-wrap items-center justify-between px-5"
        style={{ columnGap: BNI_LOGO_CLEAR_PX, rowGap: BNI_LOGO_CLEAR_PX, paddingTop: BNI_LOGO_CLEAR_PX, paddingBottom: BNI_LOGO_CLEAR_PX }}
      >
        <a href="/" aria-label="BNI" className="shrink-0 leading-none">
          <img
            src="/assets/bni-logo-red.png"
            alt=""
            width={1165}
            height={447}
            className="block w-auto"
            style={{ height: BNI_LOGO_HEIGHT_PX }}
          />
        </a>
        {onManage ? (
          <button
            type="button"
            onClick={onManage}
            className="ml-auto shrink-0 rounded-full border border-black bg-white px-3 py-1.5 text-[13px] font-semibold leading-none text-black"
          >
            My registration
          </button>
        ) : null}
      </div>
      {goldClub ? (
        <div className="border-t border-[#F0EDE8]">
          <div className="mx-auto w-full max-w-[480px] px-5 py-2">
            <GoldClubBadge />
          </div>
        </div>
      ) : null}
    </header>
  );
}

function EventDetails() {
  return (
    <div className="flex flex-col gap-2">
      <h1 className="m-0 text-[22px] font-bold leading-tight text-black">IBMC 2027</h1>
      <img
        src="/assets/amplify-logo-white.png"
        alt="AMPLIFY"
        width={AMPLIFY_LOGO_WIDTH_PX}
        height={AMPLIFY_LOGO_HEIGHT_PX}
        className="block shrink-0 brightness-0"
        style={{ width: AMPLIFY_LOGO_WIDTH_PX, height: AMPLIFY_LOGO_HEIGHT_PX, objectFit: "contain" }}
      />
      <p className="m-0 text-[14px] leading-snug text-[#64666A]">
        June 16–17, 2027 <span aria-hidden="true">|</span> Newport, Pasay City
      </p>
    </div>
  );
}

function memberRateComparison(member: FoundMember | null | undefined, code: string) {
  return member?.training?.products?.[code] || null;
}

function RateComparison({ comparison, currency }: { comparison: RateComparisonQuote; currency: Currency }) {
  return (
    <div className="flex flex-col gap-3">
      <div>
        <p className="m-0 text-[12px] font-bold tracking-[0.08em] text-[#5C5C63] uppercase">You pay</p>
        <p className="m-0 font-archivo text-[32px] leading-none font-extrabold text-[#A8131F]">{money(comparison.totalCents, currency)}</p>
        <p className="m-0 mt-1 text-sm text-[#2A2A2E]">{comparison.appliedLabel}</p>
      </div>
      <div className="flex flex-col rounded-[14px] border border-[#E4E1DC] bg-white px-4 py-1">
        {comparison.rows.map((row) => (
          <div key={`${row.source}-${row.label}`} className="flex items-center justify-between gap-3 border-t border-[#F0EDE8] py-2.5 first:border-t-0">
            <span className={`min-w-0 text-sm leading-snug ${row.applied ? "font-bold text-[#141416]" : "text-[#5C5C63]"}`}>{row.label}</span>
            <span className="flex shrink-0 items-center gap-2">
              <span className={row.applied ? "font-bold" : "text-[#5C5C63]"}>{money(row.cents, currency)}</span>
              {row.applied ? <span className="rounded-full bg-[#141416] px-2 py-0.5 text-[11px] font-bold tracking-[0.04em] text-white uppercase">Applied</span> : null}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function GoldClubBadge() {
  return <span className="inline-flex items-center rounded-full bg-[#141416] px-2.5 py-1 text-[11px] font-bold tracking-[0.08em] text-white">★ Gold Club</span>;
}

function HelpIcon({ children }: { children: ReactNode }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.6">
      {children}
    </svg>
  );
}

function RegistrationFooter() {
  const pill = "inline-flex items-center gap-1.5 rounded-full border border-[#CF2030] bg-white px-3 py-1.5 text-[13px] font-semibold leading-none text-[#CF2030] no-underline";
  return (
    <div className="border-t border-[#C8C8C8] pt-5 text-center">
      <p className="m-0 text-[14px] text-[#64666A]">Need help?</p>
      <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
        <a href="mailto:helpdesk@bni.ph" className={pill}>
          <HelpIcon>
            <rect x="2" y="3.5" width="12" height="9" rx="1.5" />
            <path d="M2.5 4.5 8 8.5 13.5 4.5" />
          </HelpIcon>
          helpdesk@bni.ph
        </a>
        <a href="https://helpdesk.bni.ph" target="_blank" rel="noreferrer" className={pill}>
          <HelpIcon>
            <circle cx="8" cy="8" r="5.25" />
            <path d="M2.75 8h10.5M8 2.75c1.4 1.5 2.1 3.3 2.1 5.25S9.4 11.75 8 13.25C6.6 11.75 5.9 9.95 5.9 8S6.6 4.25 8 2.75Z" />
          </HelpIcon>
          helpdesk.bni.ph
        </a>
      </div>
    </div>
  );
}

function Steps({ step }: { step: number }) {
  return (
    <div aria-hidden="true" className="mb-5 flex gap-1">
      {[1, 2, 3, 4].map((item) => (
        <span key={item} className={`h-1 flex-1 rounded-sm ${item <= step ? "bg-[#CF2030]" : "bg-[#C8C8C8]"}`} />
      ))}
    </div>
  );
}

function Frame({
  step,
  children,
  footer,
  onManage,
  hideManage = false,
  goldClub = false,
}: {
  label?: string;
  step?: number;
  children: ReactNode;
  footer?: ReactNode;
  onManage?: () => void;
  hideManage?: boolean;
  goldClub?: boolean;
}) {
  return (
    <div className="scroll-wrapper bg-[#F2F2F2] font-sans text-black">
      <div className="flex min-h-full flex-col">
        <EventHeader onManage={hideManage ? undefined : onManage} goldClub={goldClub} />
        <div className="mx-auto flex w-full max-w-[480px] flex-1 flex-col px-5 py-6">
          {step ? <Steps step={step} /> : null}
          <div className="flex flex-col gap-4">{children}</div>
          {footer ? <div className="mt-6">{footer}</div> : null}
          <div className="mt-auto pt-6">
            <RegistrationFooter />
          </div>
        </div>
      </div>
    </div>
  );
}

function PageSection({
  title,
  summary,
  defaultOpen = false,
  children,
}: {
  title: string;
  summary?: string;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="overflow-hidden rounded-[14px] border border-[#E4E1DC] bg-white">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left"
      >
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="text-xs font-bold tracking-[0.16em] text-[#A8131F] uppercase">{title}</span>
          {summary && !open ? <span className="truncate text-sm font-normal text-[#5C5C63]">{summary}</span> : null}
        </span>
        <span aria-hidden="true" className="text-lg leading-none text-[#5C5C63]">{open ? "–" : "+"}</span>
      </button>
      {open ? <div className="flex flex-col gap-3 border-t border-[#F0EDE8] px-4 pt-3 pb-4">{children}</div> : null}
    </section>
  );
}

function PrimaryButton({
  children,
  onClick,
  disabled,
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="block w-full rounded-full bg-[#D0202E] px-4 py-4 text-center text-base font-bold text-white disabled:cursor-not-allowed disabled:bg-[#E4A0A6]"
    >
      {children}
    </button>
  );
}

function AudienceCard({ title, body, onClick }: { title: string; body: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center justify-between gap-3 rounded-[14px] border-2 border-[#CF2030] bg-white px-4 py-3.5 text-left"
    >
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-[16px] font-bold leading-snug text-black">{title}</span>
        <span className="text-[14px] leading-snug text-[#64666A]">{body}</span>
      </span>
      <span className="shrink-0 rounded-full bg-[#D0202E] px-4 py-2 text-[14px] font-bold leading-none text-white">
        Register
      </span>
    </button>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5 text-[13px] font-semibold text-[#3A3A40]">
      <span>
        {label} {hint ? <span className="font-normal text-[#5C5C63]">{hint}</span> : null}
      </span>
      {children}
    </label>
  );
}

function emptyGuest(international: boolean): Attendee {
  return {
    audience: international ? "international" : "guest",
    fullName: "",
    business: "",
    industry: "",
    chapter: "",
    email: "",
    mobile: "",
    invitedBy: "",
    international,
  };
}

function memberAttendee(member: FoundMember, audience: Audience = "member"): Attendee {
  return {
    audience,
    fullName: member.fullName,
    business: member.business,
    industry: member.industry,
    chapter: member.chapter,
    email: member.email || "",
    mobile: member.mobile || "",
    invitedBy: "",
    international: false,
  };
}

const RESEND_WAIT_SECONDS = 60;

function useResendCooldown() {
  const [secondsLeft, setSecondsLeft] = useState(0);
  const endsAt = useRef(0);
  const cooling = secondsLeft > 0;

  useEffect(() => {
    if (!cooling) return undefined;
    const timer = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((endsAt.current - Date.now()) / 1000));
      setSecondsLeft((current) => (current === left ? current : left));
    }, 250);
    return () => window.clearInterval(timer);
  }, [cooling]);

  const start = useCallback((waitSeconds = RESEND_WAIT_SECONDS) => {
    const seconds = Math.max(0, Math.ceil(waitSeconds));
    endsAt.current = Date.now() + seconds * 1000;
    setSecondsLeft(seconds);
  }, []);

  const reset = useCallback(() => {
    endsAt.current = 0;
    setSecondsLeft(0);
  }, []);

  return { secondsLeft, start, reset };
}

function ResendCodeButton({ secondsLeft, busy = false, onClick }: { secondsLeft: number; busy?: boolean; onClick: () => void }) {
  const waiting = secondsLeft > 0;
  return (
    <button
      type="button"
      disabled={busy || waiting}
      onClick={onClick}
      className="min-w-[7.5rem] rounded-full border border-[#D9D5CF] px-4 py-2.5 text-sm font-semibold tabular-nums disabled:cursor-not-allowed disabled:text-[#9A9590]"
    >
      {waiting ? `Resend ${secondsLeft}s` : "Resend"}
    </button>
  );
}

function membershipHoldNote(member: FoundMember, needsCode: boolean) {
  if (member.profileReady) return "";
  const person = memberAttendee(member);
  const checks: Array<[string, string]> = [
    [person.fullName, "name"],
    [person.business, "business name"],
    [person.industry, "category"],
    [person.chapter, "chapter"],
    [person.email, "email"],
    [person.mobile, "mobile number"],
  ];
  const missing = member.missing?.length
    ? member.missing
    : checks.filter(([value]) => !value.trim()).map(([, label]) => label);
  if (!missing.length) return "";
  const listed = missing.length === 1 ? `your ${missing[0]}` : `your ${missing.slice(0, -1).join(", ")} and ${missing[missing.length - 1]}`;
  const add = missing.length === 1 ? "add it" : "add them";
  const next = needsCode
    ? `Enter the code, then ${add}.`
    : `Tap Edit my details and ${add}.`;
  return `We can't continue yet. Your membership is missing ${listed}. ${next}`;
}

function RegistrationWizard() {
  const today = manilaDate();
  const pendingMemberOtp = readMemberOtpPending();
  const pendingManageOtp = readManageOtpPending();
  const [step, setStep] = useState<Step>(() => {
    if (new URLSearchParams(window.location.search).get("manage") === "1") return "manage";
    if (pendingMemberOtp) return "member";
    if (pendingManageOtp) return "manage";
    return "start";
  });
  const [attendee, setAttendee] = useState<Attendee | null>(null);
  const [lookup, setLookup] = useState(pendingMemberOtp?.lookup || "");
  const [searching, setSearching] = useState(false);
  const [lookupError, setLookupError] = useState("");
  const [member, setMember] = useState<FoundMember | null>(pendingMemberOtp?.member || null);
  const [memberPreview, setMemberPreview] = useState<MemberPreview | null>(pendingMemberOtp?.preview || null);
  const editAfterCode = useRef(Boolean(pendingMemberOtp?.editAfterCode));
  const [claimBusy, setClaimBusy] = useState(false);
  const [otpSentTo, setOtpSentTo] = useState(pendingMemberOtp?.otpSentTo || "");
  const [otpCode, setOtpCode] = useState("");
  const [otpError, setOtpError] = useState("");
  const [otpBusy, setOtpBusy] = useState(false);
  const { secondsLeft: resendSeconds, start: startResendCooldown, reset: resetResendCooldown } = useResendCooldown();
  const [editToken, setEditToken] = useState("");
  const [plan, setPlan] = useState<CheckoutPlan>("full");
  const [memberTest, setMemberTest] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [method, setMethod] = useState<UpayMethod>("instapay");
  const { channels, channel, setChannel, upayCheckout, paynamicsCheckout, paynamicsMethods, paynamicsChannel, setPaynamicsChannel } = usePaymentChannels();
  const [checkoutReference, setCheckoutReference] = useState("");
  const [upaySession, setUpaySession] = useState<UpaySession | null>(null);
  const [hitpaySession, setHitpaySession] = useState<HitpaySession | null>(null);
  const [paynamicsSession, setPaynamicsSession] = useState<PaynamicsSession | null>(null);
  const [ticketError, setTicketError] = useState("");
  const [guestError, setGuestError] = useState("");
  const [datesOpen, setDatesOpen] = useState(false);
  const [payError, setPayError] = useState("");
  const [couponCode, setCouponCode] = useState("");
  const [coupon, setCoupon] = useState<AppliedCoupon | null>(null);
  const [couponError, setCouponError] = useState("");
  const [couponBusy, setCouponBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<StoredRegistration | null>(null);
  const [managedRecord, setManagedRecord] = useState<StoredRegistration | null>(null);
  const [resumePay, setResumePay] = useState(false);
  const [chapters, setChapters] = useState<string[]>([]);
  const [testMode, setTestMode] = useState(false);
  const [installmentTest, setInstallmentTest] = useState(false);
  const [fullPaymentTest, setFullPaymentTest] = useState(false);
  const [memberProof, setMemberProof] = useState("");
  const [challenge, setChallenge] = useState("");
  const [companyWebsite, setCompanyWebsite] = useState("");
  const [testsOpen, setTestsOpen] = useState(false);
  const [firstPaymentHold, setFirstPaymentHold] = useState(false);
  const [testTicketOpen, setTestTicketOpen] = useState(false);
  const [ticketGates, setTicketGates] = useState<Record<string, boolean> | null>(null);
  const [feeBearers, setFeeBearers] = useState<Record<string, FeeBearer>>({});
  const [turnstileSiteKey, setTurnstileSiteKey] = useState("");
  const [turnstileToken, setTurnstileToken] = useState("");
  const [turnstileBlocked, setTurnstileBlocked] = useState(false);
  const [turnstileMountKey, setTurnstileMountKey] = useState(0);

  const applyTurnstileToken = useCallback((token: string) => {
    setTurnstileToken(token);
    if (token) {
      setTurnstileBlocked(false);
      setPayError((current) => (current && humanCheckPayError(current) ? "" : current));
    }
  }, []);

  const resetTurnstileAfterSubmit = useCallback(() => {
    setTurnstileToken("");
    setTurnstileMountKey((value) => value + 1);
  }, []);

  useEffect(() => {
    let stop = false;
    fetch("/api/registration-options")
      .then(async (response) => {
        if (!response.ok) return;
        const payload = await response.json();
        if (!stop) {
          setTestsOpen(Boolean(payload.tests));
          setFirstPaymentHold(Boolean(payload.firstPaymentHold));
          setTestTicketOpen(Boolean(payload.testTicket));
          setTurnstileSiteKey(payload.turnstileSiteKey || "");
          if (Array.isArray(payload.tickets)) {
            const next: Record<string, boolean> = {};
            const bearers: Record<string, FeeBearer> = {};
            for (const ticket of payload.tickets) {
              if (!ticket?.code) continue;
              next[String(ticket.code)] = Boolean(ticket.paymentsOpen);
              bearers[String(ticket.code)] = ticket.feeBearer === "pass" ? "pass" : "shoulder";
            }
            setTicketGates(next);
            setFeeBearers(bearers);
          }
        }
      })
      .catch(() => undefined);
    return () => {
      stop = true;
    };
  }, []);

  useEffect(() => {
    fetch("/api/chapters")
      .then(async (response) => {
        if (response.ok) {
          const rows = await response.json();
          setChapters(rows.map((chapter: { name: string }) => chapter.name));
        }
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    localStorage.removeItem(RESUME_KEY);
    if (step !== "pay") return undefined;
    let stop = false;
    fetch("/api/challenge")
      .then(async (response) => {
        if (!response.ok || stop) return;
        const payload = await response.json();
        if (!stop) setChallenge(payload.token || "");
      })
      .catch(() => undefined);
    return () => {
      stop = true;
    };
  }, [step]);

  useEffect(() => {
    const reference = localStorage.getItem(STORAGE_KEY);
    if (!reference || reference.startsWith("{")) return;
    fetch(`/api/registrations/${reference}`, { headers: resumeHeaders() })
      .then(async (response) => {
        if (!response.ok) return;
        const payload = await response.json() as StoredRegistration;
        if (ownerRegistration(payload)) setSaved(payload);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (pendingMemberOtp?.sentAt) startResendCooldown(remainingResendSeconds(pendingMemberOtp.sentAt));
  }, [pendingMemberOtp?.sentAt, startResendCooldown]);

  useEffect(() => {
    if (step !== "member") return;
    if (!lookup.trim() && !memberPreview && !member && !otpSentTo) {
      clearMemberOtpPending();
      return;
    }
    writeMemberOtpPending({
      lookup,
      preview: memberPreview,
      member,
      otpSentTo,
      editAfterCode: editAfterCode.current,
      sentAt: otpSentTo ? (readMemberOtpPending()?.sentAt || Date.now()) : 0,
    });
  }, [step, lookup, memberPreview, member, otpSentTo]);

  const international = attendee?.international ?? false;
  const tier = useMemo(() => {
    const base = fullPaymentTest ? test100PaymentTier() : installmentTest ? testInstallmentTier() : testMode ? testTier() : tierFor(today, international);
    return gateTier(base, ticketGates);
  }, [today, international, testMode, installmentTest, fullPaymentTest, ticketGates]);

  function clearOtp() {
    setOtpSentTo("");
    setOtpCode("");
    setOtpError("");
    setEditToken("");
    resetResendCooldown();
    clearMemberOtpPending();
  }

  function memberCheckoutAttendee(source: FoundMember): Attendee {
    const typed = lookup.trim();
    return {
      ...memberAttendee(source),
      email: source.email || (typed.includes("@") ? typed : ""),
      mobile: source.mobile || (typed.includes("@") ? "" : typed),
    };
  }

  function openMemberDetails(source: FoundMember) {
    setMemberProof(source.memberToken || "");
    setAttendee(memberCheckoutAttendee(source));
    setGuestError("");
    setPlan(memberTest ? "test" : "full");
    setStep("guest");
  }

  function editMemberDetails() {
    if (!member) return;
    if (!editToken) {
      editAfterCode.current = true;
      sendOtp();
      return;
    }
    openMemberDetails(member);
  }

  function openMemberTicket() {
    if (member?.gold?.club && member.gold.code && member.gold.code !== "GOLD_NONE") {
      setStep("reward");
      return;
    }
    setStep("ticket");
  }

  function continueVerifiedMember() {
    if (!member?.profileReady) return;
    setMemberProof(member.memberToken || "");
    setAttendee(memberCheckoutAttendee(member));
    setPlan(memberTest ? "test" : "full");
    openMemberTicket();
  }

  function applyMemberAccess(payload: {
    member: FoundMember;
    editToken?: string;
    registration?: StoredRegistration;
  }, options: { editing?: boolean; advanceUnpaid?: boolean } = {}) {
    const registration = payload.registration;
    if (payload.member.registered && registration?.reference) {
      rememberRegistration(registration);
      setSaved(registration);
      setManagedRecord(registration);
      setMember(payload.member);
      setEditToken(payload.editToken || "");
      setOtpSentTo("");
      setMemberPreview(null);
      editAfterCode.current = false;
      clearMemberOtpPending();
      setStep("manage");
      return;
    }
    setManagedRecord(null);
    setMember(payload.member);
    setEditToken(payload.editToken || "");
    setAttendee(memberAttendee(payload.member));
    setOtpSentTo("");
    setMemberPreview(null);
    clearMemberOtpPending();
    const editing = Boolean(options.editing);
    editAfterCode.current = false;
    if (editing || !payload.member.profileReady) {
      setMemberProof(payload.member.memberToken || "");
      setAttendee(memberCheckoutAttendee(payload.member));
      setPlan(memberTest ? "test" : "full");
      setGuestError("");
      setStep("guest");
      return;
    }
    if (options.advanceUnpaid) {
      setMemberProof(payload.member.memberToken || "");
      setAttendee(memberCheckoutAttendee(payload.member));
      setPlan(memberTest ? "test" : "full");
      setStep("ticket");
    }
  }

  async function claimMember(options: { advanceUnpaid?: boolean } = {}) {
    if (claimBusy || otpBusy || (!memberPreview && !member)) return;
    const contact = parseLookupContact(lookup.trim());
    if ("error" in contact) {
      setOtpError(contact.error);
      return;
    }
    setClaimBusy(true);
    setOtpError("");
    try {
      const response = await fetch("/api/members/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: lookup.trim() }),
      });
      const payload = await response.json().catch(() => ({}));
      if (response.status === 401 && payload.requiresOtp) {
        setMemberPreview((current) => current
          ? { ...current, requiresOtp: true, maskedEmail: String(payload.maskedEmail || current.maskedEmail) }
          : {
              firstName: "",
              chapter: "",
              maskedEmail: String(payload.maskedEmail || "your email"),
              requiresOtp: true,
            });
        setMember(null);
        throw new Error(payload.error || "Confirm the code we emailed you.");
      }
      if (!response.ok || !payload.member) throw new Error(payload.error || "Could not continue with that membership");
      applyMemberAccess(payload, { advanceUnpaid: options.advanceUnpaid !== false });
    } catch (error) {
      setOtpError(error instanceof Error ? error.message : "Could not continue with that membership");
    } finally {
      setClaimBusy(false);
    }
  }

  async function sendOtp() {
    if (otpBusy || resendSeconds > 0 || (!member && !memberPreview)) return;
    const contact = parseLookupContact(lookup.trim());
    if ("error" in contact) {
      setOtpError(contact.error);
      return;
    }
    setOtpBusy(true);
    setOtpError("");
    try {
      const response = await fetch("/api/members/otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: lookup.trim() }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "Could not send the code");
      const maskedEmail = payload.maskedEmail || "your email";
      setOtpSentTo(maskedEmail);
      setOtpCode("");
      startResendCooldown();
      writeMemberOtpPending({
        lookup: lookup.trim(),
        preview: memberPreview,
        member,
        otpSentTo: maskedEmail,
        editAfterCode: editAfterCode.current,
        sentAt: Date.now(),
      });
    } catch (error) {
      setOtpError(error instanceof Error ? error.message : "Could not send the code");
    } finally {
      setOtpBusy(false);
    }
  }

  async function confirmOtp() {
    if (otpBusy) return;
    setOtpBusy(true);
    setOtpError("");
    try {
      const response = await fetch("/api/members/otp/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: lookup.trim(), code: otpCode }),
      });
      const payload = await response.json();
      if (!response.ok || !payload.member) throw new Error(payload.error || "That code is wrong.");
      resetResendCooldown();
      clearMemberOtpPending();
      applyMemberAccess(payload, { editing: editAfterCode.current });
    } catch (error) {
      setOtpError(error instanceof Error ? error.message : "That code is wrong.");
    } finally {
      setOtpBusy(false);
    }
  }

  async function searchMember() {
    const query = lookup.trim();
    if (!query || searching) return;
    const contact = parseLookupContact(query);
    if ("error" in contact) {
      setMember(null);
      setMemberPreview(null);
      editAfterCode.current = false;
      clearOtp();
      setLookupError(contact.error);
      return;
    }
    setSearching(true);
    setLookupError("");
    setOtpError("");
    setMember(null);
    setMemberPreview(null);
    editAfterCode.current = false;
    clearOtp();
    try {
      const response = await fetch("/api/members/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || "Could not look up that membership");
      if (!payload.found) {
        setLookupError("We couldn't find a membership with that email or mobile.");
        return;
      }
      setMemberPreview({
        firstName: String(payload.firstName || ""),
        chapter: String(payload.chapter || ""),
        maskedEmail: String(payload.maskedEmail || "your email"),
        requiresOtp: Boolean(payload.requiresOtp),
      });
    } catch (error) {
      setLookupError(error instanceof Error ? error.message : "Could not look up that membership");
    } finally {
      setSearching(false);
    }
  }

  const guestsOpen = today >= "2027-02-01";
  const liveCopy = !import.meta.env.DEV && !(typeof window !== "undefined" && window.location.hostname.includes("staging"));
  const internationalOpen = !liveCopy || (today >= "2027-01-01" && today <= "2027-05-31");

  function choose(audience: Audience) {
    setTestMode(false);
    setInstallmentTest(false);
    setMemberTest(false);
    setMemberProof("");
    if (audience === "member") {
      setStep("member");
      return;
    }
    if (audience === "guest" && !guestsOpen) return;
    if (audience === "international" && !internationalOpen) return;
    setAttendee(emptyGuest(audience === "international"));
    setStep("guest");
  }

  function startTest() {
    setTestMode(true);
    setInstallmentTest(false);
    setFullPaymentTest(false);
    setMemberTest(false);
    setMemberProof("");
    setAttendee(emptyGuest(false));
    setPlan("full");
    setAgreed(false);
    setStep("guest");
  }

  function startInstallmentTest() {
    setTestMode(false);
    setInstallmentTest(true);
    setFullPaymentTest(false);
    setMemberTest(false);
    setMemberProof("");
    setAttendee(emptyGuest(false));
    setPlan("installment");
    setAgreed(false);
    setStep("guest");
  }

  function startFullPaymentTest() {
    setTestMode(false);
    setInstallmentTest(false);
    setFullPaymentTest(true);
    setMemberTest(false);
    setMemberProof("");
    setAttendee(emptyGuest(false));
    setPlan("full");
    setAgreed(false);
    setStep("guest");
  }

  function startMemberTest() {
    setTestMode(false);
    setInstallmentTest(false);
    setFullPaymentTest(false);
    setMemberTest(true);
    setMemberProof("");
    setMember(null);
    setMemberPreview(null);
    setLookup("");
    setLookupError("");
    editAfterCode.current = false;
    clearOtp();
    setStep("member");
  }

  function checkoutTier() {
    return plan === "test" ? testPaymentTier() : tier;
  }

  function detailsReady(person: Attendee) {
    const fields = [person.fullName, person.business, person.industry, person.email, person.mobile];
    if (person.audience === "member") fields.push(person.chapter);
    return fields.every((value) => value.trim());
  }

  function continueGuest() {
    if (!attendee) return;
    if (!detailsReady(attendee)) {
      setGuestError(attendee.audience === "member"
        ? "Add your name, business, industry, chapter, email, and mobile number."
        : "Add your name, business, industry, email, and mobile number.");
      return;
    }
    if (attendee.audience === "guest" && !testMode && !installmentTest && !fullPaymentTest && today < "2027-02-01") {
      setGuestError("Guest registration opens February 1, 2027.");
      return;
    }
    setGuestError("");
    if (attendee.audience === "member") {
      setStep("confirm");
      return;
    }
    setPlan(installmentTest ? "installment" : "full");
    setStep("ticket");
  }

  async function saveConfirmedDetails() {
    if (!attendee || saving) return;
    setSaving(true);
    setGuestError("");
    try {
      const response = await fetch("/api/members/details", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          editToken,
          fullName: attendee.fullName,
          business: attendee.business,
          industry: attendee.industry,
          chapter: attendee.chapter,
          email: attendee.email,
          mobile: attendee.mobile,
        }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "Details were not saved");
      setMember(payload);
      setAttendee(memberAttendee(payload));
      setPlan("full");
      if (payload.gold?.club && payload.gold.code && payload.gold.code !== "GOLD_NONE") setStep("reward");
      else setStep("ticket");
    } catch (error) {
      setGuestError(error instanceof Error ? error.message : "Details were not saved");
    } finally {
      setSaving(false);
    }
  }

  function continueTicket() {
    if (!checkoutTier()) return;
    const comparison = memberRateComparison(member, tier?.code || "");
    const goldQuote = member?.gold?.products?.[tier?.code || ""];
    const goldLocksFull = Boolean(goldQuote?.applied && !goldQuote.installment);
    const trainingLocksFull = Boolean(comparison && comparison.applied !== "promo");
    if (trainingLocksFull || goldLocksFull) setPlan("full");
    if (plan === "installment" && !goldLocksFull && !trainingLocksFull && !installmentTest && !agreed) {
      setTicketError("Tick the 15-day agreement to pay in installments.");
      return;
    }
    setTicketError("");
    setStep("pay");
  }

  async function claimFreeTicket() {
    const charging = checkoutTier();
    if (!attendee || !charging || saving || !charging.onSale) return;
    setSaving(true);
    setTicketError("");
    try {
      const challengeToken = await mintFormChallenge();
      setChallenge(challengeToken);
      const response = await fetch("/api/registrations", {
        method: "POST",
        headers: resumeHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          productCode: charging.code,
          paymentPlan: "full",
          fullName: attendee.fullName,
          email: attendee.email,
          mobile: attendee.mobile,
          business: attendee.business,
          industry: attendee.industry,
          chapter: attendee.chapter,
          attendeeType: attendee.audience,
          memberToken: memberProof || undefined,
          challenge: challengeToken,
          companyWebsite,
          turnstileToken,
        }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || "Could not claim this ticket");
      rememberRegistration(payload);
      setSaved(payload);
      setStep("done");
    } catch (error) {
      setTicketError(error instanceof Error ? error.message : "Could not claim this ticket");
    } finally {
      setSaving(false);
    }
  }

  async function pay() {
    const charging = checkoutTier();
    if (!attendee || !charging || saving || !charging.onSale) return;
    const payingExistingRegistration = Boolean(checkoutReference);
    if (turnstileSiteKey && !turnstileToken && !payingExistingRegistration) {
      setPayError(
        turnstileBlocked
          ? "Fix the human-check widget below (or disable Turnstile in server env) before paying."
          : "Wait until the human check below shows Success, then press Pay again.",
      );
      return;
    }
    const comparison = memberRateComparison(member, charging.code);
    const trainingLocks = Boolean(comparison && comparison.applied !== "promo");
    const couponWins = Boolean(coupon && trainingLocks && coupon.totalCents < (comparison?.totalCents || 0));
    const useInstallment = !trainingLocks && plan === "installment" && Boolean(charging.installmentCents) && charging.rows.length > 0;
    const peso = charging.currency === "PHP";
    if (peso && channel === "upay" && upayCheckout.checkoutMode === "pending_partner_api") {
      setPayError("UnionBank UPay needs Developer Portal credentials (client ID and secret) before checkout can open. The biller link alone shows a Processing Error on UnionBank's site.");
      return;
    }
    if (peso && channel === "paynamics" && paynamicsCheckout.checkoutMode === "off") {
      const reason = paynamicsCheckout.apiAdmissionReason ? ` (${paynamicsCheckout.apiAdmissionReason})` : "";
      setPayError(`Paynamics checkout is not enabled on this server${reason}. See docs/paynamics-staging.md for required env vars.`);
      return;
    }
    if (peso && channel === "paynamics" && !paynamicsChannel) {
      setPayError("Choose a Paynamics option.");
      return;
    }
    if (peso && !channel) return;
    const paynamics = peso && channel === "paynamics";
    const hitpay = peso && channel && channel !== "paynamics" ? hitpayApiChannel(channel) : "";
    setSaving(true);
    setPayError("");
    let needsFormChallenge = false;
    let submittedWithTurnstile = false;
    try {
      needsFormChallenge = !peso || !checkoutReference;
      const challengeToken = needsFormChallenge ? await mintFormChallenge() : challenge;
      if (needsFormChallenge) setChallenge(challengeToken);
      submittedWithTurnstile = Boolean(needsFormChallenge && turnstileSiteKey && turnstileToken);
      const registrationBody = {
        productCode: charging.code,
        paymentPlan: useInstallment ? "installment" : "full",
        fullName: attendee.fullName,
        email: attendee.email,
        mobile: attendee.mobile,
        business: attendee.business,
        industry: attendee.industry,
        chapter: attendee.chapter,
        invitedBy: attendee.invitedBy,
        attendeeType: attendee.audience,
        couponCode: trainingLocks ? (couponWins ? coupon?.code || "" : "") : plan === "full" ? coupon?.code || "" : "",
        memberToken: memberProof || undefined,
        challenge: challengeToken,
        companyWebsite,
        turnstileToken,
      };
      const path = !peso
        ? "/api/registrations"
        : paynamics
          ? (checkoutReference ? `/api/registrations/${checkoutReference}/paynamics` : "/api/registrations/paynamics")
          : hitpay
            ? (checkoutReference ? `/api/registrations/${checkoutReference}/hitpay` : "/api/registrations/hitpay")
            : (checkoutReference ? `/api/registrations/${checkoutReference}/upay` : "/api/registrations/upay");
      const paymentBody = paynamics ? { pchannel: paynamicsChannel } : hitpay ? { channel: hitpay } : { paymentMethod: method };
      const captchaToken = turnstileToken;
      const response = await fetch(path, {
        method: "POST",
        headers: resumeHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(
          peso && checkoutReference
            ? paymentBody
            : peso
              ? { ...registrationBody, ...paymentBody, turnstileToken: captchaToken }
              : { ...registrationBody, turnstileToken: captchaToken },
        ),
      });
      let payload: Record<string, unknown> = {};
      try {
        payload = await response.json();
      } catch {
        throw new Error("Payment did not continue. Try again.");
      }
      const record = (payload.registration as { reference?: string } | undefined) || (payload.reference ? payload : null);
      if (response.ok && record?.reference) {
        rememberRegistration(record as StoredRegistration);
        setSaved(record as StoredRegistration);
        setCheckoutReference(String(record.reference));
      }
      if (!response.ok) {
        const serverMessage = String(payload.error || "Registration was not saved");
        const errorCode = String(payload.code || "");
        const challengeRejected = errorCode === "form_challenge_invalid" || serverMessage === "Refresh the page and try again.";
        const turnstileRejected = errorCode === "turnstile_rejected" || serverMessage === "Confirm you are a person and try again.";
        const captchaLikelyConsumed = submittedWithTurnstile && !challengeRejected && !turnstileRejected;
        if ((turnstileRejected || captchaLikelyConsumed) && turnstileSiteKey) {
          resetTurnstileAfterSubmit();
        }
        if (challengeRejected) {
          try {
            await mintFormChallenge();
          } catch {
            /* keep user-facing message */
          }
          setPayError("Your session check expired. Press Pay again after the human check below shows Success.");
        } else if (turnstileRejected) {
          setPayError(
            "Human check was not accepted. Wait for Success below, then press Pay again. If it keeps failing, try a private window with wallet extensions (Phantom, MetaMask) disabled — they often break Cloudflare.",
          );
        } else if (serverMessage === "That mobile number is already on a registration." || serverMessage === "That email is already on a registration.") {
          setPayError(`${serverMessage} Open Manage my registration to pay, or use a different email/mobile.`);
        } else {
          setPayError(serverMessage);
        }
        return;
      }
      if (payload.upay?.senderRefId) {
        setHitpaySession(null);
        setPaynamicsSession(null);
        setUpaySession(payload.upay);
        setStep("paying");
        return;
      }
      if (payload.hitpay?.sessionId) {
        setUpaySession(null);
        setPaynamicsSession(null);
        setHitpaySession(payload.hitpay);
        setStep("paying");
        const url = hitpayHosted(payload.hitpay.channel) ? safeHitpayUrl(payload.hitpay.paymentUrl) : "";
        if (url) window.location.assign(url);
        return;
      }
      const paynamicsPayload = payload.paynamics as { requestId?: string; paymentUrl?: string } | undefined;
      if (paynamicsPayload?.requestId) {
        setUpaySession(null);
        setHitpaySession(null);
        setPaynamicsSession(paynamicsPayload as PaynamicsSession);
        setStep("paying");
        const url = safePaynamicsUrl(String(paynamicsPayload.paymentUrl || ""));
        if (url) window.location.assign(url);
        return;
      }
      setStep("done");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Registration was not saved";
      setPayError(message);
    } finally {
      setSaving(false);
    }
  }

  function openManage() {
    setLookup("");
    setManagedRecord(null);
    setResumePay(false);
    setStep("manage");
  }

  function openMyRegistration(registration: StoredRegistration) {
    rememberRegistration(registration);
    setSaved(registration);
    setManagedRecord(registration);
    setResumePay(false);
    setUpaySession(null);
    setHitpaySession(null);
    setPaynamicsSession(null);
    setStep("manage");
  }

  if (step === "start") {
    const localTier = gateTier(tierFor(today, false), ticketGates);
    const internationalOnSale = Boolean(gateTier(tierFor(today, true), ticketGates)?.onSale);
    return (
      <div className="scroll-wrapper bg-[#F2F2F2] font-sans text-black">
        <div className="flex min-h-full flex-col">
          <EventHeader onManage={openManage} />
          <div className="mx-auto flex w-full max-w-[480px] flex-1 flex-col px-5 py-6">
            <EventDetails />
            <div className="mt-5">
              {localTier ? <StartTierCard tier={localTier} /> : <p className="m-0 text-[15px]">Registration closed on May 31, 2027.</p>}
            </div>
            <h2 className="m-0 mt-6 text-[22px] font-bold leading-tight">Who's registering?</h2>
            <div className="mt-3 flex flex-col gap-3">
              <AudienceCard title="I'm a BNI Philippines member" body="We'll fill in your details." onClick={() => choose("member")} />
              {internationalOnSale ? (
                <AudienceCard title="I'm an international delegate" body="Joining from outside the Philippines. Priced in USD." onClick={() => choose("international")} />
              ) : null}
              {guestsOpen ? (
                <AudienceCard title="I'm a guest" body="New to BNI? You're welcome here." onClick={() => choose("guest")} />
              ) : null}
            </div>
            {testTicketOpen || testsOpen ? (
              <div className="mt-6 flex flex-col gap-3">
                {testTicketOpen ? <AudienceCard title="Test ticket · ₱10" body="Available now, for a local payment test." onClick={startTest} /> : null}
                {testsOpen ? <AudienceCard title="Staging test · ₱100 full" body="One ₱100 payment. For staging Paynamics checkout before public ticket windows open." onClick={startFullPaymentTest} /> : null}
                {testsOpen ? <AudienceCard title="Staging test · ₱200 installment" body="₱100 when you pay, then ₱50 on day 2 and ₱50 on day 3. Or pay ₱200 in full." onClick={startInstallmentTest} /> : null}
                {testsOpen ? <AudienceCard title="I'm a BNI Philippines Member (TESTING)" body="Same member registration. Payment is open." onClick={startMemberTest} /> : null}
              </div>
            ) : null}
            <div className="mt-auto pt-6">
              <RegistrationFooter />
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (step === "member") {
    const holdNote = member && !member.registered ? membershipHoldNote(member, Boolean(otpSentTo) || !editToken) : "";
    const first = member?.fullName.trim().split(/\s+/)[0];
    const memberLev: { pose: LevPose; label: string; text: string } = member?.registered
      ? { pose: "smile", label: "Lev, already registered", text: `You're already registered, ${first}.` }
      : member
        ? { pose: "smile", label: "Lev smiling, found your membership", text: `Found you, ${first}!` }
        : memberPreview
          ? {
              pose: "smile",
              label: "Lev smiling, found your membership",
              text: memberPreview.firstName ? `Found you, ${memberPreview.firstName}!` : "Found your membership.",
            }
          : otpSentTo
            ? { pose: "smile", label: "Lev smiling", text: "Enter the code we emailed you." }
            : {
                pose: "smile",
                label: "Lev smiling",
                text: memberTest
                  ? "Testing registration. Use the email or mobile on your BNI Connect profile. Payment is open."
                  : "Use the email or mobile number saved in your BNI Connect profile.",
              };
    return (
      <Frame
        step={1}
        goldClub={Boolean(member?.gold?.club)}
        onManage={openManage}
        footer={member?.registered ? (
          <button type="button" className="block w-full text-center text-base font-bold text-[#A8131F]" onClick={() => setStep("manage")}>
            Manage my registration
          </button>
        ) : member && !member.profileReady ? (
          <PrimaryButton onClick={editMemberDetails}>Edit my details</PrimaryButton>
        ) : member ? (
          <PrimaryButton onClick={continueVerifiedMember}>Continue</PrimaryButton>
        ) : memberPreview && !memberPreview.requiresOtp && !otpSentTo ? (
          <PrimaryButton disabled={claimBusy} onClick={() => claimMember({ advanceUnpaid: true })}>
            {claimBusy ? "Continuing…" : "Continue"}
          </PrimaryButton>
        ) : null}
      >
        <button type="button" className="self-start text-sm text-[#A8131F]" onClick={() => { clearMemberOtpPending(); setStep("start"); }}>← Back</button>
        <h1 className="m-0 font-archivo text-[26px] leading-[1.1] font-extrabold">Find your membership</h1>
        <LevNote pose={memberLev.pose} label={memberLev.label}>{memberLev.text}</LevNote>
        <div className="flex gap-2">
          <input
            id="member-lookup"
            aria-label="BNI member email or mobile"
            className={`${inputClass} min-w-0 flex-1 rounded-xl py-3.5`}
            value={lookup}
            placeholder="name@business.com or 0917…"
            onChange={(event) => {
              setLookup(event.target.value);
              setLookupError("");
              setMember(null);
              setMemberPreview(null);
              editAfterCode.current = false;
              clearOtp();
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") searchMember();
            }}
          />
          <button
            type="button"
            disabled={!lookup.trim() || searching}
            onClick={searchMember}
            className="shrink-0 rounded-full bg-[#D0202E] px-5 text-base font-bold text-white disabled:bg-[#E4A0A6]"
          >
            {searching ? "Finding" : "Find"}
          </button>
        </div>
        {member ? (
          <div className="flex flex-col gap-3 rounded-[14px] border border-[#E4E1DC] bg-white p-4">
            <span className="self-start rounded-full bg-[#141416] px-2.5 py-1 text-xs font-bold tracking-[0.1em] text-white uppercase">We found you</span>
            <p className="m-0 font-archivo text-[22px] font-extrabold">{member.fullName}</p>
            <Detail label="Business" value={member.business} />
            <Detail label="Category" value={member.industry} />
            <Detail label="Chapter" value={member.chapter} />
            <Detail label="Mobile" value={member.mobileMasked || "Not on file"} muted={!member.mobileMasked} />
            {member.registered ? <p className="m-0 text-sm text-[#5C5C63]">You're already registered.</p> : null}
            {holdNote ? <p className="m-0 text-sm leading-normal text-[#3A3A40]">{holdNote}</p> : null}
            {otpSentTo ? (
              <div className="flex flex-col gap-2 border-t border-[#F0EDE8] pt-3">
                <p className="m-0 text-sm text-[#5C5C63]">We sent a code to {otpSentTo}. Enter it to edit your details.</p>
                <input
                  className={inputClass}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  placeholder="6-digit code"
                  value={otpCode}
                  onChange={(event) => setOtpCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                />
                {otpError ? <p className="m-0 text-sm text-[#A8131F]">{otpError}</p> : null}
                <div className="flex gap-2">
                  <button type="button" disabled={otpCode.length !== 6 || otpBusy} onClick={confirmOtp} className="rounded-full bg-[#D0202E] px-4 py-2.5 text-sm font-bold text-white disabled:bg-[#E4A0A6]">Confirm code</button>
                  <ResendCodeButton secondsLeft={resendSeconds} busy={otpBusy} onClick={sendOtp} />
                </div>
              </div>
            ) : member.profileReady ? (
              <p className="m-0 text-[13px] text-[#5C5C63]">
                Something wrong?{" "}
                <button type="button" className="font-semibold text-[#A8131F]" disabled={otpBusy} onClick={editMemberDetails}>
                  Edit my details
                </button>
              </p>
            ) : null}
            {otpError && !otpSentTo ? <p className="m-0 text-sm text-[#A8131F]">{otpError}</p> : null}
          </div>
        ) : memberPreview && !otpSentTo ? (
          <div className="flex flex-col gap-3 rounded-[14px] border border-[#E4E1DC] bg-white p-4">
            <span className="self-start rounded-full bg-[#141416] px-2.5 py-1 text-xs font-bold tracking-[0.1em] text-white uppercase">We found you</span>
            {memberPreview.firstName ? <p className="m-0 font-archivo text-[22px] font-extrabold">{memberPreview.firstName}</p> : null}
            {memberPreview.chapter ? <Detail label="Chapter" value={memberPreview.chapter} /> : null}
            {memberPreview.requiresOtp ? (
              <>
                <p className="m-0 text-sm text-[#5C5C63]">You're already registered. We'll send a code to {memberPreview.maskedEmail} to continue.</p>
                <button type="button" disabled={otpBusy || resendSeconds > 0} onClick={sendOtp} className="self-start rounded-full bg-[#D0202E] px-4 py-2.5 text-sm font-bold text-white disabled:bg-[#E4A0A6]">
                  {otpBusy ? "Sending a code…" : "Send code"}
                </button>
              </>
            ) : (
              <p className="m-0 text-sm text-[#5C5C63]">Confirm this is you, then continue to pick your ticket.</p>
            )}
            {otpError ? <p className="m-0 text-sm text-[#A8131F]">{otpError}</p> : null}
          </div>
        ) : null}
        {otpSentTo && !member ? (
          <div className="flex flex-col gap-2 rounded-[14px] border border-[#E4E1DC] bg-white p-4">
            <p className="m-0 text-sm text-[#5C5C63]">Check your email. We sent a code to {otpSentTo}.</p>
            <input
              className={inputClass}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="6-digit code"
              value={otpCode}
              onChange={(event) => setOtpCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
              onKeyDown={(event) => {
                if (event.key === "Enter") confirmOtp();
              }}
            />
            {otpError ? <p className="m-0 text-sm text-[#A8131F]">{otpError}</p> : null}
            <div className="flex gap-2">
              <button type="button" disabled={otpCode.length !== 6 || otpBusy} onClick={confirmOtp} className="rounded-full bg-[#D0202E] px-4 py-2.5 text-sm font-bold text-white disabled:bg-[#E4A0A6]">Confirm code</button>
              <ResendCodeButton secondsLeft={resendSeconds} busy={otpBusy} onClick={sendOtp} />
            </div>
          </div>
        ) : null}
        {lookupError ? <p className="m-0 text-sm text-[#A8131F]">{lookupError}</p> : null}
        {member ? null : (
          <p className="m-0 text-sm text-[#5C5C63]">
            {guestsOpen ? (
              <>
                Not a member?{" "}
                <button type="button" className="font-semibold text-[#A8131F]" onClick={() => choose("guest")}>
                  Register as a guest
                </button>
              </>
            ) : (
              "Not a member? Guest registration opens February 1, 2027."
            )}
          </p>
        )}
      </Frame>
    );
  }

  if (step === "guest" && attendee) {
    const memberPath = attendee.audience === "member";
    const guestLine = memberPath
      ? "Check the details from your BNI membership."
      : installmentTest
        ? "Test installment · ₱200. Dates start the day you pay."
        : testMode
          ? "Test ticket · ₱10. This does not open the real sale."
          : attendee.international
            ? "Joining from outside the Philippines. Your ticket is priced in USD."
            : "New to BNI? You're welcome here.";
    return (
      <Frame step={1} goldClub={Boolean(member?.gold?.club)} onManage={openManage} footer={<PrimaryButton disabled={!detailsReady(attendee)} onClick={continueGuest}>Continue</PrimaryButton>}>
        <button type="button" className="self-start text-sm text-[#A8131F]" onClick={() => { if (!memberPath) { setTestMode(false); setInstallmentTest(false); } setStep(memberPath ? "member" : "start"); }}>← Back</button>
        <h1 className="m-0 font-archivo text-[26px] leading-[1.1] font-extrabold">Your details</h1>
        <LevNote pose="smile" label="Lev smiling">{guestLine}</LevNote>
        <Field label="Full name">
          <input required className={inputClass} placeholder="As it should appear on your badge" value={attendee.fullName} onChange={(event) => setAttendee({ ...attendee, fullName: event.target.value })} />
        </Field>
        <Field label="Business name">
          <input required className={inputClass} placeholder="Your company or brand" value={attendee.business} onChange={(event) => setAttendee({ ...attendee, business: event.target.value })} />
        </Field>
        {memberPath ? (
          <Field label="Chapter">
            <select required className={inputClass} value={attendee.chapter} onChange={(event) => setAttendee({ ...attendee, chapter: event.target.value })}>
              <option value="">Select a chapter</option>
              {attendee.chapter && !chapters.some((chapter) => chapter.toLowerCase() === attendee.chapter.toLowerCase()) ? <option value={attendee.chapter}>{attendee.chapter}</option> : null}
              {chapters.map((chapter) => <option key={chapter} value={chapter}>{chapter}</option>)}
            </select>
          </Field>
        ) : null}
        <Field label="Industry" hint="Type your own, or pick a suggestion">
          <input required className={inputClass} list="industries" placeholder="Printing, cafés, clinics…" value={attendee.industry} onChange={(event) => setAttendee({ ...attendee, industry: event.target.value })} />
          <datalist id="industries">
            {INDUSTRIES.map((industry) => (
              <option key={industry} value={industry} />
            ))}
          </datalist>
        </Field>
        <Field label="Email">
          <input required type="email" className={inputClass} placeholder="you@business.com" value={attendee.email} onChange={(event) => setAttendee({ ...attendee, email: event.target.value })} />
        </Field>
        <Field label="Mobile number">
          <span className="flex gap-2">
            <span className="rounded-[10px] border border-[#D9D5CF] bg-white px-3 py-3 text-base font-normal">+63</span>
            <input required className={inputClass} placeholder="917 123 4567" value={attendee.mobile} onChange={(event) => setAttendee({ ...attendee, mobile: event.target.value })} />
          </span>
        </Field>
        {memberPath || testMode || installmentTest || fullPaymentTest ? null : (
          <>
            <Field label="Who invited you?" hint="(optional)">
              <input className={inputClass} placeholder="Member name or chapter" value={attendee.invitedBy} onChange={(event) => setAttendee({ ...attendee, invitedBy: event.target.value })} />
            </Field>
            <label className="flex items-start gap-2.5 text-sm leading-snug text-[#2A2A2E]">
              <input
                type="checkbox"
                className="mt-0.5 h-5 w-5 accent-[#D0202E]"
                checked={attendee.international}
                onChange={(event) => setAttendee({ ...attendee, international: event.target.checked, audience: event.target.checked ? "international" : "guest" })}
              />
              I'm joining from outside the Philippines (international delegate, priced in USD)
            </label>
          </>
        )}
        {guestError ? <p className="m-0 text-sm text-[#A8131F]">{guestError}</p> : null}
      </Frame>
    );
  }

  if (step === "confirm" && attendee) {
    return (
      <Frame
        step={1}
        goldClub={Boolean(member?.gold?.club)}
        onManage={openManage}
        footer={<PrimaryButton disabled={saving} onClick={saveConfirmedDetails}>{saving ? "Saving" : "Save and continue"}</PrimaryButton>}
      >
        <button type="button" className="self-start text-sm text-[#A8131F]" onClick={() => { setGuestError(""); setStep("guest"); }}>← Back</button>
        <div className="flex flex-col gap-1.5">
          <h1 className="m-0 font-archivo text-[26px] leading-[1.1] font-extrabold">Confirm your details</h1>
          <p className="m-0 text-[15px] leading-normal text-[#5C5C63]">We'll save these to your membership, then continue to your ticket.</p>
        </div>
        <div className="rounded-[14px] border border-[#E4E1DC] bg-white px-4 py-1 [&>div:first-child]:border-t-0">
          <Detail label="Full name" value={attendee.fullName} />
          <Detail label="Business" value={attendee.business} />
          <Detail label="Industry" value={attendee.industry} />
          <Detail label="Chapter" value={attendee.chapter} />
          <Detail label="Email" value={attendee.email} />
          <Detail label="Mobile" value={attendee.mobile.startsWith("+") ? attendee.mobile : `+63 ${attendee.mobile}`} />
        </div>
        {guestError ? <p className="m-0 text-sm text-[#A8131F]">{guestError}</p> : null}
      </Frame>
    );
  }

  if (step === "reward" && attendee && member?.gold?.club && member.gold.code !== "GOLD_NONE") {
    const first = attendee.fullName.trim().split(/\s+/)[0] || "there";
    const gold = member.gold;
    return (
      <Frame
        step={2}
        goldClub
        onManage={openManage}
        footer={<PrimaryButton onClick={() => setStep("ticket")}>Choose how to pay</PrimaryButton>}
      >
        <button type="button" className="self-start text-sm text-[#A8131F]" onClick={() => setStep(member.profileReady ? "member" : "confirm")}>← Back</button>
        <h1 className="m-0 font-archivo text-[26px] leading-[1.1] font-extrabold">Thank you, {first}.</h1>
        <p className="m-0 text-[15px] leading-snug text-[#5C5C63]">Thanks for sponsoring members into your chapter. Here's the reward on your IBMC 2027 ticket.</p>
        <div className="flex flex-col gap-1 rounded-[14px] bg-[#141416] p-4 text-white">
          <span className="text-[11px] font-bold tracking-[0.12em] text-[#E7E4DE] uppercase">Gold Club reward</span>
          <span className="font-archivo text-[28px] leading-none font-extrabold">{gold.label}</span>
          {gold.reason ? <span className="text-sm leading-snug text-[#E7E4DE]">{gold.reason}</span> : null}
        </div>
        <div className="flex flex-col rounded-[14px] border border-[#E4E1DC] bg-white px-4 py-1">
          {gold.tiers.map((tierCheck) => (
            <div key={tierCheck.code} className="flex items-start justify-between gap-3 border-t border-[#F0EDE8] py-2.5 first:border-t-0">
              <span className="min-w-0 text-sm leading-snug text-[#2A2A2E]">{tierCheck.label}</span>
              <span className={`shrink-0 text-[12px] font-bold ${tierCheck.applied ? "text-[#A8131F]" : "text-[#5C5C63]"}`}>
                {tierCheck.applied ? "Applied" : tierCheck.met ? "Met" : tierCheck.progress}
              </span>
            </div>
          ))}
        </div>
        {gold.moreForFree > 0 ? (
          <p className="m-0 text-sm leading-snug text-[#2A2A2E]">Sponsor {gold.moreForFree} more by Dec 31 and your ticket is free.</p>
        ) : null}
        <p className="m-0 text-[13px] leading-snug text-[#5C5C63]">We apply your biggest reward automatically.</p>
      </Frame>
    );
  }

  if (step === "ticket" && attendee && tier) {
    const charging = checkoutTier();
    const comparison = memberRateComparison(member, tier.code);
    const trainingLocks = Boolean(comparison && comparison.applied !== "promo");
    const goldQuote = member?.gold?.products?.[tier.code];
    const goldOn = !trainingLocks && Boolean(member?.gold?.club && member.gold.code && member.gold.code !== "GOLD_NONE" && goldQuote?.applied && goldQuote.full);
    const goldFull = goldOn ? goldQuote?.full : null;
    const goldInstallment = goldOn ? goldQuote?.installment : null;
    const claimFree = Boolean(goldOn && member?.gold?.code === "GOLD_FREE") || Boolean(trainingLocks && comparison?.applied === "gold" && member?.gold?.code === "GOLD_FREE");
    const dueToday = trainingLocks
      ? comparison?.totalCents || 0
      : goldOn
      ? plan === "installment" && goldInstallment?.rows[0]
        ? goldInstallment.rows[0].amountCents
        : goldFull?.totalCents || 0
      : plan === "installment" && tier.rows[0] ? tier.rows[0].amountCents : charging ? charging.fullCents : tier.fullCents;
    const premium = tier.installmentCents && tier.installmentCents > tier.fullCents ? tier.installmentCents - tier.fullCents : 0;
    const realTier = tier.code !== "test" && tier.code !== "test_50" && tier.code !== "test_100" && tier.code !== "test_200";
    return (
      <Frame
        step={2}
        goldClub={Boolean(member?.gold?.club)}
        onManage={openManage}
        footer={claimFree ? (
          <div className="flex flex-col gap-3">
            {turnstileSiteKey ? (
              <Turnstile key={turnstileMountKey} siteKey={turnstileSiteKey} onToken={applyTurnstileToken} onBlocked={setTurnstileBlocked} />
            ) : null}
            <PrimaryButton disabled={saving || !charging?.onSale || Boolean(turnstileSiteKey && !turnstileToken)} onClick={claimFreeTicket}>{saving ? "Claiming" : "Claim your free ticket"}</PrimaryButton>
          </div>
        ) : (
          <PrimaryButton onClick={continueTicket}>Continue to payment · {money(dueToday, charging?.currency || tier.currency)} today</PrimaryButton>
        )}
      >
        <button type="button" className="self-start text-sm text-[#A8131F]" onClick={() => setStep(member?.gold?.club && member.gold.code && member.gold.code !== "GOLD_NONE" ? "reward" : attendee.audience === "member" ? "member" : "guest")}>← Back</button>
        <h1 className="m-0 font-archivo text-[26px] leading-[1.1] font-extrabold">Your ticket</h1>
        {comparison ? <RateComparison comparison={comparison} currency={tier.currency} /> : null}
        {comparison ? null : <LevNote pose="wink" label="Lev with a tip">
          {goldOn && member?.gold?.code === "GOLD_FREE" ? (
            <>Your Gold Club reward covers this ticket.</>
          ) : premium > 0 ? (
            <>Pay in full and save <MoneyText text={money(premium, tier.currency)} />.</>
          ) : plan === "installment" ? (
            <>Tip: <MoneyText text={money(dueToday, charging?.currency || tier.currency)} /> today locks your slot.</>
          ) : (
            <>One payment of <MoneyText text={money(dueToday, charging?.currency || tier.currency)} /> covers your seat.</>
          )}
        </LevNote>}
        {trainingLocks ? (
          claimFree ? <p className="m-0 text-[15px] leading-snug text-[#2A2A2E]">Your Gold Club reward covers this ticket. Claim it and your QR ticket is ready.</p> : null
        ) : (
        <>
        {comparison ? null : <div className="flex flex-col gap-1.5 rounded-[14px] bg-[#141416] p-4 text-[#F6F4F1]">
          <div className="flex items-center justify-between gap-3">
            <span className="font-archivo text-xl font-extrabold">{charging?.name}</span>
            <span className="rounded-full bg-[#D0202E] px-2.5 py-1 text-[11px] font-bold tracking-[0.1em] text-white uppercase">{charging ? paymentStatus(charging).badge : ""}</span>
          </div>
          <span className="text-sm text-[#C9C7C2]">{charging ? paymentStatus(charging).line : ""}</span>
        </div>}
        {goldOn && member?.gold?.code === "GOLD_FREE" ? (
          <p className="m-0 text-[15px] leading-snug text-[#2A2A2E]">Your Gold Club reward covers this ticket. Claim it and your QR ticket is ready.</p>
        ) : (
        <>
        <h2 className="m-0 mt-1 text-[17px] font-bold">How would you like to pay?</h2>
        <PayChoice
          selected={plan === "full"}
          onSelect={() => { setPlan("full"); clearCoupon(); }}
          title="Pay in full"
          amount={money(goldFull ? goldFull.totalCents : tier.fullCents, tier.currency)}
          listAmount={goldFull && goldFull.listCents > goldFull.totalCents ? money(goldFull.listCents, tier.currency) : ""}
          tag={goldOn ? `★ ${member?.gold?.label} Gold Club reward` : ""}
          body={realTier ? "One payment today." : tier.saveLabel || "One payment today."}
        />
        {memberTest ? (
          <PayChoice
            selected={plan === "test"}
            onSelect={() => { setPlan("test"); clearCoupon(); }}
            title="Test Payment"
            amount={money(testPaymentTier().fullCents, "PHP")}
            body="One payment of ₱50. Payment is open."
          />
        ) : null}
        {tier.installmentCents && tier.rows.length > 0 && !(goldOn && !goldInstallment) ? (
          <PayChoice
            selected={plan === "installment"}
            onSelect={() => { setPlan("installment"); clearCoupon(); }}
            title="Installment"
            amount={money(goldInstallment ? goldInstallment.totalCents : tier.installmentCents || 0, tier.currency)}
            listAmount={goldInstallment && goldInstallment.listCents > goldInstallment.totalCents ? money(goldInstallment.listCents, tier.currency) : ""}
            tag={goldOn ? `★ ${member?.gold?.label} Gold Club reward` : ""}
            body={goldInstallment?.scheduleNote || tier.installmentSummary || ""}
          >
            <button
              type="button"
              className="self-start text-[13px] font-semibold text-[#A8131F]"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setDatesOpen((open) => !open);
              }}
            >
              {datesOpen ? "Hide payment dates" : "See payment dates"}
            </button>
            {datesOpen ? (
              <div className="flex flex-col text-[13px]">
                {(goldInstallment ? goldInstallment.rows : tier.rows).map((row) => (
                  <span key={`${row.label}-${row.kind}`} className="flex items-center justify-between gap-3 border-t border-[#F0EDE8] py-1.5 first:border-t-0">
                    <span className={row.kind === "on_registration" ? "font-bold text-[#A8131F]" : "text-[#3A3A40]"}>{row.label}</span>
                    {"covered" in row && row.covered ? (
                      <span className="flex items-center gap-2">
                        <span className="text-[#8A8680] line-through">{money(row.listAmountCents, tier.currency)}</span>
                        <span className="font-bold text-[#A8131F]">★ Covered</span>
                      </span>
                    ) : "listAmountCents" in row && row.listAmountCents > row.amountCents ? (
                      <span className="flex items-center gap-2">
                        <span className="text-[#8A8680] line-through">{money(row.listAmountCents, tier.currency)}</span>
                        <span className="font-bold">{money(row.amountCents, tier.currency)}</span>
                      </span>
                    ) : (
                      <span className={row.kind === "on_registration" ? "font-bold text-[#A8131F]" : ""}>{money(row.amountCents, tier.currency)}</span>
                    )}
                  </span>
                ))}
              </div>
            ) : null}
            {goldInstallment?.scheduleNote ? null : tier.note ? <p className="m-0 text-[13px] leading-snug text-[#5C5C63]">{tier.note}</p> : null}
          </PayChoice>
        ) : null}
        </>
        )}
        {plan === "installment" && installmentTest && !(goldOn && !goldInstallment) ? (
          <p className="m-0 rounded-xl bg-[#F6F4F1] p-3.5 text-[13px] leading-normal text-[#2A2A2E]">
            Day 0 is ₱100, due when you pay. Day 2 and day 3 are ₱50 each, counted from that payment. We'll email you one day before each of those due dates, at 9:00am Manila time.
          </p>
        ) : null}
        {plan === "installment" && !installmentTest && !(goldOn && !goldInstallment) ? (
          <label className="flex items-start gap-2.5 rounded-xl bg-[#FBE9EA] p-3.5 text-[13px] leading-normal text-[#2A2A2E]">
            <input type="checkbox" className="mt-0.5 h-5 w-5 accent-[#D0202E]" checked={agreed} onChange={(event) => { setAgreed(event.target.checked); setTicketError(""); }} />
            <span>
              I understand: the cutoff day still counts. For a December 15 First Mover payment, that last day is December 31. After the cutoff, the installment plan stops and I pay the remaining Regular balance (₱18,000 total). What I've paid is kept.{" "}
              <a href="/terms#refunds" target="_blank" rel="noreferrer" className="font-semibold text-[#A8131F]">Terms</a>
            </span>
          </label>
        ) : null}
        </>
        )}
        {ticketError ? <p className="m-0 text-sm text-[#A8131F]">{ticketError}</p> : null}
        {plan !== "test" && !charging.onSale ? <p className="m-0 text-[13px] text-[#5C5C63]">Payment is locked. This screen shows the price. No card is charged.</p> : null}
      </Frame>
    );
  }

  async function applyCoupon() {
    if (!attendee || !tier || couponBusy || plan !== "full") return;
    const code = couponCode.trim();
    if (!code) return;
    setCouponBusy(true);
    setCouponError("");
    try {
      const response = await fetch("/api/coupons/quote", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code,
          productCode: tier.code,
          paymentPlan: plan,
          email: attendee.email,
        }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "That coupon code isn't valid.");
      setCoupon(payload);
      setCouponCode(payload.code);
    } catch (error) {
      setCoupon(null);
      setCouponError(error instanceof Error ? error.message : "That coupon code isn't valid.");
    } finally {
      setCouponBusy(false);
    }
  }

  function clearCoupon() {
    setCoupon(null);
    setCouponCode("");
    setCouponError("");
  }

  if (step === "pay" && attendee && tier) {
    const charging = checkoutTier() || tier;
    const comparison = memberRateComparison(member, tier.code);
    const trainingLocks = Boolean(comparison && comparison.applied !== "promo");
    const applied = plan === "full" ? coupon : null;
    const couponWins = Boolean(applied && trainingLocks && applied.totalCents < (comparison?.totalCents || 0));
    const goldQuote = member?.gold?.products?.[tier.code];
    const goldOn = !trainingLocks && Boolean(member?.gold?.club && member.gold.code && member.gold.code !== "GOLD_NONE" && goldQuote?.applied && goldQuote.full);
    const goldSelected = goldOn
      ? (plan === "installment" && goldQuote?.installment ? goldQuote.installment : goldQuote?.full)
      : null;
    const listTotal = trainingLocks
      ? comparison?.totalCents || 0
      : goldSelected ? goldSelected.listCents : plan === "installment" && tier.installmentCents ? tier.installmentCents : charging.fullCents;
    const rewardTotal = trainingLocks ? comparison?.totalCents || 0 : goldSelected ? goldSelected.totalCents : listTotal;
    const dueToday = trainingLocks
      ? (couponWins ? applied?.dueTodayCents || 0 : comparison?.totalCents || 0)
      : applied
      ? applied.dueTodayCents
      : goldSelected
        ? plan === "installment" ? goldSelected.rows[0]?.amountCents || 0 : goldSelected.totalCents
        : plan === "installment" && tier.rows[0] ? tier.rows[0].amountCents : charging.fullCents;
    const later = plan === "installment" ? (goldSelected ? goldSelected.rows.slice(1).filter((row) => row.amountCents > 0) : tier.rows.slice(1)) : [];
    const laterCount = applied ? applied.laterCount : later.length;
    const laterEach = applied ? applied.laterEachCents : later.length > 0 && later.every((row) => row.amountCents === later[0].amountCents) ? later[0].amountCents : null;
    const laterCents = applied ? applied.laterCents : later.reduce((sum, row) => sum + row.amountCents, 0);
    const bearer = feeBearers[charging.code] || "shoulder";
    const rate = selectedFeeRate(channel, channels, paynamicsChannel, paynamicsMethods);
    const fee = charging.currency === "PHP"
      ? buyerCharge(dueToday, bearer, rate.percentBps, rate.fixedCents)
      : { listed: 0, total: dueToday, shown: false };
    const payAmount = fee.shown ? moneyExact(fee.total) : money(dueToday, charging.currency);
    return (
      <Frame
        step={3}
        goldClub={Boolean(member?.gold?.club)}
        onManage={openManage}
        footer={
          <div className="flex flex-col gap-3">
            {turnstileSiteKey ? (
              <Turnstile
                key={turnstileMountKey}
                siteKey={turnstileSiteKey}
                onToken={applyTurnstileToken}
                onBlocked={setTurnstileBlocked}
              />
            ) : null}
            <PrimaryButton
              disabled={
                !charging.onSale
                || saving
                || (charging.currency === "PHP" && !channel)
                || (charging.currency === "PHP" && channel === "paynamics" && !paynamicsChannel)
                || Boolean(turnstileSiteKey && !turnstileToken && !checkoutReference)
              }
              onClick={pay}
            >
              {charging.onSale
                ? charging.currency === "PHP"
                  ? payActionLabel(channel, payAmount, saving, paynamicsMethods.find((item) => item.code === paynamicsChannel)?.label || "")
                  : `Submit registration · ${money(dueToday, charging.currency)} due`
                : "Payment is locked"}
            </PrimaryButton>
            {payError ? <p className="m-0 text-center text-sm leading-normal text-[#A8131F]">{payError}</p> : null}
          </div>
        }
      >
        <button type="button" className="self-start text-sm text-[#A8131F]" onClick={() => setStep("ticket")}>← Back</button>
        <input className="absolute -left-[9999px] h-0 w-0" tabIndex={-1} autoComplete="off" aria-hidden="true" value={companyWebsite} onChange={(event) => setCompanyWebsite(event.target.value)} />
        <h1 className="m-0 font-archivo text-[26px] leading-[1.1] font-extrabold">Payment</h1>
        <LevNote pose="focus" label="Lev holding a card">Secure payment. I've got this.</LevNote>
        <h2 className="m-0 text-[17px] font-bold">Pay with</h2>
        {charging.currency === "PHP" ? (
          <>
            <PaymentChoices
              channels={channels}
              channel={channel}
              onChannel={setChannel}
              method={method}
              onMethod={setMethod}
              paynamicsMethods={paynamicsMethods}
              paynamicsChannel={paynamicsChannel}
              onPaynamicsChannel={setPaynamicsChannel}
              paynamicsCheckout={paynamicsCheckout}
              feeBaseCents={dueToday}
              feeBearer={bearer}
            />
            <p className="m-0 text-[13px] leading-normal text-[#5C5C63]">
              Receipt · {attendee.email} · {attendee.mobile}
            </p>
            {firstPaymentHold ? (
              <p className="m-0 text-[13px] leading-normal text-[#5C5C63]">
                The first payment locks this ticket. It is due within 2 hours of checkout. After that, this registration is cancelled and you start again.
              </p>
            ) : null}
          </>
        ) : (
          <p className="m-0 text-[13px] leading-normal text-[#5C5C63]">
            UnionBank UPay collects peso payments. This ticket is in US dollars, so the seat is held and IBMC records the payment separately. Receipt goes to {attendee.email} and {attendee.mobile}.
          </p>
        )}
        {plan === "full" ? (
          <div className="flex flex-col gap-1.5">
            <label className="text-[13px] font-semibold text-[#3A3A40]" htmlFor="coupon-code">Coupon code</label>
            <div className="flex gap-2">
              <input
                id="coupon-code"
                className={`${inputClass} min-w-0 flex-1 uppercase`}
                placeholder="Enter code"
                value={couponCode}
                onChange={(event) => {
                  setCouponCode(event.target.value.toUpperCase());
                  setCoupon(null);
                  setCouponError("");
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") applyCoupon();
                }}
              />
              <button
                type="button"
                disabled={!couponCode.trim() || couponBusy}
                onClick={applyCoupon}
                className="shrink-0 rounded-full bg-[#141416] px-4 text-sm font-bold text-white disabled:bg-[#C8C4BE]"
              >
                {couponBusy ? "Checking" : "Apply"}
              </button>
            </div>
            {applied && trainingLocks && !couponWins ? (
              <p className="m-0 text-sm text-[#3A3A40]">
                {applied.code} is higher than the rate already applied, so {money(comparison?.totalCents || 0, charging.currency)} stays the price.{" "}
                <button type="button" className="font-semibold text-[#A8131F]" onClick={clearCoupon}>Remove</button>
              </p>
            ) : applied ? (
              <p className="m-0 text-sm text-[#3A3A40]">
                {applied.code} applied.{" "}
                <button type="button" className="font-semibold text-[#A8131F]" onClick={clearCoupon}>Remove</button>
              </p>
            ) : null}
            {couponError ? <p className="m-0 text-sm text-[#A8131F]">{couponError}</p> : null}
          </div>
        ) : null}
        <div className="flex flex-col rounded-[14px] border border-[#E4E1DC] bg-white px-4 py-2">
          <Row label="Attendee" value={attendee.fullName} />
          <Row label={trainingLocks ? comparison?.appliedLabel || "Your rate" : `${charging.name} · ${plan === "installment" ? "installment" : "one payment"}`} value={`${money(trainingLocks ? rewardTotal : goldSelected ? rewardTotal : listTotal, charging.currency)} total`} />
          {goldSelected && goldSelected.discountCents > 0 ? (
            <Row label={`★ Gold Club reward · ${member?.gold?.shortLabel}`} value={`− ${money(goldSelected.discountCents, charging.currency)}`} />
          ) : null}
          {laterCount > 0 ? <Row label={`Then, ${laterCount} payments`} value={laterEach ? `${laterCount} × ${money(laterEach, tier.currency)}` : money(laterCents, tier.currency)} /> : null}
          {applied ? <Row label={`Coupon ${applied.code}`} value={`${applied.label} · −${money(applied.discountCents, charging.currency)}`} /> : null}
          {fee.shown ? (
            <ChargeLines
              label={plan === "installment" ? "Due today · secure your seat" : "Due today"}
              baseCents={dueToday}
              listedCents={fee.listed}
              totalCents={fee.total}
              bearer={bearer}
              rule={feeRuleLabel(rate.percentBps, rate.fixedCents)}
            />
          ) : (
            <div className="flex items-center justify-between gap-3 border-t-2 border-[#141416] py-3">
              <span className="text-[15px] font-bold">{plan === "installment" ? "Due today · secure your seat" : "Due today"}</span>
              <MoneyText text={money(dueToday, charging.currency)} className="font-archivo text-2xl font-extrabold text-[#A8131F]" />
            </div>
          )}
        </div>
      </Frame>
    );
  }

  if (step === "paying" && saved && paynamicsSession) {
    return (
      <PaynamicsPending
        record={saved}
        session={paynamicsSession}
        onUpdate={(registration, session) => {
          setSaved(registration);
          setPaynamicsSession(session);
          if (session.status === "paid") openMyRegistration(registration);
        }}
        onLater={() => {
          setPaynamicsSession(null);
          setStep("done");
        }}
        onBack={() => {
          setPaynamicsSession(null);
          setStep("pay");
        }}
        onManage={openManage}
      />
    );
  }

  if (step === "paying" && saved && hitpaySession) {
    return (
      <HitpayPending
        record={saved}
        session={hitpaySession}
        onUpdate={(registration, session) => {
          setSaved(registration);
          setHitpaySession(session);
          if (session.status === "paid") openMyRegistration(registration);
        }}
        onLater={() => setStep("done")}
        onBack={() => setStep("pay")}
        onManage={openManage}
      />
    );
  }

  if (step === "paying" && saved && upaySession) {
    return (
      <UpayPending
        record={saved}
        session={upaySession}
        onUpdate={(registration, session) => {
          setSaved(registration);
          setUpaySession(session);
          if (session.status === "paid") openMyRegistration(registration);
        }}
        onLater={() => setStep("done")}
        onBack={() => setStep("pay")}
        onManage={openManage}
      />
    );
  }
  if (step === "done" && saved) {
    return (
      <Confirmed
        record={saved}
        onManage={() => {
          setManagedRecord(saved);
          setResumePay(false);
          setStep("manage");
        }}
        onPay={() => {
          setManagedRecord(saved);
          setResumePay(true);
          setStep("manage");
        }}
      />
    );
  }
  if (step === "manage") {
    return (
      <Manage
        initialQuery={lookup}
        initialRecord={managedRecord}
        openPayOnLoad={resumePay}
        onStart={() => {
          clearManageOtpPending();
          setManagedRecord(null);
          setResumePay(false);
          setStep("start");
        }}
      />
    );
  }
  return null;
}

const TEST_TICKET_CODES = new Set(["test", "test_50", "test_100", "test_200"]);

function gateTier(tier: Tier | null, gates: Record<string, boolean> | null): Tier | null {
  if (!tier || TEST_TICKET_CODES.has(tier.code)) return tier;
  const open = Boolean(gates?.[tier.code]);
  if (open) return { ...tier, onSale: true, opensLabel: null };
  return { ...tier, onSale: false, opensLabel: null };
}

function paymentStatus(tier: Tier) {
  if (TEST_TICKET_CODES.has(tier.code)) return { badge: "Test", line: "Payment is open" };
  if (!tier.onSale) return { badge: "Locked", line: "Payment is locked" };
  if (tier.windowLabel.startsWith("Opens")) return { badge: "Open", line: "Payment is open" };
  return { badge: "Best price", line: `Register by ${tier.windowLabel.replace(/^until /, "")}` };
}

function tierDates(tier: Tier) {
  if (tier.code === "first_mover") return "Nov 11 to Dec 5, 2026";
  if (tier.code === "early_bird") return "Dec 6, 2026 to Jan 31, 2027";
  if (tier.code === "regular") return "Feb 1 to May 31, 2027";
  return tier.windowLabel;
}

function tierSavings(tier: Tier) {
  const saved = tier.saveLabel?.match(/Save\s+(.+?)\s+against\s+Regular/i);
  return saved ? `Save ${saved[1]} vs Regular` : null;
}

function StartTierCard({ tier }: { tier: Tier }) {
  const savings = tierSavings(tier);
  return (
    <article className="overflow-hidden rounded-[16px] border-2 border-[#CF2030] bg-white">
      <div className="bg-[#CF2030] px-5 py-4 text-white">
        <p className="m-0 text-[20px] font-bold uppercase leading-none">{tier.name}</p>
        <p className="m-0 mt-1.5 text-[14px] font-semibold leading-none">{tierDates(tier)}</p>
      </div>
      <div className="px-5 py-4">
        <p className="m-0 text-[40px] font-bold leading-none text-black">
          <MoneyText text={money(tier.fullCents, tier.currency)} />
        </p>
        {savings ? (
          <p className="m-0 mt-1.5 text-[15px] font-semibold leading-none text-[#CF2030]">
            <MoneyText text={savings} />
          </p>
        ) : null}
        <p className={`m-0 mt-2 text-[14px] font-semibold leading-none ${tier.onSale ? "text-[#141416]" : "text-[#A8131F]"}`}>
          {tier.onSale ? "Payment is open" : "Payment is locked"}
        </p>
      </div>
    </article>
  );
}

function Detail({ label, value, muted = false }: { label: string; value: string; muted?: boolean }) {
  return (
    <div className="flex justify-between gap-3 border-t border-[#F0EDE8] py-2 text-sm">
      <span className="text-[#5C5C63]">{label}</span>
      <span className={`text-right ${muted ? "font-medium text-[#A8131F]" : "font-semibold"}`}>{value}</span>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-3 border-t border-[#F0EDE8] py-2.5 text-sm first:border-t-0">
      <span className="text-[#5C5C63]">{label}</span>
      <span className="text-right font-semibold">{value}</span>
    </div>
  );
}

function selectedFeeRate(
  channel: PayChannelCode | "",
  channels: PayChannel[] | null,
  paynamicsChannel: string,
  paynamicsMethods: PaynamicsMethodOption[],
) {
  if (channel === "paynamics") {
    const method = paynamicsMethods.find((item) => item.code === paynamicsChannel);
    return { percentBps: method?.feePercentBps ?? null, fixedCents: method?.feeFixedCents ?? null };
  }
  const item = channels?.find((row) => row.code === channel);
  return { percentBps: item?.feePercentBps ?? null, fixedCents: item?.feeFixedCents ?? null };
}

function buyerCharge(baseCents: number, bearer: FeeBearer, percentBps: number | null, fixedCents: number | null) {
  if (!hasFeeRate(percentBps, fixedCents)) return { listed: 0, total: baseCents, shown: false };
  const listed = convenienceFeeCents(baseCents, percentBps, fixedCents);
  const charged = bearer === "pass" ? listed : 0;
  return { listed, total: baseCents + charged, shown: true };
}

function ChargeLines({
  label,
  baseCents,
  listedCents,
  totalCents,
  bearer,
  rule,
}: {
  label: string;
  baseCents: number;
  listedCents: number;
  totalCents: number;
  bearer: FeeBearer;
  rule: string;
}) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-x-3 gap-y-2 border-t-2 border-[#141416] py-3 text-[15px]">
      <span className="text-[12px] font-semibold text-[#5C5C63]">Item</span>
      <span className="text-right text-[12px] font-semibold text-[#5C5C63]">Fee</span>
      <span className="text-right text-[12px] font-semibold text-[#5C5C63]">Actual amount</span>
      <span>{label}</span>
      <span className="text-right text-[#5C5C63]" aria-hidden="true">—</span>
      <span className="text-right font-semibold tabular-nums">{moneyExact(baseCents)}</span>
      <span>Convenience fee</span>
      <span className="text-right font-semibold tabular-nums">{rule}</span>
      <span className="text-right font-semibold tabular-nums">{bearer === "pass" ? moneyExact(listedCents) : "Shouldered"}</span>
      <span className="col-span-3 flex items-baseline justify-between gap-3 border-t-2 border-[#141416] pt-2">
        <span className="font-bold">Total</span>
        <MoneyText text={moneyExact(totalCents)} className="font-archivo text-2xl font-extrabold text-[#A8131F]" />
      </span>
      {bearer === "pass" ? null : (
        <span className="col-span-3 text-[13px] font-normal text-[#5C5C63]">IBMC shoulders this fee. It is not included in the total.</span>
      )}
    </div>
  );
}

function feeQuoteParts(baseCents: number, bearer: FeeBearer, percentBps: number | null, fixedCents: number | null) {
  if (!hasFeeRate(percentBps, fixedCents)) return null;
  const listed = convenienceFeeCents(baseCents, percentBps, fixedCents);
  return {
    rate: feeRuleLabel(percentBps, fixedCents),
    amount: bearer === "pass" ? moneyExact(listed) : "Shouldered",
  };
}

function methodNote(detail: string) {
  const text = detail.trim();
  if (/^pay with\b/i.test(text)) return "";
  return text;
}

function MethodChoice({
  label,
  detail,
  baseCents,
  bearer,
  percentBps,
  fixedCents,
}: {
  label: string;
  detail: string;
  baseCents: number;
  bearer: FeeBearer;
  percentBps: number | null;
  fixedCents: number | null;
}) {
  const fee = feeQuoteParts(baseCents, bearer, percentBps, fixedCents);
  const note = methodNote(detail);
  return (
    <span className="flex min-w-0 flex-1 items-start justify-between gap-3">
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-[15px] font-semibold">{label}</span>
        {fee ? <span className="text-[13px] font-semibold text-[#3A3A40]">{fee.rate}</span> : null}
        {note ? <span className="text-[13px] font-normal leading-snug text-[#5C5C63]">{note}</span> : null}
      </span>
      {fee ? <span className="shrink-0 text-right text-[15px] font-semibold tabular-nums">{fee.amount}</span> : null}
    </span>
  );
}

function PaymentChoices({
  channels,
  channel,
  onChannel,
  method,
  onMethod,
  paynamicsMethods,
  paynamicsChannel,
  onPaynamicsChannel,
  paynamicsCheckout,
  feeBaseCents = 0,
  feeBearer = "shoulder",
}: {
  channels: PayChannel[] | null;
  channel: PayChannelCode | "";
  onChannel: (channel: PayChannelCode) => void;
  method: UpayMethod;
  onMethod: (method: UpayMethod) => void;
  paynamicsMethods: PaynamicsMethodOption[];
  paynamicsChannel: string;
  onPaynamicsChannel: (channel: string) => void;
  paynamicsCheckout?: PaynamicsCheckoutPublic;
  feeBaseCents?: number;
  feeBearer?: FeeBearer;
}) {
  if (channels === null) return <p className="m-0 text-sm text-[#5C5C63]">Loading payment options.</p>;
  if (channels.length === 0) return <p className="m-0 text-sm text-[#5C5C63]">Payment isn't open right now.</p>;
  const selected = channels.find((item) => item.code === channel);
  const checkoutNote = selected?.note?.trim() || "";
  return (
    <>
      {channels.length > 1 ? (
        <div className="overflow-hidden rounded-[14px] border border-[#D9D5CF] bg-white">
          {channels.map((item) => (
            <label key={item.code} className={`flex items-start gap-3 border-t border-[#E4E1DC] px-4 py-4 first:border-t-0 ${channel === item.code ? "bg-[#FBE9EA]" : ""}`}>
              <input type="radio" name="channel" className="mt-1 h-5 w-5 accent-[#D0202E]" checked={channel === item.code} onChange={() => onChannel(item.code)} />
              <MethodChoice
                label={item.label}
                detail={item.detail}
                baseCents={feeBaseCents}
                bearer={feeBearer}
                percentBps={item.feePercentBps ?? null}
                fixedCents={item.feeFixedCents ?? null}
              />
            </label>
          ))}
        </div>
      ) : (
        <p className="m-0 text-[15px] font-semibold">{channels[0].label}</p>
      )}
      {channel === "upay" ? <UpayMethods method={method} onChange={onMethod} /> : null}
      {channel === "paynamics" ? (
        <>
          <PaynamicsMethods methods={paynamicsMethods} channel={paynamicsChannel} onChange={onPaynamicsChannel} feeBaseCents={feeBaseCents} feeBearer={feeBearer} />
          {paynamicsCheckout?.checkoutMode === "off" ? (
            <p className="m-0 rounded-[10px] border border-[#E8B4B8] bg-[#FBE9EA] px-3 py-2 text-[13px] leading-normal text-[#A8131F]">
              Paynamics checkout is not enabled on this server
              {paynamicsCheckout.apiAdmissionReason ? ` (${paynamicsCheckout.apiAdmissionReason})` : ""}
              . See <code className="text-[12px]">docs/paynamics-staging.md</code>.
            </p>
          ) : checkoutNote ? (
            <p className="m-0 text-[13px] leading-normal text-[#5C5C63]">{checkoutNote}</p>
          ) : null}
        </>
      ) : checkoutNote ? (
        <p className="m-0 text-[13px] leading-normal text-[#5C5C63]">{checkoutNote}</p>
      ) : null}
    </>
  );
}

function PaynamicsMethods({
  methods,
  channel,
  onChange,
  feeBaseCents = 0,
  feeBearer = "shoulder",
}: {
  methods: PaynamicsMethodOption[];
  channel: string;
  onChange: (channel: string) => void;
  feeBaseCents?: number;
  feeBearer?: FeeBearer;
}) {
  if (!methods.length) {
    return <p className="m-0 rounded-[10px] border border-[#E8B4B8] bg-[#FBE9EA] px-3 py-2 text-[13px] leading-normal text-[#A8131F]">No Paynamics options are turned on.</p>;
  }
  let group = "";
  return (
    <div className="overflow-hidden rounded-[14px] border border-[#D9D5CF] bg-white">
      {methods.map((item) => {
        const heading = item.group !== group;
        group = item.group;
        return (
          <div key={item.code}>
            {heading ? <p className="m-0 border-t border-[#E4E1DC] px-4 pt-3 text-xs font-bold tracking-[0.12em] text-[#A8131F] uppercase first:border-t-0">{item.group}</p> : null}
            <label className={`flex items-start gap-3 px-4 py-3 ${channel === item.code ? "bg-[#FBE9EA]" : ""}`}>
              <input type="radio" name="paynamics-channel" className="mt-1 h-5 w-5 accent-[#D0202E]" checked={channel === item.code} onChange={() => onChange(item.code)} />
              <MethodChoice
                label={item.label}
                detail={item.detail}
                baseCents={feeBaseCents}
                bearer={feeBearer}
                percentBps={item.feePercentBps ?? null}
                fixedCents={item.feeFixedCents ?? null}
              />
            </label>
          </div>
        );
      })}
    </div>
  );
}

function UpayMethods({ method, onChange }: { method: UpayMethod; onChange: (method: UpayMethod) => void }) {
  return (
    <div className="overflow-hidden rounded-[14px] border border-[#D9D5CF] bg-white">
      {UPAY_METHODS.map((item) => (
        <label key={item.id} className={`flex items-start gap-3 border-t border-[#E4E1DC] px-4 py-4 first:border-t-0 ${method === item.id ? "bg-[#FBE9EA]" : ""}`}>
          <input type="radio" name="method" className="mt-1 h-5 w-5 accent-[#D0202E]" checked={method === item.id} onChange={() => onChange(item.id)} />
          <span className="flex flex-col gap-0.5">
            <span className="text-[15px] font-semibold">{item.label}</span>
            <span className="text-[13px] font-normal leading-snug text-[#5C5C63]">{item.detail}</span>
          </span>
        </label>
      ))}
    </div>
  );
}

function UpayPending({
  record,
  session,
  onUpdate,
  onLater,
  onBack,
  onManage,
  hideManage = false,
}: {
  record: StoredRegistration;
  session: UpaySession;
  onUpdate: (registration: StoredRegistration, session: UpaySession) => void;
  onLater: () => void;
  onBack: () => void;
  onManage?: () => void;
  hideManage?: boolean;
}) {
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const sessionRef = useRef(session);
  sessionRef.current = session;

  async function checkStatus() {
    const current = sessionRef.current;
    if (!current.senderRefId || current.status === "paid") return;
    setChecking(true);
    try {
      const response = await fetch(`/api/payments/upay/${current.senderRefId}`, { headers: resumeHeaders() });
      const payload = await response.json();
      if (payload.registration && payload.upay) onUpdate(mergeStored(record, payload.registration), payload.upay);
      if (!response.ok) throw new Error(payload.error || "UnionBank has not confirmed the payment yet.");
      if (payload.error && payload.upay?.status === "pending") setError(payload.error);
      else if (payload.upay?.status === "failed") setError(payload.upay.state || "UnionBank declined the payment.");
      else setError("");
    } catch (statusError) {
      setError(statusError instanceof Error ? statusError.message : "UnionBank has not confirmed the payment yet.");
    } finally {
      setChecking(false);
    }
  }

  useEffect(() => {
    if (session.status !== "pending") return undefined;
    checkStatus();
    const timer = window.setInterval(() => {
      checkStatus();
    }, 4000);
    return () => window.clearInterval(timer);
  }, [session.senderRefId, session.status]);

  const due = record.payments.find((item) => item.status === "due");
  const channel = UPAY_METHODS.find((item) => item.id === session.paymentMethod)?.label || "UnionBank";
  return (
    <Frame
      step={3}
      onManage={onManage}
      hideManage={hideManage}
      footer={
        <div className="flex flex-col gap-2.5">
          {session.paymentUrl ? (
            <a href={session.paymentUrl} target="_blank" rel="noreferrer" className="block w-full rounded-full bg-[#D0202E] px-4 py-4 text-center text-base font-bold text-white no-underline">
              Continue to UnionBank
            </a>
          ) : null}
          <button type="button" className="text-center text-sm font-semibold text-[#A8131F]" onClick={onLater}>I'll finish this later</button>
        </div>
      }
    >
      <button type="button" className="self-start text-sm text-[#A8131F]" onClick={onBack}>← Back</button>
      <h1 className="m-0 font-archivo text-[26px] leading-[1.1] font-extrabold">Pay {channel}</h1>
      <p className="m-0 text-[15px] leading-snug text-[#5C5C63]">
        {due ? `${money(due.amountCents, record.currency)} to ${session.billerName}. ` : ""}
        This page updates when UnionBank confirms the payment.{record.attendee.email ? ` The receipt goes to ${record.attendee.email}.` : ""}
      </p>
      {holdCancelled(record) ? <p className="m-0 text-sm text-[#A8131F]">This registration expired. A payment already sent can still be confirmed. Otherwise start again.</p> : null}
      {record.paymentHoldUntil && !holdCancelled(record) ? <p className="m-0 text-[13px] leading-snug text-[#5C5C63]">Pay by {formatHoldDeadline(record.paymentHoldUntil)} to lock this ticket.</p> : null}
      {session.qrDataUrl ? (
        <div className="flex flex-col items-center gap-3 rounded-[14px] border border-[#E4E1DC] bg-white p-4">
          <img src={session.qrDataUrl} alt="InstaPay QR" className="h-[220px] w-[220px]" />
          <span className="text-center text-[13px] leading-snug text-[#5C5C63]">Scan with your bank or e-wallet app.</span>
        </div>
      ) : (
        <div className="rounded-[14px] border border-[#E4E1DC] bg-white p-4 text-sm leading-normal text-[#3A3A40]">
          Finish the payment in UnionBank. Reference {session.senderRefId}.
        </div>
      )}
      <button type="button" disabled={checking} className="self-start text-sm font-semibold text-[#A8131F] disabled:text-[#C8C4BE]" onClick={checkStatus}>
        {checking ? "Checking with UnionBank" : "I've paid — check again"}
      </button>
      {error ? <p className="m-0 text-sm text-[#A8131F]">{error}</p> : null}
    </Frame>
  );
}

function useCountdown(expiresAt: string) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [expiresAt]);
  const end = Date.parse(expiresAt);
  const remaining = Number.isFinite(end) ? Math.max(0, end - now) : 0;
  const minutes = Math.floor(remaining / 60000);
  const seconds = Math.floor((remaining % 60000) / 1000);
  return {
    label: `${minutes}:${String(seconds).padStart(2, "0")}`,
    lastMinute: remaining > 0 && remaining < 60_000,
    expired: Number.isFinite(end) && remaining === 0,
    pastWindow: Number.isFinite(end) && now > end + 2 * 60 * 1000,
  };
}

function ValidatingPayment({ amount }: { amount?: string }) {
  return (
    <div className="flex flex-col items-center gap-5 py-10 text-center" role="status" aria-live="polite">
      <span className="relative flex h-16 w-16 items-center justify-center" aria-hidden="true">
        <span className="payment-glow absolute inset-1 rounded-full bg-[#F6D5D8]" />
        <span className="absolute inset-0 rounded-full border-2 border-[#F3D2D5]" />
        <span className="payment-spin absolute inset-0 rounded-full border-2 border-transparent border-t-[#D0202E]" />
      </span>
      <div className="flex flex-col gap-2">
        <h1 className="m-0 font-archivo text-[28px] leading-[1.05] font-extrabold">Validating payment</h1>
        <p className="m-0 text-[15px] leading-snug text-[#5C5C63]">{amount ? `${amount} · please wait` : "Please wait"}</p>
      </div>
    </div>
  );
}

function HitpayPending({
  record,
  session,
  onUpdate,
  onLater,
  onBack,
  onManage,
  hideManage = false,
  returned = false,
}: {
  record: StoredRegistration;
  session: HitpaySession;
  onUpdate: (registration: StoredRegistration, session: HitpaySession) => void;
  onLater: () => void;
  onBack: () => void;
  onManage?: () => void;
  hideManage?: boolean;
  returned?: boolean;
}) {
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const clock = useCountdown(session.expiresAt);
  const checkoutUrl = safeHitpayUrl(session.paymentUrl);
  const showRefresh = session.channel === "qr" && session.status !== "paid" && session.status !== "failed" && session.refreshesLeft > 0 && !clock.pastWindow && (clock.expired || session.canRefresh);

  async function checkStatus() {
    const current = sessionRef.current;
    if (!current.sessionId || current.status === "paid" || current.status === "failed") return;
    setChecking(true);
    try {
      const response = await fetch(`/api/payments/hitpay/${current.sessionId}`, { headers: resumeHeaders() });
      const payload = await response.json();
      if (payload.registration && payload.hitpay) onUpdate(mergeStored(record, payload.registration), payload.hitpay);
      if (!response.ok && !payload.hitpay) throw new Error(payload.error || "HitPay has not confirmed the payment yet.");
      if (payload.hitpay?.status === "failed") setError("This payment can't continue. Nothing was charged.");
      else if (!returned && payload.error && payload.hitpay?.status === "pending") setError(payload.error);
      else setError("");
    } catch (statusError) {
      setError(statusError instanceof Error ? statusError.message : "HitPay has not confirmed the payment yet.");
    } finally {
      setChecking(false);
    }
  }

  useEffect(() => {
    if (session.status === "paid" || session.status === "failed") return undefined;
    checkStatus();
    const timer = window.setInterval(checkStatus, 3000);
    return () => window.clearInterval(timer);
  }, [session.sessionId, session.status]);

  async function refreshQr() {
    if (refreshing) return;
    setRefreshing(true);
    setError("");
    try {
      const response = await fetch(`/api/payments/hitpay/${session.sessionId}/refresh-qr`, { method: "POST", headers: resumeHeaders() });
      const payload = await response.json();
      if (payload.registration && payload.hitpay) onUpdate(mergeStored(record, payload.registration), payload.hitpay);
      if (!response.ok) throw new Error(payload.error || "A new QR could not be created.");
    } catch (refreshError) {
      setError(refreshError instanceof Error ? refreshError.message : "A new QR could not be created.");
    } finally {
      setRefreshing(false);
    }
  }

  const due = record.payments.find((item) => item.status === "due");
  const chargedCents = session.amountCents && session.amountCents > 0 ? session.amountCents : due?.amountCents || 0;
  const feeCents = session.feeCents && session.feeCents > 0 ? session.feeCents : 0;
  const feeNote = feeCents > 0 ? `Includes a ${payFigure(feeCents, record.currency)} convenience fee. ` : "";
  const title = session.channel === "qr" || session.channel === "qr_hosted"
    ? "Pay with QR Ph"
    : session.channel === "gcash"
      ? "Pay with GCash"
      : session.channel === "card"
        ? "Pay with card"
        : "Pay with online banking";
  const qrClosed = session.channel === "qr" && clock.expired && !showRefresh && session.status !== "paid";
  const amountLabel = chargedCents > 0 ? payFigure(chargedCents, record.currency) : "";
  if (returned && session.status === "pending") {
    return (
      <Frame hideManage>
        <ValidatingPayment amount={amountLabel} />
      </Frame>
    );
  }
  if (returned && (session.status === "failed" || session.status === "expired")) {
    return (
      <Frame hideManage>
        <h1 className="m-0 font-archivo text-[26px] leading-[1.1] font-extrabold">Payment not completed</h1>
        <p className="m-0 text-[15px] leading-snug text-[#5C5C63]">Nothing was charged.</p>
        <button type="button" className="rounded-full bg-[#D0202E] px-4 py-4 text-base font-bold text-white" onClick={onBack}>
          Back to registration
        </button>
      </Frame>
    );
  }
  return (
    <Frame
      step={3}
      onManage={onManage}
      hideManage={hideManage}
      footer={
        <div className="flex flex-col gap-2.5">
          {hitpayHosted(session.channel) && checkoutUrl && !clock.expired ? (
            <a href={checkoutUrl} className="block w-full rounded-full bg-[#D0202E] px-4 py-4 text-center text-base font-bold text-white no-underline">
              {session.channel === "card"
                ? "Continue to card payment"
                : session.channel === "gcash"
                  ? "Continue to GCash"
                  : session.channel === "qr_hosted"
                    ? "Continue to QR Ph"
                    : "Continue to online banking"}
            </a>
          ) : null}
          <button type="button" className="text-center text-sm font-semibold text-[#A8131F]" onClick={onLater}>I'll finish this later</button>
        </div>
      }
    >
      <button type="button" className="self-start text-sm text-[#A8131F]" onClick={onBack}>← Back</button>
      <h1 className="m-0 font-archivo text-[26px] leading-[1.1] font-extrabold">{title}</h1>
      <p className="m-0 text-[15px] leading-snug text-[#5C5C63]">
        {hitpayHosted(session.channel) ? "Checking payment status. " : ""}
        {hitpayHosted(session.channel) && chargedCents > 0 ? `${payFigure(chargedCents, record.currency)} for IBMC 2027. ` : ""}
        {feeNote}
        {record.attendee.email ? `The receipt goes to ${record.attendee.email}. ` : ""}Coming back to this page does not by itself confirm the payment.
      </p>
      {holdCancelled(record) ? <p className="m-0 text-sm text-[#A8131F]">This registration expired. A payment already sent can still be confirmed. Otherwise start again.</p> : null}
      {record.paymentHoldUntil && !holdCancelled(record) ? <p className="m-0 text-[13px] leading-snug text-[#5C5C63]">Pay by {formatHoldDeadline(record.paymentHoldUntil)} to lock this ticket.</p> : null}
      {session.channel === "qr" && session.qrDataUrl ? (
        <div className="flex flex-col items-center gap-3 rounded-[14px] border border-[#E4E1DC] bg-white p-4">
          {chargedCents > 0 ? (
            <div className="flex flex-col items-center gap-1">
              <MoneyText text={payFigure(chargedCents, record.currency)} className="text-center font-archivo text-[40px] leading-none font-extrabold tabular-nums text-[#141416]" />
              <span className="text-center text-[13px] leading-snug text-[#5C5C63]">for IBMC 2027</span>
            </div>
          ) : null}
          <img src={session.qrDataUrl} alt="QR Ph" className={`h-[280px] w-[280px] ${clock.expired ? "opacity-40" : ""}`} />
          <span className={`text-center text-sm font-semibold tabular-nums ${clock.lastMinute || clock.expired ? "text-[#A8131F]" : "text-[#3A3A40]"}`}>
            {clock.expired ? "QR expired" : `Expires in ${clock.label}`}
          </span>
          <span className="text-center text-[13px] leading-snug text-[#5C5C63]">Scan with any QR Ph bank or e-wallet.</span>
          {showRefresh ? (
            <>
              <button type="button" disabled={refreshing} onClick={refreshQr} className="rounded-full bg-[#141416] px-4 py-2.5 text-sm font-bold text-white disabled:bg-[#C8C4BE]">
                {refreshing ? "Generating" : "Generate new QR"}
              </button>
              <span className="text-center text-[13px] leading-snug text-[#5C5C63]">Stay on this page if you already paid.</span>
            </>
          ) : null}
        </div>
      ) : null}
      {hitpayHosted(session.channel) ? (
        <div className="rounded-[14px] border border-[#E4E1DC] bg-white p-4 text-sm leading-normal text-[#3A3A40]">
          {clock.expired
            ? "The payment was not completed. Nothing was charged. Stay on this page if you already paid."
            : "Finish the payment on HitPay. This page checks every few seconds."}
        </div>
      ) : null}
      {session.status === "failed" ? (
        <p className="m-0 text-sm text-[#A8131F]">This payment can't continue. Nothing was charged.</p>
      ) : null}
      {qrClosed && session.status !== "failed" ? (
        <p className="m-0 text-sm text-[#A8131F]">
          {session.refreshesLeft > 0
            ? "This QR expired. Go back and start the payment again. Stay here if you already paid."
            : "This payment wasn't completed. Nothing was charged."}
        </p>
      ) : null}
      <button type="button" disabled={checking || session.status === "paid"} className="self-start text-sm font-semibold text-[#A8131F] disabled:text-[#C8C4BE]" onClick={checkStatus}>
        {checking ? "Checking payment status" : "I've paid — check again"}
      </button>
      {error ? <p className="m-0 text-sm text-[#A8131F]">{error}</p> : null}
    </Frame>
  );
}

function PaynamicsPending({
  record,
  session,
  onUpdate,
  onLater,
  onBack,
  onManage,
  hideManage = false,
}: {
  record: StoredRegistration;
  session: PaynamicsSession;
  onUpdate: (registration: StoredRegistration, session: PaynamicsSession) => void;
  onLater: () => void;
  onBack: () => void;
  onManage?: () => void;
  hideManage?: boolean;
}) {
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const [current, setCurrent] = useState(session);

  useEffect(() => {
    setCurrent(session);
  }, [session]);

  useEffect(() => {
    if (current.status === "paid" || current.status === "failed" || current.status === "expired") return;
    const timer = window.setInterval(() => {
      fetch(`/api/payments/paynamics/${current.requestId}`, { headers: resumeHeaders() })
        .then((response) => response.json())
        .then((payload) => {
          if (payload.registration && payload.paynamics) onUpdate(mergeStored(record, payload.registration), payload.paynamics);
        })
        .catch(() => {});
    }, 5000);
    return () => window.clearInterval(timer);
  }, [current.requestId, current.status, onUpdate, record]);

  async function checkStatus() {
    setChecking(true);
    setError("");
    try {
      const response = await fetch(`/api/payments/paynamics/${current.requestId}`, { headers: resumeHeaders() });
      const payload = await response.json();
      if (payload.registration && payload.paynamics) onUpdate(mergeStored(record, payload.registration), payload.paynamics);
      if (payload.paynamics?.status === "failed") setError("This payment can't continue. Nothing was charged.");
      else if (payload.error && payload.paynamics?.status === "pending") setError(payload.error);
    } catch {
      setError("Paynamics has not confirmed the payment yet.");
    } finally {
      setChecking(false);
    }
  }

  if (current.status === "paid") return null;

  return (
    <Frame onManage={onManage} hideManage={hideManage}>
      <h1 className="m-0 font-archivo text-[26px] leading-[1.1] font-extrabold">Pay with Paynamics</h1>
      <p className="m-0 text-[15px] leading-snug text-[#5C5C63]">
        {current.settlementDisabled
          ? "Finish payment on Paynamics. This page does not confirm payment from a return link alone; settlement waits for a verified provider notification contract."
          : "Finish payment on Paynamics. This page checks with Paynamics every few seconds and when you tap check again — your return from Paynamics alone does not confirm payment."}
      </p>
      {holdCancelled(record) ? <p className="m-0 text-sm text-[#A8131F]">This registration expired. A payment already sent can still be confirmed. Otherwise start again.</p> : null}
      {record.paymentHoldUntil && !holdCancelled(record) ? <p className="m-0 text-[13px] leading-snug text-[#5C5C63]">Pay by {formatHoldDeadline(record.paymentHoldUntil)} to lock this ticket.</p> : null}
      <div className="rounded-[14px] border border-[#E4E1DC] bg-white p-4 text-sm leading-normal text-[#3A3A40]">
        {current.status === "expired"
          ? "The Paynamics checkout window expired. Nothing was charged unless Paynamics confirms otherwise."
          : "Waiting for Paynamics. Stay on this page if you already paid."}
      </div>
      {current.status === "failed" ? (
        <p className="m-0 text-sm text-[#A8131F]">This payment can&apos;t continue. Nothing was charged.</p>
      ) : null}
      <button
        type="button"
        disabled={checking || current.status === "paid"}
        className="self-start text-sm font-semibold text-[#A8131F] disabled:text-[#C8C4BE]"
        onClick={checkStatus}
      >
        {checking ? "Checking payment status" : "I've paid — check again"}
      </button>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="text-sm font-semibold text-[#3A3A40]" onClick={onLater}>
          Pay later
        </button>
        {current.status === "pending" && safePaynamicsUrl(current.paymentUrl) ? (
          <a className="text-sm font-semibold text-[#A8131F] no-underline" href={safePaynamicsUrl(current.paymentUrl)}>
            Open Paynamics again
          </a>
        ) : null}
      </div>
      {error ? <p className="m-0 text-sm text-[#A8131F]">{error}</p> : null}
    </Frame>
  );
}

function PaynamicsReturn({ requestId }: { requestId: string }) {
  const [record, setRecord] = useState<StoredRegistration | null>(null);
  const [session, setSession] = useState<PaynamicsSession | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let stop = false;
    async function load() {
      try {
        const response = await fetch(`/api/payments/paynamics/${requestId}`, { headers: resumeHeaders() });
        const payload = await response.json();
        if (stop) return;
        if (payload.registration) setRecord(payload.registration);
        if (payload.paynamics) setSession(payload.paynamics);
        if (!response.ok && !payload.paynamics) setError(payload.error || "Payment not found");
      } catch {
        if (!stop) setError("Checking payment status failed.");
      }
    }
    load();
    return () => {
      stop = true;
    };
  }, [requestId]);

  useEffect(() => {
    if (!record || session?.status !== "paid") return;
    rememberRegistration(record);
    if (window.location.search.includes("paynamicsRequest=")) {
      window.history.replaceState({}, "", "/register?manage=1");
    }
  }, [record, session?.status]);

  if (record && session?.status === "paid") {
    return (
      <Manage
        initialRecord={record}
        onStart={() => {
          window.location.assign("/register");
        }}
      />
    );
  }
  if (record && session) {
    return (
      <PaynamicsPending
        record={record}
        session={session}
        onUpdate={(registration, next) => {
          setRecord(registration);
          setSession(next);
        }}
        onLater={() => { window.location.href = "/register"; }}
        onBack={() => { window.location.href = "/register"; }}
        onManage={() => { window.location.assign("/register?manage=1"); }}
      />
    );
  }
  return (
    <Frame onManage={() => { window.location.assign("/register?manage=1"); }}>
      <h1 className="m-0 font-archivo text-[26px] leading-[1.1] font-extrabold">Checking payment status</h1>
      <p className="m-0 text-[15px] leading-snug text-[#5C5C63]">Your return from Paynamics does not confirm payment. This page waits for Paynamics&apos; signed server notification.</p>
      {error ? <p className="m-0 text-sm text-[#A8131F]">{error}</p> : null}
    </Frame>
  );
}

function HitpayReturn({ sessionId }: { sessionId: string }) {
  const [record, setRecord] = useState<StoredRegistration | null>(null);
  const [session, setSession] = useState<HitpaySession | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let stop = false;
    async function load() {
      try {
        const response = await fetch(`/api/payments/hitpay/${sessionId}`, { headers: resumeHeaders() });
        const payload = await response.json();
        if (stop) return;
        if (payload.registration) setRecord(payload.registration);
        if (payload.hitpay) setSession(payload.hitpay);
        if (!response.ok && !payload.hitpay) setError(payload.error || "Payment not found");
      } catch {
        if (!stop) setError("Checking payment status failed.");
      }
    }
    load();
    return () => {
      stop = true;
    };
  }, [sessionId]);

  useEffect(() => {
    if (!record || session?.status !== "paid") return;
    rememberRegistration(record);
    if (window.location.search.includes("paySession=")) {
      window.history.replaceState({}, "", "/register?manage=1");
    }
  }, [record, session?.status]);

  if (record && session?.status === "paid") {
    return (
      <Manage
        initialRecord={record}
        onStart={() => {
          window.location.assign("/register");
        }}
      />
    );
  }
  if (record && session) {
    return (
      <HitpayPending
        record={record}
        session={session}
        onUpdate={(registration, next) => {
          setRecord(registration);
          setSession(next);
        }}
        onLater={() => { window.location.href = "/register"; }}
        onBack={() => { window.location.href = "/register"; }}
        onManage={() => { window.location.assign("/register?manage=1"); }}
        returned
      />
    );
  }
  return (
    <Frame hideManage>
      <ValidatingPayment />
      {error ? <p className="m-0 text-center text-sm text-[#A8131F]">{error}</p> : null}
    </Frame>
  );
}

function PayChoice({
  selected,
  onSelect,
  title,
  amount,
  listAmount = "",
  tag = "",
  body,
  children,
}: {
  selected: boolean;
  onSelect: () => void;
  title: string;
  amount: string;
  listAmount?: string;
  tag?: string;
  body: string;
  children?: ReactNode;
}) {
  return (
    <label className={`flex cursor-pointer items-start gap-3 rounded-[14px] bg-white p-4 ${selected ? "border-2 border-[#D0202E]" : "border border-[#D9D5CF]"}`}>
      <input type="radio" name="plan" className="mt-0.5 h-5 w-5 accent-[#D0202E]" checked={selected} onChange={onSelect} />
      <span className="flex min-w-0 flex-1 flex-col gap-2.5">
        <span className="flex flex-col gap-1">
          <span className="flex items-start justify-between gap-2">
            <span className="text-base font-bold">{title}</span>
            <span className="flex shrink-0 items-baseline gap-2">
              {listAmount ? <span className="text-sm font-semibold text-[#8A8680] line-through">{listAmount}</span> : null}
              <MoneyText text={amount} className="font-archivo text-lg font-extrabold" />
            </span>
          </span>
          {tag ? <span className="text-[12px] font-bold leading-snug text-[#A8131F]">{tag}</span> : null}
          <span className="text-sm leading-snug text-[#5C5C63]">{body}</span>
        </span>
        {selected ? children : null}
      </span>
    </label>
  );
}

function Confirmed({ record, onManage, onPay, hideManage = false }: { record: StoredRegistration; onManage: () => void; onPay?: () => void; hideManage?: boolean }) {
  const paid = record.payments.filter((item) => item.status === "paid").reduce((sum, item) => sum + item.amountCents, 0);
  const paidCount = record.payments.filter((item) => item.status === "paid").length;
  const next = record.payments.find((item) => item.status === "due");
  const first = record.attendee.fullName.trim().split(/\s+/)[0];
  const fullyPaid = record.planStatus === "fully_paid";
  const awaitingFirstPayment = !fullyPaid && paidCount === 0;
  const openCents = next ? Math.max(0, next.amountCents - (next.amountPaidCents || 0)) : Math.max(0, record.totalCents - paid);
  return (
    <Frame step={4} goldClub={Boolean(record.goldClub)} onManage={onManage} hideManage={hideManage}>
      <div className="flex flex-col gap-2 rounded-2xl bg-[#D0202E] px-5 py-[22px] text-white">
        <span className="text-xs font-bold tracking-[0.14em] text-[#FFE3E5] uppercase">{fullyPaid ? "Payment received" : "Registration saved"}</span>
        <h1 className="m-0 font-archivo text-[30px] leading-[1.05] font-black">
          {awaitingFirstPayment ? `Your seat is held, ${first}.` : fullyPaid ? `You're in, ${first}.` : `You're registered, ${first}.`}
        </h1>
        <p className="m-0 text-[15px] leading-snug text-[#FFE3E5]">
          {awaitingFirstPayment
            ? record.paymentHoldUntil
              ? `Pay ${money(openCents, record.currency)} by ${formatHoldDeadline(record.paymentHoldUntil)} to lock this ticket. After that, this registration is cancelled and you start again.`
              : `Your ${record.tierName} seat stays open until IBMC records the ${money(openCents, record.currency)}.`
            : fullyPaid
              ? "June 16–17, 2027 · Newport Performing Arts Theater"
              : `Your ${record.tierName} registration is in. The remaining balance stays open until IBMC records it.`}
        </p>
      </div>
      <LevNote pose={fullyPaid ? "thumb" : "smile"} bars={fullyPaid ? Math.min(5, Math.max(paidCount, 1)) : awaitingFirstPayment ? 2 : Math.min(5, Math.max(paidCount, 1))} label={fullyPaid ? "Lev giving a thumbs up" : "Lev smiling"}>
        {awaitingFirstPayment
          ? record.paymentHoldUntil
            ? `Pay by ${formatHoldDeadline(record.paymentHoldUntil)} to lock this ticket.`
            : "Your seat is held. Payment is still open."
          : fullyPaid
            ? "You're all paid up."
            : paidCount <= 1
              ? "That's bar one. More with each payment."
              : `That's payment ${paidCount}. More with each payment.`}
      </LevNote>
      <div className="flex flex-col gap-3 rounded-[14px] border border-[#E4E1DC] bg-white p-4">
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-sm text-[#5C5C63]">Paid so far</span>
          <span className="text-[15px]">
            <b className="font-archivo text-xl">{money(paid, record.currency)}</b> of {money(record.totalCents, record.currency)}
          </span>
        </div>
        {record.goldDiscountCents ? <p className="m-0 text-sm font-bold text-[#A8131F]">You saved {money(record.goldDiscountCents, record.currency)}</p> : null}
        {record.refundDue && record.refundAmountCents ? <p className="m-0 text-sm text-[#2A2A2E]">Refund due {money(record.refundAmountCents, record.currency)}</p> : null}
        {record.scheduleNote ? <p className="m-0 text-[13px] leading-snug text-[#5C5C63]">{record.scheduleNote}</p> : null}
        <Progress payments={record.payments} label={`${paidCount} of ${record.payments.length} payments made`} />
        {record.goldDiscountCents ? <RewardSchedule payments={record.payments} currency={record.currency} /> : null}
        {next ? (
          <div className="flex justify-between gap-3 border-t border-[#F0EDE8] pt-2.5">
            <span className="text-sm text-[#5C5C63]">Next payment</span>
            <span className="text-sm font-bold">{money(next.amountCents, record.currency)} · {formatLongDate(next.dueOn)}</span>
          </div>
        ) : null}
        {showPayInFull(record) ? (
          <p className="m-0 text-[13px] font-semibold text-[#141416]">
            Pay the full remaining balance ({money(payInFullBalance(record), record.currency)}) from My registration.
          </p>
        ) : null}
        <p className="m-0 text-[13px] leading-normal text-[#5C5C63]">
          {record.planStatus === "fully_paid"
            ? "Your QR ticket is on its way by email and SMS. Bring it on both days."
            : "Reminders come by email and SMS. Your QR ticket unlocks when you're fully paid."}
        </p>
      </div>
      {next && record.currency === "PHP" && !fullyPaid && onPay ? (
        <button type="button" onClick={onPay} className="rounded-full bg-[#D0202E] px-4 py-3.5 text-base font-bold text-white">
          Continue payment · {money(openCents, record.currency)}
        </button>
      ) : null}
      <div className="flex justify-center gap-6 text-sm">
        <a href={CALENDAR_URL} target="_blank" rel="noreferrer">Add to calendar</a>
        <button type="button" className="font-semibold text-[#A8131F]" onClick={onManage}>Manage my registration</button>
      </div>
    </Frame>
  );
}

function Manage({
  onStart,
  initialQuery = "",
  initialRecord = null,
  payReference = "",
  openPayOnLoad = false,
}: {
  onStart: () => void;
  initialQuery?: string;
  initialRecord?: StoredRegistration | null;
  payReference?: string;
  openPayOnLoad?: boolean;
}) {
  const pendingManageOtp = readManageOtpPending();
  const [record, setRecord] = useState<StoredRegistration | null>(initialRecord);
  const [query, setQuery] = useState(payReference || pendingManageOtp?.query || initialQuery);
  const [found, setFound] = useState<{ fullName: string; tierName: string; maskedEmail: string } | null>(null);
  const [lookedUp, setLookedUp] = useState(false);
  const [maskedEmail, setMaskedEmail] = useState(pendingManageOtp?.maskedEmail || "");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [restoring, setRestoring] = useState(!initialRecord && !payReference);
  const { secondsLeft: resendSeconds, start: startResendCooldown, reset: resetResendCooldown } = useResendCooldown();
  const [method, setMethod] = useState<UpayMethod>("instapay");
  const { channels, channel, setChannel, upayCheckout, paynamicsCheckout, paynamicsMethods, paynamicsChannel, setPaynamicsChannel } = usePaymentChannels();
  const [payingInstallment, setPayingInstallment] = useState(() => {
    if (!openPayOnLoad || !initialRecord) return false;
    return initialRecord.currency === "PHP"
      && initialRecord.planStatus !== "fully_paid"
      && initialRecord.payments.some((item) => item.status === "due");
  });
  const [payingInFull, setPayingInFull] = useState(false);
  const [upaySession, setUpaySession] = useState<UpaySession | null>(null);
  const [hitpaySession, setHitpaySession] = useState<HitpaySession | null>(null);
  const [paynamicsSession, setPaynamicsSession] = useState<PaynamicsSession | null>(null);
  const [badgeName, setBadgeName] = useState(initialRecord?.attendee.fullName || "");
  const [badgeCompany, setBadgeCompany] = useState(initialRecord?.attendee.business || "");
  const [badgeNote, setBadgeNote] = useState("");
  const [badgeError, setBadgeError] = useState("");
  const payIntent = Boolean(payReference || openPayOnLoad);

  function openRecord(payload: StoredRegistration, options: { openPay?: boolean } = {}) {
    rememberRegistration(payload);
    clearManageOtpPending();
    setRecord(payload);
    setBadgeName(payload.attendee?.fullName || "");
    setBadgeCompany(payload.attendee?.business || "");
    setBadgeNote("");
    setBadgeError("");
    const shouldOpenPay =
      options.openPay &&
      payload.currency === "PHP" &&
      payload.planStatus !== "fully_paid" &&
      payload.payments.some((item) => item.status === "due");
    setPayingInstallment(shouldOpenPay);
    setPayingInFull(Boolean(shouldOpenPay && (payload.planStatus === "frozen" || payload.installmentFrozen)));
  }

  useEffect(() => {
    if (!payReference || record) return;
    let stop = false;
    (async () => {
      setQuery(payReference);
      setBusy(true);
      setError("");
      try {
        const response = await fetch(`/api/registrations/${encodeURIComponent(payReference)}`, { headers: resumeHeaders() });
        if (response.ok) {
          const payload = (await response.json()) as StoredRegistration;
          if (!stop && ownerRegistration(payload)) {
            openRecord(payload, { openPay: payIntent });
            return;
          }
        }
        const sent = await fetch("/api/registrations/otp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: payReference }),
        });
        if (stop) return;
        if (!sent.ok) throw new Error("Could not send the code");
        setMaskedEmail("your email");
        startResendCooldown();
        writeManageOtpPending({ query: payReference, maskedEmail: "your email", sentAt: Date.now() });
      } catch (lookupError) {
        if (!stop) setError(lookupError instanceof Error ? lookupError.message : "Search failed");
      } finally {
        if (!stop) setBusy(false);
      }
    })();
    return () => {
      stop = true;
    };
  }, [payReference, payIntent, record]);

  useEffect(() => {
    if (record || payReference) {
      setRestoring(false);
      return;
    }
    let stop = false;
    (async () => {
      try {
        const reference = localStorage.getItem(STORAGE_KEY);
        if (reference && !reference.startsWith("{")) {
          const response = await fetch(`/api/registrations/${encodeURIComponent(reference)}`, { headers: resumeHeaders() });
          if (response.ok) {
            const payload = (await response.json()) as StoredRegistration;
            if (!stop && ownerRegistration(payload)) {
              openRecord(payload, { openPay: payIntent });
              return;
            }
          }
        }
        const pending = readManageOtpPending();
        if (!stop && pending) {
          setQuery(pending.query);
          setMaskedEmail(pending.maskedEmail);
          startResendCooldown(remainingResendSeconds(pending.sentAt));
        }
      } catch {
        // Keep the lookup form if restore fails.
      } finally {
        if (!stop) setRestoring(false);
      }
    })();
    return () => {
      stop = true;
    };
  }, [payIntent, payReference, record, startResendCooldown]);

  function resetLookup() {
    setFound(null);
    setLookedUp(false);
    setMaskedEmail("");
    setCode("");
    setError("");
    resetResendCooldown();
    clearManageOtpPending();
  }

  async function findRegistration() {
    const contact = query.trim();
    if (!contact || busy || resendSeconds > 0) return;
    const parsed = parseLookupContact(contact, { reference: true });
    if ("error" in parsed) {
      setFound(null);
      setLookedUp(false);
      setMaskedEmail("");
      setCode("");
      setError(parsed.error);
      return;
    }
    setBusy(true);
    setError("");
    setFound(null);
    setLookedUp(false);
    setMaskedEmail("");
    setCode("");
    try {
      const response = await fetch("/api/registrations/otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: contact }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || "Could not send the code");
      setMaskedEmail("your email");
      startResendCooldown();
      writeManageOtpPending({ query: contact, maskedEmail: "your email", sentAt: Date.now() });
    } catch (lookupError) {
      setError(lookupError instanceof Error ? lookupError.message : "Search failed");
    } finally {
      setBusy(false);
    }
  }

  async function sendCode() {
    const contact = query.trim();
    if (!contact || busy || resendSeconds > 0) return;
    const parsed = parseLookupContact(contact, { reference: true });
    if ("error" in parsed) {
      setError(parsed.error);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/registrations/otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: contact }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "Could not send the code");
      setMaskedEmail("your email");
      setCode("");
      startResendCooldown();
      writeManageOtpPending({ query: contact, maskedEmail: "your email", sentAt: Date.now() });
    } catch (sendError) {
      setError(sendError instanceof Error ? sendError.message : "Could not send the code");
    } finally {
      setBusy(false);
    }
  }

  async function confirmCode() {
    if (busy || code.length !== 6) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/registrations/otp/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: query.trim(), code }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "That code is wrong.");
      openRecord(payload, { openPay: payIntent });
    } catch (confirmError) {
      setError(confirmError instanceof Error ? confirmError.message : "That code is wrong.");
    } finally {
      setBusy(false);
    }
  }

  if (!record) {
    if (restoring) {
      return (
        <Frame hideManage>
          <h1 className="m-0 font-archivo text-[26px] leading-[1.1] font-extrabold">My registration</h1>
          <p className="m-0 text-sm text-[#5C5C63]">Opening your registration…</p>
        </Frame>
      );
    }
    return (
      <Frame hideManage>
        <button type="button" className="self-start text-sm text-[#A8131F]" onClick={onStart}>← Back</button>
        <h1 className="m-0 font-archivo text-[26px] leading-[1.1] font-extrabold">{payIntent ? "Pay your installment" : "My registration"}</h1>
        <LevNote pose="smile" label="Lev smiling">
          {payIntent
            ? "Confirm it's you to pay. I'll send a code to the email on your registration."
            : "Use the email or mobile on your registration."}
        </LevNote>
        <div className="flex flex-col gap-1.5">
          <label className="text-[13px] font-semibold text-[#3A3A40]" htmlFor="registration-lookup">Email or mobile</label>
          <div className="flex gap-2">
            <input
              id="registration-lookup"
              className={`${inputClass} min-w-0 flex-1`}
              value={query}
              placeholder="Email or mobile"
              onChange={(event) => {
                setQuery(event.target.value);
                resetLookup();
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") findRegistration();
              }}
            />
            <button
              type="button"
              disabled={!query.trim() || busy || resendSeconds > 0}
              onClick={findRegistration}
              className="shrink-0 rounded-full bg-[#141416] px-4 text-sm font-bold text-white disabled:bg-[#C8C4BE]"
            >
              {busy && !found && !maskedEmail ? "Finding" : "Find"}
            </button>
          </div>
        </div>
        {found && !maskedEmail ? (
          <div className="flex flex-col gap-2 rounded-[14px] border border-[#E4E1DC] bg-white p-4">
            <span className="self-start rounded-full bg-[#141416] px-2.5 py-1 text-xs font-bold tracking-[0.1em] text-white uppercase">Registration found</span>
            <p className="m-0 font-archivo text-[22px] font-extrabold">{found.fullName}</p>
            <p className="m-0 text-sm text-[#5C5C63]">{found.tierName}</p>
            <p className="m-0 text-sm text-[#5C5C63]">
              {payIntent ? "Send a code to continue to payment. We'll email " : "We'll send a code to "}
              {found.maskedEmail}.{payIntent ? "" : " Check your email."}
            </p>
            <button type="button" disabled={busy} onClick={sendCode} className="self-start rounded-full bg-[#D0202E] px-4 py-2.5 text-sm font-bold text-white disabled:bg-[#E4A0A6]">
              {busy ? "Sending" : "Send code"}
            </button>
          </div>
        ) : null}
        {maskedEmail ? (
          <div className="flex flex-col gap-2 rounded-[14px] border border-[#E4E1DC] bg-white p-4">
            <p className="m-0 text-sm text-[#5C5C63]">Check your email. We sent a code to {maskedEmail}.</p>
            <input
              className={inputClass}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="6-digit code"
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
            />
            {error ? <p className="m-0 text-sm text-[#A8131F]">{error}</p> : null}
            <div className="flex gap-2">
              <button type="button" disabled={code.length !== 6 || busy} onClick={confirmCode} className="rounded-full bg-[#D0202E] px-4 py-2.5 text-sm font-bold text-white disabled:bg-[#E4A0A6]">Confirm code</button>
              <ResendCodeButton secondsLeft={resendSeconds} busy={busy} onClick={sendCode} />
            </div>
          </div>
        ) : null}
        {lookedUp && query.trim() && !found ? (
          <div className="rounded-[14px] border border-[#E4E1DC] bg-white p-4">
            <p className="m-0 text-base font-bold">We couldn't find a registration</p>
            <p className="mt-1.5 mb-0 text-sm leading-normal text-[#5C5C63]">Check the email or mobile you registered with. No code is sent until we find it.</p>
          </div>
        ) : null}
        {error && !maskedEmail ? <p className="m-0 text-sm text-[#A8131F]">{error}</p> : null}
      </Frame>
    );
  }

  async function saveBadge() {
    if (!record || busy) return;
    const fullName = badgeName.trim();
    const business = badgeCompany.trim();
    if (!fullName || !business) {
      setBadgeNote("");
      setBadgeError("Add the name and company name for your badge.");
      return;
    }
    setBusy(true);
    setBadgeError("");
    setBadgeNote("");
    try {
      const response = await fetch(`/api/registrations/${record.reference}/badge`, {
        method: "PATCH",
        headers: resumeHeaders({ "Content-Type": "application/json" }, record.resumeToken),
        body: JSON.stringify({ fullName, business }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "Badge was not saved");
      openRecord({ ...payload, resumeToken: payload.resumeToken || record.resumeToken });
      setBadgeNote("Saved. Your badge will use this name and company.");
    } catch (saveError) {
      setBadgeError(saveError instanceof Error ? saveError.message : "Badge was not saved");
    } finally {
      setBusy(false);
    }
  }

  async function startPayment() {
    if (!record || busy || record.currency !== "PHP" || !channel) return;
    const frozenPlan = record.planStatus === "frozen" || Boolean(record.installmentFrozen);
    if (channel === "upay" && upayCheckout.checkoutMode === "pending_partner_api") {
      setError("UnionBank UPay needs Developer Portal credentials before checkout can open. The biller link alone shows Processing Error on UnionBank's site.");
      return;
    }
    if (channel === "paynamics" && paynamicsCheckout.checkoutMode === "off") {
      const reason = paynamicsCheckout.apiAdmissionReason ? ` (${paynamicsCheckout.apiAdmissionReason})` : "";
      setError(`Paynamics checkout is not enabled on this server${reason}.`);
      return;
    }
    if (channel === "paynamics" && !paynamicsChannel) {
      setError("Choose a Paynamics option.");
      return;
    }
    const paynamics = channel === "paynamics";
    const hitpay = paynamics ? "" : hitpayApiChannel(channel);
    setBusy(true);
    setError("");
    try {
      const path = paynamics
        ? `/api/registrations/${record.reference}/paynamics`
        : hitpay
          ? `/api/registrations/${record.reference}/hitpay`
          : `/api/registrations/${record.reference}/upay`;
      const response = await fetch(path, {
        method: "POST",
        headers: resumeHeaders({ "Content-Type": "application/json" }, record.resumeToken),
        body: JSON.stringify(
          paynamics
            ? { pchannel: paynamicsChannel, payInFull: payingInFull || frozenPlan }
            : hitpay
              ? { channel: hitpay, payInFull: payingInFull || frozenPlan }
              : { paymentMethod: method, payInFull: payingInFull || frozenPlan },
        ),
      });
      const payload = await response.json();
      if (payload.registration) setRecord(payload.registration);
      if (!response.ok) throw new Error(payload.error || "The payment could not be started.");
      if (payload.upay?.senderRefId) {
        setHitpaySession(null);
        setPaynamicsSession(null);
        setUpaySession(payload.upay);
        setPayingInstallment(false);
        setPayingInFull(false);
      }
      if (payload.hitpay?.sessionId) {
        setUpaySession(null);
        setPaynamicsSession(null);
        setHitpaySession(payload.hitpay);
        setPayingInstallment(false);
        setPayingInFull(false);
        const url = hitpayHosted(payload.hitpay.channel) ? safeHitpayUrl(payload.hitpay.paymentUrl) : "";
        if (url) window.location.assign(url);
      }
      if (payload.paynamics?.requestId) {
        setUpaySession(null);
        setHitpaySession(null);
        setPaynamicsSession(payload.paynamics);
        setPayingInstallment(false);
        setPayingInFull(false);
        const url = safePaynamicsUrl(payload.paynamics.paymentUrl);
        if (url) window.location.assign(url);
      }
    } catch (payError) {
      setError(payError instanceof Error ? payError.message : "The payment could not be started.");
    } finally {
      setBusy(false);
    }
  }

  if (paynamicsSession) {
    return (
      <PaynamicsPending
        record={record}
        session={paynamicsSession}
        onUpdate={(registration, session) => {
          setRecord(registration);
          setPaynamicsSession(session);
          if (session.status === "paid") {
            setPaynamicsSession(null);
            setPayingInstallment(false);
            setPayingInFull(false);
          }
        }}
        onLater={() => setPaynamicsSession(null)}
        onBack={() => setPaynamicsSession(null)}
        hideManage
      />
    );
  }

  if (hitpaySession) {
    return (
      <HitpayPending
        record={record}
        session={hitpaySession}
        onUpdate={(registration, session) => {
          setRecord(registration);
          setHitpaySession(session);
          if (session.status === "paid") {
            setHitpaySession(null);
            setPayingInstallment(false);
            setPayingInFull(false);
          }
        }}
        onLater={() => setHitpaySession(null)}
        onBack={() => setHitpaySession(null)}
        hideManage
      />
    );
  }

  if (upaySession) {
    return (
      <UpayPending
        record={record}
        session={upaySession}
        onUpdate={(registration, session) => {
          setRecord(registration);
          setUpaySession(session);
          if (session.status === "paid") {
            setUpaySession(null);
            setPayingInstallment(false);
            setPayingInFull(false);
          }
        }}
        onLater={() => setUpaySession(null)}
        onBack={() => setUpaySession(null)}
        hideManage
      />
    );
  }

  const paid = record.payments.filter((item) => item.status === "paid");
  const paidCents = paid.reduce((sum, item) => sum + item.amountCents, 0);
  const due = record.payments.find((item) => item.status === "due");
  const payInFullAmount = payInFullBalance(record);
  const payInFullVisible = showPayInFull(record);
  const frozen = record.planStatus === "frozen" || Boolean(record.installmentFrozen);
  const chargeBase = payingInFull || frozen ? payInFullAmount : due ? due.amountCents - (due.amountPaidCents || 0) : 0;
  const dueBase = due ? due.amountCents - (due.amountPaidCents || 0) : 0;
  const manageBearer: FeeBearer = record.feeBearer === "pass" ? "pass" : "shoulder";
  const manageRate = selectedFeeRate(channel, channels, paynamicsChannel, paynamicsMethods);
  const manageFee = (payingInFull || due) && record.currency === "PHP"
    ? buyerCharge(chargeBase, manageBearer, manageRate.percentBps, manageRate.fixedCents)
    : { listed: 0, total: chargeBase, shown: false };
  const remaining = typeof record.balanceCents === "number" ? record.balanceCents : record.totalCents - paidCents;
  const first = record.attendee.fullName.trim().split(/\s+/)[0];
  const expiredHold = holdCancelled(record);
  const openingHold = Boolean(record.paymentHoldUntil) && paid.length === 0 && !expiredHold && record.currency === "PHP";
  const holdDeadline = openingHold && record.paymentHoldUntil ? formatHoldDeadline(record.paymentHoldUntil) : "";
  const keepUntil = !frozen && !openingHold && !expiredHold && due && due.dueOn !== "on-registration"
    ? (record.installmentCutoffOn || addDays(due.dueOn, 16))
    : null;
  const shownBadgeName = badgeName.trim() || "Your name";
  const shownBadgeCompany = badgeCompany.trim() || "Your company";
  return (
    <Frame hideManage goldClub={Boolean(record.goldClub)}>
      <div className="flex flex-col gap-1">
        <h1 className="m-0 font-archivo text-[26px] leading-[1.1] font-extrabold">Hi {first}</h1>
        <p className="m-0 text-[15px] text-[#5C5C63]">{record.tierName} · {record.plan === "installment" ? "installment plan" : "one payment"}</p>
      </div>
      <PageSection
        title="Payment"
        summary={due ? `${money(due.amountCents, record.currency)} due` : `${money(paidCents, record.currency)} paid`}
        defaultOpen={Boolean(due)}
      >
      <LevNote
        pose={record.planStatus === "fully_paid" ? "thumb" : due ? "alert" : "smile"}
        bars={record.planStatus === "fully_paid" ? 5 : due ? 2 : Math.min(5, Math.max(paid.length, 1))}
        label={due ? "Lev with a payment reminder" : "Lev"}
      >
        {expiredHold
          ? "This registration expired. The first payment did not arrive in time. Start again to lock a ticket."
          : record.planStatus === "fully_paid"
          ? "You're all paid up. Your QR ticket is ready."
          : holdDeadline
            ? `Pay by ${holdDeadline} to lock this ticket.`
            : frozen
            ? `The installment plan has ended. Pay ${money(remaining, record.currency)} now to keep this seat at the Regular rate of ${money(record.totalCents, record.currency)}.`
            : due && keepUntil && record.currency === "PHP" && record.plan === "installment"
            ? `Pay by ${formatLongDate(keepUntil)} to keep your ${money(record.totalCents, record.currency)} rate.`
            : due
              ? `Payment ${record.payments.indexOf(due) + 1} is due ${due.dueOn === "on-registration" ? "today" : formatLongDate(due.dueOn)}.`
              : "Nothing is due right now."}
      </LevNote>
      <div className="flex flex-col gap-2.5 rounded-[14px] border border-[#E4E1DC] bg-white p-4">
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-[15px]"><b className="font-archivo text-[22px]">{money(paidCents, record.currency)}</b> paid</span>
          <span className="text-sm text-[#5C5C63]">of {money(record.totalCents, record.currency)}</span>
        </div>
        {record.goldDiscountCents ? <p className="m-0 text-sm font-bold text-[#A8131F]">You saved {money(record.goldDiscountCents, record.currency)}</p> : null}
        {record.refundDue && record.refundAmountCents ? <p className="m-0 text-sm text-[#2A2A2E]">Refund due {money(record.refundAmountCents, record.currency)}</p> : null}
        {record.scheduleNote ? <p className="m-0 text-[13px] leading-snug text-[#5C5C63]">{record.scheduleNote}</p> : null}
        <Progress payments={record.payments} label={`${paid.length} of ${record.payments.length} payments made${due ? `, payment ${record.payments.indexOf(due) + 1} due` : ""}`} />
        <span className="text-[13px] text-[#5C5C63]">{paid.length} of {record.payments.length} payments made · {money(remaining, record.currency)} remaining</span>
      </div>
      {payInFullVisible && !payingInstallment && !frozen ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setError("");
            setPayingInFull(true);
            setPayingInstallment(true);
          }}
          className="rounded-full border-2 border-[#141416] bg-[#141416] px-4 py-3.5 text-base font-bold text-white disabled:opacity-50"
        >
          Pay in full · {money(payInFullAmount, record.currency)}
        </button>
      ) : null}
      {due ? (
        <div className="flex flex-col gap-3 rounded-[14px] border-2 border-[#D0202E] bg-white p-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex flex-col gap-0.5">
              <span className="text-xs font-bold tracking-[0.12em] text-[#A8131F] uppercase">
                Due {/^\d{4}-\d{2}-\d{2}$/.test(due.dueOn) ? formatMonthDate(due.dueOn) : "today"}
              </span>
              <span className="text-sm font-normal text-[#5C5C63]">Payment {record.payments.indexOf(due) + 1} of {record.payments.length}</span>
            </div>
            <span className="font-archivo text-[26px] font-extrabold">{money(due.amountCents, record.currency)}</span>
          </div>
          {record.currency === "PHP" && record.planStatus !== "fully_paid" && !expiredHold ? (
            payingInstallment ? (
              <>
                <h2 className="m-0 text-[17px] font-bold">{payingInFull || frozen ? "Pay remaining balance" : "Choose how to pay"}</h2>
                {payingInFull || frozen ? (
                  <p className="m-0 text-sm text-[#3A3A40]">
                    {frozen
                      ? `The installment plan has ended. One checkout for ${money(payInFullAmount, record.currency)} at the Regular rate. Prior payments still count toward ₱18,000.`
                      : `One checkout for ${money(payInFullAmount, record.currency)}. Prior payments still count toward your total.`}
                  </p>
                ) : null}
                <PaymentChoices
                  channels={channels}
                  channel={channel}
                  onChannel={setChannel}
                  method={method}
                  onMethod={setMethod}
                  paynamicsMethods={paynamicsMethods}
                  paynamicsChannel={paynamicsChannel}
                  onPaynamicsChannel={setPaynamicsChannel}
                  paynamicsCheckout={paynamicsCheckout}
                  feeBaseCents={chargeBase}
                  feeBearer={manageBearer}
                />
                {manageFee.shown ? (
                  <ChargeLines
                    label={payingInFull ? "Remaining balance" : "Due now"}
                    baseCents={chargeBase}
                    listedCents={manageFee.listed}
                    totalCents={manageFee.total}
                    bearer={manageBearer}
                    rule={feeRuleLabel(manageRate.percentBps, manageRate.fixedCents)}
                  />
                ) : null}
                <button
                  type="button"
                  disabled={busy || !channel || (channel === "paynamics" && !paynamicsChannel)}
                  onClick={startPayment}
                  className="rounded-full bg-[#D0202E] px-4 py-3.5 text-base font-bold text-white disabled:bg-[#E4A0A6]"
                >
                  {payActionLabel(
                    channel,
                    manageFee.shown
                      ? moneyExact(manageFee.total)
                      : money(payingInFull ? payInFullAmount : due.amountCents, record.currency),
                    busy,
                    paynamicsMethods.find((item) => item.code === paynamicsChannel)?.label || "",
                  )}
                </button>
                {frozen ? null : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setPayingInstallment(false);
                    setPayingInFull(false);
                    setError("");
                  }}
                  className="text-sm font-semibold text-[#5C5C63]"
                >
                  Cancel
                </button>
                )}
                {error ? <p className="m-0 text-sm text-[#A8131F]">{error}</p> : null}
              </>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setError("");
                  setPayingInFull(frozen);
                  setPayingInstallment(true);
                }}
                className="rounded-full bg-[#D0202E] px-4 py-3.5 text-base font-bold text-white disabled:bg-[#E4A0A6]"
              >
                {frozen ? `Pay ${money(remaining, record.currency)} in full` : `Pay ${money(due.amountCents, record.currency)} now`}
              </button>
            )
          ) : (
            <p className="m-0 text-[13px] leading-snug text-[#5C5C63]">UnionBank UPay collects peso payments. IBMC records this dollar payment separately.</p>
          )}
          {holdDeadline ? (
            <p className="m-0 text-[13px] leading-snug text-[#5C5C63]">
              This first payment locks the ticket. After {holdDeadline}, this registration is cancelled and you start again.
            </p>
          ) : null}
          {frozen ? (
            <p className="m-0 text-[13px] leading-snug text-[#5C5C63]">
              After the cutoff, the only option is to pay the remaining Regular balance in full by May 31, 2027.
            </p>
          ) : keepUntil && record.currency === "PHP" ? (
            <p className="m-0 text-[13px] leading-snug text-[#5C5C63]">
              {formatLongDate(keepUntil)} still counts. After that, the installment plan stops and the ticket moves to the Regular rate (₱18,000).
            </p>
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-col rounded-[14px] border border-[#E4E1DC] bg-white px-4 py-1 text-sm">
        {record.payments.map((item) => {
          const dated = /^\d{4}-\d{2}-\d{2}$/.test(item.dueOn);
          const slot = item.dueOn === "on-registration" || item.label.includes("secure your seat");
          const when = slot
            ? `${dated ? formatLongDate(item.dueOn).split(",")[0] : "Today"} · slot fee`
            : item.label;
          const status = item.status === "paid" ? "Paid" : item.status === "due" ? "Due" : item.status === "closed" ? "Closed" : item.status === "covered" ? "Covered" : "Upcoming";
          return (
            <div
              key={`${item.dueOn}-${item.label}`}
              className={`flex justify-between gap-2 border-t border-[#F0EDE8] py-2.5 first:border-t-0 ${item.status === "due" ? "font-bold text-[#A8131F]" : item.status === "upcoming" ? "text-[#5C5C63]" : ""}`}
            >
              <span>{when}</span>
              <span>
                {item.status === "due" ? `Due · ${money(item.amountCents, record.currency)}` : item.status === "closed" ? (
                  <span className="text-[#5C5C63]">Closed</span>
                ) : (
                  <>
                    <span className="text-[#5C5C63]">{status} · </span>
                    {money(item.amountCents, record.currency)}
                  </>
                )}
              </span>
            </div>
          );
        })}
      </div>
      </PageSection>
      <PageSection title="Event" summary="June 16–17, 2027" defaultOpen={!due}>
        <div className="flex flex-col gap-2 rounded-[14px] border border-[#E4E1DC] bg-white p-4">
          <p className="m-0 text-base font-bold">June 16–17, 2027</p>
          <p className="m-0 text-sm leading-snug text-[#5C5C63]">Newport Performing Arts Theater, Pasay City</p>
          <a href={CALENDAR_URL} target="_blank" rel="noreferrer" className="self-start text-sm font-semibold text-[#A8131F]">Add to calendar</a>
        </div>
        <div className="flex flex-col gap-3 rounded-[14px] border border-[#E4E1DC] bg-white p-4">
          <div className="flex flex-col items-center gap-1 rounded-[14px] border border-[#E4E1DC] bg-white px-5 py-6 text-center text-[#141416]">
            <span className="text-[11px] font-bold tracking-[0.16em] text-[#D0202E] uppercase">IBMC 2027</span>
            <span className="font-archivo text-[26px] leading-tight font-extrabold">{shownBadgeName}</span>
            <span className="text-sm text-[#5C5C63]">{shownBadgeCompany}</span>
          </div>
          <p className="m-0 text-[13px] leading-snug text-[#5C5C63]">This name and company appear on your badge.</p>
          <Field label="Name">
            <input className={inputClass} value={badgeName} onChange={(event) => { setBadgeName(event.target.value); setBadgeNote(""); setBadgeError(""); }} />
          </Field>
          <Field label="Company name">
            <input className={inputClass} value={badgeCompany} onChange={(event) => { setBadgeCompany(event.target.value); setBadgeNote(""); setBadgeError(""); }} />
          </Field>
          {badgeNote ? <p className="m-0 text-sm text-[#3A3A40]">{badgeNote}</p> : null}
          {badgeError ? <p className="m-0 text-sm text-[#A8131F]">{badgeError}</p> : null}
          <button type="button" disabled={busy} onClick={saveBadge} className="self-start rounded-full bg-[#141416] px-4 py-2.5 text-sm font-bold text-white disabled:bg-[#C8C4BE]">
            {busy ? "Saving" : "Save badge"}
          </button>
        </div>
        {record.qrReady && record.qrToken ? (
          <div className="flex flex-col items-center gap-3 rounded-[14px] border border-[#E4E1DC] bg-white p-5">
            <span className="self-start text-[15px] font-bold">QR ticket</span>
            <span className="font-archivo text-xl font-extrabold tracking-[0.04em] text-[#141416]">
              IBMC <span className="text-[#D0202E]">2027</span>
            </span>
            <img src={`/api/passes/${encodeURIComponent(record.qrToken)}/qr`} alt="QR ticket" className="h-56 w-56" />
            <span className="font-archivo text-lg font-extrabold">{record.reference}</span>
            <span className="text-center text-[13px] leading-snug text-[#5C5C63]">Show this at the door on both days.</span>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-3 rounded-[14px] bg-[#E4E1DC] px-4 py-3.5">
            <span className="flex flex-col gap-0.5">
              <span className="text-[15px] font-bold">QR ticket</span>
              <span className="text-[13px] text-[#3A3A40]">Unlocks when you're fully paid</span>
            </span>
            <span className="text-xs font-bold tracking-[0.1em] text-[#3A3A40] uppercase">Locked</span>
          </div>
        )}
      </PageSection>
      <PageSection title="Upcoming activities" summary="December 2026 – May 2027">
        <p className="m-0 text-sm leading-snug text-[#5C5C63]">Monthly networking on Zoom, December 2026 through May 2027. Each session link will show here when it is ready.</p>
        <ul className="m-0 flex list-none flex-col rounded-[14px] border border-[#E4E1DC] bg-white px-4 py-1">
          {NETWORKING_SESSIONS.map((month) => (
            <li key={month} className="flex items-center justify-between gap-3 border-t border-[#F0EDE8] py-2.5 first:border-t-0">
              <span className="text-sm font-semibold">{month}</span>
              <span className="text-[13px] text-[#5C5C63]">Zoom · link coming</span>
            </li>
          ))}
        </ul>
      </PageSection>
    </Frame>
  );
}

function payReferenceFromPath(pathname: string) {
  const match = pathname.match(/^\/pay\/([^/]+)/);
  if (!match) return "";
  try {
    return decodeURIComponent(match[1]).trim();
  } catch {
    return match[1].trim();
  }
}

export default function Registration() {
  const paynamicsRequest = new URLSearchParams(window.location.search).get("paynamicsRequest") || "";
  if (paynamicsRequest) return <PaynamicsReturn requestId={paynamicsRequest} />;
  const paySession = new URLSearchParams(window.location.search).get("paySession") || "";
  if (paySession) return <HitpayReturn sessionId={paySession} />;
  const payReference = payReferenceFromPath(window.location.pathname);
  if (payReference) {
    return (
      <Manage
        payReference={payReference}
        openPayOnLoad
        onStart={() => {
          window.location.assign("/register");
        }}
      />
    );
  }
  return <RegistrationWizard />;
}

function RewardSchedule({ payments, currency }: { payments: StoredPayment[]; currency: Currency }) {
  return (
    <div className="flex flex-col text-[13px]">
      {payments.map((item) => (
        <span key={`${item.label}-${item.dueOn}`} className="flex items-center justify-between gap-3 border-t border-[#F0EDE8] py-1.5 first:border-t-0">
          <span className="min-w-0 text-[#3A3A40]">{item.label}</span>
          {item.status === "covered" ? (
            <span className="flex shrink-0 items-center gap-2">
              <span className="text-[#8A8680] line-through">{money(item.listAmountCents || item.amountCents, currency)}</span>
              <span className="font-bold text-[#A8131F]">★ Covered</span>
            </span>
          ) : item.listAmountCents && item.listAmountCents > item.amountCents ? (
            <span className="flex shrink-0 items-center gap-2">
              <span className="text-[#8A8680] line-through">{money(item.listAmountCents, currency)}</span>
              <span className="font-bold">{money(item.amountCents, currency)}</span>
            </span>
          ) : (
            <span className="shrink-0 font-bold">{money(item.amountCents, currency)}</span>
          )}
        </span>
      ))}
    </div>
  );
}

function Progress({ payments, label }: { payments: StoredPayment[]; label: string }) {
  return (
    <div aria-label={label} className="flex gap-1">
      {payments.map((item, index) => (
        <span
          key={index}
          className={`h-2.5 flex-1 rounded-sm ${item.status === "paid" || item.status === "covered" ? "bg-[#D0202E]" : item.status === "due" ? "border-2 border-[#D0202E] bg-white" : "bg-[#E4E1DC]"}`}
        />
      ))}
    </div>
  );
}
