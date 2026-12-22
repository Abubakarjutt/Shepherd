# multimodal: image attachments in the interactive chat

Close the C3 feature-parity gap: the harness is text-only — users cannot show
the agent a screenshot, mockup, or error image, so they must describe what is
on screen in verbose prose. Anthropic vision rides on SDK types the session
already carries (BetaMessageParam), but nothing in the harness constructs image
blocks, and the token-estimate pipeline would charge base64 payload length — a
single 1 MiB attachment would look like ~350k estimated tokens and spuriously
trip compaction thresholds.

## Goal

Give `shepherd chat` image attachments: `/attach <path>` validates and queues
an image file, and the next user message carries the queued images as Anthropic
image content blocks ahead of the text. Token estimation charges a fixed
constant per image so the context meter and compaction stay honest, and
providers that cannot see images fail closed with a clear error. Host-side
plumbing only — no model-visible behavior changes beyond the message content,
no persistence schema changes.

## Requirements

- R1: `Session.send()` takes an optional attachments argument — pre-built
  Anthropic image blocks. When it is non-empty, the user message's content
  becomes `[...imageBlocks, textBlock]` (images first, text last — the order
  Anthropic documents); when it is absent or empty, content stays the plain
  string, so all three existing call sites (task runner, print mode, TUI) and
  their tests are unchanged. send() fails closed before mutating history: each
  attachment must be a well-formed base64 image block (type "image", base64
  source, allowlisted media type, non-empty data), or a descriptive
  AttachmentError is thrown — no message push, no guards or compaction touched.
- R2: A new pure module `src/chat/images.ts` owns the attachment domain:
  `loadImageAttachment(path, cwd)` resolves relative paths against the
  workspace, requires a regular file, enforces a conservative 5 MiB size cap
  (the Claude API allows 10 MB per base64-encoded image, so the cap stays well
  inside), maps extensions case-insensitively to media types (png, jpg/jpeg,
  gif, webp → image/png, image/jpeg, image/gif, image/webp), reads and
  base64-encodes, and returns a result object — ok with block, name, and byte
  count, or an honest error string — and never throws. It also exports
  `IMAGE_TOKEN_ESTIMATE` (the fixed per-image token constant) and the
  `AttachmentError` class.
- R3: The TUI gains `/attach <path>`: immediate system feedback on success
  (name + size, "rides with your next message") or an honest error item on
  failure; the queue renders a single width-truncated pending-indicator line
  (📎 n image(s) attached) between the todo panel and the separator, counted in
  the caret math; the queue is snapshot-consumed on user submit — auto-continue
  turns carry no attachments — and /clear and /resume empty it; BUILTIN_HINTS
  and HELP_TEXT list the command so tab completion and help follow.
- R4: `estimateTokens` charges each image block a fixed `IMAGE_TOKEN_ESTIMATE`
  (1,600 tokens — the standard tier's 1,568-visual-token downscale cap, rounded
  up) regardless of base64 payload length: image blocks contribute exactly the
  constant, excluded from character accounting, so the estimate's delta for K
  images is exactly K × the constant and the context meter and compaction
  thresholds never spike on attachment size. The measured provider-usage
  anchoring (recordUsage) is unaffected and corrects the estimate after the
  first call.
- R5: Compaction and persistence need no structural changes, pinned by tests:
  clear stages and output clipping are tool_result-scoped so image blocks
  survive; summarizer input is text-only by design (contentText joins text
  blocks); JSONL events serialize messages verbatim, so save/replay round-trips
  image blocks with zero persistence changes; OpenAI-kind providers keep their
  existing fail-closed ProviderError on unsupported user content blocks — a test
  pins that image blocks are rejected there with the clear bad-request error;
  the Anthropic path passes image blocks through SDK types unchanged.
- R6: The docset (DESIGN/PLAN) and README.md document the feature.

## Out of scope

- Attachments in print mode, the task runner, or subagents — send() stays
  single-argument on those paths.
- OpenAI image_url mapping or other providers' image support; URL-sourced
  images; Files API file_id references.
- Clipboard/paste capture and drag-and-drop input.
- Image downscaling or re-encoding in the harness — the API downscales per
  resolution tier.
- Model-visible changes — no image tool, no system-prompt change; steering
  messages carry no attachments.
- npm publish (held for the user's EOTP auth).

## Expected places

- `src/chat/**`
- `tests/**`
- `README.md`
- `.shepherd/docs/**`

## Acceptance checks

- A1: `/attach` queues a validated image with immediate feedback; the next sent
  message's history entry is `[...imageBlocks, textBlock]` in queue order;
  without attachments content stays the plain string and existing session tests
  pass unchanged; /clear and /resume empty the queue.
- A2: The loader rejects a missing path, a directory, an unsupported extension,
  and a file over 5 MiB with honest errors and never throws; send() throws
  AttachmentError on a malformed image block before mutating history (message
  count unchanged).
- A3: Two histories with identical text but different image payload sizes
  estimate identically; each image adds exactly IMAGE_TOKEN_ESTIMATE tokens; a
  single large attachment does not trip compaction thresholds.
- A4: Image blocks survive clear stages and verbatim tails, round-trip through
  JSONL save/replay; OpenAI-kind providers reject image blocks with the
  existing clear ProviderError (pinned by test); mock-provider turns receive the
  image blocks intact (zero live API calls).
- A5: The full `bun run test` suite and typecheck pass with mock providers only
  (zero live API calls); the feature PR passes the shepherd-gate verdict pass
  against spec multimodal loaded from the base ref.

## Risks

- Transcript bloat: base64 payloads persist verbatim in JSONL (~1.37× the file
  size per image) — gitignored local state; /resume replays faithfully, but
  large attachments make session files heavy.
- The fixed per-image estimate is approximate: Anthropic charges
  ⌈width/28⌉ × ⌈height/28⌉ visual tokens (the standard tier caps at 1,568;
  high-resolution-tier models up to 4,784) — measured usage anchoring corrects
  after the first provider call, but until then compaction thresholds see the
  constant.
- Non-Anthropic providers cannot see images: the send fails at the provider
  boundary with a clear error (OpenAI-kind ProviderError); the TUI gives no
  pre-warning at /attach time.
- Compaction summaries drop images in the summarized head — text-only by
  design; verbatim tails keep recent images.
- Animated GIFs use only the first frame (API behavior); images under 200 px
  are interpreted less accurately by the model.