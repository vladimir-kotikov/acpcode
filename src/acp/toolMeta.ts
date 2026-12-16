// What an agent tells about a tool call beyond ACP's fields, each agent its
// own way; its kind moves it to `_meta.acpcode` as it arrives (see
// `AgentKind.mapUpdate`).
import type {
  SessionUpdate,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk/unstable";

export interface ToolMeta {
  /** The agent's own name for the tool (e.g. "Bash"), where ACP only has a
   *  coarse kind. */
  toolName?: string;
  /** What the call is for, in a few words (e.g. "Run the tests"), where its
   *  title may be the command line. */
  intention?: string;
  /** The call runs a subagent, given `prompt` as its task. */
  subagent?: { prompt?: string };
  /** The call is a subagent's last: it hands its `report` back to the call
   *  that runs it. The report may come in a later update. */
  handback?: { report?: string };
  /** The call's subagent ended unfinished: it was stopped, or its session
   *  ended while it ran. */
  unfinished?: "cancelled" | "disconnected";
  /** The subagent call whose subagent made this call, or wrote this text
   *  (on a message or thought chunk). */
  parentToolCallId?: string;
}

/** `value` if it's a non-empty string. */
export const text = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

export const toolMetaOf = (call: Pick<ToolCallUpdate, "_meta">): ToolMeta => {
  const meta = call._meta?.acpcode as Record<string, unknown> | undefined;
  const subagent = meta?.subagent as Record<string, unknown> | undefined;
  const handback = meta?.handback as Record<string, unknown> | undefined;
  return {
    toolName: text(meta?.toolName),
    intention: text(meta?.intention),
    subagent:
      subagent && typeof subagent === "object"
        ? {
            prompt: text(subagent.prompt),
          }
        : undefined,
    handback:
      handback && typeof handback === "object"
        ? { report: text(handback.report) }
        : undefined,
    parentToolCallId: text(meta?.parentToolCallId),
    unfinished:
      meta?.unfinished === "cancelled" || meta?.unfinished === "disconnected"
        ? meta.unfinished
        : undefined,
  };
};

/** `update` with `meta` added to its tool call's. */
export const withToolMeta = <T extends SessionUpdate>(
  update: T,
  meta: ToolMeta,
): T => ({
  ...update,
  _meta: {
    ...update._meta,
    acpcode: { ...(update._meta?.acpcode as object), ...meta },
  },
});
