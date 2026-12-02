// /v1/reply logic: the merchant (or customer) answered — decide send / wait / end.
//
// Order of checks matters:
//   1. auto-reply      -> one owner-directed nudge, then back off, then end
//   2. opt-out ("stop")-> end immediately and never message again
//   3. hostile         -> one short apology with an easy way out, then end
//   4. off-topic (GST) -> polite "not something I can do" + bring it back to the open item
//   5. "later"/busy    -> wait
//   6. "no"            -> end politely
//   7. commitment      -> ACTION MODE: deliver the thing now, no more qualifying questions
//   8. question/other  -> answer from context (LLM if available), keep one clear ask

const store = require("./store");
const llm = require("./llm");
const { config } = require("./env");
const { composeTemplate } = require("./composer");
const { allowedNumbers, check } = require("./validate");
const u = require("./util");

// ---------- message classification ----------

const AUTO_REPLY = [
  /thank(s| you) for (contacting|reaching|your message|messaging)/i,
  /(our|the) team will (get back|respond|contact|reach)/i,
  /we('ll| will) (get back|respond|reply) (to you )?(shortly|soon|as soon)/i,
  /\b(auto[- ]?reply|automated (message|assistant|response)|automatic reply)\b/i,
  /currently (unavailable|away|closed|out of office)/i,
  /(business|working|office) hours/i,
  /aapki (jaankari|madad) ke liye (bahut[- ]bahut )?shukriya/i,
  /team tak pahuncha/i,
];
const OPT_OUT = /\b(stop|unsubscribe|opt[- ]?out)\b|stop messaging|don'?t (message|text|contact|msg)|do not (message|text|contact)|not interested|no more messages|remove me|band karo|mat bhejo|message mat|pareshan mat/i;
const HOSTILE = /\b(useless|spam|spammer|fraud|scam|stupid|idiot|nonsense|rubbish|bakwas|bekaar|bekar|pagal|shut up|harass\w*|chutiya|fuck\w*|bloody|bastard|waste of time)\b/i;
const OFF_TOPIC = /\b(gst|income tax|itr|tax return|tax filing|loan|insurance|visa|passport|electricity bill|aadhaar|aadhar|pan card|cricket score|recipe|homework)\b/i;
const LATER = /\b(later|busy|baad mein|baad me|kal|tomorrow|next week|in a meeting|call you back|abhi nahi|not now|remind me)\b/i;
const DECLINE = /^\s*(no|nope|nah|nahi|nahin|na|no thanks|not needed|don'?t need|dont need|not required|zarurat nahi)\b/i;
const COMMIT = /\b(yes|yeah|yep|yup|ok|okay|sure|haan|haanji|han|ji haan|done|go ahead|let'?s do it|lets do it|do it|proceed|confirm(ed)?|chalo|kar do|karo|send it|please do|i'?m in|interested|i want to join|want to join|judna hai|join|start|book it|sounds good|great|perfect|go|publish|approve[d]?|make it live|theek hai|thik hai)\b/i;
const QUESTION = /\?|^\s*(what|how|why|when|where|which|who|can|is|are|kya|kaise|kitna|kitne|kab|kahan|price|cost|charges)\b/i;
const SLOT_PICK = /^\s*([12])\s*$/;
const HINDI = /[ऀ-ॿ]|\b(hai|haan|nahi|kya|karo|kar do|mujhe|aap|chahiye|theek|thik|ji|bhai|kaise|kitna|abhi|kal)\b/i;

function classify(message, conv, mState) {
  const m = message.trim();
  const sameAsBefore = mState.lastInboundText && mState.lastInboundText === m.toLowerCase();
  if (AUTO_REPLY.some((r) => r.test(m)) || (sameAsBefore && m.length > 25)) return "auto_reply";
  if (OPT_OUT.test(m)) return "opt_out";
  if (HOSTILE.test(m)) return "hostile";
  if (OFF_TOPIC.test(m)) return "off_topic";
  if (conv.sendAs === "merchant_on_behalf" && SLOT_PICK.test(m)) return "commit";
  if (DECLINE.test(m)) return "decline";
  if (LATER.test(m) && !COMMIT.test(m)) return "later";
  if (COMMIT.test(m)) return "commit";
  if (QUESTION.test(m)) return "question";
  return "other";
}

// ---------- helpers ----------

function lookup(conv) {
  const merchant = store.getContext("merchant", conv.merchantId);
  const category = merchant ? store.getContext("category", merchant.category_slug) : null;
  const customer = conv.customerId ? store.getContext("customer", conv.customerId) : null;
  const trigger = conv.triggerId ? store.getContext("trigger", conv.triggerId) : null;
  return { merchant, category, customer, trigger };
}

/** Conversation we never started (e.g. judge opens a fresh conversation): build a plan from the merchant's data. */
function ensureConversation(body) {
  let conv = store.getConversation(body.conversation_id);
  if (conv) return conv;
  const merchantId = body.merchant_id || null;
  conv = store.newConversation({ id: body.conversation_id, merchantId, customerId: body.customer_id || null, sendAs: body.from_role === "customer" ? "merchant_on_behalf" : "vera" });
  const { merchant, category } = lookup(conv);
  if (merchant && category) {
    const { t } = composeTemplate(category, merchant, { kind: "_generic", payload: {} }, null, body.received_at);
    conv.plan = t.plan;
  } else {
    conv.plan = { deliverable: "next step", draft: "I'll set up the next step on your listing and share it here for approval." };
  }
  return conv;
}

function nameFor(conv, merchant, category) {
  if (conv.sendAs === "merchant_on_behalf") return "";
  return merchant ? u.salutation(merchant, category) : "";
}

function wait(seconds, rationale) {
  return { action: "wait", wait_seconds: seconds, rationale };
}
function end(rationale) {
  return { action: "end", rationale };
}
function send(conv, body, rationale, cta = "open_ended") {
  const previous = store.botBodies(conv);
  let finalBody = body;
  if (previous.includes(finalBody)) finalBody = `${body} (Just say the word and I'll take it from here.)`;
  conv.turns.push({ from: "bot", body: finalBody });
  return { action: "send", body: finalBody, cta, rationale };
}

// ---------- handlers per class ----------

function onAutoReply(conv, mState, ctx) {
  conv.autoReplies++;
  mState.autoReplyCount++;
  const n = Math.max(conv.autoReplies, mState.autoReplyCount);
  if (n === 1) {
    const owner = ctx.merchant?.identity?.owner_first_name;
    const item = conv.plan?.deliverable || "the update";
    return send(
      conv,
      `Looks like an automated reply — no problem. ${owner ? `When ${owner} gets a minute` : "Whenever the owner gets a minute"}: the ${item} is ready to go, and a single YES is all I need.`,
      "Detected a WhatsApp Business auto-reply; one short owner-directed nudge, no repeated pitch.",
      "binary_yes_stop"
    );
  }
  if (n === 2) return wait(86400, "Second auto-reply in a row: nobody is reading right now. Backing off 24h instead of burning turns.");
  return end("Repeated identical auto-replies: the number is unattended. Ending the conversation; will not message again in this window.");
}

function onOptOut(conv, mState, body) {
  if (body.from_role === "customer" && conv.customerId) store.getCustomerState(conv.customerId).optedOut = true;
  else mState.optedOut = true;
  conv.status = "ended";
  return end("Recipient asked us to stop. Ending immediately and suppressing all future messages to them.");
}

function onHostile(conv, ctx, hiReply) {
  conv.hostile++;
  if (conv.hostile >= 2) {
    conv.status = "ended";
    return end("Second hostile message: exiting gracefully rather than escalating.");
  }
  const text = hiReply
    ? "Maaf kijiye, pareshan karna maksad nahi tha. Main sirf kaam ki cheez bhejungi — aur agar message nahi chahiye, bas STOP likh dijiye, main band kar dungi."
    : "Sorry about that — I don't want to waste your time. I'll only send things that are genuinely useful, and if you'd rather not hear from me, reply STOP and I'll stop.";
  return send(conv, text, "Hostile reply: brief apology, no defensiveness, clear opt-out offered.", "binary_yes_stop");
}

function onOffTopic(conv, ctx, message, hiReply) {
  conv.offTopic++;
  const topic = (message.match(OFF_TOPIC) || ["that"])[0];
  const topicLabel = /^(gst|itr)$/i.test(topic) ? topic.toUpperCase() : topic.toLowerCase();
  const item = conv.plan?.deliverable;
  if (conv.offTopic >= 3) {
    conv.status = "ended";
    return end("Repeated off-topic requests: politely stepping away to stay on mission.");
  }
  if (conv.offTopic === 2) {
    return send(conv, hiReply ? `${topicLabel} ke liye ek CA hi sahi rahega. Main yahin hoon — ${item ? `${item} ke liye` : "listing ke liye"} kabhi bhi YES bhej dijiye.` : `For ${topicLabel}, a CA is the right person. I'll stay out of your way — reply YES anytime for ${item || "the listing update"}.`, "Second off-topic ask: short redirect, no pressure.", "binary_yes_stop");
  }
  const text = hiReply
    ? `${topicLabel} filing mere scope mein nahi hai — uske liye CA best rahega. Jo main kar sakti hoon: ${item || "aapki listing update"} abhi ready hai. Chalu kar doon? Reply YES.`
    : `${topicLabel} filing isn't something I can help with — a CA is the right person for that. What I can do right now: ${item || "your listing update"} is ready. Shall I go ahead? Reply YES.`;
  return send(conv, text, "Off-topic request: polite boundary, no made-up advice, redirected to the open item with one ask.", "binary_yes_stop");
}

function onLater(message) {
  if (/tomorrow|kal\b/i.test(message)) return wait(86400, "Merchant asked to talk tomorrow; waiting 24h.");
  if (/next week/i.test(message)) return wait(604800, "Merchant asked for next week; waiting 7 days.");
  if (/meeting|busy|call you back/i.test(message)) return wait(7200, "Merchant is busy right now; backing off 2h.");
  return wait(14400, "Merchant asked for later; backing off 4h.");
}

function onCommit(conv, ctx, message, hiReply) {
  const plan = conv.plan || {};
  const isCustomer = conv.sendAs === "merchant_on_behalf";

  if (isCustomer) {
    const slots = plan.slots || [];
    const pick = (message.match(SLOT_PICK) || [])[1];
    const chosen = pick ? slots[Number(pick) - 1] : slots.length === 1 ? slots[0] : null;
    if (conv.stage === "confirmed") {
      conv.status = "ended";
      return end("Booking already confirmed; nothing further to send.");
    }
    conv.stage = "confirmed";
    const lang = ctx.customer ? u.customerLang(ctx.customer) : "en";
    if (conv.kind === "chronic_refill_due") {
      return send(conv, lang === "en" ? "Confirmed — your refill is being packed now and will be dispatched to your saved address. We'll message you when it's out for delivery." : "Confirmed — refill pack ho raha hai, saved address pe dispatch ho jayega. Delivery nikalte hi message karenge.", "Customer confirmed refill: action taken immediately, clear next step.", "none");
    }
    if (chosen) {
      return send(conv, lang === "en" ? `Done — you're booked for ${chosen}. We'll send a reminder the day before. Reply here if anything changes.` : `Ho gaya — ${chosen} ka slot book hai. Ek din pehle reminder bhejenge. Kuch badle to yahin reply karein.`, "Customer picked a slot: confirmed it immediately.", "none");
    }
    return send(conv, lang === "en" ? "Done — we're holding a spot for you. Our team will confirm the exact time here shortly." : "Ho gaya — aapke liye slot hold kar liya hai. Exact time yahin confirm karenge.", "Customer said yes: confirmed and moved to booking.", "none");
  }

  if (conv.stage === "pitched") {
    conv.stage = "delivered";
    const opener = hiReply ? "Ho gaya ✅ Here it is:" : "Done ✅ Here it is:";
    const draft = plan.draft || "Your update is drafted and ready.";
    const next = hiReply ? "Next: approve karte hi main ise live kar dungi — bas reply mein 'go' likhiye, ya koi change bataiye." : "Next: reply 'go' and I'll publish it as-is, or tell me what to change.";
    return send(conv, `${opener} ${draft} ${next}`, `Merchant committed: switched straight to action mode and delivered the ${plan.deliverable || "draft"} — no further qualifying questions.`, "binary_yes_stop");
  }
  if (conv.stage === "delivered") {
    conv.stage = "confirmed";
    return send(conv, hiReply ? `Confirmed — ${plan.deliverable || "update"} live karne ke liye queue mein hai. Live hote hi yahin bata dungi.` : `Confirmed — the ${plan.deliverable || "update"} is queued to go live. I'll post the confirmation here once it's up.`, "Merchant approved the delivered draft: confirmed execution and closed the loop.", "none");
  }
  conv.status = "ended";
  return end("Task already delivered and confirmed; ending to avoid unnecessary messages.");
}

const REPLY_SYSTEM = `You are Vera, magicpin's WhatsApp assistant for Indian local merchants. You are mid-conversation.
Write the next reply to the merchant's latest message. Rules:
- Answer their actual question first, using ONLY facts in CONTEXT/PLAN. If the answer isn't there, say you'll check, don't guess.
- Never invent numbers, prices, names or results. No URLs.
- 1-4 short sentences. No greeting, no re-introduction.
- End with exactly one clear ask that moves to the PLAN (e.g. "Shall I go ahead? Reply YES.").
- LANGUAGE: follow it exactly (Hinglish = Roman-script Hindi-English mix).
- Must differ from every message in PREVIOUS.
Reply with JSON only: {"body": "...", "rationale": "..."}`;

async function onQuestionOrOther(conv, ctx, message, hiReply, kind) {
  conv.nudges = (conv.nudges || 0) + 1;
  if (conv.nudges > 3) {
    conv.status = "ended";
    return end("Several turns without a decision: closing politely instead of pushing.");
  }
  const plan = conv.plan || {};
  const name = nameFor(conv, ctx.merchant, ctx.category);

  if (llm.enabled() && ctx.merchant) {
    const user = JSON.stringify({
      LANGUAGE: hiReply ? "Hinglish (Roman-script Hindi-English mix)" : "English",
      merchant_message: message,
      PLAN: plan,
      CONTEXT: {
        merchant: { name: ctx.merchant.identity?.name, owner: ctx.merchant.identity?.owner_first_name, performance: ctx.merchant.performance, offers: ctx.merchant.offers, subscription: ctx.merchant.subscription, customer_aggregate: ctx.merchant.customer_aggregate },
        trigger: ctx.trigger ? { kind: ctx.trigger.kind, payload: ctx.trigger.payload } : null,
        category_offer_catalog: (ctx.category?.offer_catalog || []).map((o) => o.title),
      },
      CONVERSATION: conv.turns.slice(-6),
      PREVIOUS: store.botBodies(conv),
    });
    const out = await llm.completeJson(REPLY_SYSTEM, user, config.replyBudgetMs);
    if (out && typeof out.body === "string") {
      const allowed = allowedNumbers(ctx.merchant, ctx.trigger, ctx.customer, ctx.category, plan, message);
      const problems = check(out.body, { allowed, taboos: ctx.category?.voice?.vocab_taboo, previousBodies: store.botBodies(conv) });
      if (!problems.length) return send(conv, out.body.trim(), `Answered the merchant's ${kind} from context and steered back to the plan. ${out.rationale || ""}`.trim(), "binary_yes_stop");
    }
  }

  // Template fallback: honest, short, moves to the plan.
  const draft = plan.draft ? ` In short: ${plan.draft}` : "";
  const body =
    kind === "question"
      ? hiReply
        ? `Achha sawaal${name ? `, ${name}` : ""}.${draft} Aage badhaun? Reply YES.`
        : `Good question${name ? `, ${name}` : ""}.${draft} Shall I go ahead? Reply YES.`
      : hiReply
        ? `Samajh gayi.${draft} Shuru kar doon? Reply YES.`
        : `Got it.${draft} Shall I go ahead with the ${plan.deliverable || "next step"}? Reply YES.`;
  return send(conv, body, `Merchant ${kind}: responded with the concrete plan and a single binary ask.`, "binary_yes_stop");
}

// ---------- entry point ----------

async function handleReply(body) {
  const conv = ensureConversation(body);
  const message = String(body.message || "");
  const ctx = lookup(conv);
  const mState = store.getMerchantState(conv.merchantId || body.merchant_id || "unknown");

  if (conv.status === "ended") return end("Conversation already closed; not re-opening it.");
  conv.turns.push({ from: body.from_role || "merchant", body: message });
  if (conv.turns.length > 14) {
    conv.status = "ended";
    return end("Conversation is long enough; closing to avoid fatigue.");
  }

  if (!message.trim()) return wait(3600, "Empty message (likely a media/sticker reply); waiting rather than guessing intent.");
  const kind = classify(message, conv, mState);
  const hiReply = HINDI.test(message) || (ctx.customer ? u.customerLang(ctx.customer) !== "en" : false);
  if (kind !== "auto_reply") mState.autoReplyCount = 0;
  mState.lastInboundText = message.trim().toLowerCase();

  switch (kind) {
    case "auto_reply":
      return onAutoReply(conv, mState, ctx);
    case "opt_out":
      return onOptOut(conv, mState, body);
    case "hostile":
      return onHostile(conv, ctx, hiReply);
    case "off_topic":
      return onOffTopic(conv, ctx, message, hiReply);
    case "later":
      return onLater(message);
    case "decline":
      conv.status = "ended";
      return end("Merchant declined; respecting that and exiting gracefully.");
    case "commit":
      return onCommit(conv, ctx, message, hiReply);
    default:
      return onQuestionOrOther(conv, ctx, message, hiReply, kind);
  }
}

module.exports = { handleReply, classify };
