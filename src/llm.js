// LLM client. Uses Node's built-in fetch (Node 18+), no SDKs.
//
// Supported providers (set LLM_PROVIDER in .env):
//   gemini, openai, groq, deepseek, openrouter, anthropic, mock (for tests), none
//
// Determinism: temperature 0, and every answer is cached by a hash of the exact
// prompt, so the same input always returns the same output within a run.

const { config } = require("./env");
const { hash } = require("./util");

const DEFAULT_MODELS = {
  gemini: "gemini-3.8-flash",
  openai: "gpt-4o-mini",
  groq: "llama-3.3-70b-versatile",
  deepseek: "deepseek-chat",
  openrouter: "openai/gpt-4o-mini",
  anthropic: "claude-haiku-4-5",
  ollama: "qwen2.5:7b",
  sarvam: "sarvam-105b",
  cerebras: "gpt-oss-120b",
};

const OPENAI_COMPATIBLE_BASE = {
  openai: "https://api.openai.com/v1",
  groq: "https://api.groq.com/openai/v1",
  deepseek: "https://api.deepseek.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  ollama: "http://localhost:11434/v1", // local models via Ollama's OpenAI-compatible API
  sarvam: "https://api.sarvam.ai/v2", // Indian-language models, OpenAI-compatible
  cerebras: "https://api.cerebras.ai/v1",
};

const provider = config.llmProvider;
const model = config.llmModel || DEFAULT_MODELS[provider] || "";
const cache = new Map(); // promptHash -> parsed JSON result

// Gemini 3+ models "think" before answering, which is slow. Short WhatsApp copy doesn't need it,
// so we ask for minimal thinking. If a model rejects that setting, we drop it for the rest of the run.
let geminiThinkingSupported = true;
const THINKING_LEVEL = process.env.LLM_THINKING || "minimal";

// Circuit breaker: after a 429 (quota/rate limit) we stop calling the LLM for a while and use
// templates instantly, instead of wasting the tick budget on calls that will fail anyway.
let pausedUntil = 0;
const PAUSE_MS = Number(process.env.LLM_PAUSE_ON_429_MS || 60000);

function shortError(err) {
  return String(err.message || err).replace(/\s+/g, " ").slice(0, 160);
}

// Simple concurrency limiter so a 20-action tick doesn't fire 20 calls at once
// (free tiers rate-limit hard; queued calls that miss the deadline fall back to templates).
const MAX_CONCURRENT = Number(process.env.LLM_CONCURRENCY || 6);
let active = 0;
const queue = [];
function acquire() {
  if (active < MAX_CONCURRENT) {
    active++;
    return Promise.resolve();
  }
  return new Promise((resolve) => queue.push(resolve));
}
function release() {
  const next = queue.shift();
  if (next) next();
  else active--;
}

function enabled() {
  if (provider === "mock") return true;
  if (provider === "ollama") return Boolean(model); // local, no key needed
  return provider !== "none" && Boolean(config.llmApiKey) && Boolean(model);
}

function llmLabel() {
  if (!enabled()) return "template-only (no LLM configured)";
  return provider === "mock" ? "mock" : `${provider}:${model}`;
}

async function postJson(url, headers, body, signal) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal });
  const text = await res.text();
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

async function rawComplete(system, user, signal) {
  if (provider === "gemini") {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const generationConfig = { temperature: 0, responseMimeType: "application/json" };
    if (/2\.5-flash/.test(model)) generationConfig.thinkingConfig = { thinkingBudget: 0 };
    else if (/gemini-[3-9]/.test(model) && geminiThinkingSupported) generationConfig.thinkingConfig = { thinkingLevel: THINKING_LEVEL };
    const headers = { "x-goog-api-key": config.llmApiKey };
    const body = { systemInstruction: { parts: [{ text: system }] }, contents: [{ role: "user", parts: [{ text: user }] }], generationConfig };
    let data;
    try {
      data = await postJson(url, headers, body, signal);
    } catch (err) {
      if (generationConfig.thinkingConfig && /HTTP 400/.test(err.message) && /think/i.test(err.message)) {
        console.warn(`[llm] ${model} rejected thinkingLevel=${THINKING_LEVEL}; retrying without it`);
        geminiThinkingSupported = false;
        delete generationConfig.thinkingConfig;
        data = await postJson(url, headers, body, signal);
      } else throw err;
    }
    // Keep only the answer text (skip any "thought" parts).
    return data?.candidates?.[0]?.content?.parts?.filter((p) => !p.thought).map((p) => p.text || "").join("") || "";
  }
  if (provider === "anthropic") {
    const data = await postJson(
      "https://api.anthropic.com/v1/messages",
      { "x-api-key": config.llmApiKey, "anthropic-version": "2023-06-01" },
      { model, max_tokens: 700, temperature: 0, system, messages: [{ role: "user", content: user }] },
      signal
    );
    return (data?.content || []).map((c) => c.text || "").join("");
  }
  const base = config.llmBaseUrl || OPENAI_COMPATIBLE_BASE[provider];
  if (!base) throw new Error(`Unknown LLM provider: ${provider}`);
  const data = await postJson(
    `${base}/chat/completions`,
    { Authorization: `Bearer ${config.llmApiKey || "local"}` },
    { model, temperature: 0, seed: 7, response_format: { type: "json_object" }, messages: [{ role: "system", content: system }, { role: "user", content: user }] },
    signal
  );
  return data?.choices?.[0]?.message?.content || "";
}

/** Pull the first JSON object out of a model reply (models sometimes wrap it in ```json fences). */
function parseJson(text) {
  text = String(text).replace(/<think>[\s\S]*?<\/think>/gi, ""); // reasoning models may prepend their thinking
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("LLM reply had no JSON object");
  return JSON.parse(text.slice(start, end + 1));
}

/**
 * Ask the LLM for a JSON object. Resolves to the parsed object, or null if the
 * LLM is disabled, slow (past timeoutMs) or broken — callers then use their template.
 */
async function completeJson(system, user, timeoutMs) {
  if (!enabled() || timeoutMs < 500) return null;
  const key = hash(`${model}\n${system}\n${user}`);
  if (cache.has(key)) return cache.get(key);

  if (provider === "mock") {
    const out = mockComplete(user);
    cache.set(key, out);
    return out;
  }

  if (Date.now() < pausedUntil) return null; // rate-limited recently: use templates instantly

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  await acquire();
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (timeoutMs - (Date.now() - started) < 500) return null;
      try {
        const text = await rawComplete(system, user, controller.signal);
        const parsed = parseJson(text);
        cache.set(key, parsed);
        return parsed;
      } catch (err) {
        if (err.name === "AbortError") {
          console.warn(`[llm] timed out after ${Date.now() - started}ms — using template`);
          return null;
        }
        if (/HTTP 429/.test(err.message)) {
          pausedUntil = Date.now() + PAUSE_MS;
          console.warn(`[llm] rate limit / quota hit — pausing LLM calls for ${PAUSE_MS / 1000}s, using templates meanwhile`);
          return null;
        }
        const retryable = /HTTP 5\d\d/.test(err.message);
        if (retryable && attempt === 1 && timeoutMs - (Date.now() - started) > 3000) {
          await new Promise((r) => setTimeout(r, 700)); // brief back-off, then one retry
          continue;
        }
        console.warn(`[llm] call failed: ${shortError(err)}`);
        return null;
      }
    }
    return null;
  } finally {
    clearTimeout(timer);
    release();
  }
}

// Mock provider for offline tests: echoes the draft, and every 3rd call slips in a
// made-up number so we can check the validator catches it.
let mockCounter = 0;
function mockComplete(user) {
  mockCounter++;
  const draft = (user.match(/"draft":\s*"((?:[^"\\]|\\.)*)"/) || [])[1];
  const body = draft ? JSON.parse(`"${draft}"`) : "Mock reply.";
  return { body: mockCounter % 3 === 0 ? `${body} 9,731 people agree.` : body, rationale: "mock rewrite" };
}

module.exports = { completeJson, enabled, llmLabel };
