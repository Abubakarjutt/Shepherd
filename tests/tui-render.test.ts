/**
 * Rendering tests for the chat screen (spec: chat-screen-render-tests).
 *
 * The tui-* suites exercise pure helpers; this is the first suite that mounts
 * the ChatApp screen itself under ink-testing-library, with the MockProvider
 * seam, and asserts the rendered frame: brand header, model · provider line,
 * cwd path, footer hint and input prompt. React.createElement is used instead
 * of JSX because the tsconfig typecheck include covers .ts files only.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { render } from "ink-testing-library";
import { ChatApp } from "../src/chat/tui";
import { ChatSession } from "../src/chat/session";
import { MockProvider } from "./mockProvider";

function mount(persisted: boolean) {
  const cwd = mkdtempSync(`${tmpdir()}/shepherd-render-`);
  const provider = new MockProvider();
  const session = new ChatSession({ provider, cwd });
  const bridge = { approval: null, onEvent: null, question: null, mode: "default" as const };
  const screen = render(
    createElement(ChatApp, {
      initialSession: session,
      makeSession: () => session,
      bridge,
      cwd,
      permissions: [],
      persisted,
      providerName: "mock",
      catalog: [{ name: "mock", provider }],
      skills: [],
      mcpNotes: [],
      mcpPrompts: [],
    }),
  );
  return { screen, cwd };
}

describe("chat screen rendering", () => {
  it("mounts ChatApp with the brand header, model · provider line and cwd", () => {
    const { screen, cwd } = mount(false);
    const frame = screen.lastFrame() ?? "";
    expect(frame).toContain("✻ shepherd");
    expect(frame).toContain("claude-opus-5-5 · mock");
    expect(frame).toContain(cwd);
    screen.unmount();
  });

  it("shows the footer hint and the input prompt", () => {
    const { screen } = mount(false);
    const frame = screen.lastFrame() ?? "";
    expect(frame).toContain("/help for commands");
    expect(frame).toContain("❯");
    screen.unmount();
  });

  it("omits the history note when the session is persisted", () => {
    const { screen } = mount(true);
    const frame = screen.lastFrame() ?? "";
    expect(frame).toContain("claude-opus-5-5 · mock");
    expect(frame).not.toContain("history not saved");
    screen.unmount();
  });
});