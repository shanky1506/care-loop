// The only place the running system talks to a model.
// Two jobs only: read messy text into structured facts, and write plain text
// from structured facts. No decision in the engine depends on free model text.
//
// `--offline` swaps every call for a stub (clearly tagged in the log) so the
// demo and tests run without a key. The default run uses real OpenRouter calls.

import { generateText, Output } from "ai";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { z } from "zod";

export const MODEL = process.env.CARE_LOOP_MODEL ?? "openai/gpt-6-luna";
/** A hung request fails after this, so one slow call can't stall the case. */
const TIMEOUT_MS = 30_000;
let offline = false;
let calls = 0;
let tokensIn = 0;
let tokensOut = 0;

export function setOffline(v: boolean) {
  offline = v;
}
export const isOffline = () => offline;
export const callCount = () => calls;
export const tokenCount = () => ({ in: tokensIn, out: tokensOut });
const count = (u: { inputTokens?: number; outputTokens?: number }) => {
  tokensIn += u.inputTokens ?? 0;
  tokensOut += u.outputTokens ?? 0;
};

function model() {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set. Add it, or run with --offline.");
  return createOpenRouter({ apiKey })(MODEL);
}

/** Structured extraction. `stub` is used only in --offline mode. */
export async function extract<S extends z.ZodType>(
  schema: S,
  system: string,
  prompt: string,
  stub: () => z.infer<S>,
): Promise<z.infer<S>> {
  calls++;
  if (offline) return schema.parse(stub());
  let lastErr: unknown;
  for (let i = 0; i < 2; i++) {
    try {
      const { output, usage } = await generateText({
        model: model(),
        system,
        prompt,
        temperature: 0,
        output: Output.object({ schema }),
        abortSignal: AbortSignal.timeout(TIMEOUT_MS),
      });
      count(usage);
      return schema.parse(output);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

/** Plain text writing, retried once like `extract`. `stub` is used only in --offline mode. */
export async function write(system: string, prompt: string, stub: () => string): Promise<string> {
  calls++;
  if (offline) return stub();
  let lastErr: unknown;
  for (let i = 0; i < 2; i++) {
    try {
      const { text, usage } = await generateText({ model: model(), system, prompt, temperature: 0.4, abortSignal: AbortSignal.timeout(TIMEOUT_MS) });
      count(usage);
      return text.trim();
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}
