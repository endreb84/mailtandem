// Server-side OpenAI Chat Completions client. The API key is read from the environment.
import { AGENT_MODEL } from "./config.js";

const OPENAI_URL = "https://api.openai.com/v1/chat/completions";

export class OpenAIError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "OpenAIError";
    this.status = status;
  }
}

function apiKey() {
  const k = process.env.OPENAI_API_KEY;
  if (!k) throw new OpenAIError("OPENAI_API_KEY is not configured.", 500);
  return k;
}

function maxOutputTokens() {
  const v = Number(process.env.MAIL_AGENT_MAX_OUTPUT_TOKENS);
  return Number.isFinite(v) && v > 0 ? v : 2000;
}

function requestTimeoutMs() {
  const v = Number(process.env.MAIL_AGENT_REQUEST_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 60_000;
}

async function callOnce(messages, maxTokens) {
  let res;
  try {
    res = await fetch(OPENAI_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: AGENT_MODEL,
        messages,
        response_format: { type: "json_object" },
        max_completion_tokens: maxTokens,
      }),
      signal: AbortSignal.timeout(requestTimeoutMs()),
    });
  } catch (e) {
    if (e.name === "TimeoutError" || e.name === "AbortError") {
      throw new OpenAIError("OpenAI request timed out.", 504);
    }
    throw new OpenAIError(`OpenAI request failed: ${e.message}`, 502);
  }

  if (res.status === 401) {
    throw new OpenAIError("OpenAI rejected the API key (401).", 401);
  }
  if (res.status === 429) {
    throw new OpenAIError("OpenAI rate limit hit (429).", 429);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new OpenAIError(`OpenAI returned ${res.status}: ${text.slice(0, 200)}`, res.status);
  }

  const data = await res.json();
  const choice = data?.choices?.[0];
  return { content: choice?.message?.content ?? "", finishReason: choice?.finish_reason ?? "" };
}

/**
 * Calls the model and returns parsed JSON. Retries once with a bigger token
 * budget if the first attempt was cut off, and attempts a light repair
 * (trim to the outermost {...}) before giving up on malformed JSON.
 * `budgetMultiplier` scales the configured output budget for a call that
 * writes more than one piece (the single-call assessment + reply decision).
 */
export async function chatJSON(messages, { budgetMultiplier = 1 } = {}) {
  const budget = maxOutputTokens() * budgetMultiplier;
  let result = await callOnce(messages, budget);

  if (result.finishReason === "length") {
    result = await callOnce(messages, budget * 2);
  }

  const content = result.content?.trim();
  if (!content) {
    throw new OpenAIError("OpenAI returned an empty response.", 502);
  }

  const parsed = tryParse(content);
  if (parsed !== undefined) return parsed;

  throw new OpenAIError("OpenAI did not return valid JSON.", 502);
}

function tryParse(content) {
  try {
    return JSON.parse(content);
  } catch {
    const start = content.indexOf("{");
    const end = content.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(content.slice(start, end + 1));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}
