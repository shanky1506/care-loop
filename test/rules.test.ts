import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import * as R from "../src/rules.ts";
import { addBusinessHours, nextOpen, stamp } from "../src/clock.ts";
import { Engine } from "../src/engine.ts";
import { setOffline } from "../src/llm.ts";
import type { Scenario } from "../src/mock.ts";

const goodOrder: R.OrderFacts = {
  patient_name: "Eleanor Martinez",
  order_date: "2026-12-01",
  item_description: "Standard manual wheelchair",
  hcpcs_code: "K0001",
  quantity: 1,
  practitioner_name: "Sarah Chen, MD",
  practitioner_npi: "1588012345",
  signed: "yes",
};
const expected = { patient: "Eleanor Martinez", hcpcs: "K0001" };

test("order validator: accepts a complete K0001 order, rejects K0003 and missing signature", () => {
  assert.deepEqual(R.validateOrder(goodOrder, expected), []);
  const k3 = R.validateOrder({ ...goodOrder, hcpcs_code: "K0003", item_description: "Lightweight manual wheelchair" }, expected);
  assert.equal(k3.length, 2);
  assert.match(k3[0], /K0003/);
  // Right code but the description says lightweight: still wrong.
  assert.equal(R.validateOrder({ ...goodOrder, item_description: "Standard lightweight wheelchair" }, expected).length, 1);
  assert.match(R.validateOrder({ ...goodOrder, signed: "unknown" }, expected)[0], /signature/);
  assert.match(R.validateOrder({ ...goodOrder, practitioner_npi: "158801234" }, expected)[0], /NPI/);
});

test("order signature: the model's 'signed' only counts if the document shows a signature", () => {
  assert.equal(R.hasSignature("Signature: /s/ Sarah Chen, MD (electronically signed)"), true);
  assert.equal(R.hasSignature("Signature: Sarah Chen, MD"), true);
  assert.equal(R.hasSignature("Signature: ______________"), false);
  assert.equal(R.hasSignature("Signature:\nDate:"), false);
  assert.equal(R.hasSignature("Ordering practitioner: Sarah Chen, MD    NPI: 1588012345"), false);
});

test("evidence: a fact survives only if its quote is in the transcript and holds its number", () => {
  const t = "Rep: Yes, we're taking new Medicare patients.\nRep: We can deliver within 3 business days of getting a signed order.";
  assert.deepEqual(R.verifyFact({ value: "yes", evidence: "we're taking new Medicare patients" }, t).value, "yes");
  // Seen from gpt-oss-20b: a correct quote wrapped in quotation marks.
  assert.deepEqual(R.verifyFact({ value: "yes", evidence: "\"Yes, we’re taking new Medicare patients.\"" }, t).value, "yes");
  assert.deepEqual(R.verifyFact({ value: "yes", evidence: "‘we're taking new Medicare patients’" }, t).value, "yes");
  assert.equal(R.verifyFact({ value: "yes", evidence: "we have plenty in stock" }, t).value, "unknown");
  assert.equal(R.verifyFact({ value: 3, evidence: "deliver within 3 business days" }, t).value, 3);
  assert.equal(R.verifyFact({ value: 2, evidence: "deliver within 3 business days" }, t).value, null);
});

test("evidence: a 'yes' quoted out of a line that says no is rejected", () => {
  const t = [
    "Rep: Sorry, we're not taking any new Medicare patients right now.",
    "Rep: We don't have K0001 chairs in stock,",
    "we'd have to order them.",
    "Rep: Yes, we deliver all over Chicago.",
  ].join("\n");
  assert.equal(R.verifyFact({ value: "yes", evidence: "taking any new Medicare patients right now" }, t).value, "unknown");
  // A quote over a line break: the check covers both lines.
  assert.equal(R.verifyFact({ value: "yes", evidence: "K0001 chairs in stock, we'd have to" }, t).value, "unknown");
  assert.equal(R.verifyFact({ value: "yes", evidence: "we deliver all over Chicago" }, t).value, "yes");
  // A "no" read from a negated line is what it should be.
  assert.equal(R.verifyFact({ value: "no", evidence: "taking any new Medicare patients right now" }, t).value, "no");
});

test("evidence: quoting our own question doesn't count as the rep's answer", () => {
  const call = [
    "Care Loop: Do you have a standard manual wheelchair, HCPCS K0001,",
    "in stock?",
    "Rep: We're out of stock on the K0001 standard chairs, backordered for weeks.",
  ].join("\n");
  const repSaid = R.theirWords(call);
  // From our question (including its unlabeled second line): rejected.
  assert.equal(R.verifyFact({ value: "yes", evidence: "standard manual wheelchair, HCPCS K0001" }, repSaid).value, "unknown");
  assert.equal(R.verifyFact({ value: "yes", evidence: "in stock?" }, repSaid).value, "unknown");
  // From the rep: accepted.
  assert.equal(R.verifyFact({ value: "no", evidence: "out of stock on the K0001 standard chairs" }, repSaid).value, "no");
});

test("evidence: our lines are found under other label styles, and unknown labels fail closed", () => {
  const rep = "Rep: Yes, we have standard K0001 chairs in stock.";
  for (const us of ["[00:12] Care Loop:", "- Care Loop:", "CareLoop:", "**Care Loop**:"]) {
    const said = R.theirWords(`${us} Do you have a standard manual wheelchair, HCPCS K0001, in stock?\n${rep}`);
    assert.equal(R.verifyFact({ value: "yes", evidence: "HCPCS K0001, in stock" }, said).value, "unknown", us);
    assert.equal(R.verifyFact({ value: "yes", evidence: "standard K0001 chairs in stock" }, said).value, "yes", us);
  }
  // No line labeled as us: we can't tell who said what, so nothing counts.
  assert.equal(R.theirWords("Speaker 1: Do you have it in stock?\nSpeaker 2: Yes, in stock."), "");
  assert.equal(R.theirWords("Agent: Do you have it in stock?\nRep: Yes, in stock."), "");
  // An inbound call where only they speak keeps their lines.
  assert.equal(R.theirWords("Rep: Delivery is Tuesday, December 8.", false), "Rep: Delivery is Tuesday, December 8.");
  // A quote that is words from our own script is rejected even if it slips into the text.
  const script = "Do you accept Medicare assignment?";
  assert.equal(R.verifyFact({ value: "yes", evidence: "accept Medicare assignment" }, "Rep: We accept Medicare assignment.", script).value, "unknown");
  assert.equal(R.verifyFact({ value: "yes", evidence: "We accept Medicare assignment" }, "Rep: We accept Medicare assignment.", script).value, "yes");
});

test("qualify: any 'no' disqualifies; unknowns and a share that isn't 20% are unclear", () => {
  const yes = { value: "yes" as const, evidence: "x" };
  const f: R.SupplierFacts = {
    taking_new_medicare_patients: yes,
    k0001_in_stock: yes,
    accepts_assignment: yes,
    delivers_to_patient_area: yes,
    earliest_delivery_business_days: { value: 3, evidence: "x" },
    monthly_approved_amount: { value: 28.4, evidence: "x" },
    patient_monthly_share: { value: 5.68, evidence: "x" },
  };
  assert.equal(R.qualify(f).verdict, "qualified");
  assert.deepEqual(R.qualify({ ...f, k0001_in_stock: { value: "no", evidence: "x" } }), { verdict: "disqualified", reason: "K0001 not in stock" });
  assert.equal(R.qualify({ ...f, accepts_assignment: { value: "unknown", evidence: null } }).verdict, "unclear");
  assert.equal(R.qualify({ ...f, patient_monthly_share: { value: 14.2, evidence: "x" } }).verdict, "unclear");
});

test("delivery date: the quote must name the month and day of a near-future weekday", () => {
  const today = new Date("2026-12-03T12:00:00Z"); // Thursday
  const quote = "We have her delivery set for Tuesday, December 8, between 12 and 4.";
  assert.equal(R.deliveryDateIsBacked("2026-12-08", quote, today), true);
  assert.equal(R.deliveryDateIsBacked("2026-12-08", "Delivery is Tue Dec 8.", today), true);
  assert.equal(R.deliveryDateIsBacked("2027-01-08", quote, today), false); // right day, wrong month
  assert.equal(R.deliveryDateIsBacked("2027-12-08", quote, today), false); // right month and day, wrong year
  assert.equal(R.deliveryDateIsBacked("2026-12-12", "Saturday, December 12 works.", today), false); // weekend
  assert.equal(R.deliveryDateIsBacked("2026-12-01", "It went out Tuesday, December 1.", today), false); // past
  assert.equal(R.deliveryDateIsBacked("2026-12-08", "We'll come Tuesday the 8th.", today), false); // no month: unclear
  // The day must be the one next to the month, and a named weekday must match.
  assert.equal(R.deliveryDateIsBacked("2026-12-04", quote, today), false); // "12 and 4" is a time window
  assert.equal(R.deliveryDateIsBacked("2026-12-08", "Wednesday, December 8 works.", today), false);
  assert.equal(R.deliveryDateIsBacked("2026-12-08", "We'll be there Tuesday 12/8.", today), true);
  assert.equal(R.deliveryDateIsBacked("2026-12-08", "Tues the 8th of December.", today), true);
  assert.equal(R.deliveryDateIsBacked("2026-09-08", "Tue Sept. 8th, morning.", new Date("2026-09-01T12:00:00Z")), true);
});

test("number guard: flags invented amounts and dates, allows the ones in the facts", () => {
  const facts = { delivery_date: "Friday, December 4", monthly_share_usd: "5.68" };
  assert.deepEqual(R.strayNumbers("Your share is $5.68 a month, delivery Friday December 4.", facts), []);
  assert.deepEqual(R.strayNumbers("Your share is $5.68 a month after the $257 deductible.", facts), [257]);
  assert.deepEqual(R.strayNumbers("Delivery is Dec 5.", facts), [5]);
});

test("clock: business hours skip nights and weekends", () => {
  assert.equal(stamp(nextOpen(new Date("2026-12-04T18:00:00Z"))), "Mon 12/07 09:00"); // Fri evening
  assert.equal(stamp(addBusinessHours(new Date("2026-12-04T15:00:00Z"), 4)), "Mon 12/07 11:00");
  assert.equal(stamp(addBusinessHours(new Date("2026-12-01T13:00:00Z"), 4)), "Wed 12/02 09:00");
});

test("supplier retry policy: 3 attempts, then drop", () => {
  assert.deepEqual([1, 2, 3].map(R.afterNoAnswer), ["retry", "retry", "drop"]);
});

// End-to-end on the mock world, with LLM calls replaced by stubs.
setOffline(true);
const dir = join(import.meta.dirname, "..", "scenarios");
const scenarios: Record<string, Scenario> = Object.fromEntries(
  readdirSync(dir).map((f) => {
    const s = JSON.parse(readFileSync(join(dir, f), "utf8")) as Scenario;
    return [s.name, s];
  }),
);
const run = async (name: string) => {
  const e = new Engine(scenarios[name]);
  await e.run();
  // A bug in a step is caught and escalated so the case survives; it must still fail the tests.
  const failed = e.log.find((l) => / threw an error\.$/.test(l.text));
  assert.equal(failed, undefined, failed?.detail ?? "");
  return e;
};

test("scenario realistic: delivered by the soonest qualified supplier, no human", async () => {
  const e = await run("realistic");
  assert.equal(e.outcome, "delivered");
  assert.equal(e.escalations.length, 0);
  assert.equal(e.match.supplier, 7);
  const status = Object.groupBy(e.suppliers, (s) => s.status);
  assert.deepEqual(status.qualified?.map((s) => s.id), [7, 9]);
  assert.deepEqual(status.retry?.map((s) => s.id), [1, 3, 5]);
  assert.equal(status.disqualified?.length, 4);
});

test("scenario wrong-order: K0003 rejected, corrected K0001 order delivered", async () => {
  const e = await run("wrong-order");
  assert.equal(e.outcome, "delivered");
  assert.equal(e.order.wrongVersions, 1);
  assert.equal(e.order.code, "K0001");
});

test("scenario lost-order: resends, then escalates once; no delivery", async () => {
  const e = await run("lost-order");
  assert.equal(e.outcome, "open");
  assert.equal(e.escalations.length, 1);
  assert.match(e.escalations[0].reason, /Written order/);
  assert.equal(e.order.requestsSent, 4);
});

test("scenario silent-supplier: backup takes over", async () => {
  const e = await run("silent-supplier");
  assert.equal(e.outcome, "delivered");
  assert.equal(e.suppliers[0].status, "silent");
  assert.equal(e.match.supplier, 2);
});

test("running out of time with steps still scheduled escalates instead of ending quietly", async () => {
  // Delivery is booked 19 business days out, which lands after the 20-business-day case limit.
  const e = new Engine({
    name: "slow-delivery",
    description: "",
    suppliers: { "1": { deliveryDays: 19 }, "2": { deliveryDays: 20 } },
    pcp: { lostRequests: 0, signOnNudge: 1, orders: ["K0001"] },
    patient: { replies: ["confirm"] },
  });
  await e.run();
  assert.equal(e.outcome, "open");
  assert.equal(e.match.status, "scheduled");
  assert.equal(e.escalations.length, 1);
  assert.match(e.escalations[0].reason, /still open after 20 business days/);
});

test("a model outage doesn't crash the case: texts and briefs fall back, reads become unknown", async () => {
  // Online mode with no key: every model call fails before reaching the network.
  const key = process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  setOffline(false);
  try {
    const e = await run("realistic");
    assert.equal(e.outcome, "open");
    assert.match(e.patient.sms[0].text, /^Hi Eleanor, this is Care Loop/); // intro: fixed template
    assert.ok(e.escalations.length >= 1);
    for (const x of e.escalations) assert.match(x.brief, /^What happened:/); // plain brief
    assert.equal(e.suppliers.filter((s) => s.status === "qualified").length, 0); // nothing unread counts as a yes
    // An unread call is our failure: not an unclear supplier, and not a wrong order to "correct".
    assert.ok(e.suppliers.every((s) => s.unclear === 0));
    assert.equal(e.order.wrongVersions, 0);
    assert.ok(e.escalations.some((x) => /Could not read the faxed order/.test(x.reason)));
  } finally {
    setOffline(true);
    if (key !== undefined) process.env.OPENROUTER_API_KEY = key;
  }
});

test("a step that throws escalates with its name, and its stack is in the log", async () => {
  let thrown = false;
  const e = new Engine(scenarios.realistic, (l) => {
    if (!thrown && l.text.startsWith("Delivery booked")) {
      thrown = true;
      throw new TypeError("boom");
    }
  });
  await e.run();
  assert.equal(e.escalations.length, 1);
  assert.match(e.escalations[0].reason, /^Step "\[MOCK\] .* calls back" failed with an error \(boom\)/);
  assert.ok(e.log.some((l) => /^TypeError: boom\n\s+at /.test(l.detail ?? "")));
});

test("scenario patient-quiet: cost explained with the quoted number, then escalated", async () => {
  const e = await run("patient-quiet");
  assert.equal(e.escalations.length, 1);
  assert.match(e.escalations[0].reason, /not replied/);
  const explain = e.patient.sms.find((m) => m.kind === "explain_cost");
  assert.match(explain!.text, /\$5\.68/);
  // Texts with her cost or delivery date never go through the model.
  const modelWrote = e.log.filter((l) => l.tag === "LLM" && l.text.startsWith("Wrote SMS")).map((l) => l.text);
  assert.deepEqual(modelWrote, ["Wrote SMS (intro); number guard passed."]);
});
