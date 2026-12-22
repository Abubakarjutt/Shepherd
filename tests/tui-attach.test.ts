/**
 * C3 multimodal TUI helpers — pure evaluateAttach / attachmentIndicator
 * geometry, no rendering. Mirrors tests/tui-todo.test.ts: the indicator
 * renders inside a paddingX=1 Box, so the inner width is cols - 2 (clamped
 * to 1), and it must fit exactly one terminal line so the caret math can
 * count its rows structurally (attachmentIndicatorLines).
 */
import { describe, expect, test, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import stringWidth from "string-width";
import { evaluateAttach, attachmentIndicator, attachmentIndicatorLines } from "../src/chat/tui";
import { IMAGE_MAX_BYTES } from "../src/chat/images";

const root = mkdtempSync(join(tmpdir(), "shepherd-attach-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("evaluateAttach — /attach outcome", () => {
  test("valid image: block + feedback with name, size, and queue semantics", () => {
    writeFileSync(join(root, "shot.png"), "pixels");
    const { feedback, block } = evaluateAttach("shot.png", root);
    expect(block).not.toBeNull();
    expect(block?.type).toBe("image");
    expect(feedback).toBe("attached shot.png (6 B) — rides with your next message");
  });

  test("relative paths resolve against the workspace cwd", () => {
    writeFileSync(join(root, "pic.webp"), "x");
    const { feedback, block } = evaluateAttach("pic.webp", root);
    expect(block).not.toBeNull();
    expect(feedback).toContain("pic.webp");
  });

  test("missing file: honest error, nothing queued", () => {
    const { feedback, block } = evaluateAttach("nope.png", root);
    expect(block).toBeNull();
    expect(feedback).toContain("no such file");
  });

  test("directory: rejected as a non-regular file", () => {
    mkdirSync(join(root, "dir.png"));
    const { feedback, block } = evaluateAttach("dir.png", root);
    expect(block).toBeNull();
    expect(feedback).toContain("not a regular file");
  });

  test("unsupported extension: rejected with the supported set named", () => {
    writeFileSync(join(root, "notes.txt"), "text");
    const { feedback, block } = evaluateAttach("notes.txt", root);
    expect(block).toBeNull();
    expect(feedback).toContain("unsupported image type");
    expect(feedback).toContain("png, jpg, jpeg, gif, webp");
  });

  test("oversized file: rejected with the cap named", () => {
    writeFileSync(join(root, "big.png"), Buffer.alloc(IMAGE_MAX_BYTES + 1, 0x41));
    const { feedback, block } = evaluateAttach("big.png", root);
    expect(block).toBeNull();
    expect(feedback).toContain("too large");
    expect(feedback).toContain("5.0 MiB cap");
  });

  test("empty argument: loader usage error, nothing queued", () => {
    const { feedback, block } = evaluateAttach("   ", root);
    expect(block).toBeNull();
    expect(feedback).toContain("empty path");
  });
});

describe("attachmentIndicator — one truncated line", () => {
  test("singular at count 1", () => {
    expect(attachmentIndicator(1, 200)).toBe("📎 1 image attached — rides with your next message");
  });

  test("plural at count > 1", () => {
    expect(attachmentIndicator(3, 200)).toBe("📎 3 images attached — ride with your next message");
  });

  test("never exceeds one terminal line at any width", () => {
    for (const cols of [1, 2, 3, 5, 8, 20, 80, 200]) {
      const out = attachmentIndicator(7, cols);
      expect(stringWidth(out)).toBeLessThanOrEqual(Math.max(1, cols - 2));
      expect(out.includes("\n")).toBe(false);
    }
  });

  test("narrow widths truncate with an ellipsis", () => {
    const out = attachmentIndicator(1, 12); // inner width 10
    expect(stringWidth(out)).toBeLessThanOrEqual(10);
    expect(out.endsWith("…")).toBe(true);
  });

  test("pathological widths still produce a non-empty single glyph line", () => {
    for (const cols of [1, 2]) {
      const out = attachmentIndicator(2, cols);
      expect(stringWidth(out)).toBeLessThanOrEqual(Math.max(1, cols - 2));
      expect(out.length).toBeGreaterThan(0);
    }
  });
});

describe("attachmentIndicatorLines — structural height", () => {
  test("0 when nothing is queued, exactly 1 otherwise", () => {
    expect(attachmentIndicatorLines(0)).toBe(0);
    expect(attachmentIndicatorLines(1)).toBe(1);
    expect(attachmentIndicatorLines(9)).toBe(1);
  });
});