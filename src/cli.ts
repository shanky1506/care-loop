// npm run demo -- [--scenario <name>|all] [--offline] [--verbose]

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Engine, fmtLine, type LogLine } from "./engine.ts";
import { MODEL, callCount, setOffline, tokenCount } from "./llm.ts";
import type { Scenario } from "./mock.ts";

const root = join(import.meta.dirname, "..");
const args = process.argv.slice(2);
const offline = args.includes("--offline");
const verbose = args.includes("--verbose");
const i = args.indexOf("--scenario");
const pick = i >= 0 ? args[i + 1] : "all";

const scenarios: Scenario[] = readdirSync(join(root, "scenarios"))
  .filter((f) => f.endsWith(".json"))
  .sort()
  .map((f) => JSON.parse(readFileSync(join(root, "scenarios", f), "utf8")));
const chosen = pick === "all" ? scenarios : scenarios.filter((s) => s.name === pick);
if (!chosen.length) {
  console.error(`Unknown scenario "${pick}". Options: all, ${scenarios.map((s) => s.name).join(", ")}`);
  process.exit(1);
}
if (!offline && !process.env.OPENROUTER_API_KEY) {
  console.error("OPENROUTER_API_KEY is not set. Export it, or run with --offline (LLM calls replaced by labeled stubs).");
  process.exit(1);
}
setOffline(offline);

const tty = process.stdout.isTTY;
const COLOR: Record<string, string> = { RULE: "36", LLM: "35", MOCK: "90", HUMAN: "1;31" };
const paint = (l: LogLine, s: string) => (tty ? `\x1b[${COLOR[l.tag]}m${s}\x1b[0m` : s);
// Console shows transcripts only with --verbose; SMS texts and escalation briefs always.
const showDetail = (l: LogLine) => verbose || l.tag === "HUMAN" || l.text.startsWith("SMS");

for (const s of chosen) {
  console.log(`\n=== ${s.name}: ${s.description}`);
  console.log(`    model: ${offline ? "OFFLINE STUBS (no LLM calls)" : MODEL} · every external party is [MOCK]\n`);
  const before = callCount();
  const tok0 = tokenCount();
  const e = new Engine(s, (l) => console.log(paint(l, fmtLine(l, showDetail(l)))));
  await e.run();

  const dir = join(root, "out", s.name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "log.txt"), e.log.map((l) => fmtLine(l)).join("\n") + "\n");
  writeFileSync(join(dir, "case.json"), JSON.stringify(e.snapshot(), null, 2) + "\n");
  writeFileSync(join(dir, "escalations.md"), e.escalations.map((x) => `## ${x.at} — ${x.reason}\n\n${x.brief}\n`).join("\n") || "No escalations.\n");

  const tags = Object.entries(Object.groupBy(e.log, (l) => l.tag)).map(([t, xs]) => `${t} ${xs!.length}`);
  console.log(
    `\n--- ${s.name}: ${e.outcome === "delivered" ? "DELIVERED" : "WAITING ON A PERSON"} · ${e.escalations.length} escalation(s) · ` +
      `sim ${fmtLine(e.log[0]).slice(0, 15)} → ${fmtLine(e.log.at(-1)!).slice(0, 15)} · ${tags.join(", ")} · ` +
      `${callCount() - before} LLM call(s), ${tokenCount().in - tok0.in} in / ${tokenCount().out - tok0.out} out tokens · out/${s.name}/`,
  );
}
