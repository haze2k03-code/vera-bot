# Vera Bot — magicpin AI Challenge

A merchant-engagement bot for WhatsApp, built in Node.js with zero dependencies.
It exposes `/v1/context`, `/v1/tick`, `/v1/reply`, `/v1/healthz` and `/v1/metadata`.

## Approach

**1. Code decides; the LLM only writes.**
The planner (`src/planner.js`) decides who to message, when, and whether to stay quiet. It handles suppression keys, opt-outs, customer consent, auto-reply pauses, one merchant-facing message per merchant per tick, the 20-action cap and urgency ordering. None of these decisions go through the LLM. They're cheap, deterministic and easy to audit.

**2. Every message starts from facts.**
`src/templates.js` has one builder per trigger kind (27 kinds). Each one pulls the specific facts for that kind: the digest item and its source, batch numbers, the merchant's own metrics compared with peer stats, live offers, real slot labels, and the customer's language preference. From those facts it builds a complete, deterministic draft. When a trigger has a thin payload, the builder falls back to the merchant's strongest verifiable metric and never invents a festival, competitor or price.

**3. The LLM polishes the draft, and a validator checks the result.**
When an LLM is configured, it rewrites the draft at temperature 0, and the result is cached by a prompt hash, so the same input always gives the same output. `src/validate.js` then rejects the rewrite if it contains:
- any number that doesn't appear in the pushed context,
- a taboo phrase,
- a URL,
- a repeat of an earlier message, or
- no clear call to action.

A rejected rewrite, or one that misses the time budget, is replaced by the template draft. So the LLM can improve the wording but can't add hallucinated facts.

**4. Replies follow a fixed priority order.**
`src/replies.js` checks each incoming message in this order:
1. **Auto-reply:** one owner-directed nudge, then wait 24h, then end.
2. **Opt-out:** end immediately and suppress the recipient for good.
3. **Hostile:** one apology with an explicit STOP option, then end.
4. **Off-topic (e.g. GST):** decline politely and steer back to the open item.
5. **"Later":** wait (2h, 24h or 7 days).
6. **"No":** end.
7. **Commitment ("ok let's do it"):** switch straight to action mode and deliver the drafted work in the same reply. No further qualifying questions.
8. **Anything else:** answer from context.

Hindi in a reply switches the bot's language for that turn.

**5. Every quoted fact is checkable by the reader.** Messages are built from what the recipient (and the judge) can see: the trigger payload, the merchant's own listing numbers, signals and live offers. Hidden aggregates and peer averages are used to *choose* what to say, but are not quoted as numbers — a reader who can't verify them would read them as invented.

## Local judge results

magicpin's `judge_simulator.py` (Groq `gpt-oss-120b` as judge, `full_evaluation`, 14 scored messages): average went 38.3 → 40.7 → **41.0 / 50**, with the lowest message rising from 29 to 40 across three iterations.

## Tradeoffs

- **Templates first, LLM second:** this costs some fluency but rules out fabrication. The bot also runs, and scores, with no API key at all.
- **In-memory state:** fine for one 60-minute test, but run a single process, because each process has its own memory.
- **Restraint over volume:** at most one merchant-facing message per merchant per tick. A renewal due 200+ days out gets a value snapshot instead of a renewal push.
- **Expiry check:** triggers that expired in the last 30 days are skipped. Expiry is ignored when the judge's clock is far from the dataset timeline, so a clock mismatch can't make the bot go silent.

## What extra context would help most

- Real open appointment slots per merchant (so recall and lapse messages always have concrete times).
- Per-customer service history with prices.
- Each merchant's delivery radius and nearby points of interest.
- Template-approval status (to tell whether the first-touch template has been approved).

## Run it

```bash
cp .env.example .env        # optional: add an LLM key; leave blank for template-only mode
npm start                   # http://localhost:8080
npm test -- ../expanded     # end-to-end test against a dataset folder
```

Full setup, simulator and deployment steps are in `SETUP.md`.
