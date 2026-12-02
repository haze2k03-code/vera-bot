// Tiny .env loader (so we don't need the dotenv package).
// Reads KEY=VALUE lines from .env in the project root, if the file exists.
// Real environment variables (e.g. set on Railway/Render) always win.

const fs = require("fs");
const path = require("path");

function loadEnv() {
  const file = path.join(__dirname, "..", ".env");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m || line.trim().startsWith("#")) continue;
    const [, key, raw] = m;
    const value = raw.replace(/^['"]|['"]$/g, "");
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnv();

const config = {
  port: Number(process.env.PORT || 8080),
  llmProvider: (process.env.LLM_PROVIDER || "none").toLowerCase(),
  llmApiKey: process.env.LLM_API_KEY || "",
  llmModel: process.env.LLM_MODEL || "",
  llmBaseUrl: process.env.LLM_BASE_URL || "",
  teamName: process.env.TEAM_NAME || "Piyush Kumar Mishra",
  teamMembers: (process.env.TEAM_MEMBERS || "Piyush Kumar Mishra").split(",").map((s) => s.trim()),
  contactEmail: process.env.CONTACT_EMAIL || "",
  tickBudgetMs: Number(process.env.TICK_BUDGET_MS || 11000),
  replyBudgetMs: Number(process.env.REPLY_BUDGET_MS || 12000),
};

module.exports = { config };
