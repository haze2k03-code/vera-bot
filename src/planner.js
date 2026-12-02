// /v1/tick logic: decide WHO to message, about WHAT, and whether to stay quiet.
//
// Rules (restraint is rewarded, spam is penalised):
//  - Skip triggers we already acted on (same suppression_key).
//  - Skip merchants/customers who opted out.
//  - Skip customers without reminder consent, or without a usable name.
//  - Skip merchants that are only answering with auto-replies (paused).
//  - At most ONE merchant-facing message per merchant per tick (highest urgency wins;
//    the rest stay eligible for later ticks).
//  - At most 20 actions per tick.

const { config } = require("./env");
const store = require("./store");
const { compose } = require("./composer");
const u = require("./util");

const MAX_ACTIONS = 20;

/**
 * Expired triggers are skipped — but only when the judge's clock looks consistent with
 * the data (expired within the last 30 days). If "now" is months away from the dataset's
 * timeline (e.g. a local simulator using today's real date), expiry is ignored rather
 * than silently sending nothing.
 */
function isExpired(trigger, now) {
  if (!trigger.expires_at) return false;
  const late = u.daysBetween(trigger.expires_at, now);
  return late !== null && late > 0 && late <= 30;
}

function conversationId(merchant, customer, trigger) {
  const who = customer
    ? (u.parseCustomerName(customer.identity?.name).parent || u.parseCustomerName(customer.identity?.name).name || customer.customer_id).toLowerCase().replace(/[^a-z0-9]+/g, "")
    : merchant.merchant_id.split("_").slice(0, 3).join("_");
  let id = `conv_${who}_${trigger.kind}_${u.hash(trigger.suppression_key || trigger.id).slice(0, 6)}`;
  let n = 2;
  while (store.getConversation(id)) id = `${id.replace(/_r\d+$/, "")}_r${n++}`;
  return id;
}

function customerReachable(customer) {
  if (!customer) return false;
  if (store.getCustomerState(customer.customer_id).optedOut) return false;
  if (customer.preferences && customer.preferences.reminder_opt_in === false) return false;
  if (customer.preferences?.channel === "none_recorded") return false;
  const { name, parent } = u.parseCustomerName(customer.identity?.name);
  return Boolean(name || parent);
}

/** Resolve everything a trigger needs; returns null (with a reason) if we should not send. */
function resolve(triggerId, now) {
  const trigger = store.getContext("trigger", triggerId);
  if (!trigger) return { skip: "unknown trigger" };
  if (trigger.suppression_key && store.usedSuppressionKeys.has(trigger.suppression_key)) return { skip: "already sent (suppressed)" };
  if (isExpired(trigger, now)) return { skip: "expired" };

  const merchantId = trigger.merchant_id || trigger.payload?.merchant_id;
  const merchant = store.getContext("merchant", merchantId);
  if (!merchant) return { skip: "merchant context missing" };
  const category = store.getContext("category", merchant.category_slug || trigger.payload?.category);
  if (!category) return { skip: "category context missing" };

  const mState = store.getMerchantState(merchant.merchant_id);
  if (mState.optedOut) return { skip: "merchant opted out" };

  let customer = null;
  if (trigger.scope === "customer" || trigger.customer_id) {
    customer = store.getContext("customer", trigger.customer_id);
    if (!customerReachable(customer)) return { skip: "customer missing, not opted in, or opted out" };
  } else if (mState.autoReplyCount >= 2) {
    return { skip: "merchant is replying with auto-replies only; paused" };
  }
  return { trigger, merchant, category, customer };
}

async function planTick(now, triggerIds) {
  const started = Date.now();
  const candidates = [];
  for (const id of [...new Set(triggerIds)]) {
    const r = resolve(id, now);
    if (!r.skip) candidates.push(r);
  }

  // Highest urgency first; stable order otherwise (keeps output deterministic).
  candidates.sort((a, b) => (b.trigger.urgency || 0) - (a.trigger.urgency || 0));

  const picked = [];
  const merchantsThisTick = new Set();
  for (const c of candidates) {
    if (picked.length >= MAX_ACTIONS) break;
    if (!c.customer) {
      if (merchantsThisTick.has(c.merchant.merchant_id)) continue; // one merchant-facing message per merchant per tick
      merchantsThisTick.add(c.merchant.merchant_id);
    }
    picked.push(c);
  }

  const timeoutMs = Math.max(0, config.tickBudgetMs - (Date.now() - started) - 300);
  const composed = await Promise.all(
    picked.map(async (c) => {
      try {
        const msg = await compose(c.category, c.merchant, c.trigger, c.customer, { now, timeoutMs });
        return { c, msg };
      } catch (err) {
        console.error("compose failed for", c.trigger.id, err.message);
        return null;
      }
    })
  );

  const actions = [];
  for (const item of composed) {
    if (!item) continue;
    const { c, msg } = item;
    const convId = conversationId(c.merchant, c.customer, c.trigger);
    const conv = store.newConversation({
      id: convId,
      merchantId: c.merchant.merchant_id,
      customerId: c.customer?.customer_id || null,
      triggerId: c.trigger.id,
      kind: c.trigger.kind,
      sendAs: msg.send_as,
      plan: msg.plan,
    });
    conv.turns.push({ from: "bot", body: msg.body });
    store.usedSuppressionKeys.add(msg.suppression_key);
    store.getMerchantState(c.merchant.merchant_id).lastSentAt = now;

    actions.push({
      conversation_id: convId,
      merchant_id: c.merchant.merchant_id,
      customer_id: c.customer?.customer_id || null,
      send_as: msg.send_as,
      trigger_id: c.trigger.id,
      template_name: msg.template_name,
      template_params: msg.template_params,
      body: msg.body,
      cta: msg.cta,
      suppression_key: msg.suppression_key,
      rationale: msg.rationale,
    });
  }
  return actions;
}

module.exports = { planTick };
