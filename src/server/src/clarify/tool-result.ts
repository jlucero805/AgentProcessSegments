/** Maximum characters kept from one tool result in the live stream and transcript. */
export const TOOL_RESULT_CAP = 8_000;

/**
 * Clamp provider tool output while preserving a visible count of what was
 * removed. Shared by the Claude and OpenCode parsers so the live event and
 * stored transcript always carry the same bounded text.
 */
export function truncateToolResult(text: string, cap = TOOL_RESULT_CAP): string {
  return text.length <= cap ? text : `${text.slice(0, cap)}\n… (${text.length - cap} chars truncated)`;
}
