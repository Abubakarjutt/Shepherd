/**
 * Docs-driven development — docset model (change spec docs-driven-development R1):
 * the closed kind set, the required headings per kind, path helpers, and heading
 * normalization.
 *
 * Pure data + pure functions. File reading and validation live in validate.ts;
 * the enforcement policy lives in enforce.ts; the mandated gate stage lives in
 * gates/stages/docs.ts. Config validation imports the kinds from here — one
 * direction only (this module never imports config).
 */

import { join } from "node:path";
import type { DocKind, DocsConfig } from "../types";

/** The closed set of docset kinds (R1). */
export const DOC_KINDS: readonly DocKind[] = ["PRD", "DESIGN", "PLAN"];

const DOC_KIND_SET = new Set<string>(DOC_KINDS);

export function isDocKind(value: string): value is DocKind {
  return DOC_KIND_SET.has(value);
}

/**
 * Required headings per kind (R1). Matched after normalization, so
 * "Non-Goals" ≡ "nongoals" and "Test Plan" ≡ "testplan" — casing, spaces, and
 * punctuation in the heading text carry no meaning.
 */
export const DOCSET_REQUIRED_HEADINGS: Record<DocKind, readonly string[]> = {
  PRD: ["Problem", "Goals", "Non-Goals", "Success Criteria"],
  DESIGN: ["Context", "Architecture", "Decisions", "Risks"],
  PLAN: ["Phases", "Test Plan", "Completion Criteria"],
};

/** Default docset directory (R1/R5). */
export const DEFAULT_DOCS_DIR = ".shepherd/docs";

/**
 * One docset problem (R2): the file is missing, unreadable (fail-closed
 * error — never a silent pass), or malformed (a required heading is absent or
 * its section has no content).
 */
export interface DocProblem {
  kind: DocKind;
  type: "missing" | "unreadable" | "malformed";
  detail: string;
}

/** Absolute path of one docset file (`<dir>/<KIND>.md`), resolved against the workspace root. */
export function docsetPath(cwd: string, dir: string, kind: DocKind): string {
  return join(cwd, dir, `${kind}.md`);
}

/**
 * Heading normalization: lowercase, strip everything non-alphanumeric —
 * "Non-Goals", "non-goals", "Non Goals", "NON GOALS!" all normalize to
 * "nongoals". Unicode letters/digits survive, so non-English headings still
 * match their required heading.
 */
export function normalizeHeading(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * The kinds this docset must satisfy: `require` filtered to known kinds and
 * de-duplicated. Defense-in-depth — config validation already rejects an empty
 * or unknown-kind `require` (R5); if a hand-built DocsConfig slips through
 * with an empty result, we fall back to ALL kinds. Checking more is never a
 * silent pass; checking less is.
 */
export function requiredKinds(docs: DocsConfig): readonly DocKind[] {
  const wanted = [...new Set(docs.require.filter(isDocKind))];
  return wanted.length === 0 ? DOC_KINDS : wanted;
}

/**
 * Scaffold template per kind (R6 — `shepherd docs init`): every required
 * heading present with a placeholder content line, so a freshly scaffolded
 * docset passes structural validation while the real content is still to be
 * written. The `_TODO_` markers make the placeholders obvious to the agent
 * (and to `shepherd docs check` — they satisfy the non-empty-content rule
 * without pretending to be finished prose).
 */
export const DOCSET_SCAFFOLDS: Record<DocKind, string> = {
  PRD: `# PRD — <title>

## Problem

_TODO: what problem does this work solve — who is affected, what is broken, why now?_

## Goals

_TODO: the observable goals of this work — each must be verifiable._

## Non-Goals

_TODO: what is explicitly out of scope for this work?_

## Success Criteria

_TODO: the criteria that decide this work is done — each must be checkable by command or inspection._
`,
  DESIGN: `# DESIGN — <title>

## Context

_TODO: the constraints, prior art, and the starting state this design works from._

## Architecture

_TODO: the components, data flow, and interfaces — what gets built and how the pieces fit._

## Decisions

_TODO: the key decisions and their rationale — including alternatives considered and rejected._

## Risks

_TODO: what could go wrong, and the mitigation or fallback for each._
`,
  PLAN: `# PLAN — <title>

## Phases

_TODO: the ordered phases of the work — each phase produces verifiable output._

## Test Plan

_TODO: how each phase is proven — the commands, tests, and checks to run._

## Completion Criteria

_TODO: the definition of done — all phases complete, all tests green, docset kept current._
`,
};

/** The scaffold content for one kind (pure — file writing is the caller's job). */
export function scaffoldDoc(kind: DocKind): string {
  return DOCSET_SCAFFOLDS[kind];
}