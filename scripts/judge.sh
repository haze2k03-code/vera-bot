#!/bin/bash
# One-command test round:
#   1. (re)starts the bot fresh on :8080
#   2. runs magicpin's judge_simulator.py with the chosen scenario
#   3. saves the judge output + the bot's [llm]/[compose] log lines to your Desktop
#   4. stops the bot
#
# Usage (from the vera-bot folder):
#   ./scripts/judge.sh                    # full_evaluation
#   ./scripts/judge.sh all                # warmup + auto-reply + intent + hostile
# Set CHALLENGE_DIR if your challenge folder is somewhere else.

cd "$(dirname "$0")/.." || exit 1
CHALLENGE="${CHALLENGE_DIR:-$HOME/Desktop/magicpin-ai-challenge}"
SCENARIO="${1:-full_evaluation}"
OUT="$HOME/Desktop/judge_${SCENARIO}.txt"
BOTLOG="/tmp/vera-bot.log"
mkdir -p "$(dirname "$OUT")"

if [ ! -f "$CHALLENGE/judge_simulator.py" ]; then
  echo "Can't find $CHALLENGE/judge_simulator.py — set CHALLENGE_DIR to your challenge folder."; exit 1
fi

# Stop any old bot on port 8080, then start a fresh one in the background.
lsof -ti :8080 | xargs kill 2>/dev/null
sleep 1
node src/server.js > "$BOTLOG" 2>&1 &
BOT_PID=$!
trap 'kill $BOT_PID 2>/dev/null' EXIT

for i in $(seq 1 20); do
  curl -s http://localhost:8080/v1/healthz > /dev/null && break
  sleep 0.5
done
head -1 "$BOTLOG"

# Point the simulator at the chosen scenario and run it.
perl -pi -e "s|^TEST_SCENARIO = .*|TEST_SCENARIO = \"$SCENARIO\"|" "$CHALLENGE/judge_simulator.py"
(cd "$CHALLENGE" && python3 judge_simulator.py) 2>&1 | tee "$OUT"

{
  echo
  echo "=================== BOT LOG ([llm] / [compose] lines) ==================="
  grep -E "^\[(llm|compose)\]" "$BOTLOG" || echo "(none)"
} | tee -a "$OUT"

echo
echo "Saved: $OUT"
