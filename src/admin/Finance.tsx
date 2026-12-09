import { Fragment, useEffect, useRef, useState, type FormEvent } from "react";

const field = "rounded-[10px] border border-[#D9D5CF] bg-white px-3 py-2.5 text-sm font-normal text-[#141416]";
const labelClass = "flex flex-col gap-1 text-[13px] font-semibold text-[#3A3A40]";
const buttonClass = "rounded-full bg-[#D0202E] px-4 py-2.5 text-sm font-bold text-white disabled:bg-[#E4A0A6]";
const ghostButton = "rounded-full border border-[#D9D5CF] bg-white px-4 py-2.5 text-sm font-semibold text-[#3A3A40] disabled:opacity-50";
const thClass = "whitespace-nowrap px-3 py-2.5 text-[12px] font-semibold text-[#5C5C63]";
const tdClass = "border-t border-[#F0EDE8] px-3 py-3 align-middle";

type FinanceOption = {
  code: string;
  label: string;
  group: string;
  groupLabel: string;
  feeRate: string;
};

type FinanceRow = FinanceOption & {
  currency: "PHP" | "USD";
  count: number;
  grossCents: number;
  feeCents: number;
  netCents: number;
  inTotals: boolean;
};

type FinanceCurrency = {
  currency: "PHP" | "USD";
  grossCents: number;
  feeCents: number;
  netCents: number;
  remittedCents: number;
  balanceCents: number;
  count: number;
  recordedNetCents: number;
  rows: FinanceRow[];
};

type Remittance = {
  id: number;
  remittedOn: string;
  amountCents: number;
  currency: "PHP" | "USD";
  bankName: string;
  bankAccount: string;
  typeLabel: string;
  reference: string;
  notes: string;
  createdAt: string;
};

type FinanceReport = {
  from: string;
  to: string;
  types: string[];
  options: FinanceOption[];
  currencies: FinanceCurrency[];
  remittances: Remittance[];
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

function formatCents(cents: number, currency: "PHP" | "USD") {
  const sign = cents < 0 ? "-" : "";
  const amount = (Math.abs(cents) / 100).toLocaleString(currency === "USD" ? "en-US" : "en-PH", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return currency === "USD" ? `${sign}USD ${amount}` : `${sign}₱${amount}`;
}

function shortDate(iso: string) {
  if (!iso) return "";
  const [year, month, day] = iso.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1, day)));
}

function queryString(from: string, to: string, types: string[]) {
  const params = new URLSearchParams();
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  if (types.length) params.set("types", types.join(","));
  const text = params.toString();
  return text ? `?${text}` : "";
}

function grouped(options: FinanceOption[]) {
  const groups: { id: string; label: string; options: FinanceOption[] }[] = [];
  for (const option of options) {
    const current = groups.find((group) => group.id === option.group);
    if (current) current.options.push(option);
    else groups.push({ id: option.group, label: option.groupLabel, options: [option] });
  }
  return groups;
}

function Kpi({ label, value, note, accent }: { label: string; value: string; note: string; accent?: boolean }) {
  return (
    <article className="rounded-[14px] border border-[#E4E1DC] bg-white p-4">
      <p className="m-0 text-[12px] font-semibold uppercase tracking-[0.04em] text-[#5C5C63]">{label}</p>
      <p className={`m-0 mt-2 font-archivo text-[28px] font-extrabold leading-none ${accent ? "text-[#D0202E]" : ""}`}>{value}</p>
      <p className="m-0 mt-2 min-h-5 text-[13px] text-[#5C5C63]">{note}</p>
    </article>
  );
}

function MoneyTable({ rows }: { rows: FinanceRow[] }) {
  let previous = "";
  return (
    <div className="overflow-x-auto rounded-[14px] border border-[#E4E1DC] bg-white">
      <table className="w-full min-w-[760px] border-collapse text-left text-sm">
        <thead>
          <tr>
            {["Type", "Fee rate", "Payments", "Gross", "Fee", "Net"].map((column) => (
              <th key={column} className={`${thClass} ${column === "Type" || column === "Fee rate" ? "" : "text-right"}`}>{column}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const header = row.group !== previous;
            previous = row.group;
            const money = (cents: number) => formatCents(cents, row.currency);
            return (
              <Fragment key={`${row.currency}-${row.code}`}>
                {header ? (
                  <tr>
                    <td colSpan={6} className="border-t border-[#E4E1DC] bg-[#F6F4F1] px-3 py-2 text-[12px] font-bold uppercase tracking-[0.04em] text-[#5C5C63]">
                      {row.groupLabel}{row.inTotals ? "" : " · not in the totals above"}
                    </td>
                  </tr>
                ) : null}
                <tr>
                  <td className={`${tdClass} font-semibold`}>{row.label}</td>
                  <td className={tdClass}>{row.feeRate}</td>
                  <td className={`${tdClass} text-right`}>{row.count}</td>
                  <td className={`${tdClass} text-right`}>{money(row.grossCents)}</td>
                  <td className={`${tdClass} text-right`}>{money(row.feeCents)}</td>
                  <td className={`${tdClass} text-right`}>{money(row.netCents)}</td>
                </tr>
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function Finance({ onError }: { onError: (message: string) => void }) {
  const [report, setReport] = useState<FinanceReport | null>(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [types, setTypes] = useState<string[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [remittedOn, setRemittedOn] = useState(manilaToday);
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState<"PHP" | "USD">("PHP");
  const [bankName, setBankName] = useState("");
  const [bankAccount, setBankAccount] = useState("");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(0);
  const request = useRef(0);
  const typeKey = types.join("|");

  useEffect(() => {
    const id = ++request.current;
    api(`/api/admin/finance${queryString(from, to, types)}`).then((payload: FinanceReport) => {
      if (id !== request.current) return;
      onError("");
      setReport(payload);
    }).catch((error) => {
      if (id !== request.current) return;
      onError(error instanceof Error ? error.message : "Could not load finance");
    });
  }, [from, to, typeKey, refresh]);

  function toggleType(code: string) {
    setTypes((current) => current.includes(code) ? current.filter((item) => item !== code) : [...current, code]);
  }

  async function record(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    onError("");
    try {
      await api("/api/admin/finance/remittances", {
        method: "POST",
        body: JSON.stringify({ remittedOn, amount, currency, bankName, bankAccount, reference, notes }),
      });
      setAmount("");
      setReference("");
      setNotes("");
      setRefresh((current) => current + 1);
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not record the remittance");
    } finally {
      setSaving(false);
    }
  }

  async function remove(row: Remittance) {
    const destination = row.bankName || row.typeLabel || "this bank";
    if (!window.confirm(`Remove the ${formatCents(row.amountCents, row.currency)} transfer to ${destination}?`)) return;
    setRemoving(row.id);
    onError("");
    try {
      await api(`/api/admin/finance/remittances/${row.id}`, { method: "DELETE" });
      setRefresh((current) => current + 1);
    } catch (error) {
      onError(error instanceof Error ? error.message : "Could not remove the remittance");
    } finally {
      setRemoving(0);
    }
  }

  const range = from || to
    ? `${from ? shortDate(from) : "Start"} – ${to ? shortDate(to) : "today"}`
    : "All dates";
  const typeSummary = types.length
    ? report?.options.filter((option) => types.includes(option.code)).map((option) => option.label).join(", ") || "Selected types"
    : "All payment types";

  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <h1 className="m-0 font-archivo text-[28px] font-extrabold">Finance</h1>
        <p className="m-0 max-w-[760px] text-sm leading-normal text-[#5C5C63]">
          Collected payments sit in this wallet until they are transferred to a bank. Gross is what buyers were charged. Fee is the convenience fee on that charge. Net is gross minus that fee. Remitted is the amount already sent to a bank account. Balance is the net still in the wallet.
        </p>
      </div>

      <div className="flex flex-col gap-4 rounded-[14px] border border-[#E4E1DC] bg-white p-4">
        <div className="flex flex-wrap items-end gap-3">
          <label className={labelClass}>From
            <input className={field} type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
          </label>
          <label className={labelClass}>To
            <input className={field} type="date" value={to} onChange={(event) => setTo(event.target.value)} />
          </label>
          {from || to || types.length ? (
            <button type="button" className={ghostButton} onClick={() => { setFrom(""); setTo(""); setTypes([]); }}>Clear filters</button>
          ) : null}
          <p className="m-0 pb-2 text-[13px] text-[#5C5C63]">{typeSummary} · {range}</p>
        </div>
        {grouped(report?.options || []).map((group) => (
          <div key={group.id} className="flex flex-col gap-2">
            <p className="m-0 text-[12px] font-semibold uppercase tracking-[0.04em] text-[#5C5C63]">{group.label}</p>
            <div className="flex flex-wrap gap-2">
              {group.options.map((option) => {
                const on = types.includes(option.code);
                return (
                  <button
                    key={option.code}
                    type="button"
                    aria-pressed={on}
                    className={`rounded-full px-3 py-1.5 text-[13px] font-semibold ${on ? "bg-[#141416] text-white" : "border border-[#D9D5CF] bg-white text-[#3A3A40]"}`}
                    onClick={() => toggleType(option.code)}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {!report ? <p className="m-0 text-sm text-[#5C5C63]">Loading finance…</p> : report.currencies.map((bucket) => {
        const cash = bucket.grossCents !== 0 || bucket.feeCents !== 0 || bucket.netCents !== 0 || bucket.remittedCents !== 0 || bucket.count !== 0;
        const heading = bucket.currency === "USD" ? "US dollars" : "Pesos";
        return (
          <div key={bucket.currency} className="flex flex-col gap-3">
            {report.currencies.length > 1 ? <h2 className="m-0 text-[15px] font-bold">{heading}</h2> : null}
            {cash || bucket.rows.some((row) => row.inTotals) ? (
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
                <Kpi label="Gross" value={formatCents(bucket.grossCents, bucket.currency)} note="Charged to buyers" />
                <Kpi label="Fee" value={formatCents(bucket.feeCents, bucket.currency)} note="Convenience fee on those charges" />
                <Kpi label="Net" value={formatCents(bucket.netCents, bucket.currency)} note="Gross minus the fee" />
                <Kpi label="Remitted" value={formatCents(bucket.remittedCents, bucket.currency)} note="Transferred to a bank" />
                <Kpi label="Balance" value={formatCents(bucket.balanceCents, bucket.currency)} note="Still in the wallet" accent={bucket.balanceCents !== 0} />
              </div>
            ) : null}
            {types.length ? (
              <p className="m-0 text-[13px] text-[#5C5C63]">
                Bank transfers cover the whole wallet. Gross, Fee, and Net follow the payment types above. Remitted is every transfer in this date range.
              </p>
            ) : null}
            {bucket.recordedNetCents ? (
              <p className="m-0 text-[13px] text-[#5C5C63]">
                Recorded in admin is {formatCents(bucket.recordedNetCents, bucket.currency)}. Those lines stay out of the totals above.
              </p>
            ) : null}
            {bucket.rows.length ? <MoneyTable rows={bucket.rows} /> : <p className="m-0 text-sm text-[#5C5C63]">No payments in this view.</p>}
          </div>
        );
      })}

      <p className="m-0 max-w-[760px] text-[13px] leading-normal text-[#5C5C63]">
        Fee rate is the percent or peso amount set for that payment type. Fee is what was added on the charge. When IBMC shoulders the fee, the charge fee is zero and the rate still shows.
      </p>

      <form className="flex flex-col gap-3 rounded-[14px] border border-[#E4E1DC] bg-white p-4" onSubmit={record}>
        <h2 className="m-0 text-[15px] font-bold">Record a remittance</h2>
        <p className="m-0 text-[13px] leading-normal text-[#5C5C63]">Record the bank and account this wallet transferred the amount to. A transfer is not tied to one payment type.</p>
        <div className="flex flex-wrap items-end gap-3">
          <label className={labelClass}>Date
            <input className={field} type="date" required value={remittedOn} onChange={(event) => setRemittedOn(event.target.value)} />
          </label>
          <label className={labelClass}>Amount
            <input className={`${field} w-[140px]`} inputMode="decimal" required placeholder="0.00" value={amount} onChange={(event) => setAmount(event.target.value)} />
          </label>
          <label className={labelClass}>Currency
            <select className={field} value={currency} onChange={(event) => setCurrency(event.target.value === "USD" ? "USD" : "PHP")}>
              <option value="PHP">Pesos</option>
              <option value="USD">US dollars</option>
            </select>
          </label>
          <label className={labelClass}>Bank name
            <input className={`${field} w-[180px]`} required maxLength={80} value={bankName} onChange={(event) => setBankName(event.target.value)} />
          </label>
          <label className={labelClass}>Bank account
            <input className={`${field} w-[180px]`} required maxLength={40} value={bankAccount} onChange={(event) => setBankAccount(event.target.value)} />
          </label>
          <label className={labelClass}>Reference
            <input className={field} value={reference} maxLength={120} onChange={(event) => setReference(event.target.value)} />
          </label>
        </div>
        <label className={labelClass}>Notes
          <input className={field} value={notes} maxLength={400} onChange={(event) => setNotes(event.target.value)} />
        </label>
        <div>
          <button type="submit" className={buttonClass} disabled={saving}>{saving ? "Saving" : "Record remittance"}</button>
        </div>
      </form>

      <div className="overflow-x-auto rounded-[14px] border border-[#E4E1DC] bg-white">
        {!report || report.remittances.length === 0 ? <p className="m-0 px-3 py-4 text-sm text-[#5C5C63]">No remittances in this view.</p> : (
          <table className="w-full min-w-[760px] border-collapse text-left text-sm">
            <thead>
              <tr>
                {["Date", "Bank", "Account", "Amount", "Reference", "Notes", ""].map((column) => (
                  <th key={column || "remove"} className={thClass}>{column}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {report.remittances.map((row) => (
                <tr key={row.id}>
                  <td className={tdClass}>{shortDate(row.remittedOn)}</td>
                  <td className={`${tdClass} font-semibold`}>{row.bankName || row.typeLabel}</td>
                  <td className={tdClass}>{row.bankAccount}</td>
                  <td className={tdClass}>{formatCents(row.amountCents, row.currency)}</td>
                  <td className={tdClass}>{row.reference}</td>
                  <td className={tdClass}>{row.notes}</td>
                  <td className={tdClass}>
                    <button type="button" className="font-semibold text-[#A8131F] disabled:opacity-40" disabled={removing === row.id} onClick={() => { remove(row).catch(() => undefined); }}>
                      {removing === row.id ? "Removing" : "Remove"}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
