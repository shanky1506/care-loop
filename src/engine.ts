// Case engine. Deterministic state + a timer queue on the simulated clock.
// Three loops run side by side (suppliers, written order, patient) and meet at
// the match. Every branch below is a rule; the LLM is only called through
// `read` (text -> facts, then checked) and `write` (facts -> text, then guarded).

import { z } from "zod";
import { START, nextOpen, addBusinessHours, addBusinessDays, addMinutes, stamp, longDate } from "./clock.ts";
import { SUPPLIERS, CASE } from "./data.ts";
import { extract, write } from "./llm.ts";
import { MockWorld, type Scenario, type SchedulingStub } from "./mock.ts";
import * as R from "./rules.ts";

export type Tag = "RULE" | "LLM" | "MOCK" | "HUMAN";
export type LogLine = { at: Date; tag: Tag; text: string; detail?: string };

export const fmtLine = (l: LogLine, withDetail = true) =>
  `${stamp(l.at)} [${l.tag}] ${l.text}` +
  (withDetail && l.detail ? "\n" + l.detail.split("\n").map((s) => "        │ " + s).join("\n") : "");

const PCP = `${CASE.pcp.practice} ${CASE.pcp.phone}`;

// ---------------- fixed scripts (no LLM decides what to ask) ----------------

const SUPPLIER_SCRIPT = [
  `Hi, this is Care Loop calling for a Medicare Part B patient, ${CASE.patient.name}, in Chicago.`,
  "Are you taking new Medicare patients?",
  "Do you have a standard manual wheelchair, HCPCS K0001, in stock?",
  "Do you accept Medicare assignment?",
  "Do you deliver to her address in Chicago?",
  "Once you have a signed order, how many business days until you can deliver?",
  "What is the Medicare-approved monthly rental, and what would her 20 percent be?",
];

const ASK_OFFICE = `Hi, this is Care Loop following up on the written order request we faxed for ${CASE.patient.name}, a standard manual wheelchair. Did you receive it, and has Dr. Chen signed it?`;

// ---------------- extraction schemas + prompts ----------------

const yn = z.object({ value: z.enum(["yes", "no", "unknown"]), evidence: z.string().nullable() });
const num = z.object({ value: z.number().nullable(), evidence: z.string().nullable() });
const SupplierSchema = z.object({
  taking_new_medicare_patients: yn,
  k0001_in_stock: yn,
  accepts_assignment: yn,
  delivers_to_patient_area: yn,
  earliest_delivery_business_days: num,
  monthly_approved_amount: num,
  patient_monthly_share: num,
});
const OfficeSchema = z.object({
  order_request_received: z.enum(["yes", "no", "unknown"]),
  order_signed: z.enum(["yes", "no", "unknown"]),
  evidence: z.string().nullable(),
});
const OrderSchema = z.object({
  patient_name: z.string().nullable(),
  order_date: z.string().nullable(),
  item_description: z.string().nullable(),
  hcpcs_code: z.string().nullable(),
  quantity: z.number().nullable(),
  practitioner_name: z.string().nullable(),
  practitioner_npi: z.string().nullable(),
  signed: z.enum(["yes", "no", "unknown"]),
});
const SchedSchema = z.object({
  delivery_date: z.string().nullable(),
  billing_code: z.string().nullable(),
  evidence: z.string().nullable(),
});
const ReplySchema = z.object({ intent: z.enum(["confirm", "cost_confused", "reschedule", "medical_or_distress", "other"]) });

const NO_QUOTES = "Do not infer or guess. If the text does not clearly say it, use \"unknown\" (or null) and evidence null.";
const P = {
  supplier:
    "You read a phone call between Care Loop and a DME supplier about a Medicare patient who needs a standard manual wheelchair (K0001). " +
    "For each field give value and evidence. evidence must be a short verbatim quote of the supplier rep's own words that supports the value. " +
    "earliest_delivery_business_days is a number of business days. monthly_approved_amount and patient_monthly_share are dollars per month as the rep stated them. " +
    NO_QUOTES,
  office:
    "You read a phone call with a doctor's office front desk about a faxed written-order request. order_request_received: did the office say they have the request? " +
    "order_signed: did they say the doctor has signed it? evidence: a short verbatim quote of the front desk's words. " +
    NO_QUOTES,
  order:
    "Extract fields from this faxed DME order exactly as written. order_date as YYYY-MM-DD. hcpcs_code exactly as written. " +
    "signed is yes only if there is a practitioner signature. Do not correct anything. " +
    NO_QUOTES,
  sched: (today: string) =>
    `Today is ${today} (year 2026). Read this call from a DME supplier. delivery_date: the delivery date they gave, as YYYY-MM-DD. ` +
    "billing_code: the HCPCS code they said they will bill. evidence: the verbatim sentence that states the date. " +
    NO_QUOTES,
  reply:
    "Classify a text from a 72-year-old patient about her wheelchair delivery. confirm: agrees / will be home. cost_confused: confused or worried about paying. " +
    "reschedule: wants another day. medical_or_distress: injury, pain, emergency, or distress (choose this if it appears at all). other: anything else.",
  sms:
    "You write text messages from Care Loop to Eleanor, a 72-year-old Medicare patient. Plain, warm, 2-4 short sentences, no jargon or billing codes. " +
    "Use only the facts given. Never add or change a number, date, price, percentage, or phone number. If facts include reply_needed, end with it. Output only the message.",
  brief:
    "You write a handoff brief for a care advocate taking over an automated case. Sections: What happened; What was tried; What we need from you; Recommended next action. " +
    "Under 170 words. Use only the facts and log given; do not invent anything.",
};

// ---------------- state ----------------

type SupplierState = {
  id: number;
  name: string;
  status: "not_called" | "retry" | "qualified" | "disqualified" | "dropped" | "silent";
  attempts: number;
  unclear: number;
  nextDue: Date;
  reason?: string;
  facts?: R.SupplierFacts;
};
type PatientKind = "intro" | "delivery_booked" | "follow_up" | "explain_cost" | "delivered";
type Ev = { at: Date; seq: number; fn: () => unknown };

export class Engine {
  now = START;
  log: LogLine[] = [];
  escalations: { at: string; reason: string; needed: string; brief: string }[] = [];
  outcome: "open" | "delivered" = "open";
  suppliers: SupplierState[] = SUPPLIERS.map((s) => ({ id: s.id, name: s.name, status: "not_called", attempts: 0, unclear: 0, nextDue: START }));
  order = { status: "requested" as "requested" | "valid" | "escalated", requestsSent: 0, checks: 0, docsReceived: 0, wrongVersions: 0, code: null as string | null };
  match = {
    status: "waiting" as "waiting" | "handed_off" | "scheduled" | "delivered" | "escalated",
    supplier: null as number | null,
    tried: [] as number[],
    checked: [] as number[],
    deliveryDate: null as string | null,
  };
  patient = { sms: [] as { at: string; kind: PatientKind; text: string }[], unanswered: 0, confirmed: false };

  private supplierLoop: "running" | "done" = "running";
  private waitingFor: number | null = null;
  private askSeq = 0;
  private q: Ev[] = [];
  private seq = 0;
  private world: MockWorld;

  constructor(
    public scenario: Scenario,
    private onLine: (l: LogLine) => void = () => {},
  ) {
    this.world = new MockWorld(scenario, {
      at: (when, _label, fn) => this.at(when, fn),
      orderDocument: (t, stub) => this.onOrderDocument(t, stub),
      supplierCallback: (id, t, stub) => this.onSupplierCallback(id, t, stub),
      patientReply: (t, stub) => this.onPatientReply(t, stub),
    });
  }

  private at(when: Date, fn: () => unknown) {
    this.q.push({ at: when, seq: this.seq++, fn });
  }
  private line(tag: Tag, text: string, detail?: string) {
    const l = { at: this.now, tag, text, detail };
    this.log.push(l);
    this.onLine(l);
  }

  async run() {
    const t0 = nextOpen(START);
    this.now = t0;
    this.line("RULE", `Case opened: ${CASE.patient.name}, ${CASE.patient.age}, ${CASE.coverage}. Needs ${CASE.equipment.description} (${CASE.equipment.hcpcs}). ${CASE.status}.`);
    this.at(t0, () => {
      this.requestOrder();
      this.at(addBusinessDays(this.now, R.POLICY.orderNudgeScheduleBusinessDays[0]), () => this.orderCheck());
    });
    this.at(t0, () => this.sendPatient("intro", false));
    this.at(t0, () => this.supplierTick());
    const limit = addBusinessDays(t0, 20);
    while (this.q.length && this.outcome === "open") {
      this.q.sort((a, b) => a.at.getTime() - b.at.getTime() || a.seq - b.seq);
      const e = this.q.shift()!;
      if (e.at > limit) break;
      this.now = e.at;
      await e.fn();
    }
    if (this.outcome === "open")
      this.line("RULE", `No automatic work left. Case waits on a person (${this.escalations.length} item(s) in the care-advocate inbox).`);
  }

  /** LLM extraction with a safe fallback: if the model fails, every field is unknown. */
  private async read<S extends z.ZodType>(what: string, schema: S, system: string, text: string, stub: z.infer<S>, fallback: z.infer<S>) {
    try {
      return await extract(schema, system, text, () => stub);
    } catch (e) {
      this.line("RULE", `Could not read the ${what} (${String((e as Error).message).slice(0, 80)}); treating it as unknown.`);
      return fallback;
    }
  }

  // ================= supplier loop =================

  private candidates() {
    return R.rankSuppliers(
      this.suppliers
        .filter((s) => s.status === "qualified" && !this.match.tried.includes(s.id))
        .map((s) => ({ ...s, days: s.facts!.earliest_delivery_business_days.value! })),
    );
  }

  private async supplierTick(): Promise<void> {
    if (this.supplierLoop !== "running") return;
    const open = this.suppliers.filter((s) => s.status === "not_called" || s.status === "retry");
    if (!open.length) return this.suppliersExhausted();
    open.sort((a, b) => a.nextDue.getTime() - b.nextDue.getTime() || a.id - b.id);
    const next = open[0];
    if (next.nextDue > this.now) return this.at(nextOpen(next.nextDue), () => this.supplierTick());

    await this.callSupplier(next);

    const wanted = this.match.tried.length ? 1 : R.POLICY.qualifiedSuppliersWanted;
    const c = this.candidates();
    if (c.length >= wanted) {
      this.supplierLoop = "done";
      this.line("RULE", `Supplier loop done: ${c.map((s) => s.name).join(" + ")} qualified${wanted > 1 ? " (primary + live backup)" : ""}. Stop calling.`);
      return;
    }
    this.at(nextOpen(addMinutes(this.now, R.POLICY.supplierCallMinutes)), () => this.supplierTick());
  }

  private async callSupplier(s: SupplierState) {
    s.attempts++;
    const r = await this.world.callSupplier(s.id, SUPPLIER_SCRIPT);
    if (!r.answered) {
      this.line("MOCK", `Called ${s.name} ${SUPPLIERS[s.id - 1].phone}: no answer (attempt ${s.attempts}).`);
      if (R.afterNoAnswer(s.attempts) === "retry") {
        s.status = "retry";
        s.nextDue = addBusinessHours(this.now, R.POLICY.supplierRetryBusinessHours);
        this.line("RULE", `Retry ${s.name} at ${stamp(s.nextDue)}.`);
      } else {
        s.status = "dropped";
        s.reason = `no answer after ${s.attempts} attempts`;
        this.line("RULE", `Drop ${s.name}: ${s.reason}.`);
      }
      return;
    }
    this.line("MOCK", `Called ${s.name}: answered.`, r.transcript);

    const unk = { value: "unknown" as const, evidence: null };
    const none = { value: null, evidence: null };
    const raw = await this.read("supplier call", SupplierSchema, P.supplier, r.transcript, r.stub, {
      taking_new_medicare_patients: unk,
      k0001_in_stock: unk,
      accepts_assignment: unk,
      delivers_to_patient_area: unk,
      earliest_delivery_business_days: none,
      monthly_approved_amount: none,
      patient_monthly_share: none,
    });
    const keys = Object.keys(raw) as (keyof R.SupplierFacts)[];
    const facts = Object.fromEntries(keys.map((k) => [k, R.verifyFact(raw[k] as R.Fact<R.YesNo | number | null>, r.transcript)])) as R.SupplierFacts;
    const show = (k: keyof R.SupplierFacts) => String(facts[k].value);
    this.line(
      "LLM",
      `Read call → new Medicare pts: ${show("taking_new_medicare_patients")}, K0001: ${show("k0001_in_stock")}, assignment: ${show("accepts_assignment")}, ` +
        `area: ${show("delivers_to_patient_area")}, delivery days: ${show("earliest_delivery_business_days")}, her share/mo: ${show("patient_monthly_share")}`,
      keys.filter((k) => facts[k].evidence).map((k) => `${k}: "${facts[k].evidence}"`).join("\n"),
    );
    const rejected = keys.filter((k) => raw[k].value !== facts[k].value);
    if (rejected.length) this.line("RULE", `Evidence check: quote not found in transcript for ${rejected.join(", ")} → treated as unknown.`);

    s.facts = facts;
    const v = R.qualify(facts);
    if (v.verdict === "qualified") {
      s.status = "qualified";
      this.line("RULE", `${s.name} QUALIFIED: delivers ${show("earliest_delivery_business_days")} business days after a signed order; her share $${facts.patient_monthly_share.value!.toFixed(2)}/month as quoted.`);
      await this.tryMatch();
    } else if (v.verdict === "disqualified") {
      s.status = "disqualified";
      s.reason = v.reason;
      this.line("RULE", `${s.name} can't serve her: ${v.reason}. Next on the list.`);
    } else {
      s.unclear++;
      if (R.afterUnclear(s.unclear) === "recall") {
        s.status = "retry";
        s.nextDue = addBusinessHours(this.now, R.POLICY.supplierRetryBusinessHours);
        this.line("RULE", `${s.name}: unclear on ${v.missing.join(", ")} → call back at ${stamp(s.nextDue)}.`);
      } else {
        s.status = "dropped";
        s.reason = `still unclear after 2 calls (${v.missing.join(", ")})`;
        this.line("RULE", `Drop ${s.name}: ${s.reason}.`);
      }
    }
  }

  private async suppliersExhausted() {
    this.supplierLoop = "done";
    const n = this.candidates().length;
    if (n === 0 && this.match.status === "waiting") {
      this.match.status = "escalated";
      return this.escalate(
        "No supplier in the directory can serve her",
        "Find a supplier outside the 12-name directory, or reach the ones that never answered by another channel.",
      );
    }
    this.line("RULE", `Supplier list exhausted with ${n} untried qualified supplier(s).`);
    await this.tryMatch();
  }

  // ================= written-order loop =================

  private requestOrder() {
    const r = this.world.sendOrderRequest();
    this.order.requestsSent++;
    this.line(
      "MOCK",
      `Faxed written-order request #${this.order.requestsSent} to ${PCP}: K0001 standard manual wheelchair, SWO fields pre-filled for Dr. Chen to sign.` +
        (r.lost ? " (hidden fact, unseen by the system: the office never receives it)" : ""),
    );
  }

  private async orderCheck() {
    if (this.order.status !== "requested" || this.order.docsReceived > 0) return;
    const sched = R.POLICY.orderNudgeScheduleBusinessDays;
    this.order.checks++;
    const { transcript, stub } = await this.world.callOffice(this.now, ASK_OFFICE);
    this.line("MOCK", `Called ${PCP} (follow-up ${this.order.checks} of ${sched.length}).`, transcript);
    const f = await this.read("office call", OfficeSchema, P.office, transcript, stub, { order_request_received: "unknown", order_signed: "unknown", evidence: null });
    const ok = R.quoteIsInText(f.evidence, transcript);
    const received = ok ? f.order_request_received : "unknown";
    const signed = ok ? f.order_signed : "unknown";
    this.line("LLM", `Read call → request received: ${received}, signed: ${signed}`, ok ? `evidence: "${f.evidence}"` : "evidence not found in transcript → unknown");

    if (signed === "yes") {
      this.line("RULE", "Office says it's signed and faxing it back. Wait up to 4 business hours for the fax.");
      this.at(addBusinessHours(this.now, 4), () => this.orderFaxDeadline());
      return;
    }
    if (received === "no") {
      this.line("RULE", "Office never got the request → resend it now.");
      this.requestOrder();
    } else {
      this.line("RULE", "Request is with the office but unsigned → nudge logged.");
    }
    if (this.order.checks >= sched.length) return this.escalateOrder();
    const next = addBusinessDays(this.now, sched[this.order.checks]);
    this.line("RULE", `Next follow-up ${stamp(next)}.`);
    this.at(next, () => this.orderCheck());
  }

  private async orderFaxDeadline() {
    if (this.order.docsReceived > 0) return;
    this.line("RULE", "Promised fax never arrived.");
    if (this.order.checks >= R.POLICY.orderNudgeScheduleBusinessDays.length) return this.escalateOrder();
    await this.orderCheck();
  }

  private escalateOrder() {
    this.order.status = "escalated";
    return this.escalate(
      `Written order still not in hand after ${this.order.checks} follow-ups and ${this.order.requestsSent} faxes over ~5 business days`,
      "Call Sunrise Family Medicine yourself: get a direct fax number or portal, or ask Eleanor to call her doctor's office. Suppliers are lined up and waiting.",
    );
  }

  private async onOrderDocument(text: string, stub: R.OrderFacts) {
    this.order.docsReceived++;
    this.line("MOCK", `Fax received from ${CASE.pcp.practice}: signed order (version ${this.order.docsReceived}).`, text);
    const f = await this.read("order document", OrderSchema, P.order, text, stub, {
      patient_name: null,
      order_date: null,
      item_description: null,
      hcpcs_code: null,
      quantity: null,
      practitioner_name: null,
      practitioner_npi: null,
      signed: "unknown",
    });
    // Codes the claim depends on must literally appear in the document.
    if (f.hcpcs_code && !text.toUpperCase().includes(f.hcpcs_code.toUpperCase())) f.hcpcs_code = null;
    if (f.practitioner_npi && !text.includes(f.practitioner_npi)) f.practitioner_npi = null;
    this.line("LLM", `Read order → ${f.hcpcs_code ?? "?"} "${f.item_description ?? "?"}", qty ${f.quantity ?? "?"}, NPI ${f.practitioner_npi ?? "?"}, signed: ${f.signed}`);

    const problems = R.validateOrder(f, { patient: CASE.patient.name, hcpcs: CASE.equipment.hcpcs });
    if (!problems.length) {
      this.order.status = "valid";
      this.order.code = f.hcpcs_code!.toUpperCase();
      this.line("RULE", "Order valid: every standard-written-order element present and the item is K0001.");
      return this.tryMatch();
    }
    this.order.wrongVersions++;
    this.line("RULE", `Order rejected before it reaches a claim: ${problems.join("; ")}.`);
    if (this.order.wrongVersions >= R.POLICY.orderMaxWrongVersions) {
      this.order.status = "escalated";
      return this.escalate(`Order came back wrong ${this.order.wrongVersions} times (${problems.join("; ")})`, "Talk to Dr. Chen's office directly about the correct item and code.");
    }
    const t = await this.world.requestCorrection(this.now, problems.join("; "));
    this.line("MOCK", `Faxed a correction request to ${PCP} and called to flag it.`, t);
    const seen = this.order.docsReceived;
    this.at(addBusinessDays(this.now, 1), async () => {
      if (this.order.status !== "requested" || this.order.docsReceived > seen) return;
      this.order.status = "escalated";
      await this.escalate("PCP office did not send a corrected order within 1 business day", `Ask Dr. Chen's office to fix: ${problems.join("; ")}.`);
    });
  }

  // ================= match + scheduling =================

  private async tryMatch() {
    if (this.order.status !== "valid" || this.match.status !== "waiting") return;
    const [pick, ...rest] = this.candidates();
    if (!pick) return; // supplier loop is still working (or already escalated)
    this.match.status = "handed_off";
    this.match.supplier = pick.id;
    this.match.tried.push(pick.id);
    this.line("RULE", `Match: valid ${this.order.code} order + ${pick.name} (soonest delivery, ${pick.days} business days). Backup: ${rest[0]?.name ?? "none"}.`);
    const t = await this.world.handOff(pick.id, this.now, this.order.code!);
    this.line("MOCK", `Faxed the signed order to ${pick.name} and called to schedule.`, t);
    const id = pick.id;
    this.at(addBusinessHours(this.now, R.POLICY.supplierConfirmWithinBusinessHours), () => this.supplierDeadline(id));
  }

  private async supplierDeadline(id: number): Promise<void> {
    if (this.match.supplier !== id || this.match.status !== "handed_off") return;
    const s = this.suppliers[id - 1];
    this.line("RULE", `${s.name} said yes but gave no delivery date within 1 business day → call them.`);
    const r = await this.world.checkOnSupplier(id);
    if (r.answered && !this.match.checked.includes(id)) {
      this.match.checked.push(id);
      this.line("MOCK", `${s.name} answered: still scheduling.`);
      this.at(addBusinessHours(this.now, R.POLICY.supplierConfirmWithinBusinessHours), () => this.supplierDeadline(id));
      return;
    }
    this.line("MOCK", `Called ${s.name}: no answer.`);
    s.status = "silent";
    s.reason = "agreed to deliver, then went silent";
    this.match.status = "waiting";
    this.match.supplier = null;
    this.line("RULE", `Drop ${s.name} (${s.reason}) → switch to backup.`);
    if (this.candidates().length) return this.tryMatch();
    if (this.suppliers.some((x) => x.status === "not_called" || x.status === "retry")) {
      this.line("RULE", "No backup left → back to the supplier list.");
      this.supplierLoop = "running";
      return this.supplierTick();
    }
    this.match.status = "escalated";
    return this.escalate("Chosen supplier went silent and no backup is left", "Find another supplier or reach this one by another channel.");
  }

  private async onSupplierCallback(id: number, transcript: string, stub: SchedulingStub) {
    const s = this.suppliers[id - 1];
    this.line("MOCK", `Inbound call from ${s.name}.`, transcript);
    if (this.match.supplier !== id || this.match.status !== "handed_off") return this.line("RULE", `Ignore: ${s.name} is no longer the active supplier.`);
    const f = await this.read("supplier callback", SchedSchema, P.sched(longDate(this.now)), transcript, stub, { delivery_date: null, billing_code: null, evidence: null });
    const date =
      f.delivery_date && /^\d{4}-\d{2}-\d{2}$/.test(f.delivery_date) && R.quoteIsInText(f.evidence, transcript) && R.numbersIn(f.evidence!).includes(Number(f.delivery_date.slice(8)))
        ? f.delivery_date
        : null;
    const code = f.billing_code && transcript.toUpperCase().includes(f.billing_code.toUpperCase()) ? f.billing_code : null;
    this.line("LLM", `Read call → delivery date: ${date ?? "unclear"}, billing code: ${code ?? "unclear"}`, f.evidence ? `evidence: "${f.evidence}"` : undefined);

    if (!R.claimCodeMatches(this.order.code!, code)) {
      this.match.status = "escalated";
      return this.escalate(`Supplier's billing code (${code ?? "unclear"}) does not match the signed order (${this.order.code})`, "Confirm the code with the supplier before delivery; a mismatch gets the claim denied.");
    }
    if (!date) {
      this.match.status = "escalated";
      return this.escalate("Could not confirm a delivery date from the supplier's call", `Call ${s.name} and confirm the date.`);
    }
    this.match.status = "scheduled";
    this.match.deliveryDate = date;
    const when = new Date(`${date}T13:00:00Z`);
    this.line("RULE", `Delivery booked: ${longDate(when)} with ${s.name}. Claim code ${code} matches the signed order.`);
    this.at(when, () => this.deliver(id));
    await this.sendPatient("delivery_booked", true);
  }

  private async deliver(id: number) {
    if (!this.patient.confirmed) {
      this.line("RULE", "Delivery day, but Eleanor never confirmed she'll be home. Not marking delivered; this is on the human's list.");
      return;
    }
    this.line("MOCK", this.world.deliver(id));
    this.match.status = "delivered";
    await this.sendPatient("delivered", false);
    this.outcome = "delivered";
    this.line("RULE", `Case closed: delivered. Claim for ${this.order.code} goes to Medicare with the signed order (submission itself not built).`);
  }

  // ================= patient loop =================

  private patientFacts(kind: PatientKind): { facts: Record<string, unknown>; template: string } {
    const s = this.match.supplier ? this.suppliers[this.match.supplier - 1] : null;
    const share = s?.facts?.patient_monthly_share.value ?? null;
    const date = this.match.deliveryDate ? longDate(new Date(`${this.match.deliveryDate}T12:00:00Z`)) : null;
    const base = { patient_first_name: "Eleanor", from: "Care Loop" };
    const booked = { ...base, supplier: s?.name, delivery_date: date, ...(share !== null ? R.patientCost(share) : {}) };
    const reply = "Reply YES if you will be home that day.";
    switch (kind) {
      case "intro":
        return {
          facts: { ...base, doctor: "Dr. Chen", item: "standard manual wheelchair", status: "We asked Dr. Chen's office for the written order and are calling suppliers.", her_action: "Nothing yet." },
          template: "Hi Eleanor, this is Care Loop. We're getting your wheelchair set up: we asked Dr. Chen's office for the written order and we're calling suppliers now. You don't need to do anything yet. We'll text you when delivery is booked.",
        };
      case "delivery_booked":
        return {
          facts: { ...booked, reply_needed: reply },
          template: `Hi Eleanor, good news: ${s?.name} will bring your wheelchair on ${date}. Medicare pays most of it. Your share is about $${share?.toFixed(2)} a month while you rent it, plus any of your Part B deductible you haven't met this year. ${reply}`,
        };
      case "follow_up":
        return {
          facts: { ...booked, reply_needed: reply },
          template: `Hi Eleanor, just checking you saw our message: ${s?.name} is bringing your wheelchair on ${date}. ${reply}`,
        };
      case "explain_cost":
        return {
          facts: { ...booked, medicare_pays_percent: 80, patient_pays_percent: 20, supplemental_plan: "none", reply_needed: reply },
          template: `Good question, Eleanor. Medicare Part B pays 80% of the approved rental and you pay the other 20%, which is $${share?.toFixed(2)} a month. You don't have a supplemental plan to cover that part. If any of your Part B deductible is left this year, that comes first. ${reply}`,
        };
      case "delivered":
        return {
          facts: { ...base, supplier: s?.name, status: "delivered" },
          template: `Hi Eleanor, ${s?.name} has delivered your wheelchair. ${s?.name} will bill Medicare, and you'll get a bill for your share. Text us any time if something isn't right.`,
        };
    }
  }

  private async writeGuarded(kind: PatientKind, facts: Record<string, unknown>, template: string) {
    for (let i = 0; i < 2; i++) {
      const text = await write(P.sms, `Message type: ${kind}\nFacts (JSON): ${JSON.stringify(facts)}`, () => template);
      const stray = R.strayNumbers(text, facts);
      if (!stray.length) {
        this.line("LLM", `Wrote SMS (${kind}); number guard passed.`);
        return text;
      }
      this.line("RULE", `Number guard rejected the SMS: ${stray.join(", ")} not in the facts.`, text);
    }
    this.line("RULE", "Falling back to the fixed template.");
    return template;
  }

  private async sendPatient(kind: PatientKind, asksReply: boolean) {
    const { facts, template } = this.patientFacts(kind);
    const text = await this.writeGuarded(kind, facts, template);
    this.patient.sms.push({ at: stamp(this.now), kind, text });
    this.line("MOCK", `SMS to Eleanor (${kind}).`, text);
    this.world.textPatient(this.now, asksReply);
    if (!asksReply) return;
    const id = ++this.askSeq;
    this.waitingFor = id;
    this.at(addBusinessHours(this.now, R.POLICY.patientRetryBusinessHours), () => this.patientNoReply(id));
  }

  private async patientNoReply(id: number) {
    if (this.waitingFor !== id) return;
    this.patient.unanswered++;
    if (this.patient.unanswered >= R.POLICY.patientMaxUnanswered) {
      this.waitingFor = null;
      return this.escalate(
        `Eleanor has not replied to ${this.patient.unanswered} texts since delivery was booked`,
        "Call Eleanor. She may be confused about cost or unreachable by text; confirm she'll be home for delivery.",
      );
    }
    this.line("RULE", `No reply from Eleanor in ${R.POLICY.patientRetryBusinessHours} business hours (${this.patient.unanswered}/${R.POLICY.patientMaxUnanswered}) → follow up.`);
    await this.sendPatient("follow_up", true);
  }

  private async onPatientReply(text: string, stub: R.ReplyIntent) {
    this.waitingFor = null;
    this.patient.unanswered = 0;
    this.line("MOCK", "SMS from Eleanor.", text);
    const { intent } = await this.read("patient reply", ReplySchema, P.reply, text, { intent: stub }, { intent: "other" });
    const action = R.REPLY_ACTION[intent];
    this.line("LLM", `Classified reply → ${intent}`);
    this.line("RULE", `${intent} → ${action}`);
    if (action === "mark_confirmed") {
      this.patient.confirmed = true;
      return;
    }
    if (action === "explain_cost") return this.sendPatient("explain_cost", true);
    return this.escalate(
      intent === "medical_or_distress" ? "URGENT: Eleanor's reply suggests a medical problem or distress" : `Eleanor's reply needs a person (${intent})`,
      `Call Eleanor now. Her text: "${text}"`,
    );
  }

  // ================= escalation =================

  stateSummary() {
    const sup = this.match.supplier ? this.suppliers[this.match.supplier - 1].name : null;
    return {
      order: this.order,
      active_supplier: sup,
      qualified: this.suppliers.filter((s) => s.status === "qualified").map((s) => s.name),
      delivery_date: this.match.deliveryDate,
      patient_confirmed: this.patient.confirmed,
    };
  }

  private async escalate(reason: string, needed: string) {
    const recent = this.log.slice(-25).map((l) => fmtLine(l, false)).join("\n");
    const stub = `What happened: ${reason}.\nWhat we need from you: ${needed}\nCase state: ${JSON.stringify(this.stateSummary())}\nRecent log:\n${recent}`;
    const brief = await write(
      P.brief,
      `Patient: ${CASE.patient.name}, ${CASE.patient.age}, ${CASE.coverage}, needs ${CASE.equipment.description} (${CASE.equipment.hcpcs}). PCP: ${CASE.pcp.name}, ${PCP}.\n` +
        `Reason for escalation: ${reason}\nNeeded from a person: ${needed}\nCase state: ${JSON.stringify(this.stateSummary())}\nEvent log (oldest first):\n${recent}`,
      () => stub,
    );
    this.escalations.push({ at: stamp(this.now), reason, needed, brief });
    this.line("HUMAN", `Escalated to the care-advocate inbox: ${reason}. Unblocked loops keep running.`, brief);
  }

  snapshot() {
    return {
      scenario: this.scenario.name,
      outcome: this.outcome,
      ended_at: stamp(this.now),
      escalations: this.escalations,
      order: this.order,
      match: this.match,
      patient: this.patient,
      suppliers: this.suppliers.map(({ nextDue: _n, ...s }) => s),
    };
  }
}
