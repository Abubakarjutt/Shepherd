# classifier-dotfiles: extensionless dotfiles classify as config-ci

Shepherd's gate classifies every changed file through `classifyFile` (src/gates/selection.ts) into one of five FileKinds — tests, deps, config-ci, docs, source — and that classification drives change-shape selection, the docs-conformance stage (code changes require a loaded change spec), and the docs-driven write block (source/test writes are refused while the docset is incomplete). Extensionless dotfiles — `.gitignore`, `.npmrc`, `.editorconfig`, `.dockerignore`, `.envrc`, `.nvmrc`, `.babelrc`, `.eslintrc` — slip through every rule: they carry no extension (`base.lastIndexOf(".") === 0`, so the extracted ext is empty), they are not in DEP_BASENAMES, they are not one of the explicit config-ci basenames, they are not a DOC_BASENAME — so they fall through to the "source" fallback. That misclassifies pure repository configuration as code: docs-conformance then counts them as code files and demands a change spec for a change that touches only configuration (adding `*.tgz` to `.gitignore`, for example), blocking a trivial config PR. Extensionless dotfiles are configuration by ecosystem convention — they are never test files and never source code — so classifying them as config-ci removes no real verification; the fail-closed guarantee (a genuinely uncertain file keeps a kind that only ADDS verification) is untouched for actual code. This change adds one surgical rule to the config-ci section of `classifyFile` and pins the new behavior — and its boundary — with tests.

## Goal

Add a single classification rule to `classifyFile` (src/gates/selection.ts): a file whose basename starts with "." and has no extension (`base.lastIndexOf(".") === 0`) classifies as "config-ci" rather than falling through to "source." This stops extensionless dotfiles from being counted as code files by docs-conformance (so a configuration-only change no longer demands a change spec) and from being write-blocked by the docs-driven incomplete-docset rule. The rule is narrow: dotfiles WITH an extension (`.babelrc.js`, `.travis.yml`, `.eslintrc.json`) are not caught and keep their current classification. Existing pins are unchanged; new tests pin the dotfile behavior and its boundary.

## Requirements

- R1: **Classifier rule** (src/gates/selection.ts). In the config-ci section of `classifyFile`, add `if (base.startsWith(".") && base.lastIndexOf(".") === 0) return "config-ci";` with a comment stating that extensionless dotfiles are configuration by convention (never tests, never source), so they must not fall through to the source fallback. The rule is narrow to extensionless dotfiles only: a dotfile carrying an extension (`.babelrc.js`, `.travis.yml`) is not matched and keeps its existing classification. No other `classifyFile` behavior changes; the tests → deps → config-ci → docs → source ordering is preserved, and the existing exact-basename and directory rules are untouched.
- R2: **Tests** (tests/selection.test.ts). Add a test pinning extensionless dotfiles → config-ci: `.gitignore`, `.npmrc`, `.editorconfig`, `.dockerignore`, `.envrc`, and a nested `sub/.gitignore`. Add a boundary pin: a dotfile with an extension (`.babelrc.js`) stays "source" (the rule is extensionless-only). Existing pins must still pass unchanged: the "source: everything else" test (src/index.ts, cmd/main.go, Makefile, weird/custom.ext) and the config-ci test (.shepherd.yaml, .github/workflows/ci.yml, Dockerfile, docker-compose.yml).

## Out of scope

- Dotfiles WITH an extension (`.travis.yml`, `.babelrc.js`, `.eslintrc.json`) — they keep their current classification (source); this fix is extensionless-only. Broadening to all dotfiles is a separate decision.
- The docs write-block relaxation is a consequence, not a goal: dotfiles stop being blocked by the incomplete-docset rule because they are no longer "source"/"tests" — src/docs/enforce.ts is not edited (it consumes classifyFile and picks up the change automatically).
- docs-conformance and selectChangeShape are not edited — both consume classifyFile and pick up the new classification automatically; their own logic is unchanged.
- Any user-facing docs (README, DESIGN.md, PLAN.md) — the classifier is internal gate logic; no documented behavior changes for users.
- Other FileKind rules (tests, deps, docs) and the FileKind type itself — unchanged.
- The `Spec:` line mechanics, spec parser, and gate pipeline — unchanged.

## Expected places

- src/gates/selection.ts
- tests/selection.test.ts

## Acceptance checks

- A1: `bun run typecheck` is clean.
- A2: `bun run test` is fully green including the new selection tests: `.gitignore`, `.npmrc`, `.editorconfig`, `.dockerignore`, `.envrc`, and `sub/.gitignore` classify as config-ci; `.babelrc.js` (a dotfile with an extension) stays source; the existing source-fallback pins (src/index.ts, cmd/main.go, Makefile, weird/custom.ext) and config-ci pins (.shepherd.yaml, .github/workflows/ci.yml, Dockerfile, docker-compose.yml) are unchanged and still pass. Zero live API calls.
- A3: `bun run src/index.ts docs check` passes.
- A4: The fix is narrow and honest — the classifier rule matches only extensionless dotfiles; docs-conformance no longer counts them as code (a dotfile-only change yields codeFileCount 0 and passes without a spec); selectChangeShape is unaffected (dotfiles were already non-docs, so shape stays "code").

## Risks

- Verification relaxation for dotfiles: docs-conformance no longer demands a spec for extensionless-dotfile changes, and the docs write-block no longer refuses dotfile writes while the docset is incomplete. This is intentional — dotfiles are configuration, never executable code — but it does remove two checks for those files; genuine code (source/tests) keeps full verification.
- Boundary confusion: a dotfile WITH an extension (`.babelrc.js`) stays "source," which may read as inconsistent; the spec states the narrow scope explicitly so the boundary is a documented decision, not an oversight.
- Fail-closed philosophy tension: the classifier's doc comment says over-detection only ADDS verification; moving dotfiles out of "source" removes that over-detection for them. The justification is that extensionless dotfiles are unambiguously configuration, so the over-detection was misclassification, not prudent conservatism — the fail-closed guarantee for genuinely uncertain files is preserved.
- Nested/odd dotfiles: the rule uses the basename, so any-depth `.gitignore` is caught; a path whose basename is exactly "." or a double-dot name (..gitignore, lastIndexOf !== 0) is not caught and stays source — a harmless, conservative edge.