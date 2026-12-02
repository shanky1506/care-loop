# care-loop

A prototype that works one Medicare DME case on its own while the care advocate is asleep. The case is Eleanor Martinez, 72, Original Medicare Part B, who needs a standard manual wheelchair (K0001). The system calls suppliers, chases the written order, matches the two, books delivery, keeps Eleanor informed, and writes a brief for a human only when a rule says it has to.

The engine and the rules are deterministic and run on a simulated business-hours clock. Every outside party (suppliers, the PCP office, fax, SMS, delivery) is a scripted **[MOCK]** world. The LLM has two jobs: reading messy text into facts, and writing the handoff brief a person reads. Every text to Eleanor is a fixed template. Rules make every decision. See [WRITEUP.md](WRITEUP.md) for the reasoning.

## Run

Needs Node 22.9+.

```bash
npm install
export OPENROUTER_API_KEY=sk-or-...        # real LLM calls (default model: openai/gpt-6-luna); or put it in .env (gitignored)
npm run demo                               # all 5 scenarios
npm run demo -- --scenario realistic       # one scenario
npm run demo -- --scenario lost-order --verbose   # also print every call transcript and fax
npm run demo -- --offline                  # no key: LLM calls replaced by deterministic stubs
npm test                                   # rules + all 5 scenarios end to end (offline)
```

`CARE_LOOP_MODEL=<openrouter model id>` swaps the model.

Each run writes `out/<scenario>/log.txt` (full event log with transcripts), `case.json` (final state, every supplier fact with its evidence quote), and `escalations.md` (the briefs a human would get).

## Scenarios

| Scenario | What the hidden world does | Expected end |
|---|---|---|
| `realistic` | 3 suppliers don't pick up, 2 aren't taking new patients, 1 is out of stock, 1 is outside her area, 2 qualify. The order is signed on the second follow-up. | Delivered, no human |
| `wrong-order` | Dr. Chen signs a K0003 (lightweight) order | Caught before the claim, correction requested, K0001 delivered |
| `lost-order` | The office never receives any fax | Resent on every follow-up, escalated after 3 follow-ups (~5 business days) |
| `silent-supplier` | The fastest supplier says yes, then never calls back | Backup takes over, delivery rebooked |
| `patient-quiet` | Eleanor is confused about cost, then stops replying | Cost explained with the supplier's quoted number, 2 follow-ups, then escalated |

Scenarios are JSON files in `scenarios/`. A supplier not listed in a scenario never picks up.

## Reading the log

```
Mon 11/30 10:30 [MOCK]  Called Halsted Home Health Supply: answered.           ← the world (scripted)
Mon 11/30 10:30 [LLM]   Read call → new Medicare pts: yes, K0001: yes, ...      ← model output, after evidence checks
Mon 11/30 10:30 [RULE]  Halsted Home Health Supply QUALIFIED: ...               ← a deterministic decision
Mon 12/07 09:00 [HUMAN] Escalated to the care-advocate inbox: ...               ← the only way a person gets pulled in
```

## Layout

```
src/engine.ts   case state, timer queue, the three loops, match, escalation
src/rules.ts    policy constants, evidence check, qualification, order validator, delivery-date check, reply→action map
src/llm.ts      the only model calls (Vercel AI SDK + OpenRouter); --offline stubs
src/mock.ts     [MOCK] suppliers, PCP office, fax, SMS, delivery; hidden facts per scenario
src/clock.ts    simulated Chicago business-hours clock
src/data.ts     the case and the 12-supplier directory, as given
```

## What's mocked

Phone calls (suppliers and the PCP office), fax, SMS to Eleanor, delivery confirmation, and the clock. The mock writes call transcripts, faxed orders, and Eleanor's texts with the same LLM, so the system reads realistic unstructured text. Outcomes come from fixed hidden facts, not chance. The engine never reads the hidden facts. Dollar amounts are what a mock supplier rep "quotes"; they are not real fee-schedule data.
