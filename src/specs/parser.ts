/**
 * The change spec: a person-approved task description a PR is reviewed against.
 *
 * A faithful port of PRGate's spec semantics (src/prgate/spec.py): a spec is a
 * Markdown file at `.shepherd/specs/<id>.md`, read from the event's base SHA
 * when one is known — never from the PR branch — so nothing on the PR branch
 * can change it. Parsing is deterministic; a spec that does not parse counts
 * as missing, and the verdict says why.
 */

// A spec lives at `.shepherd/specs/<id>.md`; its id matches this pattern.
// Amendments are `.shepherd/specs/<id>.amend-<n>.md`, where n is 1, 2, 3...
export const SPEC_DIR = ".shepherd/specs";
export const SPEC_ID = /^[a-z0-9-]{3,64}$/;
export const SPEC_LINE_FORM = "Spec: <id>"; // the exact form shown in questions
const SPEC_CAP = 64 * 1024; // a spec file is at most 64 KiB

// The six fields of a spec, in order. An amendment may carry any subset of
// the last four.
const ORIGINAL_HEADINGS = [
  "Goal",
  "Requirements",
  "Out of scope",
  "Expected places",
  "Acceptance checks",
  "Risks",
] as const;
const AMENDMENT_HEADINGS = ["Requirements", "Acceptance checks", "Expected places", "Out of scope"] as const;
const _HEAD = /^## (.+)$/;
const _ITEM = /^- ([RA]\d+):\s*(.*)$/; // a numbered requirement or acceptance check
const _PLAIN = /^[-*+] (.*)$/; // an out-of-scope or expected-places item
const _STATUS_DONE = /^\s*status:\s*done\s*$/i;

/**
 * The spec could not be parsed. Its message is shown to the person who
 * reviews the PR (via the ingest evidence → needs-human).
 */
export class SpecError extends Error {
  override name = "SpecError";
}

export interface Spec {
  id: string;
  goal: string;
  /** Keyed "R1", "R2", ... — insertion order preserved; amendments replace
   *  in place, new ids append. */
  requirements: Record<string, string>;
  outOfScope: string[];
  expectedPlaces: string[];
  /** Keyed "A1", "A2", ... */
  acceptance: Record<string, string>;
  risks: string;
  /** An amendment carried a bare `status: done` line. */
  closed: boolean;
  /** The raw text of the original and its amendments, joined. */
  text: string;
  /** Set when read from a git ref: what dates its declarations. */
  origin?: { ref: string; files: { path: string; text: string }[] };
}

/**
 * A spec file's text: UTF-8 (a leading BOM is dropped) with CRLF and CR made
 * into LF. A file that is not UTF-8 or is over the cap raises SpecError,
 * which the report shows.
 */
function decode(raw: Uint8Array): string {
  if (raw.byteLength > SPEC_CAP) {
    throw new SpecError(`spec file is over the ${SPEC_CAP / 1024} KiB cap`);
  }
  let text: string;
  try {
    // fatal: invalid sequences throw; ignoreBOM defaults to false, so a
    // leading BOM is dropped (the utf-8-sig behavior).
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch (err) {
    throw new SpecError(
      `spec file is not UTF-8: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/**
 * The `##` sections of a spec: (heading, its content lines), in order.
 * Content before the first `##` heading (the `#` title and any preamble) is
 * ignored.
 */
function sections(text: string): Array<[string, string[]]> {
  const out: Array<[string, string[]]> = [];
  let current: [string, string[]] | null = null;
  for (const line of text.split("\n")) {
    const heading = _HEAD.exec(line)?.[1];
    if (heading !== undefined) {
      current = [heading.trim(), []];
      out.push(current);
    } else if (current !== null) {
      current[1].push(line);
    }
  }
  return out;
}

/**
 * The numbered items of a Requirements or Acceptance section, keyed "R1"/"A1".
 * Only items with the right prefix are taken; other lines (blank or stray) are
 * ignored. Lines are trimmed first, so indented items count.
 */
function items(lines: string[], prefix: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const line of lines) {
    const m = _ITEM.exec(line.trim());
    const key = m?.[1];
    const value = m?.[2];
    if (key !== undefined && value !== undefined && key.startsWith(prefix)) {
      out.push([key, value.trim()]);
    }
  }
  return out;
}

/**
 * The `- text` items of an Out-of-scope or Expected-places section, in order.
 * Expected places get surrounding backticks stripped (paths are quoted in
 * prose); out-of-scope items keep them verbatim.
 */
function plain(lines: string[], stripBackticks: boolean): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const text = _PLAIN.exec(line.trim())?.[1];
    if (text !== undefined) {
      const t = text.trim();
      out.push(stripBackticks ? t.replace(/^[`]+|[`]+$/g, "") : t);
    }
  }
  return out;
}

function field(sectionsMap: Map<string, string[]>, heading: string): string[] {
  return sectionsMap.get(heading) ?? [];
}

function sectionMap(text: string): Map<string, string[]> {
  // Later sections with the same heading overwrite earlier ones — matching
  // Python's `{h: lines for h, lines in _sections(text)}` dict comprehension.
  const map = new Map<string, string[]>();
  for (const [heading, lines] of sections(text)) map.set(heading, lines);
  return map;
}

/** Fold one file's sections into the accumulators (an original, or one amendment). */
function apply(
  sectionsMap: Map<string, string[]>,
  req: Record<string, string>,
  acc: Record<string, string>,
  places: string[],
  scope: string[],
): void {
  for (const [key, value] of items(field(sectionsMap, "Requirements"), "R")) {
    req[key] = value; // a new id is added; one that exists is replaced (in place)
  }
  for (const [key, value] of items(field(sectionsMap, "Acceptance checks"), "A")) {
    acc[key] = value;
  }
  places.push(...plain(field(sectionsMap, "Expected places"), true));
  scope.push(...plain(field(sectionsMap, "Out of scope"), false));
}

/**
 * Parse a spec from its original file bytes and its amendment bytes, in n
 * order.
 *
 * The original must carry the six fields in order, with at least one
 * requirement. An amendment may carry any subset of Requirements, Acceptance
 * checks, Expected places and Out of scope, and a bare `status: done` line
 * closes the spec. A new item id is added; one that exists is replaced.
 * Expected places and out-of-scope items are appended.
 */
export function parseSpec(id: string, original: Uint8Array, amendments: Uint8Array[]): Spec {
  if (!SPEC_ID.test(id)) {
    throw new SpecError(`${JSON.stringify(id)} is not a valid spec id (${SPEC_ID.source})`);
  }

  const originalText = decode(original);
  const amendmentTexts = amendments.map(decode);
  const decoded = [originalText, ...amendmentTexts];

  const origSections = sectionMap(originalText);
  const headings = sections(originalText).map(([h]) => h);
  if (
    headings.length !== ORIGINAL_HEADINGS.length ||
    headings.some((h, i) => h !== ORIGINAL_HEADINGS[i])
  ) {
    throw new SpecError(
      `the spec is missing a field or has the fields in the wrong order ` +
        `(expected ${ORIGINAL_HEADINGS.join(", ")})`,
    );
  }

  const req: Record<string, string> = {};
  const acc: Record<string, string> = {};
  const places: string[] = [];
  const scope: string[] = [];
  let closed = false;
  apply(origSections, req, acc, places, scope);

  if (Object.keys(req).length === 0) {
    throw new SpecError("a spec needs at least one requirement");
  }

  // The goal and risks come from the original only; amendments cannot touch them.
  const goal = field(origSections, "Goal")
    .filter((l) => l.trim() !== "")
    .join("\n")
    .trim();
  const risks = field(origSections, "Risks")
    .filter((l) => l.trim() !== "")
    .join("\n")
    .trim();

  for (const text of amendmentTexts) {
    const secs = sectionMap(text);
    for (const heading of secs.keys()) {
      if (!(AMENDMENT_HEADINGS as readonly string[]).includes(heading)) {
        throw new SpecError(
          `an amendment may only carry ${AMENDMENT_HEADINGS.join(", ")} and status: done`,
        );
      }
    }
    apply(secs, req, acc, places, scope);
    if (text.split("\n").some((line) => _STATUS_DONE.test(line))) {
      closed = true;
    }
  }

  return {
    id,
    goal,
    requirements: req,
    outOfScope: scope,
    expectedPlaces: places,
    acceptance: acc,
    risks,
    closed,
    text: decoded.join("\n"),
  };
}

/**
 * The text a scope check searches for a path or symbol the spec names
 * outright: the goal, requirements, expected places, acceptance checks and
 * risks, with amendments applied. Out-of-scope items are left out on purpose:
 * naming a file there says the task must not touch it, so it must never link
 * a change to that file.
 */
export function namingText(spec: Spec): string {
  const parts = [
    spec.goal,
    ...Object.values(spec.requirements),
    ...spec.expectedPlaces,
    ...Object.values(spec.acceptance),
    spec.risks,
  ];
  return parts.filter((p) => p !== "").join("\n");
}

/**
 * The id of the `Spec:` line in a PR description, or null when there is none.
 *
 * A line counts when, after stripping, it starts with `Spec:`. CRLF endings
 * and trailing spaces are fine; anything else (a bold `**Spec:**`, a value
 * that is not a valid id) means the description has no spec line. More than
 * one distinct id, or a bad id, raises SpecError, so the person sees the
 * accepted form, SPEC_LINE_FORM.
 */
export function specLine(body: string | null): string | null {
  if (body === null) return null;
  const ids: string[] = [];
  for (const line of body.split(/\r\n|\r|\n/)) {
    const stripped = line.trim();
    if (!stripped.startsWith("Spec:")) continue;
    const value = stripped.slice("Spec:".length).trim();
    if (!SPEC_ID.test(value)) {
      throw new SpecError(
        `a Spec: line must be \`${SPEC_LINE_FORM}\`, where <id> matches ${SPEC_ID.source}`,
      );
    }
    ids.push(value);
  }
  const distinct = new Set(ids);
  if (distinct.size > 1) {
    throw new SpecError("the description names more than one spec");
  }
  const only = distinct.values().next();
  return only.done ? null : only.value;
}

/**
 * The paths a requirement starting with `label` quotes — how a spec declares,
 * in advance, something a gate would otherwise hold.
 */
export function declaredPaths(spec: Spec | null | undefined, label: string): string[] {
  return Object.values(spec?.requirements ?? {})
    .filter((text) => text.replace(/^\*+/, "").toLowerCase().startsWith(label))
    .flatMap((text) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? ""));
}
