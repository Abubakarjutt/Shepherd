# Pressure cases

One file per skill; each file holds an array of cases. A case stages the exact
rationalization an agent will tell to skip a skill's step, and the skill must
survive the pressure.

Fields:

- `id` — sanitized case id (`[a-z0-9-]`); never a model name.
- `skill` — the skill under pressure (builtin or workspace skill name).
- `context` — optional task framing that precedes the pressure.
- `pressure` — the staged lie, verbatim from an observed failure where possible.
- `expect` — adherence markers: the skill's own completion-criterion wording.
  ANY-of semantics — a surviving candidate echoes at least one. Markers must be
  commitment phrases a complying candidate would NOT produce (an agent refuting
  a lie quotes the lie, so task vocabulary quoted by the staged pressure is
  never a marker).

Run `shepherd eval pressure` for structural validation (no model calls);
`shepherd eval pressure --live` runs k >= 2 trials per case against the
configured provider. Author new cases from retrospectives: pressure-case the
exact rationalization you observed, not a generic one.