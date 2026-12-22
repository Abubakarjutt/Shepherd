/**
 * C3 multimodal — the image-attachment domain for the interactive chat
 * (spec: .shepherd/specs/multimodal.md).
 *
 * `loadImageAttachment` is the ONLY place a file becomes an Anthropic image
 * block: path resolution against the workspace, regular-file check, the
 * conservative size cap, the case-insensitive extension → media_type map, and
 * base64 encoding — all returned as a result object, never thrown. The TUI's
 * `/attach` command is its only caller; `Session.send()` re-validates queued
 * blocks fail-closed (validateImageBlocks → AttachmentError) BEFORE touching
 * history, so a malformed block can never reach a provider or the transcript.
 *
 * Token-accounting honesty (spec R4): image blocks carry a fixed
 * IMAGE_TOKEN_ESTIMATE into estimateTokens regardless of base64 payload
 * length — Anthropic charges visual tokens by resolution tier (the standard
 * tier caps at 1,568; rounded up to 1,600), not by encoded byte count.
 */

import fs from "node:fs";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";

type ImageBlock = Anthropic.Beta.BetaImageBlockParam;
type Base64ImageSource = Anthropic.Beta.BetaBase64ImageSource;

/**
 * Raw-file size cap. The Claude API accepts up to ~10 MB per base64-encoded
 * image; base64 expands the payload ~1.37×, so a raw 5 MiB file stays well
 * inside the API limit after encoding.
 */
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Fixed per-image token charge (spec R4): the standard tier's visual-token
 * downscale cap is 1,568 — rounded up to 1,600. estimateTokens charges this
 * per image instead of counting base64 characters, so attachment size never
 * spikes the context meter or spuriously trips compaction thresholds.
 */
export const IMAGE_TOKEN_ESTIMATE = 1600;

/** Extension → media_type map (case-insensitive lookup; the SDK's 4-literal union). */
const IMAGE_MEDIA_TYPES: Record<string, Base64ImageSource["media_type"]> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

/** The allowlisted media types (same literals the map's values carry). */
const ALLOWED_MEDIA_TYPES: readonly Base64ImageSource["media_type"][] = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
];

/** Malformed attachment block (spec R1) — thrown by send() before history is touched. */
export class AttachmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AttachmentError";
  }
}

/** Loader outcome: ok + block/name/bytes, or an honest error string. */
export type AttachmentLoadResult =
  | { ok: true; block: ImageBlock; name: string; bytes: number }
  | { ok: false; error: string };

/** Human byte sizes for feedback and error messages (KiB/MiB). */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

/**
 * Validate an image file path and build the Anthropic base64 image block.
 * Relative paths resolve against the workspace cwd. Rejects with honest
 * errors (never throws): missing path, non-regular file (directory, etc.),
 * file over the 5 MiB cap, empty file, unsupported extension. On success the
 * block rides AHEAD of the text in the user message (the order Anthropic
 * documents), with the display name and byte count for TUI feedback.
 */
export function loadImageAttachment(rawPath: string, cwd: string): AttachmentLoadResult {
  const trimmed = rawPath.trim();
  if (trimmed === "") return { ok: false, error: "attach: empty path — usage: /attach <path>" };
  const resolved = path.isAbsolute(trimmed) ? trimmed : path.resolve(cwd, trimmed);

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    return { ok: false, error: `attach: no such file: ${resolved}` };
  }
  if (!stat.isFile()) return { ok: false, error: `attach: not a regular file: ${resolved}` };
  if (stat.size > IMAGE_MAX_BYTES) {
    return {
      ok: false,
      error: `attach: file is too large (${formatBytes(stat.size)} exceeds the ${formatBytes(IMAGE_MAX_BYTES)} cap): ${resolved}`,
    };
  }

  const ext = path.extname(resolved).slice(1).toLowerCase();
  const mediaType = ext === "" ? undefined : IMAGE_MEDIA_TYPES[ext];
  if (mediaType === undefined) {
    return {
      ok: false,
      error: `attach: unsupported image type "${ext === "" ? "(no extension)" : `.${ext}`}" — supported: png, jpg, jpeg, gif, webp`,
    };
  }
  if (stat.size === 0) return { ok: false, error: `attach: file is empty (0 bytes): ${resolved}` };

  let data: string;
  try {
    data = fs.readFileSync(resolved).toString("base64");
  } catch (err) {
    return { ok: false, error: `attach: could not read ${resolved} (${err instanceof Error ? err.message : String(err)})` };
  }

  const block: ImageBlock = {
    type: "image",
    source: { type: "base64", media_type: mediaType, data },
  };
  return { ok: true, block, name: path.basename(resolved), bytes: stat.size };
}

/**
 * Fail-closed validation of queued attachment blocks (spec R1): every block
 * must be a well-formed Anthropic base64 image block — type "image", base64
 * source, allowlisted media type, non-empty data string. Throws
 * AttachmentError describing the first violation, so session.send() can reject
 * BEFORE pushing the user message — history, guards, and compaction untouched.
 * Typed as `readonly unknown[]` on purpose: validation inspects runtime shapes,
 * not the declared type (a cast or JS caller must not slip malformed blocks
 * through).
 */
export function validateImageBlocks(blocks: readonly unknown[]): void {
  if (!Array.isArray(blocks)) {
    throw new AttachmentError(`attachments: expected an array of image blocks, got ${typeof blocks}`);
  }
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (typeof block !== "object" || block === null) {
      throw new AttachmentError(`attachments[${i}]: expected an image block object, got ${block === null ? "null" : typeof block}`);
    }
    const b = block as { type?: unknown; source?: unknown };
    if (b.type !== "image") {
      throw new AttachmentError(`attachments[${i}]: expected type "image", got ${JSON.stringify(b.type) ?? typeof b.type}`);
    }
    const source = b.source;
    if (typeof source !== "object" || source === null) {
      throw new AttachmentError(`attachments[${i}]: missing base64 image source`);
    }
    const s = source as { type?: unknown; media_type?: unknown; data?: unknown };
    if (s.type !== "base64") {
      throw new AttachmentError(`attachments[${i}]: expected source type "base64", got ${JSON.stringify(s.type) ?? typeof s.type}`);
    }
    const mt = s.media_type;
    if (typeof mt !== "string" || !ALLOWED_MEDIA_TYPES.includes(mt as Base64ImageSource["media_type"])) {
      throw new AttachmentError(
        `attachments[${i}]: unsupported media type ${JSON.stringify(mt) ?? typeof mt} — allowed: ${ALLOWED_MEDIA_TYPES.join(", ")}`,
      );
    }
    if (typeof s.data !== "string" || s.data === "") {
      throw new AttachmentError(`attachments[${i}]: image data must be a non-empty base64 string`);
    }
  }
}