# turn-self-heal: amendment 1 — an empty turn never enters history

R2 told the loop to append the empty assistant message while R1 said one never enters history. The API rejects an empty assistant message once it is no longer the last, so R1 wins.

## Requirements

- R2: **Exhausted empty settles honestly** (src/loop/step.ts) — amended. When the cap is reached and the reply is still empty: do NOT append the message (no text anywhere in the turn), and settle completed via `settleCompleted` with reason `model returned an empty response ${maxRetries + 1} times in a row`. Stop hooks, the empty-response notice and the `turn.end` marker behave as before.