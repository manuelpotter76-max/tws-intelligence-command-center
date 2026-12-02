/**
 * M4-5 model adapter (ADR-0005). Anthropic Messages API over HTTPS, no SDK.
 *
 * - The key is passed in by the worker. This module never reads the
 *   environment, never logs, and never puts the key in an error.
 * - Cost is computed from the provider's reported token usage at fixed prices,
 *   always rounded up to whole cents.
 * - Before a call, the caller checks a worst-case cost against what is left of
 *   the task's reservation; a call that could exceed it is not made.
 */

export const MODEL_ID = "claude-sonnet-5-5";
/** US cents per million tokens. Confirm against Anthropic's price list before live use. */
export const PRICE = { inputCentsPerMTok: 200, outputCentsPerMTok: 1000 } as const;
export const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
export const ANTHROPIC_VERSION = "2023-06-01";

export interface ModelRequest {
  system: string;
  user: string;
  maxOutputTokens: number;
}
export interface ModelResponse {
  text: string;
  inputTokens: number;
  outputTokens: number;
  model: string;
  stopReason: string | null;
}
export interface ModelProvider {
  readonly name: string;
  complete(req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse>;
}

export class ModelError extends Error {
  readonly status: number | null;
  readonly retryable: boolean;
  constructor(message: string, status: number | null, retryable: boolean) {
    super(message);
    this.name = "ModelError";
    this.status = status;
    this.retryable = retryable;
  }
}

export function costCents(inputTokens: number, outputTokens: number, price: { inputCentsPerMTok: number; outputCentsPerMTok: number } = PRICE): number {
  for (const n of [inputTokens, outputTokens]) {
    if (!Number.isSafeInteger(n) || n < 0) throw new RangeError("token counts must be whole numbers, zero or more");
  }
  const numerator = inputTokens * price.inputCentsPerMTok + outputTokens * price.outputCentsPerMTok;
  return Math.ceil(numerator / 1_000_000);
}

/**
 * Worst-case cost of a request before sending it. Counts one token per two
 * characters of input (real text averages closer to four) and the full output
 * allowance, so the estimate is always above the real cost.
 */
export function worstCaseCents(req: ModelRequest): number {
  const inputTokens = Math.ceil((req.system.length + req.user.length) / 2) + 50;
  return costCents(inputTokens, req.maxOutputTokens);
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  status: number;
  text(): Promise<string>;
}>;

export function anthropicProvider(opts: { apiKey: string; model?: string; fetchImpl?: FetchLike; timeoutMs?: number }): ModelProvider {
  const key = opts.apiKey;
  if (typeof key !== "string" || key.length < 20 || /\s/.test(key)) throw new ModelError("model key is missing or malformed", null, false);
  const model = opts.model ?? MODEL_ID;
  const doFetch: FetchLike = opts.fetchImpl ?? ((url, init) => fetch(url, init));
  const timeoutMs = opts.timeoutMs ?? 120_000;

  return {
    name: "anthropic",
    async complete(req, signal) {
      if (!Number.isInteger(req.maxOutputTokens) || req.maxOutputTokens < 1 || req.maxOutputTokens > 16_000) {
        throw new ModelError("output allowance must be 1 to 16000 tokens", null, false);
      }
      const timeout = AbortSignal.timeout(timeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let res: { status: number; text(): Promise<string> };
      try {
        res = await doFetch(ANTHROPIC_URL, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION },
          body: JSON.stringify({
            model,
            max_tokens: req.maxOutputTokens,
            temperature: 0,
            system: req.system,
            messages: [{ role: "user", content: req.user }],
          }),
          signal: combined,
        });
      } catch (e) {
        const timedOut = timeout.aborted;
        throw new ModelError(timedOut ? "model request timed out" : signal?.aborted ? "model request canceled" : "model request could not be sent", null, timedOut);
      }
      const raw = await res.text().catch(() => "");
      if (res.status !== 200) {
        const retryable = res.status === 429 || res.status === 529 || res.status >= 500;
        let kind = "";
        try {
          const t = (JSON.parse(raw) as { error?: { type?: unknown } }).error?.type;
          kind = typeof t === "string" ? ` (${t.slice(0, 60)})` : "";
        } catch {
          kind = "";
        }
        throw new ModelError(`model provider returned HTTP ${res.status}${kind}`, res.status, retryable);
      }
      let body: { content?: unknown; usage?: { input_tokens?: unknown; output_tokens?: unknown }; model?: unknown; stop_reason?: unknown };
      try {
        body = JSON.parse(raw);
      } catch {
        throw new ModelError("model provider returned unreadable JSON", 200, false);
      }
      const inputTokens = body.usage?.input_tokens;
      const outputTokens = body.usage?.output_tokens;
      if (!Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(outputTokens)) {
        throw new ModelError("model provider did not report token usage", 200, false);
      }
      const blocks = Array.isArray(body.content) ? body.content : [];
      const text = blocks
        .filter((b): b is { type: "text"; text: string } => !!b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string")
        .map((b) => b.text)
        .join("");
      return {
        text,
        inputTokens: inputTokens as number,
        outputTokens: outputTokens as number,
        model: typeof body.model === "string" ? body.model : model,
        stopReason: typeof body.stop_reason === "string" ? body.stop_reason : null,
      };
    },
  };
}

/** Test provider: returns scripted responses in order and records every request. */
export function fakeProvider(responses: (Partial<ModelResponse> | ModelError)[]): ModelProvider & { requests: ModelRequest[] } {
  const queue = [...responses];
  const requests: ModelRequest[] = [];
  return {
    name: "fake",
    requests,
    async complete(req) {
      requests.push(req);
      const next = queue.shift();
      if (!next) throw new ModelError("fake provider has no more responses", null, false);
      if (next instanceof ModelError) throw next;
      return { text: "", inputTokens: 1000, outputTokens: 500, model: "fake-model", stopReason: "end_turn", ...next };
    },
  };
}
