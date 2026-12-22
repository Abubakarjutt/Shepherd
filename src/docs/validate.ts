/**
 * Docs-driven development — docset validation (change spec R2): fence-aware
 * heading parsing, section-content checks, and checkDocSet's missing /
 * unreadable / malformed classification.
 *
 * Sync by design: the tool-policy judge (enforce.ts) runs this per call and the
 * docs-conformance gate stage per run — stateless, no caching. The block lifts
 * the moment the docset validates.
 *
 * Classification (R2):
 * - missing    — the docset file does not exist          → gate FAILS
 * - unreadable — read error, directory, or non-UTF-8 bytes → gate ERRORS (fail-closed)
 * - malformed  — a required heading is absent, or its section has no content → gate FAILS
 */

import { existsSync, readFileSync } from "node:fs";
import type { DocsConfig } from "../types";
import {
  DOCSET_REQUIRED_HEADINGS,
  docsetPath,
  normalizeHeading,
  requiredKinds,
  type DocProblem,
} from "./docset";

export interface DocSetResult {
  ok: boolean;
  problems: DocProblem[];
}

/** One parsed level-2 heading and whether its section carries content. */
export interface DocHeading {
  normalized: string;
  /** true when the section holds ≥1 non-whitespace line before the next heading (or EOF). */
  hasContent: boolean;
}

// A heading is exactly level 2: up to 3 leading spaces, "##", then a space or
// tab, then the title. "###" and "##NoSpace" are NOT headings; a 4-space or
// tab indent is indented code, not a heading.
const HEADING_RE = /^ {0,3}##[ \t]+(.*)$/;

// Fences: up to 3 leading spaces, then ≥3 backticks or ≥3 tildes. A closing
// fence must use the same character and be at least as long as the opening
// fence (CommonMark), and may carry only trailing whitespace.
const OPEN_FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const CLOSE_FENCE_RE = /^ {0,3}(`+|~+)[ \t]*$/;

/**
 * Mirror of the spec parser's decode: fatal UTF-8 (invalid byte sequences
 * throw → classified unreadable, fail-closed), a leading BOM dropped, CRLF and
 * lone CR normalized to LF.
 */
function decodeDocset(raw: Uint8Array): string {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/**
 * Fence-aware heading parse. Headings inside ``` / ~~~ fences are ignored, so
 * a code sample showing "## something" never counts as a section. An unclosed
 * fence runs to EOF (CommonMark): everything after it is code. The last
 * section's content runs to EOF — the sentinel regression the test plan pins
 * (a heading-count-boundary implementation would report the final section
 * empty).
 */
export function parseDocHeadings(text: string): DocHeading[] {
  const lines = text.split("\n");
  const sections: { normalized: string; hasContent: boolean }[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    if (inFence) {
      const close = line.match(CLOSE_FENCE_RE);
      if (close !== null && close[1] !== undefined && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        inFence = false;
      }
      continue;
    }
    const open = line.match(OPEN_FENCE_RE);
    if (open !== null && open[1] !== undefined) {
      inFence = true;
      fenceChar = open[1][0] as string;
      fenceLen = open[1].length;
      continue;
    }
    const head = line.match(HEADING_RE);
    if (head !== null) {
      sections.push({ normalized: normalizeHeading(head[1] ?? ""), hasContent: false });
      continue;
    }
    // Content accumulates into the current section (the last one runs to EOF).
    if (/\S/.test(line) && sections.length > 0) {
      const last = sections[sections.length - 1];
      if (last !== undefined) last.hasContent = true;
    }
  }

  return sections;
}

/**
 * Validate the docset in `cwd` against `docs`: every required kind's file must
 * exist, decode as UTF-8, and carry each required heading with ≥1 non-whitespace
 * content line. Sync — see module comment.
 */
export function checkDocSet(cwd: string, docs: DocsConfig): DocSetResult {
  const problems: DocProblem[] = [];
  for (const kind of requiredKinds(docs)) {
    const absPath = docsetPath(cwd, docs.dir, kind);
    const relPath = `${docs.dir}/${kind}.md`;
    if (!existsSync(absPath)) {
      problems.push({ kind, type: "missing", detail: `${relPath} does not exist` });
      continue;
    }
    let text: string;
    try {
      text = decodeDocset(new Uint8Array(readFileSync(absPath)));
    } catch (err) {
      // Fail-closed: a file that cannot be read (permissions, directory,
      // non-UTF-8 bytes) is an error — never a silent pass.
      problems.push({
        kind,
        type: "unreadable",
        detail: `${relPath} could not be read (${err instanceof Error ? err.message : String(err)})`,
      });
      continue;
    }
    const headings = parseDocHeadings(text);
    for (const required of DOCSET_REQUIRED_HEADINGS[kind]) {
      const norm = normalizeHeading(required);
      const present = headings.some((h) => h.normalized === norm);
      const satisfied = headings.some((h) => h.normalized === norm && h.hasContent);
      if (!satisfied) {
        problems.push({
          kind,
          type: "malformed",
          detail: present
            ? `${relPath}: required heading "${required}" has no content`
            : `${relPath}: required heading "${required}" is missing`,
        });
      }
    }
  }
  return { ok: problems.length === 0, problems };
}