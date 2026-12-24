/**
 * Markdown as terminal text: enough of it that a reply reads without its
 * punctuation. Pure; no colour (colour reports state only).
 */

const BOLD = "\u001b[1m";
const BOLD_OFF = "\u001b[22m";

/** `**bold**` and `` `code` `` lose their markers; code keeps its exact text. */
function inline(line: string): string {
  return line
    .split(/(`[^`]+`)/)
    .map((part) =>
      part.length > 2 && part.startsWith("`") && part.endsWith("`")
        ? `${BOLD}${part.slice(1, -1)}${BOLD_OFF}`
        : part.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, `${BOLD}$1${BOLD_OFF}`),
    )
    .join("");
}

export function renderMarkdown(text: string): string {
  const out: string[] = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) {
      out.push(`  ${line}`);
      continue;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading !== null) {
      out.push(`${BOLD}${(heading[1] ?? "").replace(/\*\*|`/g, "")}${BOLD_OFF}`);
      continue;
    }
    out.push(inline(line.replace(/^(\s*)[*+]\s+/, "$1- ")));
  }
  return out.join("\n");
}
