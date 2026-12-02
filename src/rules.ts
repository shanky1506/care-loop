// Deterministic policy. Every decision the engine makes comes from here or
// from engine.ts; the LLM never decides what happens next.

import { MONTHS } from "./clock.ts";

export const POLICY = {
  supplierCallMinutes: 15,
  supplierRetryBusinessHours: 4,
  supplierMaxAttempts: 3,
  qualifiedSuppliersWanted: 2, // a primary plus a live backup
  orderNudgeScheduleBusinessDays: [1, 2, 2], // 3 nudges over ~5 business days, then escalate
  orderMaxWrongVersions: 2, // second wrong order -> human
  supplierConfirmWithinBusinessHours: 8, // "yes" must turn into a scheduled date within 1 business day
  deliveryMaxDaysOut: 30, // a booked date further out than this is treated as a misread
  patientRetryBusinessHours: 4,
  patientMaxUnanswered: 3, // first ask + 2 follow-ups
  caseMaxBusinessDays: 20, // after this, a case still open goes to a person
  coinsurance: 0.2,
};

/** After a supplier doesn't pick up: try again later, or give up on them. */
export const afterNoAnswer = (attempts: number): "retry" | "drop" =>
  attempts < POLICY.supplierMaxAttempts ? "retry" : "drop";

/** After a call that answered but left blocking facts unclear: call once more, then drop. */
export const afterUnclear = (unclearCalls: number): "recall" | "drop" => (unclearCalls < 2 ? "recall" : "drop");

/** Supplier preference among qualified ones: soonest delivery, then directory order. */
export const rankSuppliers = <T extends { id: number; days: number }>(xs: T[]) =>
  [...xs].sort((a, b) => a.days - b.days || a.id - b.id);

// ---------- evidence ----------

const norm = (s: string) =>
  s.toLowerCase().replace(/[‘’]/g, "'").replace(/[^a-z0-9$.']+/g, " ").trim();

/** A quote is only accepted as evidence if it really appears in the source text. */
export function quoteIsInText(quote: string | null | undefined, text: string): boolean {
  // Models often wrap a correct quote in quotation marks; strip them first.
  const q = quote?.trim().replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "");
  if (!q || norm(q).length < 4) return false;
  return norm(text).includes(norm(q));
}

/**
 * A call transcript with Care Loop's own lines removed, so quoting our question
 * ("…K0001, in stock?") can't count as the other party's answer. A line without
 * a "Speaker:" label belongs to the speaker before it. Labels may carry a bullet
 * or a "[00:12]" timestamp. On a call where we spoke (`weSpoke`), if no line is
 * labeled as Care Loop ("Speaker 1:", "Agent:"), we can't tell who said what, so
 * nothing counts as their words.
 */
export function theirWords(transcript: string, weSpoke = true): string {
  let ours = false;
  let foundUs = false;
  const kept = transcript.split("\n").filter((line) => {
    const label = line.match(/^\s*(?:[-*•>]\s*)?(?:\[[^\]]*\]\s*)?\**([A-Za-z][A-Za-z0-9 .'()-]{0,40})\**:/);
    if (label) ours = label[1].replace(/[^a-z]/gi, "").toLowerCase().startsWith("careloop");
    if (ours) foundUs = true;
    return !ours;
  });
  return foundUs || !weSpoke ? kept.join("\n") : "";
}

/**
 * True if the line the quote comes from says no. A model can quote "taking any new
 * Medicare patients right now" out of "we're not taking any new Medicare patients
 * right now", so a "yes" is checked against the speaker's whole line, not just the quote.
 */
export function quoteIsFromNegatedLine(quote: string, text: string): boolean {
  const q = norm(quote.replace(/^[\"'“”‘’`]+|[\"'“”‘’`]+$/g, ""));
  const lines = text.split("\n").map(norm).filter(Boolean);
  // Same characters as norm(text), with line breaks kept, so a quote over two lines still lands.
  const joined = lines.join("\n");
  const start = joined.replace(/\n/g, " ").indexOf(q);
  if (start < 0) return true; // can't place it: fail closed
  const from = joined.lastIndexOf("\n", start) + 1;
  const to = joined.indexOf("\n", start + q.length);
  const said = joined.slice(from, to < 0 ? undefined : to);
  return /\b(no|not|never|cannot|only|out of)\b|n't\b/.test(said);
}

export type YesNo = "yes" | "no" | "unknown";
export type Fact<T> = { value: T; evidence: string | null };

/**
 * Drop any extracted fact whose quote is not in the transcript, is words from our
 * own script (`ours`), whose number is not in its quote, or which says "yes" from a
 * line that says no.
 */
export function verifyFact<T extends YesNo | number | string | null>(f: Fact<T>, text: string, ours = ""): Fact<T> {
  const unknown = (typeof f.value === "number" || f.value === null ? null : "unknown") as T;
  if (f.value === "unknown" || f.value === null) return { value: unknown, evidence: null };
  if (!quoteIsInText(f.evidence, text) || quoteIsInText(f.evidence, ours)) return { value: unknown, evidence: null };
  if (typeof f.value === "number" && !numbersIn(f.evidence!).includes(f.value)) return { value: unknown, evidence: null };
  if (f.value === "yes" && quoteIsFromNegatedLine(f.evidence!, text)) return { value: unknown, evidence: null };
  return f;
}

// ---------- supplier qualification ----------

export type SupplierFacts = {
  taking_new_medicare_patients: Fact<YesNo>;
  k0001_in_stock: Fact<YesNo>;
  accepts_assignment: Fact<YesNo>;
  delivers_to_patient_area: Fact<YesNo>;
  earliest_delivery_business_days: Fact<number | null>;
  monthly_approved_amount: Fact<number | null>;
  patient_monthly_share: Fact<number | null>;
};

export type Qualification =
  | { verdict: "qualified" }
  | { verdict: "disqualified"; reason: string }
  | { verdict: "unclear"; missing: string[] };

const BLOCKING: [keyof SupplierFacts, string][] = [
  ["taking_new_medicare_patients", "not taking new Medicare patients"],
  ["k0001_in_stock", "K0001 not in stock"],
  ["accepts_assignment", "does not accept Medicare assignment"],
  ["delivers_to_patient_area", "does not deliver to her area"],
];

export function qualify(f: SupplierFacts): Qualification {
  for (const [k, reason] of BLOCKING) if (f[k].value === "no") return { verdict: "disqualified", reason };
  const missing: string[] = BLOCKING.filter(([k]) => f[k].value !== "yes").map(([k]) => k);
  for (const k of ["earliest_delivery_business_days", "patient_monthly_share"] as const)
    if (f[k].value === null) missing.push(k);
  // The quoted share must be 20% of the quoted approved amount, or we don't trust either number.
  const a = f.monthly_approved_amount.value;
  const s = f.patient_monthly_share.value;
  if (a !== null && s !== null && Math.abs(a * POLICY.coinsurance - s) > 1) missing.push("patient_monthly_share (not 20% of approved)");
  return missing.length ? { verdict: "unclear", missing } : { verdict: "qualified" };
}

// ---------- written order (Medicare standard written order elements) ----------

export type OrderFacts = {
  patient_name: string | null;
  order_date: string | null; // YYYY-MM-DD
  item_description: string | null;
  hcpcs_code: string | null;
  quantity: number | null;
  practitioner_name: string | null;
  practitioner_npi: string | null;
  signed: YesNo;
};

export function validateOrder(o: OrderFacts, expected: { patient: string; hcpcs: string }): string[] {
  const problems: string[] = [];
  if (!o.patient_name || norm(o.patient_name) !== norm(expected.patient))
    problems.push(`patient name must be "${expected.patient}" (got "${o.patient_name ?? "missing"}")`);
  if (!o.order_date || !/^\d{4}-\d{2}-\d{2}$/.test(o.order_date)) problems.push("order date is missing");
  if (o.hcpcs_code?.toUpperCase() !== expected.hcpcs)
    problems.push(`item must be ${expected.hcpcs} standard manual wheelchair (got ${o.hcpcs_code ?? "no code"})`);
  if (!o.item_description || !/standard/i.test(o.item_description) || /lightweight|heavy ?duty|power/i.test(o.item_description))
    problems.push(`description must say standard manual wheelchair (got "${o.item_description ?? "missing"}")`);
  if (o.quantity !== 1) problems.push("quantity must be 1");
  if (!o.practitioner_name) problems.push("practitioner name is missing");
  if (!o.practitioner_npi || !/^\d{10}$/.test(o.practitioner_npi)) problems.push("practitioner NPI must be 10 digits");
  if (o.signed !== "yes") problems.push("practitioner signature is missing");
  return problems;
}

/**
 * True if the document shows a practitioner signature: "/s/ Name", "electronically
 * signed", or "Signature:" followed by a name. A blank "Signature: ____" is not one.
 * The model's "signed: yes" only counts if this holds.
 */
export const hasSignature = (doc: string) => /\/s\/[ \t]*[a-z]|electronically signed|signature:[ \t]*[a-z]/i.test(doc);

// ---------- delivery date ----------

const WEEKDAY_ABBR = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WEEKDAY = /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tues?|wed|thur?s?|fri|sat)\b/g;

/**
 * A delivery date read from a supplier's call counts only if its quote states that
 * date: the day next to its month ("December 8", "Dec. 8th", "8th of December") or
 * as "12/8". Any weekday the quote names must be that date's weekday, and the date
 * must be a weekday within POLICY.deliveryMaxDaysOut. Finding the month and the day
 * anywhere in the quote let "Tuesday, December 8, between 12 and 4" back 12-04.
 */
export function deliveryDateIsBacked(date: string | null, quote: string | null, today: Date): boolean {
  if (!date || !quote || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const d = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== date) return false; // e.g. 2026-02-31
  const q = quote.toLowerCase();
  const m = d.getUTCMonth();
  const month = MONTHS[m].toLowerCase();
  const mon = `(?:${month}|${month.slice(0, 3)}${m === 8 ? "|sept" : ""})\\b\\.?`;
  const day = `0?${d.getUTCDate()}(?:st|nd|rd|th)?\\b`;
  const statesDate = new RegExp(`\\b${mon}\\s+${day}|\\b${day}\\s+(?:of\\s+)?${mon}|\\b0?${m + 1}/${day}`).test(q);
  const weekdaysNamed = [...q.matchAll(WEEKDAY)].map((w) => WEEKDAY_ABBR.indexOf(w[1].slice(0, 3)));
  const weekdayMatches = weekdaysNamed.every((w) => w === d.getUTCDay());
  const isWeekday = d.getUTCDay() >= 1 && d.getUTCDay() <= 5;
  const daysOut = (d.getTime() - today.getTime()) / 86_400_000;
  return statesDate && weekdayMatches && isWeekday && daysOut > 0 && daysOut <= POLICY.deliveryMaxDaysOut;
}

/** The claim must carry the same code as the signed order. */
export const claimCodeMatches = (orderCode: string, claimCode: string | null) =>
  !!claimCode && orderCode.toUpperCase() === claimCode.toUpperCase();

// ---------- patient cost ----------

export function patientCost(share: number) {
  return {
    monthly_share_usd: share.toFixed(2),
    note: "Medicare rents a standard wheelchair month to month; she pays 20% of each month's Medicare-approved amount, plus any part of her yearly Part B deductible she has not met yet. She has no supplemental plan to cover it.",
  };
}

// ---------- outbound message guard ----------

/** All numbers in a text, normalized ("$56.80" -> 56.8, "Dec 3" -> 3). */
export function numbersIn(text: string): number[] {
  return [...text.replace(/(\d),(\d{3})/g, "$1$2").matchAll(/\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
}

/**
 * Rejects a model-written patient message that contains any number not in the
 * facts it was given (amounts, dates, phone numbers). Returns the stray numbers.
 */
export function strayNumbers(message: string, facts: unknown): number[] {
  const allowed = new Set(numbersIn(JSON.stringify(facts)));
  return [...new Set(numbersIn(message))].filter((n) => !allowed.has(n));
}

// ---------- patient replies ----------

export type ReplyIntent = "confirm" | "cost_confused" | "reschedule" | "medical_or_distress" | "other";

export const REPLY_ACTION: Record<ReplyIntent, "mark_confirmed" | "explain_cost" | "escalate"> = {
  confirm: "mark_confirmed",
  cost_confused: "explain_cost",
  reschedule: "escalate", // supplier calendar is phone-only; cut for time
  medical_or_distress: "escalate",
  other: "escalate",
};
