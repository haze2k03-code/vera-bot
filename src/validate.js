// Checks an LLM-written message before we send it. If any check fails, the
// composer falls back to the deterministic template, which only uses
// values taken from the contexts.
//
// The most important check: every number in the message must exist somewhere
// in the context we were given (or in the template we built from it).
// This is our main defence against hallucinated facts.

const NUMBER_RE = /\d[\d,]*(?:\.\d+)?/g;

function normalise(token) {
  const n = Number(String(token).replace(/,/g, ""));
  return Number.isFinite(n) ? String(Math.round(n * 1000) / 1000) : null;
}

/** All numbers we are allowed to mention, collected from any values (objects, strings, numbers). */
function allowedNumbers(...sources) {
  const allowed = new Set();
  const add = (n) => {
    const s = normalise(n);
    if (s !== null) allowed.add(s);
  };
  const walk = (v) => {
    if (v === null || v === undefined) return;
    if (typeof v === "number") {
      add(v);
      add(Math.abs(v));
      if (Math.abs(v) < 1) {
        // 0.38 can be written as 38%, 0.021 as 2.1%
        add(Math.round(Math.abs(v) * 100));
        add(Math.round(Math.abs(v) * 1000) / 10);
      }
      return;
    }
    if (typeof v === "string") {
      for (const m of v.match(NUMBER_RE) || []) add(m);
      return;
    }
    if (Array.isArray(v)) return v.forEach(walk);
    if (typeof v === "object") return Object.values(v).forEach(walk);
  };
  sources.forEach(walk);
  return allowed;
}

const GREETINGS = new Set(["hi", "hey", "hello", "namaste", "dr", "dr.", "good", "quick", "reply", "yes", "no", "stop", "ok", "done"]);

/**
 * Multi-word proper names in `text` (e.g. "Lajpat Nagar", "Smile Studio") that don't appear in `source`.
 * A rewrite of a draft has no reason to introduce new names or places.
 */
function newProperNames(text, source) {
  const src = source.toLowerCase().replace(/\bdr\.\s/g, "dr ");
  const found = [];
  // Within a sentence only ("Jun. Your" is two sentences, not a name). Keep "Dr. X" together.
  const sentences = text.replace(/\bDr\.\s/g, "Dr ").split(/(?<=[.!?:;—–-])\s+/);
  for (const m of sentences.flatMap((t) => [...t.matchAll(/\b([A-Z][a-zA-Z'&]+(?:\s+[A-Z][a-zA-Z'&]+)+)/g)])) {
    const words = m[1].split(/\s+/).filter((w) => !GREETINGS.has(w.toLowerCase().replace(/[.,]$/, "")));
    if (words.length < 2) continue;
    const phrase = words.join(" ").replace(/[.,]$/, "");
    if (!src.includes(phrase.toLowerCase())) found.push(phrase);
  }
  return found;
}

function check(body, { allowed, taboos = [], previousBodies = [], requireReply = true, mustKeep = [], mustMentionOneOf = [], mustNotContain = [], strictSmallNumbers = false, sourceText = null }) {
  const problems = [];
  const text = body || "";

  // Exact strings the rewrite must keep word-for-word (slot labels like "Thu 6 Nov, 5pm", batch numbers).
  // Small numbers aren't checked by the number rule, so this is what stops "5pm" quietly becoming "6pm".
  for (const s of mustKeep) {
    if (s && !text.includes(s)) problems.push(`dropped or changed exact detail: "${s}"`);
  }
  // Customer-facing messages must say who they're from.
  if (mustMentionOneOf.length && !mustMentionOneOf.some((n) => n && text.toLowerCase().includes(n.toLowerCase()))) {
    problems.push(`missing a required name (${mustMentionOneOf.join(" / ")})`);
  }
  if (/₹\s*₹/.test(text)) problems.push("doubled currency symbol");
  if (sourceText) {
    for (const name of newProperNames(text, sourceText)) problems.push(`new name/place not in draft: "${name}"`);
  }
  for (const s of mustNotContain) {
    if (s && text.toLowerCase().includes(s.toLowerCase())) problems.push(`wrong voice: "${s}"`);
  }
  if (typeof body !== "string" || body.trim().length < 30) problems.push("body too short or missing");
  if (body && body.length > 900) problems.push("body too long");

  for (const token of (body || "").match(NUMBER_RE) || []) {
    const n = normalise(token);
    if (n === null) continue;
    // In strict mode (rewriting a draft) every number must come from the draft, even small ones —
    // otherwise "Trios 5" -> "Trios 3" or "2026-11-04" -> "2026-10-04" would slip through.
    if (strictSmallNumbers ? Number(n) <= 1 : Number(n) <= 12) continue;
    if (!allowed.has(n)) problems.push(`number not in context: ${token}`);
  }

  const lower = (body || "").toLowerCase();
  for (const t of taboos) {
    const word = String(t).toLowerCase().replace(/\s*\(.*\)\s*/, "").trim();
    if (word && lower.includes(word)) problems.push(`taboo phrase: ${word}`);
  }
  if (/https?:\/\//i.test(body || "")) problems.push("contains a URL not provided in context");
  if (previousBodies.some((p) => p.trim() === (body || "").trim())) problems.push("repeats an earlier message");
  if (requireReply && !/reply|confirm|\?/i.test(body || "")) problems.push("no clear call to action");

  return problems;
}

module.exports = { allowedNumbers, check, newProperNames };
