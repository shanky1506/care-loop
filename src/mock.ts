// [MOCK] The outside world: suppliers on the phone, the PCP office (phone + fax),
// Eleanor's phone (SMS), and delivery. Each scenario fixes the hidden facts in
// advance, so outcomes are not random. The mock turns those facts into
// realistic unstructured text (with a real LLM, or a template in --offline),
// and the system has to read that text like it would a real call.
//
// Nothing in engine.ts reads a scenario's hidden facts. `stub` values returned
// here exist only so --offline can stand in for the extraction LLM.

import { addBusinessDays, addBusinessHours, addMinutes, longDate } from "./clock.ts";
import { SUPPLIERS, CASE } from "./data.ts";
import { write } from "./llm.ts";
import type { OrderFacts, ReplyIntent, SupplierFacts, YesNo } from "./rules.ts";

export type SupplierTruth = {
  pickup?: boolean[]; // per call attempt; missing entries = picks up
  newPatients?: boolean;
  inStock?: boolean;
  assignment?: boolean;
  servesArea?: boolean;
  deliveryDays?: number;
  approved?: number; // Medicare-approved monthly rental for K0001, as the rep quotes it
  afterYes?: "reliable" | "silent";
};

export type Scenario = {
  name: string;
  description: string;
  suppliers: Record<string, SupplierTruth>; // unlisted suppliers never pick up
  pcp: { lostRequests: number; signOnNudge: number | null; orders: string[] };
  patient: { replies: (ReplyIntent | null)[] };
};

/** What the world can push back into the system (inbound fax, callbacks, texts). */
export type Inbound = {
  at(when: Date, label: string, fn: () => Promise<void>): void;
  orderDocument(text: string, stub: OrderFacts): Promise<void>;
  supplierCallback(id: number, transcript: string, stub: SchedulingStub): Promise<void>;
  patientReply(text: string, stub: ReplyIntent): Promise<void>;
};

export type SchedulingStub = { delivery_date: string | null; billing_code: string | null; evidence: string };
export type OfficeStub = { order_request_received: YesNo; order_signed: YesNo; evidence: string };

const ITEMS: Record<string, string> = {
  K0001: "Standard manual wheelchair",
  K0003: "Lightweight manual wheelchair",
};
const iso = (d: Date) => d.toISOString().slice(0, 10);

/** The model's rewrite of `plain`, or `plain` itself if the model is down (the mock is only a test harness). */
const writeOrPlain = (system: string, prompt: string, plain: string) => write(system, prompt, () => plain).catch(() => plain);

/** Ask the model to dress up a fixed script as a realistic call, keeping every fact. */
async function dressUp(kind: string, lines: string[]): Promise<string> {
  return writeOrPlain(
    "You write realistic, short transcripts of phone calls and texts for a test harness. Keep every fact, number, " +
      "date and code exactly as given; do not add facts. Write every number as digits, exactly as in the script. Light small talk and natural phrasing are fine. " +
      "Label speakers exactly as in the script. Output only the transcript.",
    `${kind}. Script:\n${lines.join("\n")}`,
    lines.join("\n"),
  );
}

export class MockWorld {
  private attempts = new Map<number, number>();
  private faxesSent = 0;
  private faxesReceived = 0;
  private nudgesSinceReceipt = 0;
  private orderVersion = 0;
  private replyIndex = 0;

  constructor(
    private s: Scenario,
    private inbound: Inbound,
  ) {}

  // ---------------- suppliers ----------------

  async callSupplier(id: number, script: string[]): Promise<{ answered: false } | { answered: true; transcript: string; stub: SupplierFacts }> {
    const truth = this.s.suppliers[String(id)];
    const attempt = (this.attempts.get(id) ?? 0) + 1;
    this.attempts.set(id, attempt);
    if (!truth || truth.pickup?.[attempt - 1] === false) return { answered: false };

    const name = SUPPLIERS[id - 1].name;
    const lines = [`Care Loop: ${script[0]}`, `Rep: ${name}, this is Dana.`];
    const answers: Partial<Record<keyof SupplierFacts, string>> = {};
    const say = (field: keyof SupplierFacts | null, question: string, answer: string) => {
      lines.push(`Care Loop: ${question}`, `Rep: ${answer}`);
      if (field) answers[field] = answer;
    };
    const unknown = { value: "unknown" as YesNo, evidence: null };
    const stub: SupplierFacts = {
      taking_new_medicare_patients: unknown,
      k0001_in_stock: unknown,
      accepts_assignment: unknown,
      delivers_to_patient_area: unknown,
      earliest_delivery_business_days: { value: null, evidence: null },
      monthly_approved_amount: { value: null, evidence: null },
      patient_monthly_share: { value: null, evidence: null },
    };
    const askYesNo = (field: keyof SupplierFacts, isYes: boolean, question: string, yes: string, no: string) => {
      say(field, question, isYes ? yes : no);
      (stub as Record<string, unknown>)[field] = { value: isYes ? "yes" : "no", evidence: answers[field]! };
      return isYes;
    };
    // The rep answers in order and the call ends at the first "no".
    const canServe =
      askYesNo("taking_new_medicare_patients", truth.newPatients ?? true, script[1], "Yes, we're taking new Medicare patients.", "Sorry, we're not taking any new Medicare patients right now.") &&
      askYesNo("k0001_in_stock", truth.inStock ?? true, script[2], "Yes, we have standard K0001 chairs in stock.", "We're out of stock on the K0001 standard chairs, backordered for weeks.") &&
      askYesNo("accepts_assignment", truth.assignment ?? true, script[3], "Yes, we accept Medicare assignment.", "No, we don't take assignment, she'd pay us up front.") &&
      askYesNo("delivers_to_patient_area", truth.servesArea ?? true, script[4], "Yes, we deliver all over Chicago.", "No, we only deliver in the north suburbs, not into the city.");
    if (canServe) {
      const days = truth.deliveryDays ?? 3;
      const approved = truth.approved ?? 28.4;
      const share = Math.round(approved * 20) / 100;
      say("earliest_delivery_business_days", script[5], `We can deliver within ${days} business days of getting a signed order.`);
      say(null, script[6], `The Medicare-approved rental is $${approved.toFixed(2)} a month, so her 20 percent is $${share.toFixed(2)} a month.`);
      stub.earliest_delivery_business_days = { value: days, evidence: answers.earliest_delivery_business_days! };
      const costLine = lines[lines.length - 1].slice(5);
      stub.monthly_approved_amount = { value: approved, evidence: costLine };
      stub.patient_monthly_share = { value: share, evidence: costLine };
      lines.push("Care Loop: Thank you. We'll send the signed order as soon as we have it.", "Rep: Sounds good.");
    } else {
      lines.push("Care Loop: Understood, thank you for your time.");
    }
    return { answered: true, transcript: await dressUp(`Phone call to ${name}`, lines), stub };
  }

  /** Handoff: we fax the order and ask them to schedule. What happens next depends on the hidden facts. */
  async handOff(id: number, now: Date, orderCode: string): Promise<string> {
    const t = this.s.suppliers[String(id)] ?? {};
    const name = SUPPLIERS[id - 1].name;
    const transcript = await dressUp(`Phone call to ${name}`, [
      `Care Loop: Hi, this is Care Loop. We just faxed a signed order for ${CASE.patient.name}, ${orderCode} standard manual wheelchair. Can you schedule delivery and call us back with the date?`,
      "Rep: Got it, yes. We'll get her on the schedule and call you back today.",
    ]);
    if ((t.afterYes ?? "reliable") === "reliable") {
      const when = addMinutes(now, 120);
      const date = addBusinessDays(new Date(iso(now) + "T12:00:00Z"), t.deliveryDays ?? 3);
      const lines = [
        `Rep: Hi, this is Dana from ${name} calling back about ${CASE.patient.name}.`,
        `Rep: We have her delivery set for ${longDate(date)}, between 12 and 4.`,
        `Rep: We'll bill Medicare under ${orderCode}, same as the order.`,
      ];
      this.inbound.at(when, `[MOCK] ${name} calls back`, async () =>
        this.inbound.supplierCallback(id, await dressUp("Inbound phone call", lines), {
          delivery_date: iso(date),
          billing_code: orderCode,
          evidence: lines[1].slice(5),
        }),
      );
    }
    return transcript;
  }

  /** Silent supplier stays silent; reliable ones never need this call in the demo. */
  async checkOnSupplier(id: number): Promise<{ answered: boolean }> {
    return { answered: (this.s.suppliers[String(id)]?.afterYes ?? "reliable") === "reliable" };
  }

  deliver(id: number) {
    return `${SUPPLIERS[id - 1].name}: wheelchair delivered and delivery ticket signed by ${CASE.patient.name}.`;
  }

  // ---------------- PCP office ----------------

  sendOrderRequest(): { lost: boolean } {
    this.faxesSent++;
    const lost = this.faxesSent <= this.s.pcp.lostRequests;
    if (!lost) this.faxesReceived++;
    return { lost };
  }

  async callOffice(now: Date, ask: string): Promise<{ transcript: string; stub: OfficeStub }> {
    const lines = [`Care Loop: ${ask}`];
    let stub: OfficeStub;
    if (this.faxesReceived === 0) {
      lines.push(`Front desk: I'm looking and we never got anything for ${CASE.patient.name}. Can you send it again?`);
      stub = { order_request_received: "no", order_signed: "no", evidence: lines[1].slice(12) };
    } else {
      this.nudgesSinceReceipt++;
      const signs = this.s.pcp.signOnNudge !== null && this.nudgesSinceReceipt >= this.s.pcp.signOnNudge;
      if (signs && this.orderVersion === 0) {
        lines.push("Front desk: We have it. Dr. Chen signed it this morning, I'll fax it back to you right now.");
        stub = { order_request_received: "yes", order_signed: "yes", evidence: lines[1].slice(12) };
        this.queueOrderDocument(addMinutes(now, 60));
      } else {
        lines.push("Front desk: We have the request, it's in Dr. Chen's queue. She hasn't signed it yet.");
        stub = { order_request_received: "yes", order_signed: "no", evidence: lines[1].slice(12) };
      }
    }
    return { transcript: await dressUp("Phone call to Sunrise Family Medicine", lines), stub };
  }

  /** Correction request (fax + call). The office sends the next version, or refuses if it has none. */
  async requestCorrection(now: Date, fix: string): Promise<string> {
    const more = this.orderVersion < this.s.pcp.orders.length;
    const lines = [
      `Care Loop: We faxed a correction request for ${CASE.patient.name}'s wheelchair order: ${fix}`,
      more
        ? "Front desk: I see it. I'll have Dr. Chen fix and re-sign it this afternoon."
        : "Front desk: Dr. Chen reviewed it and says the order stays as written.",
    ];
    if (more) this.queueOrderDocument(addBusinessHours(now, 4));
    return dressUp("Phone call to Sunrise Family Medicine", lines);
  }

  private queueOrderDocument(when: Date) {
    const code = this.s.pcp.orders[this.orderVersion++];
    if (!code) return;
    const date = iso(when);
    const doc = [
      "SUNRISE FAMILY MEDICINE - Standard Written Order (DME)",
      `Patient: ${CASE.patient.name}    DOB: on file    Medicare: Part B`,
      `Order date: ${date}`,
      `Item: ${ITEMS[code]} (HCPCS ${code}), quantity 1`,
      "Diagnosis: mobility limitation impairing in-home ADLs; cannot safely use cane/walker; can self-propel.",
      "Length of need: 99 months",
      "Ordering practitioner: Sarah Chen, MD    NPI: 1588012345",
      "Signature: /s/ Sarah Chen, MD (electronically signed)",
    ];
    const stub: OrderFacts = {
      patient_name: CASE.patient.name,
      order_date: date,
      item_description: ITEMS[code],
      hcpcs_code: code,
      quantity: 1,
      practitioner_name: "Sarah Chen, MD",
      practitioner_npi: "1588012345",
      signed: "yes",
    };
    this.inbound.at(when, "[MOCK] fax arrives from Sunrise Family Medicine", async () =>
      this.inbound.orderDocument(await dressUp("Faxed order document, plain text, keep the layout", doc), stub),
    );
  }

  // ---------------- Eleanor ----------------

  /** Deliver an SMS. If the message asks for a reply, Eleanor answers per the scenario (or stays silent). */
  textPatient(now: Date, asksReply: boolean) {
    if (!asksReply) return;
    const replies = this.s.patient.replies.length ? this.s.patient.replies : ["confirm" as const];
    const intent = replies[this.replyIndex++] ?? null;
    if (!intent) return;
    const canned: Record<ReplyIntent, string> = {
      confirm: "Yes thats fine, I will be home. Thank you",
      cost_confused: "Why do I have to pay anything?? I thought Medicare pays for this. I can't afford another bill",
      reschedule: "I have a doctor appointment that day can they come another day",
      medical_or_distress: "I fell this morning and my hip really hurts, I don't know what to do",
      other: "Who is this?",
    };
    this.inbound.at(addMinutes(now, 60), "[MOCK] Eleanor texts back", async () =>
      this.inbound.patientReply(
        await writeOrPlain(
          "You are a 72-year-old woman replying to a text. Rewrite the reply in your own words, same meaning, one or two short sentences. Output only the text.",
          canned[intent],
          canned[intent],
        ),
        intent,
      ),
    );
  }
}
