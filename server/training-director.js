export const REGULAR_CENTS = 1_800_000;

export const TRAINING_ROLES = {
  director: { label: "Training Director", percent: 25 },
  regional: { label: "Regional Training Director", percent: 50 },
  national: { label: "National Training Director", percent: 75 },
};

const LOCAL_CODES = new Set(["first_mover", "early_bird", "regular"]);
const SOURCE_RANK = { gold: 0, training: 1, coupon: 2, promo: 3, regular: 4 };

const ROLE_ALIASES = {
  director: "director",
  training_director: "director",
  td: "director",
  "training director": "director",
  regional: "regional",
  regional_training_director: "regional",
  rtd: "regional",
  "regional training director": "regional",
  national: "national",
  national_training_director: "national",
  ntd: "national",
  "national training director": "national",
};

export function normalizeTrainingRole(value) {
  const text = String(value || "").trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  return ROLE_ALIASES[text] || "";
}

export function trainingRateCents(role) {
  const spec = TRAINING_ROLES[role];
  if (!spec) return 0;
  return Math.round((REGULAR_CENTS * (100 - spec.percent)) / 100);
}

export function trainingOffer(member) {
  const role = normalizeTrainingRole(member?.training_role ?? member?.trainingRole);
  if (!role) return null;
  const spec = TRAINING_ROLES[role];
  return {
    role,
    label: spec.label,
    percent: spec.percent,
    regularCents: REGULAR_CENTS,
    rateCents: trainingRateCents(role),
  };
}

export function trainingApplies(product, member) {
  return Boolean(trainingOffer(member) && usesRegularDiscount(product));
}

export function usesRegularDiscount(product) {
  return product?.currency === "PHP" && LOCAL_CODES.has(product.code);
}

export function discountBaseCents(product) {
  return usesRegularDiscount(product) ? REGULAR_CENTS : Number(product?.full_price_cents) || 0;
}

export function goldRateLabel(code) {
  if (code === "GOLD_FREE") return "Gold Club · free ticket";
  if (code === "GOLD_50") return "Gold Club · 50% off ₱18,000";
  if (code === "GOLD_3000") return "Gold Club · ₱3,000 off ₱18,000";
  return "Gold Club";
}

export function buildComparison({ promoCents, promoLabel, training, gold }) {
  const candidates = [{ source: "promo", cents: promoCents }];
  if (training?.rateCents) candidates.push({ source: "training", cents: training.rateCents });
  if (gold && gold.code && gold.code !== "GOLD_NONE") candidates.push({ source: "gold", cents: gold.totalCents });
  candidates.sort((left, right) => left.cents - right.cents || SOURCE_RANK[left.source] - SOURCE_RANK[right.source]);
  const applied = candidates[0].source;
  const rows = [];
  if (gold && gold.code && gold.code !== "GOLD_NONE") {
    rows.push({
      source: "gold",
      label: goldRateLabel(gold.code),
      cents: gold.totalCents,
      applied: applied === "gold",
    });
  }
  if (training?.role) {
    rows.push({
      source: "training",
      label: `${training.label} · ${training.percent}% off ₱18,000`,
      cents: training.rateCents,
      applied: applied === "training",
    });
  }
  if (promoLabel !== "Regular") {
    rows.push({ source: "promo", label: promoLabel, cents: promoCents, applied: applied === "promo" });
  }
  rows.push({
    source: "regular",
    label: "Regular",
    cents: REGULAR_CENTS,
    applied: applied === "promo" && promoLabel === "Regular",
  });
  rows.sort((left, right) => left.cents - right.cents || SOURCE_RANK[left.source] - SOURCE_RANK[right.source]);
  const appliedRow = rows.find((row) => row.applied) || rows[0];
  return {
    applied,
    totalCents: appliedRow.cents,
    appliedLabel: appliedRow.label,
    rows,
  };
}

export function keepTrainingRate(trainingRateCents, goldTotalCents) {
  if (trainingRateCents == null) return false;
  return Number(trainingRateCents) <= Number(goldTotalCents);
}
