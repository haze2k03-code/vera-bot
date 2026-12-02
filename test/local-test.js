// Local end-to-end test: starts the bot, pushes the dataset like the judge does,
// runs ticks for the 30 canonical test pairs, and replays the tricky conversations.
//
// Usage:
//   node test/local-test.js <dataset-dir>
// <dataset-dir> can be either:
//   - the "expanded" folder made by generate_dataset.py (categories/ merchants/ customers/ triggers/ test_pairs.json)
//   - the original dataset/ folder from the challenge zip (categories/ + *_seed.json files)

const fs = require("fs");
const path = require("path");

process.env.PORT = process.env.PORT || "0";
const { server } = require("../src/server");

const datasetDir = path.resolve(process.argv[2] || path.join(__dirname, "..", "..", "expanded"));
const SIM_NOW = process.env.SIM_NOW || "2026-04-26T10:30:00Z";
let BASE = "";

// ---------- dataset loading ----------

function readDir(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
}

function loadDataset(dir) {
  const categories = readDir(path.join(dir, "categories"));
  let merchants = readDir(path.join(dir, "merchants"));
  let customers = readDir(path.join(dir, "customers"));
  let triggers = readDir(path.join(dir, "triggers"));
  const seed = (name, key) => {
    const p = path.join(dir, name);
    return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8"))[key] : [];
  };
  if (!merchants.length) merchants = seed("merchants_seed.json", "merchants");
  if (!customers.length) customers = seed("customers_seed.json", "customers");
  if (!triggers.length) triggers = seed("triggers_seed.json", "triggers");
  const pairsFile = path.join(dir, "test_pairs.json");
  const pairs = fs.existsSync(pairsFile) ? JSON.parse(fs.readFileSync(pairsFile, "utf8")).pairs : triggers.map((t, i) => ({ test_id: `S${i + 1}`, trigger_id: t.id }));
  return { categories, merchants, customers, triggers, pairs };
}

// ---------- http ----------

async function call(method, route, body) {
  const t0 = Date.now();
  const res = await fetch(BASE + route, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json(), ms: Date.now() - t0 };
}

const push = (scope, id, version, payload) => call("POST", "/v1/context", { scope, context_id: id, version, payload, delivered_at: SIM_NOW });

// ---------- checks ----------

let failures = 0;
function expect(cond, label) {
  console.log(`  ${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) failures++;
}

const QUALIFYING = ["would you", "do you", "can you tell", "what if", "how about"];
const ACTIONING = ["done", "sending", "draft", "here", "confirm", "proceed", "next"];

async function main() {
  await new Promise((r) => server.listen(Number(process.env.PORT), "127.0.0.1", r));
  BASE = `http://127.0.0.1:${server.address().port}`;
  const data = loadDataset(datasetDir);
  console.log(`Dataset: ${datasetDir}\n  ${data.categories.length} categories, ${data.merchants.length} merchants, ${data.customers.length} customers, ${data.triggers.length} triggers, ${data.pairs.length} test pairs\n`);

  console.log("WARMUP");
  let r = await call("GET", "/v1/healthz");
  expect(r.status === 200 && r.json.status === "ok", "healthz ok before any context");
  r = await call("GET", "/v1/metadata");
  expect(r.status === 200 && r.json.team_name, `metadata (model: ${r.json.model})`);

  for (const c of data.categories) await push("category", c.slug, 1, c);
  for (const m of data.merchants) await push("merchant", m.merchant_id, 1, m);
  for (const c of data.customers) await push("customer", c.customer_id, 1, c);
  r = await call("GET", "/v1/healthz");
  const cl = r.json.contexts_loaded;
  expect(cl.category === data.categories.length && cl.merchant === data.merchants.length && cl.customer === data.customers.length, `contexts_loaded ${JSON.stringify(cl)}`);

  const m0 = data.merchants[0];
  r = await push("merchant", m0.merchant_id, 1, m0);
  expect(r.status === 409 && r.json.current_version === 1, "same version re-push -> 409 stale_version");
  r = await push("merchant", m0.merchant_id, 2, m0);
  expect(r.status === 200 && r.json.accepted, "higher version -> accepted");
  r = await call("POST", "/v1/context", { scope: "banana", context_id: "x", version: 1, payload: {} });
  expect(r.status === 400, "invalid scope -> 400");

  console.log("\nTEST PAIRS (one tick per pair)");
  for (const t of data.triggers) await push("trigger", t.id, 1, t);
  const outputs = [];
  for (const pair of data.pairs) {
    r = await call("POST", "/v1/tick", { now: SIM_NOW, available_triggers: [pair.trigger_id] });
    const action = (r.json.actions || [])[0];
    outputs.push({ pair, action, ms: r.ms });
    const trig = data.triggers.find((t) => t.id === pair.trigger_id);
    console.log(`\n[${pair.test_id}] ${trig?.kind} -> ${pair.merchant_id || trig?.merchant_id}${pair.customer_id ? ` / ${pair.customer_id}` : ""}  (${r.ms}ms)`);
    if (!action) {
      console.log("  (no action — bot chose not to send)");
      continue;
    }
    console.log(`  send_as=${action.send_as} cta=${action.cta} conv=${action.conversation_id}`);
    console.log(`  BODY: ${action.body}`);
    console.log(`  WHY : ${action.rationale}`);
  }
  r = await call("POST", "/v1/tick", { now: SIM_NOW, available_triggers: data.pairs.map((p) => p.trigger_id) });
  expect((r.json.actions || []).length === 0, "re-sending same triggers -> suppressed (0 actions)");

  const sent = outputs.filter((o) => o.action);
  const bodies = sent.map((o) => o.action.body);
  expect(new Set(bodies).size === bodies.length, `no duplicate bodies across ${bodies.length} messages`);
  expect(sent.every((o) => o.action.body && o.action.suppression_key && o.action.rationale), "every action has body, suppression_key, rationale");
  expect(Math.max(...outputs.map((o) => o.ms)) < 15000, `slowest tick ${Math.max(...outputs.map((o) => o.ms))}ms (< 15s)`);

  console.log("\nFULL TICK (all triggers at once)");
  await call("POST", "/v1/teardown");
  for (const c of data.categories) await push("category", c.slug, 1, c);
  for (const m of data.merchants) await push("merchant", m.merchant_id, 1, m);
  for (const c of data.customers) await push("customer", c.customer_id, 1, c);
  for (const t of data.triggers) await push("trigger", t.id, 1, t);
  r = await call("POST", "/v1/tick", { now: SIM_NOW, available_triggers: data.triggers.map((t) => t.id) });
  const acts = r.json.actions || [];
  const merchantFacing = acts.filter((a) => a.send_as === "vera").map((a) => a.merchant_id);
  expect(acts.length <= 20, `${acts.length} actions (cap 20) in ${r.ms}ms`);
  expect(new Set(merchantFacing).size === merchantFacing.length, "max one merchant-facing message per merchant per tick");

  console.log("\nREPLAY: auto-reply hell (same canned text 4x)");
  const conv = acts.find((a) => a.send_as === "vera");
  let ended = false;
  for (let i = 1; i <= 4 && !ended; i++) {
    r = await call("POST", "/v1/reply", { conversation_id: conv.conversation_id, merchant_id: conv.merchant_id, from_role: "merchant", message: "Thank you for contacting us! Our team will respond shortly.", received_at: SIM_NOW, turn_number: i + 1 });
    console.log(`  turn ${i}: ${r.json.action}${r.json.body ? ` — ${r.json.body}` : ""}${r.json.wait_seconds ? ` (${r.json.wait_seconds}s)` : ""}`);
    ended = r.json.action === "end";
  }
  expect(ended, "bot ended after repeated auto-replies");

  console.log("\nREPLAY: intent transition");
  const conv2 = acts.find((a) => a.send_as === "vera" && a.merchant_id !== conv.merchant_id);
  r = await call("POST", "/v1/reply", { conversation_id: conv2.conversation_id, merchant_id: conv2.merchant_id, from_role: "merchant", message: "Ok lets do it. Whats next?", received_at: SIM_NOW, turn_number: 2 });
  console.log(`  bot: ${r.json.action} — ${r.json.body}`);
  const low = (r.json.body || "").toLowerCase();
  expect(ACTIONING.some((w) => low.includes(w)) && !QUALIFYING.some((w) => low.includes(w)), "switched to action mode (no qualifying question)");
  r = await call("POST", "/v1/reply", { conversation_id: conv2.conversation_id, merchant_id: conv2.merchant_id, from_role: "merchant", message: "go", received_at: SIM_NOW, turn_number: 3 });
  console.log(`  merchant: go -> bot: ${r.json.action} — ${r.json.body || ""}`);

  console.log("\nREPLAY: hostile, then off-topic");
  const conv3 = acts.find((a) => a.send_as === "vera" && ![conv.merchant_id, conv2.merchant_id].includes(a.merchant_id));
  for (const [i, msg] of ["You people are useless, total bakwas.", "Can you also help me file my GST?", "Ok fine, yes go ahead"].entries()) {
    r = await call("POST", "/v1/reply", { conversation_id: conv3.conversation_id, merchant_id: conv3.merchant_id, from_role: "merchant", message: msg, received_at: SIM_NOW, turn_number: i + 2 });
    console.log(`  merchant: ${msg}\n  bot: ${r.json.action}${r.json.body ? ` — ${r.json.body}` : ""}`);
  }

  console.log("\nREPLAY: simulator-style fresh conversation ids");
  r = await call("POST", "/v1/reply", { conversation_id: "conv_hostile", merchant_id: data.merchants[1].merchant_id, from_role: "merchant", message: "Stop messaging me. This is useless spam.", received_at: SIM_NOW, turn_number: 2 });
  expect(r.json.action === "end", `opt-out -> end (${r.json.rationale})`);
  r = await call("POST", "/v1/reply", { conversation_id: "conv_intent_1", merchant_id: data.merchants[2].merchant_id, from_role: "merchant", message: "Ok lets do it. Whats next?", received_at: SIM_NOW, turn_number: 2 });
  console.log(`  intent on unknown conv: ${r.json.body}`);
  const low2 = (r.json.body || "").toLowerCase();
  expect(ACTIONING.some((w) => low2.includes(w)) && !QUALIFYING.some((w) => low2.includes(w)), "action mode on a conversation we didn't start");

  const cust = acts.find((a) => a.send_as === "merchant_on_behalf");
  if (cust) {
    console.log("\nREPLAY: customer picks a slot");
    r = await call("POST", "/v1/reply", { conversation_id: cust.conversation_id, merchant_id: cust.merchant_id, customer_id: cust.customer_id, from_role: "customer", message: "1", received_at: SIM_NOW, turn_number: 2 });
    console.log(`  customer: 1 -> bot: ${r.json.action} — ${r.json.body || ""}`);
  }

  console.log(`\n${failures ? `${failures} CHECK(S) FAILED` : "ALL CHECKS PASSED"}`);
  server.close();
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  server.close();
  process.exit(1);
});
