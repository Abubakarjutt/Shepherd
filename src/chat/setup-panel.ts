/** The /setup panel's keys, apart from the screen so they can be tested without one. */

import { serverService, type Service } from "../providers/setup";

export type SetupState =
  | { stage: "pick"; index: number }
  | { stage: "address"; text: string; error?: string }
  | { stage: "key"; service: Service; text: string };

export interface SetupKey {
  return?: boolean;
  escape?: boolean;
  upArrow?: boolean;
  downArrow?: boolean;
  backspace?: boolean;
  delete?: boolean;
  ctrl?: boolean;
  meta?: boolean;
  tab?: boolean;
}

export type SetupStep = { state: SetupState | null } | { chosen: Service; key: string };

/** What a terminal delivers when text is pasted, without its paste markers and control bytes. */
const typedText = (input: string): string =>
  input.replace(/\u001b?\[20[01]~/g, "").replace(/[\u0000-\u001f\u007f]/g, "");

export function setupKey(state: SetupState, input: string, key: SetupKey, services: readonly Service[]): SetupStep {
  if (key.escape) return { state: null };
  // A paste can bring its own newline: it finishes the field like Enter.
  const enter = key.return === true || /[\r\n]/.test(input);

  if (state.stage === "pick") {
    if (key.upArrow || key.downArrow) {
      const step = key.upArrow ? -1 : 1;
      return { state: { stage: "pick", index: (state.index + step + services.length) % services.length } };
    }
    const digit = /^[1-9]$/.test(input) ? Number(input) - 1 : -1;
    const service = enter ? services[state.index] : services[digit];
    if (service === undefined) return { state };
    if (service.id === "server") return { state: { stage: "address", text: "" } };
    if (service.variable === undefined) return { chosen: service, key: "" };
    return { state: { stage: "key", service, text: "" } };
  }

  const typed = key.ctrl || key.meta || key.tab || key.upArrow || key.downArrow ? "" : typedText(input);
  const text = key.backspace || key.delete ? state.text.slice(0, -1) : state.text + typed;
  if (!enter) return { state: state.stage === "address" ? { stage: "address", text } : { ...state, text } };

  if (state.stage === "key") return { chosen: state.service, key: text };
  const service = serverService(text);
  if ("error" in service) return { state: { stage: "address", text, error: service.error } };
  return { state: { stage: "key", service, text: "" } };
}
