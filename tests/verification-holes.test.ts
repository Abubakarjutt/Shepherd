import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { changedLines, diffText } from "../src/gates/diff";
import { testIntegrityStage } from "../src/gates/stages/testIntegrity";
import { exemption, liveDeclarations } from "../src/specs/exemptions";
import { loadSpec } from "../src/specs/loader";

let dir = "";
const git = (...args: string[]) => {
  const proc = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
};
const put = (path: string, text: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
};
const commit = (path: string, text: string) => {
  put(path, text);
  git("add", "-A");
  git("commit", "-qm", path);
};
const spec = (requirement: string, extra = "") =>
  `# one — s\n\n## Goal\n\ng\n\n## Requirements\n\n- R1: ${requirement}\n\n## Out of scope\n\nnone\n\n## Expected places\n\n- src/a.ts\n\n## Acceptance checks\n\n- c\n\n## Risks\n\nnone${extra}`;
const load = async (ref = "main") => {
  const r = await loadSpec(dir, "one", ref);
  if (!r.ok) throw new Error(r.error);
  return r.loaded.spec;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "holes-"));
  git("init", "-q", "-b", "main");
  commit("src/a.ts", "export const a = 1;\n");
  commit(".github/workflows/ci.yml", "on: push\n");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a declaration counts until a file it covers changes on the base", async () => {
  commit(".shepherd/specs/one.md", spec("Untested code: `src/a.ts`."));
  expect(exemption(dir, await load(), "untested code")("src/a.ts")).toBe(true);
  commit("src/other.ts", "x");
  expect(exemption(dir, await load(), "untested code")("src/a.ts")).toBe(true);
  commit("src/a.ts", "export const a = 2;\n");
  expect(exemption(dir, await load(), "untested code")("src/a.ts")).toBe(false);
});

test("a spent glob does not excuse files added later", async () => {
  commit(".shepherd/specs/one.md", spec("Changes the gate: `.github/**`."));
  expect(liveDeclarations(dir, await load(), "changes the gate")).toEqual([".github/**"]);
  commit(".github/workflows/ci.yml", "on: pull_request\n");
  expect(exemption(dir, await load(), "changes the gate")(".github/workflows/new.yml")).toBe(false);
});

test("only an amendment that repeats a declaration renews it", async () => {
  commit(".shepherd/specs/one.md", spec("Untested code: `src/a.ts`."));
  commit("src/a.ts", "export const a = 2;\n");
  commit(".shepherd/specs/one.amend-1.md", "## Requirements\n\n- R2: something else");
  expect(liveDeclarations(dir, await load(), "untested code")).toEqual([]);
  commit(".shepherd/specs/one.amend-2.md", "## Requirements\n\n- R3: Untested code: `src/a.ts`.");
  expect(liveDeclarations(dir, await load(), "untested code").length).toBeGreaterThan(0);
});

test("a closed spec declares nothing, and a shallow clone trusts nothing", async () => {
  commit(".shepherd/specs/one.md", spec("Untested code: `src/a.ts`."));
  const shallow = `${dir}-shallow`;
  git("clone", "-q", "--depth", "1", `file://${dir}`, shallow);
  const r = await loadSpec(shallow, "one", "HEAD");
  if (!r.ok) throw new Error(r.error);
  expect(liveDeclarations(shallow, r.loaded.spec, "untested code")).toEqual([]);
  rmSync(shallow, { recursive: true, force: true });
  commit(".shepherd/specs/one.amend-1.md", "status: done");
  expect(liveDeclarations(dir, await load(), "untested code")).toEqual([]);
});

test("the reviewer's diff and diff coverage include uncommitted and new files", async () => {
  put("src/a.ts", "export const a = 99;\n");
  put("src/new.ts", "export const b = 2;\n");
  put(".shepherd/runs/r.jsonl", "{}\n");
  const diff = await diffText(dir, "main");
  if (!diff.ok) throw new Error(diff.error);
  expect(diff.text).toContain("+export const a = 99;");
  expect(diff.text).toContain("+export const b = 2;");
  expect(diff.text).not.toContain("runs/r.jsonl");
  expect(diff.fileCount).toBe(2);
  const lines = await changedLines(dir, "main");
  if (!lines.ok) throw new Error(lines.error);
  expect([...(lines.files.get("src/new.ts") ?? [])]).toEqual([1]);
  expect([...(lines.files.get("src/a.ts") ?? [])]).toEqual([1]);
});

test("a change to lint settings waits for a person", async () => {
  commit("biome.jsonc", "{}\n");
  git("checkout", "-q", "-b", "work");
  commit("biome.jsonc", '{"linter":{"enabled":false}}\n');
  const ev = await testIntegrityStage({ cwd: dir, baseRef: "main" });
  expect(ev.status).toBe("error");
  expect(String(ev.outputExcerpt)).toContain("biome.jsonc");
});
