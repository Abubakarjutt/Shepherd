# mid-turn control: live thinking display + interrupt/steering

Close the C1 feature-parity gap: the user can see the agent's reasoning as it
streams, stop a turn with Esc, and steer a running turn by typing — all with
history that stays valid for the next model call.

## Goal

Give the interactive TUI mid-turn control and visibility parity with Claude
Code: thinking deltas render live (display-only), Esc interrupts the turn at
the next safe boundary, and messages typed during a turn are queued and
injected as user steering at the next iteration boundary. Every seam is
optional, so the headless surfaces (print mode, the gate fix loop, the task
runner) behave identically without them.

## Requirements

- R1: The Anthropic provider forwards `thinking_delta` stream events through a new optional `onThinking` callback on ProviderStepOptions; `text_delta` keeps flowing through `onDelta`. Providers that emit no thinking deltas behave identically without the seam — the OpenAI adapter is unchanged.
- R2: Thinking deltas render live in the TUI busy area, dim and capped to the last 10 lines by a pure tail-lines helper. Display-only: thinking never enters persisted history (the existing stripThinking pass already removes thinking blocks) and never enters the resume transcript.
- R3: runAgentTurn gains an optional `interrupted` seam, checked at the top of each loop iteration before the provider call and before each tool execution inside a tool_use block. When it fires mid-block, the remaining tools receive synthetic tool_result blocks so every tool_use has a matching result and history stays valid for the next call; the turn settles with the new status "interrupted" and a reason.
- R4: runAgentTurn gains an optional `takeSteering` seam, drained at the top of each iteration after the interrupt check and before the provider call: the queued texts are appended as a single user message through a new appendSteering history helper, so the model sees the steering at its next step.
- R5: ChatSession exposes requestInterrupt(), queueSteering(text), and a queue-length getter; send() takes an optional onThinking callback as a third positional argument (existing two-argument call sites are unchanged), resets the interrupt flag at turn start, and forwards both control seams to runAgentTurn.
- R6: The TUI accepts input while busy (no approval or question pending): Esc requests an interrupt with visible "applies at the next safe point" feedback; typed text + Enter enqueues steering, echoed in the transcript with a queued marker and counted in the busy area. After a turn settles, any remaining queue starts the next turn automatically — the queue survives an interrupt and is never silently discarded.
- R7: The task-runner status union accepts the new turn status so typecheck stays clean (unreachable at runtime — the runner never sets the interrupt flag). The docset (DESIGN/PLAN) and README.md document the feature.

## Out of scope

- Aborting an in-flight provider HTTP request mid-stream — the interrupt is boundary-only, with TUI feedback that it applies at the next safe point.
- Cancelling a pending approval prompt with Esc — the approval prompt keeps its own Esc-denies behavior.
- Surfacing reasoning_content from the OpenAI-compatible provider.
- Parallel or background tool execution — tools remain strictly sequential.
- Slash-command execution during a turn — text typed while busy is steering, not commands.
- npm publish (held for the user's EOTP auth).

## Expected places

- `src/providers/**`
- `src/loop/**`
- `src/chat/**`
- `tests/**`
- `README.md`
- `.shepherd/docs/**`

## Acceptance checks

- A1: Esc during a turn settles it with status "interrupted"; history stays valid (every tool_use block has a matching tool_result); the TUI shows the interrupt feedback.
- A2: Text queued during a turn is injected as a user message at the next iteration boundary — a mock provider's subsequent step sees it — and a queue remaining after the settle starts the next turn automatically.
- A3: A mock stream emitting thinking_delta events reaches onThinking; the TUI renders it dim and capped; persisted history contains no thinking; the OpenAI provider path makes no thinking-seam call.
- A4: The full `bun run test` suite and typecheck pass with mock providers only (zero live API calls); the feature PR passes the shepherd-gate verdict pass against spec mid-turn-control loaded from the base ref.

## Risks

- Steering produces consecutive user messages (tool results, then steering). The Anthropic API accepts consecutive user messages and merges them into one user turn; a provider that rejects the shape surfaces it as provider-error rather than silently misbehaving.
- Boundary-only interrupt: Esc during a long model call waits for that call to finish, and an in-flight tool run cannot be canceled mid-run (the check sits between tools) — the TUI says "applies at the next safe point" so the user is never left guessing.
- Thinking display can flood the screen on long reasoning — it is capped to the last 10 lines; display-only keeps persisted history portable across providers.
- Auto-continue chains queued messages into successive turns after a settle; a user who interrupts AND has typed steering gets the queue as the next turn — the non-destructive choice, since typed intent is never silently discarded.