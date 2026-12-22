/**
 * C3 multimodal — the image-attachment loader and fail-closed block validation.
 * Pure filesystem fixtures under a temp root; no provider, no session, no
 * live API calls. Mirrors the spec (.shepherd/specs/multimodal.md R2): the
 * loader never throws — every failure is an honest error string — and
 * validateImageBlocks rejects malformed blocks with AttachmentError naming the
 * offending index.
 */
import { test, expect, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AttachmentError,
  formatBytes,
  IMAGE_MAX_BYTES,
  IMAGE_TOKEN_ESTIMATE,
  loadImageAttachment,
  validateImageBlocks,
} from "../src/chat/images";

const root = mkdtempSync(join(tmpdir(), "shepherd-images-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A minimal well-formed block for the validator tests. */
const validBlock = {
  type: "image",
  source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" },
} as const;

test("constants: the size cap and the fixed token charge match the spec", () => {
  expect(IMAGE_MAX_BYTES).toBe(5 * 1024 * 1024);
  expect(IMAGE_TOKEN_ESTIMATE).toBe(1600);
});

test("formatBytes: B / KiB / MiB bands", () => {
  expect(formatBytes(0)).toBe("0 B");
  expect(formatBytes(512)).toBe("512 B");
  expect(formatBytes(2048)).toBe("2.0 KiB");
  expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MiB");
});

test("loader: relative paths resolve against cwd and produce a base64 image block", () => {
  writeFileSync(join(root, "shot.png"), "pixel-bytes-here");
  const result = loadImageAttachment("shot.png", root);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.name).toBe("shot.png");
  expect(result.bytes).toBe("pixel-bytes-here".length);
  expect(result.block).toEqual({
    type: "image",
    source: { type: "base64", media_type: "image/png", data: Buffer.from("pixel-bytes-here").toString("base64") },
  });
});

test("loader: absolute paths are used as-is, ignoring cwd", () => {
  const abs = join(root, "abs.webp");
  writeFileSync(abs, "webp-bytes");
  const result = loadImageAttachment(abs, "/nonexistent-cwd");
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.name).toBe("abs.webp");
  expect(result.block.source).toEqual({ type: "base64", media_type: "image/webp", data: Buffer.from("webp-bytes").toString("base64") });
});

test("loader: every supported extension maps to its media type (case-insensitive)", () => {
  type MediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  const cases: Array<[string, MediaType]> = [
    ["a.png", "image/png"],
    ["b.PNG", "image/png"],
    ["c.jpg", "image/jpeg"],
    ["d.JpEg", "image/jpeg"],
    ["e.jpeg", "image/jpeg"],
    ["f.gif", "image/gif"],
    ["g.webp", "image/webp"],
  ];
  for (const [name, mediaType] of cases) {
    writeFileSync(join(root, name), "bytes");
    const result = loadImageAttachment(name, root);
    expect(result.ok).toBe(true);
    if (!result.ok) continue;
    expect(result.block.source).toEqual({
      type: "base64",
      media_type: mediaType,
      data: Buffer.from("bytes").toString("base64"),
    });
  }
});

test("loader: missing file → honest no-such-file error, never throws", () => {
  const result = loadImageAttachment("nope.png", root);
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toContain("no such file");
  expect(result.error).toContain(join(root, "nope.png"));
});

test("loader: a directory is not a regular file", () => {
  mkdirSync(join(root, "adir.png"));
  const result = loadImageAttachment("adir.png", root);
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toContain("not a regular file");
});

test("loader: unsupported extension → error naming the type and the supported set", () => {
  writeFileSync(join(root, "notes.txt"), "text");
  const result = loadImageAttachment("notes.txt", root);
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toContain("unsupported image type");
  expect(result.error).toContain(".txt");
  expect(result.error).toContain("png, jpg, jpeg, gif, webp");
});

test("loader: a file with no extension is rejected as unsupported", () => {
  writeFileSync(join(root, "imagefile"), "bytes");
  const result = loadImageAttachment("imagefile", root);
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toContain("(no extension)");
});

test("loader: files over the 5 MiB cap are rejected with the cap in the error", () => {
  writeFileSync(join(root, "big.png"), Buffer.alloc(IMAGE_MAX_BYTES + 1, 0x41));
  const result = loadImageAttachment("big.png", root);
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toContain("too large");
  expect(result.error).toContain("5.0 MiB cap");
});

test("loader: an empty file is rejected (0 bytes)", () => {
  writeFileSync(join(root, "empty.png"), "");
  const result = loadImageAttachment("empty.png", root);
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toContain("empty");
  expect(result.error).toContain("0 bytes");
});

test("loader: empty or whitespace-only path → usage error", () => {
  for (const arg of ["", "   ", "\t"]) {
    const result = loadImageAttachment(arg, root);
    expect(result.ok).toBe(false);
    if (result.ok) continue;
    expect(result.error).toContain("empty path");
    expect(result.error).toContain("/attach <path>");
  }
});

test("validateImageBlocks: valid blocks and the empty array pass", () => {
  expect(() => validateImageBlocks([validBlock])).not.toThrow();
  expect(() => validateImageBlocks([])).not.toThrow();
  expect(() =>
    validateImageBlocks([
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "x" } },
      { type: "image", source: { type: "base64", media_type: "image/gif", data: "y" } },
      { type: "image", source: { type: "base64", media_type: "image/webp", data: "z" } },
    ]),
  ).not.toThrow();
});

test("validateImageBlocks: non-array input is rejected", () => {
  expect(() => validateImageBlocks("nope" as unknown as readonly unknown[])).toThrow(AttachmentError);
  try {
    validateImageBlocks(null as unknown as readonly unknown[]);
    expect.unreachable("should have thrown");
  } catch (err) {
    expect((err as Error).message).toContain("expected an array");
  }
});

test("validateImageBlocks: every malformed shape throws AttachmentError naming the index", () => {
  const malformed: Array<[string, readonly unknown[], string]> = [
    ["non-object element", ["text-block" as unknown], "attachments[0]"],
    ["null element", [null], "attachments[0]: expected an image block object, got null"],
    ["wrong block type", [{ type: "text", text: "x" }], 'attachments[0]: expected type "image"'],
    ["missing source", [{ type: "image" }], "attachments[0]: missing base64 image source"],
    ["null source", [{ type: "image", source: null }], "attachments[0]: missing base64 image source"],
    [
      "non-base64 source type",
      [{ type: "image", source: { type: "url", url: "https://x/y.png" } }],
      'attachments[0]: expected source type "base64", got "url"',
    ],
    [
      "unsupported media type",
      [{ type: "image", source: { type: "base64", media_type: "image/bmp", data: "x" } }],
      "attachments[0]: unsupported media type",
    ],
    [
      "missing media type",
      [{ type: "image", source: { type: "base64", data: "x" } }],
      "attachments[0]: unsupported media type",
    ],
    ["empty data", [{ type: "image", source: { type: "base64", media_type: "image/png", data: "" } }], "non-empty base64 string"],
    ["non-string data", [{ type: "image", source: { type: "base64", media_type: "image/png", data: 123 } }], "non-empty base64 string"],
  ];
  for (const [label, blocks, expectedFragment] of malformed) {
    let caught: unknown = null;
    try {
      validateImageBlocks(blocks);
    } catch (err) {
      caught = err;
    }
    expect(caught, label).toBeInstanceOf(AttachmentError);
    expect((caught as Error).name, label).toBe("AttachmentError");
    expect((caught as Error).message, label).toContain(expectedFragment);
  }
});

test("validateImageBlocks: the FIRST violation is reported with its index", () => {
  const blocks = [validBlock, { type: "image", source: { type: "base64", media_type: "image/tiff", data: "x" } }];
  expect(() => validateImageBlocks(blocks)).toThrow(/attachments\[1\]/);
});