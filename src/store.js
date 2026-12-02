// In-memory state. The judge pushes all context to us and expects us to
// remember it for the whole test, so plain JS Maps are enough.
// (Run a single Node process — every request must see the same memory.)

const SCOPES = ["category", "merchant", "customer", "trigger"];

const contexts = new Map();       // "scope:context_id" -> { version, payload, storedAt }
const conversations = new Map();  // conversation_id -> conversation state (see newConversation)
const usedSuppressionKeys = new Set(); // triggers we already acted on (dedup)
const merchantState = new Map();  // merchant_id -> { optedOut, autoReplyCount, lastAutoReplyText, ... }
const customerState = new Map();  // customer_id -> { optedOut }

// ---------- contexts ----------

function putContext(scope, id, version, payload) {
  const key = `${scope}:${id}`;
  const current = contexts.get(key);
  if (current && current.version >= version) {
    // Same or older version: idempotent no-op, report the version we hold.
    return { ok: false, currentVersion: current.version };
  }
  const storedAt = new Date().toISOString();
  contexts.set(key, { version, payload, storedAt });
  return { ok: true, storedAt };
}

function getContext(scope, id) {
  if (!id) return null;
  const entry = contexts.get(`${scope}:${id}`);
  return entry ? entry.payload : null;
}

function countContexts() {
  const counts = { category: 0, merchant: 0, customer: 0, trigger: 0 };
  for (const key of contexts.keys()) {
    const scope = key.split(":")[0];
    counts[scope] = (counts[scope] || 0) + 1;
  }
  return counts;
}

// ---------- per-merchant / per-customer state ----------

function getMerchantState(merchantId) {
  if (!merchantState.has(merchantId)) {
    merchantState.set(merchantId, {
      optedOut: false,
      autoReplyCount: 0,
      lastInboundText: null,
      sameInboundCount: 0,
      hostileCount: 0,
      lastSentAt: null,
    });
  }
  return merchantState.get(merchantId);
}

function getCustomerState(customerId) {
  if (!customerState.has(customerId)) customerState.set(customerId, { optedOut: false });
  return customerState.get(customerId);
}

// ---------- conversations ----------

function newConversation({ id, merchantId, customerId = null, triggerId = null, kind = null, sendAs = "vera", plan = null }) {
  const conv = {
    id,
    merchantId,
    customerId,
    triggerId,
    kind,
    sendAs,
    plan,            // what we offered to do (used when the merchant says yes)
    stage: "pitched", // pitched -> delivered -> confirmed -> closed
    turns: [],       // { from: "bot" | "merchant" | "customer", body }
    autoReplies: 0,
    hostile: 0,
    offTopic: 0,
    status: "open",  // open | ended
  };
  conversations.set(id, conv);
  return conv;
}

function getConversation(id) {
  return conversations.get(id) || null;
}

function botBodies(conv) {
  return conv.turns.filter((t) => t.from === "bot").map((t) => t.body);
}

function reset() {
  contexts.clear();
  conversations.clear();
  usedSuppressionKeys.clear();
  merchantState.clear();
  customerState.clear();
}

module.exports = {
  SCOPES,
  putContext,
  getContext,
  countContexts,
  getMerchantState,
  getCustomerState,
  newConversation,
  getConversation,
  botBodies,
  usedSuppressionKeys,
  conversations,
  reset,
};
