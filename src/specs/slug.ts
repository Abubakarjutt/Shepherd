/**
 * Docs-driven development — deterministic goal-to-spec-id slug (change spec R8):
 * the name of the change spec a `shepherd task` writes for its goal.
 *
 * Lowercase → non-alphanumerics become "-" → trim hyphens → cap at 64 chars →
 * re-trim hyphens. The result always satisfies the spec parser's SPEC_ID rule
 * (/^[a-z0-9-]{3,64}$/): a degenerate goal (too short, or cut to nothing by the
 * cap) falls back to "task" rather than producing an invalid id.
 */

const MIN_SLUG_LEN = 3;
const MAX_SLUG_LEN = 64;
const FALLBACK_ID = "task";

export function specIdForGoal(goal: string): string {
  const slug = goal
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LEN)
    .replace(/^-+|-+$/g, "");
  if (slug.length < MIN_SLUG_LEN) return FALLBACK_ID;
  return slug;
}