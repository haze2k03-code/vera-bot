// compose(category, merchant, trigger, customer?) -> message
//
// Step 1: build a deterministic, fact-grounded draft (templates.js).
// Step 2: if an LLM is configured, ask it to polish the draft using ONLY the given facts.
// Step 3: validate the LLM version (numbers, taboos, repetition). If it fails or is slow,
//         send the template draft instead. Same input -> same output either way.

const u = require("./util");
const templates = require("./templates");
const llm = require("./llm");
const { allowedNumbers, check } = require("./validate");

const SYSTEM_PROMPT = `You write WhatsApp messages for Vera, magicpin's assistant for Indian local merchants (and, when sending on a merchant's behalf, for their customers).

Rewrite the DRAFT into the best possible message. Hard rules:
1. Use ONLY facts present in DRAFT (CONTEXT is background). Never invent numbers, names, dates, times, prices, studies, competitors, symptoms, services or reasons. Do not add new topics the draft doesn't mention.
2. Keep the draft's core facts exactly: numbers, dates, times, slot labels, prices, sources, and the reason for messaging now. Copy slot labels and offer titles character-for-character.
3. Exactly one call to action, as the last sentence. Keep the draft's reply keyword (YES / CONFIRM / 1 / 2).
4. No greeting fluff ("Hope you're doing well"), no self-introduction, no hype or ALL CAPS, no URLs.
5. Match the voice given in VOICE. Never use any TABOO phrase.
6. Language: follow LANGUAGE exactly. Hinglish means natural Roman-script Hindi-English code-mix. Keep the draft's Hinglish phrases spelled exactly as in the draft.
9. If SEND_AS is the merchant writing to a customer: keep the line saying who it's from (business or owner name), and use no medical or technical terms beyond those in the draft.
7. Concise: 2-5 short sentences, under 600 characters, unless the draft is a multi-line plan.
8. Must differ from every message in PREVIOUS.

Reply with JSON only: {"body": "..."}`;

function languageInstruction(ctx) {
  if (ctx.customer) {
    const lang = u.customerLang(ctx.customer);
    if (lang === "hi") return "Hinglish, mostly Hindi words in Roman script (customer prefers Hindi)";
    if (lang === "mix") return "Hinglish (Hindi-English mix, Roman script)";
    return "English";
  }
  return ctx.hi ? "English with a light Hinglish touch, especially in the closing ask (merchant speaks Hindi)" : "English";
}

/** Only the parts of each context that matter for this message — keeps the prompt small and fast. */
function promptContext(ctx) {
  const { category, merchant, trigger, customer } = ctx;
  const digestIds = Object.values(trigger.payload || {}).filter((v) => typeof v === "string");
  return {
    category: {
      slug: category.slug,
      peer_stats: category.peer_stats,
      offer_catalog: (category.offer_catalog || []).map((o) => o.title),
      relevant_digest: (category.digest || []).filter((d) => digestIds.includes(d.id)),
      seasonal_beats: category.seasonal_beats,
    },
    merchant: {
      name: merchant.identity?.name,
      owner_first_name: merchant.identity?.owner_first_name,
      locality: merchant.identity?.locality,
      city: merchant.identity?.city,
      languages: merchant.identity?.languages,
      subscription: merchant.subscription,
      performance: merchant.performance,
      offers: merchant.offers,
      customer_aggregate: merchant.customer_aggregate,
      signals: merchant.signals,
      review_themes: merchant.review_themes,
      recent_conversation: (merchant.conversation_history || []).slice(-3),
    },
    trigger: { kind: trigger.kind, urgency: trigger.urgency, payload: trigger.payload },
    customer: customer || undefined,
  };
}

function buildCtx(category, merchant, trigger, customer, now) {
  return {
    category,
    merchant,
    trigger,
    customer: customer || null,
    now: now || new Date().toISOString(),
    sal: u.salutation(merchant, category),
    hi: u.speaksHindi(merchant),
  };
}

/**
 * Deterministic part only (no LLM). Exposed so tests and the reply handler can reuse it.
 */
const BROKEN = /\bundefined\b|\bNaN\b|\bnull\b|:\s*\.|\[object Object\]/;

function composeTemplate(category, merchant, trigger, customer, now) {
  const ctx = buildCtx(category, merchant, trigger, customer, now);
  let t = templates.build(ctx);
  let body = t.lines.filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  // Safety net: if missing data leaked into the text, fall back to the generic builder.
  if (BROKEN.test(body)) {
    console.warn(`[compose] template for ${trigger.kind} produced broken text, using generic fallback`);
    t = templates.build({ ...ctx, trigger: { ...trigger, kind: "_generic" } });
    body = t.lines.filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  }
  return { ctx, t, body };
}

async function compose(category, merchant, trigger, customer, { now, previousBodies = [], timeoutMs = 8000 } = {}) {
  const { ctx, t, body: draft } = composeTemplate(category, merchant, trigger, customer, now);
  const sendAs = customer ? "merchant_on_behalf" : "vera";

  let body = draft;
  let rationale = t.rationale;
  let source = "template";

  if (llm.enabled()) {
    const user = JSON.stringify({
      LANGUAGE: languageInstruction(ctx),
      VOICE: customer
        ? { tone: category.voice?.tone, audience: "the merchant's customer — plain, warm, non-technical" }
        : { tone: category.voice?.tone, register: category.voice?.register, vocab_allowed: category.voice?.vocab_allowed },
      TABOO: category.voice?.vocab_taboo || [],
      SEND_AS: sendAs === "vera" ? "Vera, writing to the merchant" : `the merchant (${merchant.identity?.name}), writing to their customer`,
      draft,
      CONTEXT: promptContext(ctx),
      PREVIOUS: previousBodies.slice(-5),
    });
    const out = await llm.completeJson(SYSTEM_PROMPT, user, timeoutMs);
    if (out && typeof out.body === "string") {
      // The LLM is only rewriting the draft, so every number it uses must already be in the draft.
      const allowed = allowedNumbers(draft, t.facts || []);
      const mustKeep = [...(t.plan?.slots || []), ...((trigger.payload || {}).affected_batches || [])];
      // Customer messages must say who they're from; merchant messages must still address the merchant by name.
      const mustMentionOneOf = customer
        ? [merchant.identity?.name, u.ownerFirstName(merchant)].filter(Boolean)
        : [u.ownerFirstName(merchant), ctx.sal].filter(Boolean);
      // Merchant-facing messages come from Vera, never "from" the merchant's own business.
      const biz = merchant.identity?.name;
      // (Phrases the draft itself uses legitimately, e.g. "hear it from <biz>", are allowed.)
      const mustNotContain = !customer && biz
        ? [`${biz} here`, `from ${biz}`, `it's ${biz}`, `this is ${biz}`].filter((ph) => !draft.toLowerCase().includes(ph.toLowerCase()))
        : [];
      const problems = check(out.body, { allowed, taboos: category.voice?.vocab_taboo, previousBodies, requireReply: t.cta !== "none", mustKeep, mustMentionOneOf, mustNotContain, strictSmallNumbers: true, sourceText: draft });
      if (problems.length === 0) {
        body = out.body.trim();
        // Rationale stays the template's: it's written from the same facts the code chose,
        // so it always matches the message. (LLM rationales were sometimes made up.)
        source = "llm";
      } else {
        console.warn(`[compose] LLM draft rejected for ${trigger.id}: ${problems.join("; ")} — using template`);
      }
    }
  }

  // Template guard: never repeat a body verbatim.
  if (previousBodies.includes(body)) body = `${body} (Follow-up)`;

  return {
    body,
    cta: t.cta,
    send_as: sendAs,
    suppression_key: trigger.suppression_key || `${trigger.kind}:${merchant.merchant_id}:${trigger.id}`,
    rationale,
    template_name: `${sendAs === "vera" ? "vera" : "merchant"}_${trigger.kind}_v1`,
    template_params: [customer ? u.parseCustomerName(customer.identity?.name).name || "" : ctx.sal, draft.split(/(?<=[.!?])\s+/)[0] || draft, draft.split(/(?<=[.!?])\s+/).slice(-1)[0] || ""],
    plan: t.plan,
    source,
  };
}

module.exports = { compose, composeTemplate };
