// Case engine. Deterministic state + a timer queue on the simulated clock.
// Three loops run side by side (suppliers, written order, patient) and meet at
// the match. Every branch below is a rule; the LLM is only called through
// `read` (text -> facts, then checked) and `write` (facts -> text, then guarded).

import { z } from "zod";
import { START, nextOpen, addBusinessHours, addBusinessDays, addMinutes, stamp, longDate } from "./clock.ts";
import { SUPPLIERS, CASE } from "./data.ts";
import { extract, write } from "./llm.ts";
import { MockWorld, type Scenario, type SchedulingStub } from "./mock.ts";
import {
  POLICY,
  REPLY_ACTION,
  afterNoAnswer,
  afterUnclear,
  claimCodeMatches,
  deliveryDateIsBacked,
  hasSignature,
  patientCost,
  qualify,
  quoteIsInText,
  rankSuppliers,
  strayNumbers,
  theirWords,
  validateOrder,
  verifyFact,
  type Fact,
  type OrderFacts,
  type ReplyIntent,
  type SupplierFacts,
  type YesNo,
} from "./rules.ts";

export type Tag = "RULE" | "LLM" | "MOCK" | "HUMAN";
export type LogLine = { at: Date; tag: Tag; text: string; detail?: string };

export const fmtLine = (l: LogLine, withDetail = true) =>
  `${stamp(l.at)} [${l.tag}] ${l.text}` +
  (withDetail && l.detail ? "\n" + l.detail.split("\n").map((s) => "        │ " + s).join("\n") : "");

/** A short, log-friendly form of an error. */
const errorText = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 80);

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

const yesNoField = z.object({ value: z.enum(["yes", "no", "unknown"]), evidence: z.string().nullable() });
const numberField = z.object({ value: z.number().nullable(), evidence: z.string().nullable() });
const SupplierSchema = z.object({
  taking_new_medicare_patients: yesNoField,
  k0001_in_stock: yesNoField,
  accepts_assignment: yesNoField,
  delivers_to_patient_area: yesNoField,
  earliest_delivery_business_days: numberField,
  monthly_approved_amount: numberField,
  patient_monthly_share: numberField,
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

const DONT_GUESS = "Do not infer or guess. If the text does not clearly say it, use \"unknown\" (or null) and evidence null.";
const PROMPTS = {
  supplier:
    "You read a phone call between Care Loop and a DME supplier about a Medicare patient who needs a standard manual wheelchair (K0001). " +
    "For each field give value and evidence. evidence must be a short verbatim quote of the supplier rep's own words that supports the value. " +
    "earliest_delivery_business_days is a number of business days. monthly_approved_amount and patient_monthly_share are dollars per month as the rep stated them. " +
    DONT_GUESS,
  office:
    "You read a phone call with a doctor's office front desk about a faxed written-order request. order_request_received: did the office say they have the request? " +
    "order_signed: did they say the doctor has signed it? evidence: a short verbatim quote of the front desk's words. " +
    DONT_GUESS,
  order:
    "Extract fields from this faxed DME order exactly as written. order_date as YYYY-MM-DD. hcpcs_code exactly as written. " +
    "signed is yes only if there is a practitioner signature. Do not correct anything. " +
    DONT_GUESS,
  sched: (now: Date) =>
    `Today is ${longDate(now)} (${now.toISOString().slice(0, 10)}). Read this call from a DME supplier. delivery_date: the delivery date they gave, as YYYY-MM-DD. ` +
    "billing_code: the HCPCS code they said they will bill. evidence: the verbatim sentence that states the date. " +
    DONT_GUESS,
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
  facts?: SupplierFacts;
};
type PatientKind = "intro" | "delivery_booked" | "follow_up" | "explain_cost" | "delivered";
/**
 * Texts that carry her money or her delivery date go out from a fixed template.
 * The number guard can't tell "$20" (a real number, wrong place) from "$5.68", or
 * catch "your plan covers the rest" in words, so the model doesn't write these.
 */
const TEMPLATE_ONLY: PatientKind[] = ["delivery_booked", "follow_up", "explain_cost"];
type TimedEvent = { at: Date; seq: number; label: string; fn: () => unknown };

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
  private queue: TimedEvent[] = [];
  private seq = 0;
  private world: MockWorld;

  constructor(
    public scenario: Scenario,
    private onLine: (l: LogLine) => void = () => {},
  ) {
    this.world = new MockWorld(scenario, {
      at: (when, label, fn) => this.at(when, label, fn),
      orderDocument: (t, stub) => this.onOrderDocument(t, stub),
      supplierCallback: (id, t, stub) => this.onSupplierCallback(id, t, stub),
      patientReply: (t, stub) => this.onPatientReply(t, stub),
    });
  }

  /** Schedule `fn` at `when`. The label names the step if it fails. */
  private at(when: Date, label: string, fn: () => unknown) {
    this.queue.push({ at: when, seq: this.seq++, label, fn });
  }
  private line(tag: Tag, text: string, detail?: string) {
    const l = { at: this.now, tag, text, detail };
    this.log.push(l);
    this.onLine(l);
  }

  async run() {
    const opening = nextOpen(START);
    this.now = opening;
    this.line("RULE", `Case opened: ${CASE.patient.name}, ${CASE.patient.age}, ${CASE.coverage}. Needs ${CASE.equipment.description} (${CASE.equipment.hcpcs}). ${CASE.status}.`);

    // Start the three loops at opening time.
    this.at(opening, "fax the order request", () => {
      this.requestOrder();
      this.at(addBusinessDays(this.now, POLICY.orderNudgeScheduleBusinessDays[0]), "order follow-up", () => this.orderCheck());
    });
    this.at(opening, "intro text", () => this.sendPatient("intro", false));
    this.at(opening, "supplier calls", () => this.supplierTick());

    // Run events in time order (ties: first queued, first run), one at a time.
    const giveUpAt = addBusinessDays(opening, POLICY.caseMaxBusinessDays);
    let outOfTime = false;
    while (this.queue.length && this.outcome === "open") {
      this.queue.sort((a, b) => a.at.getTime() - b.at.getTime() || a.seq - b.seq);
      const event = this.queue.shift()!;
      if (event.at > giveUpAt) {
        outOfTime = true;
        break;
      }
      this.now = event.at;
      try {
        await event.fn();
      } catch (e) {
        // One failed step must not take the whole case down; a person picks it up.
        // The stack goes in the log so a bug here is visible, not just an escalation.
        this.line("RULE", `Step "${event.label}" threw an error.`, (e as Error)?.stack ?? String(e));
        await this.escalate(`Step "${event.label}" failed with an error (${errorText(e)})`, "Check the log for the step that failed and finish it by hand.");
      }
    }
    // Running out of time with steps still scheduled must reach a person, not end quietly.
    if (outOfTime && this.outcome === "open") {
      this.now = giveUpAt;
      await this.escalate(
        `Case still open after ${POLICY.caseMaxBusinessDays} business days, with automatic steps still scheduled`,
        "Review the case log and decide the next step; the system has stopped working this case.",
      );
    }
    if (this.outcome === "open")
      this.line("RULE", `No automatic work left. Case waits on a person (${this.escalations.length} item(s) in the care-advocate inbox).`);
  }

  /**
   * LLM extraction, or null if the model fails. Callers treat null as "we couldn't
   * read it", never as an answer: a failed read must not look like a wrong order
   * or an unclear supplier.
   */
  private async read<S extends z.ZodType>(what: string, schema: S, system: string, text: string, stub: z.infer<S>): Promise<z.infer<S> | null> {
    try {
      return await extract(schema, system, text, () => stub);
    } catch (e) {
      this.line("RULE", `Could not read the ${what} (${errorText(e)}).`);
      return null;
    }
  }

  // ================= supplier loop =================

  private candidates() {
    return rankSuppliers(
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
    if (next.nextDue > this.now) return this.at(nextOpen(next.nextDue), "supplier calls", () => this.supplierTick());

    await this.callSupplier(next);

    const wanted = this.match.tried.length ? 1 : POLICY.qualifiedSuppliersWanted;
    const ready = this.candidates();
    if (ready.length >= wanted) {
      this.supplierLoop = "done";
      this.line("RULE", `Supplier loop done: ${ready.map((s) => s.name).join(" + ")} qualified${wanted > 1 ? " (primary + live backup)" : ""}. Stop calling.`);
      return;
    }
    this.at(nextOpen(addMinutes(this.now, POLICY.supplierCallMinutes)), "supplier calls", () => this.supplierTick());
  }

  private async callSupplier(s: SupplierState) {
    s.attempts++;
    const call = await this.world.callSupplier(s.id, SUPPLIER_SCRIPT);
    if (!call.answered) {
      this.line("MOCK", `Called ${s.name} ${SUPPLIERS[s.id - 1].phone}: no answer (attempt ${s.attempts}).`);
      return this.retryOrDrop(s, "no answer");
    }
    this.line("MOCK", `Called ${s.name}: answered.`, call.transcript);

    // The model reads the call; then every fact must prove itself against what the rep said.
    const raw = await this.read("supplier call", SupplierSchema, PROMPTS.supplier, call.transcript, call.stub);
    // Our failure, not the supplier's: retry like a missed call, don't count it as unclear.
    if (!raw) return this.retryOrDrop(s, "call could not be read");
    const repSaid = theirWords(call.transcript);
    const keys = Object.keys(raw) as (keyof SupplierFacts)[];
    const facts = Object.fromEntries(
      keys.map((k) => [k, verifyFact(raw[k] as Fact<YesNo | number | null>, repSaid, SUPPLIER_SCRIPT.join("\n"))]),
    ) as SupplierFacts;
    const show = (k: keyof SupplierFacts) => String(facts[k].value);
    this.line(
      "LLM",
      `Read call → new Medicare pts: ${show("taking_new_medicare_patients")}, K0001: ${show("k0001_in_stock")}, assignment: ${show("accepts_assignment")}, ` +
        `area: ${show("delivers_to_patient_area")}, delivery days: ${show("earliest_delivery_business_days")}, her share/mo: ${show("patient_monthly_share")}`,
      keys.filter((k) => facts[k].evidence).map((k) => `${k}: "${facts[k].evidence}"`).join("\n"),
    );
    const rejected = keys.filter((k) => raw[k].value !== facts[k].value);
    if (rejected.length) this.line("RULE", `Evidence check: quote not found in the rep's words for ${rejected.join(", ")} → treated as unknown.`);

    s.facts = facts;
    const result = qualify(facts);
    if (result.verdict === "qualified") {
      s.status = "qualified";
      this.line("RULE", `${s.name} QUALIFIED: delivers ${show("earliest_delivery_business_days")} business days after a signed order; her share $${facts.patient_monthly_share.value!.toFixed(2)}/month as quoted.`);
      await this.tryMatch();
    } else if (result.verdict === "disqualified") {
      s.status = "disqualified";
      s.reason = result.reason;
      this.line("RULE", `${s.name} can't serve her: ${result.reason}. Next on the list.`);
    } else {
      s.unclear++;
      if (afterUnclear(s.unclear) === "recall") {
        s.status = "retry";
        s.nextDue = addBusinessHours(this.now, POLICY.supplierRetryBusinessHours);
        this.line("RULE", `${s.name}: unclear on ${result.missing.join(", ")} → call back at ${stamp(s.nextDue)}.`);
      } else {
        s.status = "dropped";
        s.reason = `still unclear after 2 calls (${result.missing.join(", ")})`;
        this.line("RULE", `Drop ${s.name}: ${s.reason}.`);
      }
    }
  }

  /** After a call that gave us nothing (no answer, or we couldn't read it): try again later, or give up. */
  private retryOrDrop(s: SupplierState, why: string) {
    if (afterNoAnswer(s.attempts) === "retry") {
      s.status = "retry";
      s.nextDue = addBusinessHours(this.now, POLICY.supplierRetryBusinessHours);
      this.line("RULE", `Retry ${s.name} at ${stamp(s.nextDue)}.`);
    } else {
      s.status = "dropped";
      s.reason = `${why} after ${s.attempts} attempts`;
      this.line("RULE", `Drop ${s.name}: ${s.reason}.`);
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
    const fax = this.world.sendOrderRequest();
    this.order.requestsSent++;
    this.line(
      "MOCK",
      `Faxed written-order request #${this.order.requestsSent} to ${PCP}: K0001 standard manual wheelchair, SWO fields pre-filled for Dr. Chen to sign.` +
        (fax.lost ? " (hidden fact, unseen by the system: the office never receives it)" : ""),
    );
  }

  private async orderCheck() {
    if (this.order.status !== "requested" || this.order.docsReceived > 0) return;
    const sched = POLICY.orderNudgeScheduleBusinessDays;
    this.order.checks++;
    const { transcript, stub } = await this.world.callOffice(this.now, ASK_OFFICE);
    this.line("MOCK", `Called ${PCP} (follow-up ${this.order.checks} of ${sched.length}).`, transcript);
    const reply = (await this.read("office call", OfficeSchema, PROMPTS.office, transcript, stub)) ?? { order_request_received: "unknown", order_signed: "unknown", evidence: null };
    const quoteFound = quoteIsInText(reply.evidence, theirWords(transcript)) && !quoteIsInText(reply.evidence, ASK_OFFICE);
    const received = quoteFound ? reply.order_request_received : "unknown";
    const signed = quoteFound ? reply.order_signed : "unknown";
    this.line("LLM", `Read call → request received: ${received}, signed: ${signed}`, quoteFound ? `evidence: "${reply.evidence}"` : "evidence not found in transcript → unknown");

    if (signed === "yes") {
      this.line("RULE", "Office says it's signed and faxing it back. Wait up to 4 business hours for the fax.");
      this.at(addBusinessHours(this.now, 4), "promised fax deadline", () => this.orderFaxDeadline());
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
    this.at(next, "order follow-up", () => this.orderCheck());
  }

  private async orderFaxDeadline() {
    if (this.order.docsReceived > 0) return;
    this.line("RULE", "Promised fax never arrived.");
    if (this.order.checks >= POLICY.orderNudgeScheduleBusinessDays.length) return this.escalateOrder();
    await this.orderCheck();
  }

  private escalateOrder() {
    this.order.status = "escalated";
    return this.escalate(
      `Written order still not in hand after ${this.order.checks} follow-ups and ${this.order.requestsSent} faxes over ~5 business days`,
      "Call Sunrise Family Medicine yourself: get a direct fax number or portal, or ask Eleanor to call her doctor's office. Suppliers are lined up and waiting.",
    );
  }

  private async onOrderDocument(text: string, stub: OrderFacts) {
    this.order.docsReceived++;
    this.line("MOCK", `Fax received from ${CASE.pcp.practice}: signed order (version ${this.order.docsReceived}).`, text);
    const doc = await this.read("order document", OrderSchema, PROMPTS.order, text, stub);
    if (!doc) {
      // Asking the office to "correct" an order we couldn't read would be wrong; a person reads it.
      this.order.status = "escalated";
      return this.escalate("Could not read the faxed order", "Read the fax in the log and check it against a K0001 standard written order.");
    }
    // Codes the claim depends on must literally appear in the document.
    if (doc.hcpcs_code && !text.toUpperCase().includes(doc.hcpcs_code.toUpperCase())) doc.hcpcs_code = null;
    if (doc.practitioner_npi && !text.includes(doc.practitioner_npi)) doc.practitioner_npi = null;
    if (doc.signed === "yes" && !hasSignature(text)) doc.signed = "unknown";
    this.line("LLM", `Read order → ${doc.hcpcs_code ?? "?"} "${doc.item_description ?? "?"}", qty ${doc.quantity ?? "?"}, NPI ${doc.practitioner_npi ?? "?"}, signed: ${doc.signed}`);

    const problems = validateOrder(doc, { patient: CASE.patient.name, hcpcs: CASE.equipment.hcpcs });
    if (!problems.length) {
      this.order.status = "valid";
      this.order.code = doc.hcpcs_code!.toUpperCase();
      this.line("RULE", "Order valid: every standard-written-order element present and the item is K0001.");
      return this.tryMatch();
    }
    this.order.wrongVersions++;
    this.line("RULE", `Order rejected before it reaches a claim: ${problems.join("; ")}.`);
    if (this.order.wrongVersions >= POLICY.orderMaxWrongVersions) {
      this.order.status = "escalated";
      return this.escalate(`Order came back wrong ${this.order.wrongVersions} times (${problems.join("; ")})`, "Talk to Dr. Chen's office directly about the correct item and code.");
    }
    const transcript = await this.world.requestCorrection(this.now, problems.join("; "));
    this.line("MOCK", `Faxed a correction request to ${PCP} and called to flag it.`, transcript);
    const seen = this.order.docsReceived;
    this.at(addBusinessDays(this.now, 1), "corrected order deadline", async () => {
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
    const transcript = await this.world.handOff(pick.id, this.now, this.order.code!);
    this.line("MOCK", `Faxed the signed order to ${pick.name} and called to schedule.`, transcript);
    const id = pick.id;
    this.at(addBusinessHours(this.now, POLICY.supplierConfirmWithinBusinessHours), "delivery date deadline", () => this.supplierDeadline(id));
  }

  private async supplierDeadline(id: number): Promise<void> {
    if (this.match.supplier !== id || this.match.status !== "handed_off") return;
    const s = this.suppliers[id - 1];
    this.line("RULE", `${s.name} said yes but gave no delivery date within 1 business day → call them.`);
    const check = await this.world.checkOnSupplier(id);
    if (check.answered && !this.match.checked.includes(id)) {
      this.match.checked.push(id);
      this.line("MOCK", `${s.name} answered: still scheduling.`);
      this.at(addBusinessHours(this.now, POLICY.supplierConfirmWithinBusinessHours), "delivery date deadline", () => this.supplierDeadline(id));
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
    const call = await this.read("supplier callback", SchedSchema, PROMPTS.sched(this.now), transcript, stub);
    if (!call) {
      this.match.status = "escalated";
      return this.escalate(`Could not read ${s.name}'s scheduling call`, `Read the call in the log, or call ${s.name} and confirm the date and billing code.`);
    }

    // Accept the date only if the rep said it, naming its month and day, and it's a plausible weekday.
    const repSaid = theirWords(transcript, false); // they called us; we may not speak at all
    const dateIsBacked = quoteIsInText(call.evidence, repSaid) && deliveryDateIsBacked(call.delivery_date, call.evidence, this.now);
    const date = dateIsBacked ? call.delivery_date : null;
    // Accept the billing code only if the rep actually said it.
    const codeWasSaid = !!call.billing_code && repSaid.toUpperCase().includes(call.billing_code.toUpperCase());
    const code = codeWasSaid ? call.billing_code : null;
    this.line("LLM", `Read call → delivery date: ${date ?? "unclear"}, billing code: ${code ?? "unclear"}`, call.evidence ? `evidence: "${call.evidence}"` : undefined);

    if (!claimCodeMatches(this.order.code!, code)) {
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
    this.at(when, "delivery day", () => this.deliver(id));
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
    const booked = { ...base, supplier: s?.name, delivery_date: date, ...(share !== null ? patientCost(share) : {}) };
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
      let text: string;
      try {
        text = await write(PROMPTS.sms, `Message type: ${kind}\nFacts (JSON): ${JSON.stringify(facts)}`, () => template);
      } catch (e) {
        this.line("RULE", `Could not write the SMS (${errorText(e)}); sending the fixed template.`);
        return template;
      }
      const stray = strayNumbers(text, facts);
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
    let text: string;
    if (TEMPLATE_ONLY.includes(kind)) {
      text = template;
      this.line("RULE", `SMS (${kind}) carries her cost or delivery date → fixed template, no model.`);
    } else {
      text = await this.writeGuarded(kind, facts, template);
    }
    this.patient.sms.push({ at: stamp(this.now), kind, text });
    this.line("MOCK", `SMS to Eleanor (${kind}).`, text);
    this.world.textPatient(this.now, asksReply);
    if (!asksReply) return;
    const id = ++this.askSeq;
    this.waitingFor = id;
    this.at(addBusinessHours(this.now, POLICY.patientRetryBusinessHours), "patient reply deadline", () => this.patientNoReply(id));
  }

  private async patientNoReply(id: number) {
    if (this.waitingFor !== id) return;
    this.patient.unanswered++;
    if (this.patient.unanswered >= POLICY.patientMaxUnanswered) {
      this.waitingFor = null;
      return this.escalate(
        `Eleanor has not replied to ${this.patient.unanswered} texts since delivery was booked`,
        "Call Eleanor. She may be confused about cost or unreachable by text; confirm she'll be home for delivery.",
      );
    }
    this.line("RULE", `No reply from Eleanor in ${POLICY.patientRetryBusinessHours} business hours (${this.patient.unanswered}/${POLICY.patientMaxUnanswered}) → follow up.`);
    await this.sendPatient("follow_up", true);
  }

  private async onPatientReply(text: string, stub: ReplyIntent) {
    this.waitingFor = null;
    this.patient.unanswered = 0;
    this.line("MOCK", "SMS from Eleanor.", text);
    const { intent } = (await this.read("patient reply", ReplySchema, PROMPTS.reply, text, { intent: stub })) ?? { intent: "other" as const };
    const action = REPLY_ACTION[intent];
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
    let brief: string;
    try {
      brief = await write(
        PROMPTS.brief,
        `Patient: ${CASE.patient.name}, ${CASE.patient.age}, ${CASE.coverage}, needs ${CASE.equipment.description} (${CASE.equipment.hcpcs}). PCP: ${CASE.pcp.name}, ${PCP}.\n` +
          `Reason for escalation: ${reason}\nNeeded from a person: ${needed}\nCase state: ${JSON.stringify(this.stateSummary())}\nEvent log (oldest first):\n${recent}`,
        () => stub,
      );
    } catch (e) {
      this.line("RULE", `Could not write the brief (${errorText(e)}); using the plain one.`);
      brief = stub;
    }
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
