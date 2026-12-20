/**
 * Glob matching for spec conformance (A8) — a faithful port of PRGate's
 * scope.py `_glob_re`/`glob_match`/`_is_glob` (see research/analysis).
 *
 * `*` stays within one path segment, `**` crosses directories, and a leading
 * `**` followed by a slash matches zero or more directories. `?` matches
 * exactly one non-slash char. A pattern with no `/` also matches a file's
 * basename (so `*.ts` links any TypeScript file). Matching is
 * case-insensitive, and both ends are anchored: a pattern matches the whole
 * path, never a substring.
 */

/** Escape a literal for use inside a RegExp. */
export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// A trailing .ext: the last dotted segment of the item.
const EXT_RE = /\.[A-Za-z0-9]+$/;

/**
 * Whether an item is a glob (or a plain filename) rather than a prose phrase:
 * it carries a glob character, or a trailing .ext whose prefix holds no other
 * dot. Faithful to PRGate `_is_glob` — note "src/demo.ts" IS a glob (the
 * prefix "src/demo" has no dot; the slash does not count), while "src.a.b" is
 * not (a dotted name, not a glob).
 */
export function isGlob(item: string): boolean {
  if (/[/*?]/.test(item)) return true;
  const m = EXT_RE.exec(item);
  if (m === null) return false;
  return !item.slice(0, m.index).includes(".");
}

/**
 * Compile a glob to an anchored, case-insensitive RegExp. A leading `**`
 * followed by a slash matches zero or more directories; `**` matches anything
 * including slashes; `*` matches within a segment; `?` matches one non-slash
 * char.
 */
export function globToRegExp(pattern: string): RegExp {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i] ?? "";
    if (pattern.startsWith("**/", i)) {
      out += "(?:.*/)?";
      i += 3;
    } else if (pattern.startsWith("**", i)) {
      out += ".*";
      i += 2;
    } else if (ch === "*") {
      out += "[^/]*";
      i += 1;
    } else if (ch === "?") {
      out += "[^/]";
      i += 1;
    } else {
      out += escapeRegExp(ch);
      i += 1;
    }
  }
  // Python's rx.match + \Z anchors both ends; JS .test() does not anchor the
  // start, so the anchors are built in explicitly.
  return new RegExp(`^${out}$`, "i");
}

/**
 * Whether a path matches a glob pattern. The pattern is anchored (whole path),
 * and a pattern without `/` additionally matches the path's basename.
 */
export function globMatch(path: string, pattern: string): boolean {
  const rx = globToRegExp(pattern);
  if (rx.test(path)) return true;
  if (!pattern.includes("/")) {
    const base = path.slice(path.lastIndexOf("/") + 1);
    return rx.test(base);
  }
  return false;
}