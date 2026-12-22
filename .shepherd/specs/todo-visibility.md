# todo visibility: live checklist panel in the interactive TUI

Close the C2 feature-parity gap: the agent's working checklist is invisible in
the interactive surface — the todo tool exists and the session exposes
getTodos(), but nothing renders the list while the agent works, so the user
cannot see what the agent plans or has finished.

## Goal

Give the interactive TUI a live todo panel: whenever the agent's checklist is
non-empty, render it between the busy area and the bottom rail — a done/total
header and one row per item with a status marker — and keep the caret math
correct with the panel present. The list is a host-side view: no model-visible
behavior changes, no persistence changes.

## Requirements

- R1: ChatApp reads the checklist from the session's existing host-side view (getTodos()) during render, memoized on the session and history length — the same pattern as the rail's context meter. No new event seam is required: /clear (reset empties the list) and /resume (fresh session) are reflected automatically, and mid-turn updates land on the next render.
- R2: Pure exported helpers build the panel's strings — a "todos (d/total done)" header and one row per item (status marker + width-aware truncation of the content) — so every row is guaranteed to fit exactly one terminal line at the inner width. The panel's height is therefore header + one row per item, computable without re-implementing ink's wrap model.
- R3: The panel renders whenever the list is non-empty — idle or busy — between the busy area and the separator, styled per status: completed ✓ green, in_progress ▶ cyan, pending ○ dim.
- R4: The caret math counts the panel's rows in aboveCount, so the hardware caret stays on the input line whether the panel is visible while idle or while busy.
- R5: The docset (DESIGN/PLAN) and README.md document the feature.

## Out of scope

- Persisting the todo list across /resume — JSONL events don't carry todos; unchanged.
- Multi-line or wrapped todo rows, and a rail count indicator.
- Todo visibility in print mode or the task runner (the runner already reports the checklist in its JSON result).
- Sub-agent checklists — a child session owns its own list; the parent panel is unaffected.
- Model-visible changes — the todo tool's schema, whole-list-replacement semantics, and prompts are unchanged.
- npm publish (held for the user's EOTP auth).

## Expected places

- `src/chat/**`
- `tests/**`
- `README.md`
- `.shepherd/docs/**`

## Acceptance checks

- A1: After the agent calls the todo tool mid-turn, the panel shows the current checklist with per-status markers; a subsequent todo call updates it in place; /clear empties it; a resumed session starts without a panel.
- A2: Every panel row is exactly one terminal line at any width (width-aware truncation); with the panel visible while busy, the caret lands on the input line.
- A3: An empty list renders no panel and adds no rows — idle geometry is unchanged from before the feature.
- A4: The full `bun run test` suite and typecheck pass with mock providers only (zero live API calls); the feature PR passes the shepherd-gate verdict pass against spec todo-visibility loaded from the base ref.

## Risks

- Ambiguous-width symbols (✓ ▶ ○) can render two cells wide on CJK-locale terminals, overflowing a row by one character — cosmetic only, the same class as the existing ✓/✗/▸ markers.
- Long checklist items truncate in the panel — the full list remains in the tool result the model sees, and the header keeps the done/total counts honest.
- The panel adds rows above the rail while idle, shifting the layout; the caret math counting panel rows keeps the input line correct.