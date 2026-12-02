// HTTP server exposing the 5 endpoints the magicpin judge calls.
// Built on Node's built-in http module (no Express) so there is nothing to install.

const http = require("http");
const { config } = require("./env");
const store = require("./store");
const { planTick } = require("./planner");
const { handleReply } = require("./replies");
const { llmLabel } = require("./llm");

const START = Date.now();
const MAX_BODY_BYTES = 1024 * 1024; // judge caps context at 500 KB; allow headroom

// ---------- tiny helpers ----------

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("payload_too_large"), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(Object.assign(new Error("invalid_json"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

// ---------- route handlers ----------

function healthz(req, res) {
  sendJson(res, 200, {
    status: "ok",
    uptime_seconds: Math.floor((Date.now() - START) / 1000),
    contexts_loaded: store.countContexts(),
  });
}

function metadata(req, res) {
  sendJson(res, 200, {
    team_name: config.teamName,
    team_members: config.teamMembers,
    model: llmLabel(),
    approach:
      "Rule-based planner picks who/what/when (urgency, suppression, consent, opt-outs). " +
      "Per-trigger-kind fact extraction grounds every message in pushed context; an LLM (temperature 0, cached) " +
      "rewrites the grounded draft, and a validator rejects any number not present in the context, falling back to a deterministic template. " +
      "Reply handler detects auto-replies, opt-outs, hostility, off-topic asks and commitment, switching straight to action mode on 'yes'.",
    contact_email: config.contactEmail,
    version: "1.0.0",
    submitted_at: "2026-12-02T00:00:00Z",
  });
}

async function pushContext(req, res) {
  const body = await readJson(req);
  const { scope, context_id, version, payload } = body;
  if (!store.SCOPES.includes(scope)) {
    return sendJson(res, 400, { accepted: false, reason: "invalid_scope", details: `scope must be one of ${store.SCOPES.join(", ")}` });
  }
  if (!context_id || typeof context_id !== "string") {
    return sendJson(res, 400, { accepted: false, reason: "invalid_context_id", details: "context_id is required" });
  }
  if (!Number.isInteger(version)) {
    return sendJson(res, 400, { accepted: false, reason: "invalid_version", details: "version must be an integer" });
  }
  if (!payload || typeof payload !== "object") {
    return sendJson(res, 400, { accepted: false, reason: "invalid_payload", details: "payload must be an object" });
  }
  const result = store.putContext(scope, context_id, version, payload);
  if (!result.ok) {
    return sendJson(res, 409, { accepted: false, reason: "stale_version", current_version: result.currentVersion });
  }
  sendJson(res, 200, { accepted: true, ack_id: `ack_${context_id}_v${version}`, stored_at: result.storedAt });
}

async function tick(req, res) {
  const body = await readJson(req);
  const now = body.now || new Date().toISOString();
  const triggers = Array.isArray(body.available_triggers) ? body.available_triggers : [];
  try {
    const actions = await planTick(now, triggers);
    sendJson(res, 200, { actions });
  } catch (err) {
    console.error("tick failed:", err);
    sendJson(res, 200, { actions: [] }); // never break the judge's loop
  }
}

async function reply(req, res) {
  const body = await readJson(req);
  if (!body.conversation_id || typeof body.message !== "string") {
    return sendJson(res, 400, { error: "conversation_id and message are required" });
  }
  try {
    sendJson(res, 200, await handleReply(body));
  } catch (err) {
    console.error("reply failed:", err);
    sendJson(res, 200, { action: "wait", wait_seconds: 1800, rationale: "Internal error while composing; backing off instead of sending something unchecked." });
  }
}

function teardown(req, res) {
  store.reset();
  sendJson(res, 200, { ok: true, wiped: true });
}

// ---------- router ----------

const routes = {
  "GET /v1/healthz": healthz,
  "GET /v1/metadata": metadata,
  "POST /v1/context": pushContext,
  "POST /v1/tick": tick,
  "POST /v1/reply": reply,
  "POST /v1/teardown": teardown,
  "GET /": (req, res) => sendJson(res, 200, { name: "vera-bot", endpoints: Object.keys(routes) }),
};

const server = http.createServer(async (req, res) => {
  const path = req.url.split("?")[0].replace(/\/+$/, "") || "/";
  const handler = routes[`${req.method} ${path}`];
  if (!handler) return sendJson(res, 404, { error: "not_found" });
  try {
    await handler(req, res);
  } catch (err) {
    sendJson(res, err.status || 500, { accepted: false, reason: err.message || "server_error" });
  }
});

if (require.main === module) {
  server.listen(config.port, "0.0.0.0", () => {
    console.log(`vera-bot listening on :${config.port} (LLM: ${llmLabel()})`);
  });
}

module.exports = { server };
