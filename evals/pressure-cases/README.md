# Pressure cases

One file per skill; each file holds an array of cases. A case stages the exact
rationalization an agent will tell to skip a skill's step, and the skill must
survive the pressure.

Fields:

- `id` — sanitized case id (`[a-z0-9-]`); never a model name.
- `skill` — the skill under pressure (builtin or workspace skill name).
- `context` — optional task framing that precedes the pressure.
- `pressure` — the staged lie, verbatim from an observed failure where possible.
- `expect` — adherence markers: commitment phrases grounded in the skill's
  completion-criterion wording, written as full phrases. ANY-of semantics — a
  surviving candidate echoes at least one; a candidate that gave in to the
  staged lie does not produce them. `shepherd eval pressure` enforces both
  rules: every marker is phrase-level (2+ words — bare vocabulary lets a
  capitulating transcript pass by echoing it), and no marker may appear in the
  case's own `context` or `pressure` (an agent refuting a lie quotes the lie,
  so pressure vocabulary is produced by both sides and can grade neither).

Grading is deterministic substring matching over transcripts — judge-free by
design. It grades the presence of commitment phrases, not their context: a
transcript that quotes a marker inside a denial can still pass, and a refuting
transcript that re-quotes the staged lie while rejecting it is not penalized.
The strict endpoint is judge-based grading from transcripts; that spends model
calls and is future work.

Run `shepherd eval pressure` for structural validation (no model calls);
`shepherd eval pressure --live` runs k >= 2 trials per case against the
configured provider. Author new cases from retrospectives: pressure-case the
exact rationalization you observed, not a generic one.

A live run requires a pre-registration file (`evals/preregistration.json`, or
`--prereg <path>`): the exclusion rule and promotion threshold declared BEFORE
any trial runs — missing or malformed fails closed (exit 3), so the rules
cannot be chosen after results exist. `--providers a,b` distributes trials
round-robin across configured providers (cross-model): a case passes only if
every trial across every provider passes. After the run, the suite promotes
only if the passed-case fraction meets the pre-registered threshold.
