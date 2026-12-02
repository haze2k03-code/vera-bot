# Setup, Testing and Deployment

## 1. Requirements

- Node.js 18 or newer (`node --version`)
- Python 3 (only to run magicpin's dataset generator and judge simulator)
- No `npm install` needed: the bot has zero dependencies.

## 2. Folder layout

```
your-folder/
├── vera-bot/                  <- this project
└── magicpin-ai-challenge/     <- unzipped challenge package (dataset/, judge_simulator.py, ...)
```

## 3. Run the bot locally

```bash
cd vera-bot
cp .env.example .env
npm start
```

Open http://localhost:8080/v1/healthz. You should see `"status": "ok"`.

**Without an LLM key:** the bot runs in template-only mode. This mode is fully deterministic and already grounded in the data.

**With a key:** set these in `.env`:
- `LLM_PROVIDER`: one of `gemini`, `openai`, `groq`, `deepseek`, `openrouter` or `anthropic`
- `LLM_API_KEY`: your key
- `LLM_MODEL`: optional; the default for each provider is in `src/llm.js`

Then restart the bot. `/v1/metadata` will show the provider and model in use.

Never commit `.env`. It's already listed in `.gitignore`.

## 4. Test it

**Our own end-to-end test (no API key needed):**

```bash
# generate the full 50-merchant / 100-trigger dataset once
cd ../magicpin-ai-challenge
python3 dataset/generate_dataset.py --seed-dir dataset --out ../expanded

cd ../vera-bot
npm test -- ../expanded
```

This prints every message for the 30 canonical test pairs and replays the auto-reply, intent and hostile conversations. It ends with `ALL CHECKS PASSED`.

**magicpin's judge simulator (needs an LLM key for scoring):**

1. Start the bot: `npm start`
2. Edit the top of `judge_simulator.py`: set `BOT_URL = "http://localhost:8080"`, `LLM_PROVIDER` and `LLM_API_KEY`.
3. Run `python3 judge_simulator.py`.
4. **Restart the bot before each simulator run.** The bot remembers context versions, opt-outs and auto-reply pauses, exactly as the real judge expects. A second warmup on the same process therefore shows `FAIL` for the re-pushed contexts (409 = "already have this version"), and merchants who said "stop" stay silent.

## 5. Deploy (public URL)

The bot must stay **awake** and keep **one process**, so:

- Use an always-on plan. Free tiers that sleep can miss the 30s timeout and wipe the in-memory context.
- Keep 1 instance, with no autoscaling.

**Railway**
1. Push this folder to a GitHub repo.
2. Railway → New Project → Deploy from GitHub → pick the repo.
3. Variables: add `LLM_PROVIDER`, `LLM_API_KEY`, `TEAM_NAME`, `CONTACT_EMAIL`. Don't set `PORT`; Railway provides it.
4. Settings → Networking → Generate Domain.
5. Make sure the service isn't set to sleep when idle.

**Render**
1. New → Web Service → connect the repo.
2. Build command: `npm install` (nothing to install, but harmless). Start command: `npm start`.
3. Pick a paid instance type. Free instances sleep.
4. Add the same environment variables.

**Check the deployment:**

```bash
curl https://YOUR-URL/v1/healthz
curl https://YOUR-URL/v1/metadata
```

Then point the judge simulator's `BOT_URL` at the public URL and run it once more.

## 6. Submit

Submit the base URL (e.g. `https://vera-bot-production.up.railway.app`, without `/v1`), plus your name, email and phone. Keep the service running until you hear back.

## 7. Project map (what each file does)

| File | Job |
|---|---|
| `src/server.js` | HTTP server + routing for the 5 endpoints (+ `/v1/teardown`) |
| `src/store.js` | In-memory contexts (versioned), conversations, opt-outs, suppression keys |
| `src/planner.js` | `/v1/tick`: picks which triggers to act on, with restraint rules |
| `src/templates.js` | One fact-grounded message builder per trigger kind |
| `src/composer.js` | `compose()`: template draft → optional LLM polish → validation |
| `src/validate.js` | Rejects LLM output with invented numbers, taboo words, URLs or repeats |
| `src/llm.js` | Provider calls via `fetch`, temperature 0, cache, timeout, concurrency limit |
| `src/replies.js` | `/v1/reply`: auto-reply / opt-out / hostile / off-topic / commit handling |
| `src/util.js` | Formatting (₹, %, dates), salutations, performance anchors |
| `test/local-test.js` | End-to-end test that plays the judge |
