# care-loop: writeup

## The bet

Coordinating a case like this is mostly **waiting, following up, and checking**. It isn't judgment-heavy reasoning. A care advocate's real skill is noticing early that a case has stalled and knowing the next move. So the core of the system is a deterministic case engine on a business-hours clock: timers, retry ladders, deadlines, and checks. The LLM sits only at the edges. It reads unstructured human text into facts, and it writes the handoff brief for a person. Every text to Eleanor is a fixed template. **No branch in the engine depends on free model output.** Anything the model extracts is checked before it can move the case.

## Sequencing: what I built, and how I decided

I built the whole loop end to end rather than one piece in depth. The brief's failure modes (a supplier that can't serve her, a supplier that goes silent, a lost order, a wrong order, a quiet patient) sit in different loops. Most of them show up at the handoffs between loops. A deep supplier caller alone would miss most of them. Order of work:

1. **Clock, case state, scenario format, directory.** Everything else hangs off "what happens at 9:00 Tuesday if nothing came back."
2. **Supplier loop.** This is the biggest share of an advocate's hours, and the directory is deliberately sparse (name, phone, address). The system makes the calls one at a time with a fixed question script. If a supplier doesn't answer, it tries again 4 business hours later, up to 3 times. It drops any supplier that says no to anything blocking. It stops once it has a primary **plus a live backup**, because "said yes, then went silent" is a known failure.
3. **Order loop.** It faxes a pre-filled standard written order request, then follows up at +1, +3 and +5 business days. If the office says "we never got it," it resends right away. When the signed order arrives, the system validates it field by field against Medicare's standard-written-order elements and K0001. A wrong order gets a specific correction request. If an order comes back wrong twice, or is still unsigned after the follow-up ladder, a person gets it.
4. **Match, schedule, claim-code check, patient messages.** Match picks the qualified supplier with the soonest delivery. If no delivery date comes back within 1 business day, the system calls once, then switches to the backup. The billing code the supplier says it will use must exactly match the code on the signed order.
5. **Escalation briefs, the 5 scenarios, tests, docs.**

## Where AI sits, and where I kept it out

| Step | LLM? | Guardrail |
|---|---|---|
| What to ask a supplier or the office | No, fixed script | — |
| Reading a call transcript | Yes, structured output with a verbatim evidence quote per field, and "unknown" allowed | The quote must appear in the other party's own lines and not be words from our script; if the transcript doesn't label our lines, nothing counts. Any number must appear in the quote, and a "yes" is rejected if the rep's line says no ("not", "n't", "only", "out of"). Otherwise the field becomes unknown, and an unknown blocking fact means a call-back. A call the model couldn't read at all is retried like a missed call |
| Who to call next, retries, deadlines, backup switch | No | `rules.ts` / `engine.ts` |
| Reading the faxed order | Yes | The HCPCS code and NPI must literally appear in the document, and "signed" needs a visible signature ("/s/", "electronically signed", "Signature: Name"). A deterministic validator decides. An order the model couldn't read goes to a person, not back to the office as a "correction" |
| Reading the supplier's delivery date | Yes | The quote must be the rep's words and state the date (the day next to its month, or M/D); any weekday it names must match; the date must be a weekday within 30 days. Otherwise a person confirms it |
| Claim code vs. order | No | Exact match |
| What Eleanor owes | No | The supplier's quoted 20%, checked against the quoted approved amount. The model never produces a number |
| Texts to Eleanor | No | All five are fixed templates filled from case state. A number check on model text can't catch a real number in the wrong place or a wrong claim in words |
| Eleanor's replies | Yes, sorted into 5 categories | A rule maps each category to an action. Medical or distress always escalates |
| Handoff brief | Yes | Written from the event log and state. Only the human reads it |

The model is `openai/gpt-6-luna` through OpenRouter: OpenAI's smallest current model, with native structured outputs, at $0.10 per million input tokens and $0.50 per million output tokens. I started on `gpt-oss-20b`, which is even cheaper, but in about 1 of 6 calls it wrapped its evidence quotes in quotation marks; the evidence check now strips those. The checks are what make a small model safe here, and `CARE_LOOP_MODEL` swaps it with one env var.

**When a human is pulled in:** no supplier left; the order is still not in hand after the follow-up ladder; the order is wrong twice or not corrected; the supplier's code doesn't match the order; a delivery date can't be confirmed; Eleanor is silent after 3 texts; she replies with anything medical, a reschedule, or something unknown; a faxed order or scheduling call can't be read; a step fails with an error (the log names the step and keeps its stack); or the case is still open after 20 business days. Every escalation writes a brief: what happened, what was tried, what's needed, and the recommended action. Loops that aren't blocked keep running.

## Technology and architecture

TypeScript (Node, `tsx`), the Vercel AI SDK (`generateText` + `Output.object` with Zod schemas), and the OpenRouter provider. It's a single CLI with no server. The engine is an in-memory priority queue of timed events on a simulated clock (Mon–Fri, 09:00–17:00 Chicago), so a week of case time runs in seconds. Three loops (suppliers, order, patient) share one case state and meet at `tryMatch`. The mock world gets outbound actions and pushes inbound events (callbacks, faxes, texts) back into the same queue. In production I'd run the same shape on a durable workflow engine with real telephony, fax, and SMS adapters. The rules and checks wouldn't change.

## Cut list

- **Real voice.** Calls are one-shot transcripts, not a live voice agent. Voice is its own project: latency, IVRs, hold queues, and consent.
- **Real fax, portal, SMS, and claim submission.** The system checks that the codes match but doesn't submit the claim.
- **Geography.** The case gives no address for Eleanor, so "serves her area" is whatever the supplier says on the call.
- **Fee schedule and deductible math.** Cost is the supplier's quote. The Part B deductible is mentioned but never given a number.
- **Rescheduling.** An LLM can read a reschedule request, but rebooking needs another phone call, so it escalates.
- **Face-to-face visit and documentation requirements beyond the written order** (for example, mobility assessment notes). The validator covers standard-written-order elements only.
- **Many cases at once, persistence, auth, HIPAA, UI.** The design allows multiple cases; the demo runs one.
- **An evaluation set for the extraction steps.** The tests cover the rules and the scenarios with stubbed LLM output, not model accuracy.

## What's next

**One more day:** an extraction eval. I'd build ~50 hand-labeled noisy transcripts (hedging, "let me check," voicemail, IVR menus) and measure field accuracy and false "yes" answers per model. That number decides the model choice and whether the evidence check is strict enough, and every automated decision rests on extraction. Then I'd add persistence (a JSON case store with resume), so a crash doesn't lose a case in flight.

**Two weeks:** in this order:
1. A durable workflow engine (Temporal or similar) for real timers and retries.
2. Real outbound calls through a voice agent constrained to the same fixed script, with the transcript going through the same extract-and-verify path.
3. eFax and the PCP portal, plus SMS with consent and opt-out.
4. A care-advocate inbox where a human resolves an escalation and hands the case back to automation.
5. Supplier memory across cases (who answers, who goes silent), which the directory deliberately lacks.
6. Many cases running at once.

The order follows the blast radius. First make waiting reliable, then make the outside world real, then make the human handoff two-way, then learn across cases.
