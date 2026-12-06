// Claude Code, through claude-agent-acp.
import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";
import { randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { removeClaudeJob, sessionOwner } from "../claudeJobs.ts";
import { plainForm, withFreeText } from "../forms.ts";
import { text, type ToolMeta, withToolMeta } from "../toolMeta.ts";
import type { AgentKind, ModelCall, ModelCallEvent } from "./kinds.ts";

/** The fallback for a compaction the client's compaction mapping never sees:
 *  Claude Code keeps the summary as a user message, and a bridge that doesn't
 *  map it to a compaction replays it as one, a huge prompt nobody typed. It's
 *  shown as the completed "Compact conversation" tool call instead.
 *  claude-agent-acp 0.100.0 needs this: it only recognises an older framing
 *  of the summary. Once it maps the summary, it no longer arrives as a user
 *  message. */
// ponytail: the record's `isCompactSummary` doesn't reach ACP, so this
// matches Claude Code's framing, and a prompt pasted with it shows as a card
// too.
const COMPACT_SUMMARY =
  /^\s*This session is being continued from a previous conversation[^\n]*\n[\s\S]*?^Summary:/m;
const compactSummaryAsToolCall = (update: SessionUpdate): SessionUpdate => {
  if (
    update.sessionUpdate !== "user_message_chunk" ||
    update.content.type !== "text" ||
    !COMPACT_SUMMARY.test(update.content.text)
  ) {
    return update;
  }
  return withToolMeta(
    {
      sessionUpdate: "tool_call",
      toolCallId: update.messageId ?? randomUUID(),
      title: "Compact conversation",
      kind: "think",
      status: "completed",
      // VS Code Chat only shows a tool call's output when it has input.
      rawInput: {},
      content: [{ type: "content", content: update.content }],
    },
    { toolName: "compact" },
  );
};

/** A command's output, sent without a terminal, comes fenced as Markdown. */
const CONSOLE_FENCE = /^```console\n([\s\S]*)\n```$/;

/** The tool a subagent hands its report back with. */
const HANDBACK_TOOL = "SubagentHandback";

/** The names of the calls still running, by id. To an AIR client like us,
 *  `_meta.claudeCode` keys come only with their first report: a hand-back's
 *  end comes unnamed. */
// ponytail: a call that never ends, e.g. when its bridge dies, stays.
const toolNames = new Map<string, string>();

/** claude-agent-acp's tool call in shared terms. It names the tool in
 *  `_meta.claudeCode.toolName`, and titles a shell command with its command
 *  line: what it's for is the input's `description`, or `command_description`
 *  (CLI 2.1.295 takes either; the first wins). A subagent's calls and text
 *  come in its own session (see `foldSubagent`). */
const sharedToolCall = (update: SessionUpdate): SessionUpdate => {
  const { toolName: name } =
    (update._meta?.claudeCode as { toolName?: unknown } | undefined) ?? {};
  if (
    update.sessionUpdate !== "tool_call" &&
    update.sessionUpdate !== "tool_call_update"
  ) {
    return update;
  }
  const input = update.rawInput as
    | {
        description?: unknown;
        command_description?: unknown;
        message?: unknown;
      }
    | null
    | undefined;
  const toolName = text(name) ?? toolNames.get(update.toolCallId);
  if (update.status === "completed" || update.status === "failed") {
    toolNames.delete(update.toolCallId);
  } else if (toolName) {
    toolNames.set(update.toolCallId, toolName);
  }
  const intention =
    typeof input?.description === "string"
      ? text(input.description)
      : text(input?.command_description);
  const meta: ToolMeta = {
    ...(toolName && { toolName }),
    ...(intention && { intention }),
    ...(toolName === HANDBACK_TOOL && {
      handback: { report: text(input?.message) },
    }),
  };
  const content = update.content?.map(item =>
    item.type === "content" && item.content.type === "text"
      ? {
          ...item,
          content: {
            ...item.content,
            text:
              CONSOLE_FENCE.exec(item.content.text)?.[1] ?? item.content.text,
          },
        }
      : item,
  );
  const shared = content ? { ...update, content } : update;
  return Object.keys(meta).length ? withToolMeta(shared, meta) : shared;
};

type ApiUsage = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
};
type SdkStreamMessage = {
  sessionId?: unknown;
  message?: {
    type?: unknown;
    parent_tool_use_id?: unknown;
    event?: {
      type?: unknown;
      message?: { id?: unknown; model?: unknown; usage?: ApiUsage };
      usage?: ApiUsage;
    };
  };
};

/** Reads the main agent's model calls off Claude's raw stream events: a
 *  call's `message_start` starts it, naming it and its input, its
 *  `message_delta` brings the final output count. Only `message_delta` has
 *  that count: the raw `assistant` messages carry `message_start`'s. */
// ponytail: every streamed token comes as its own raw notification, the
// bridge's filter can't pick event types; a `message_delta`-only filter
// would cut that traffic.
const modelCallTracker = () => {
  const started = new Map<
    string,
    Omit<ModelCall, "outputTokens" | "durationMs"> & { startedAt: number }
  >();
  return (params: unknown): ModelCallEvent | undefined => {
    const { sessionId, message } = (params ?? {}) as SdkStreamMessage;
    const event = message?.event;
    if (
      typeof sessionId !== "string" ||
      message?.type !== "stream_event" ||
      (message.parent_tool_use_id ?? null) !== null ||
      !event
    ) {
      return undefined;
    }
    if (event.type === "message_start") {
      const { id, model, usage } = event.message ?? {};
      if (typeof id === "string" && typeof model === "string") {
        const cached = usage?.cache_read_input_tokens ?? 0;
        started.set(sessionId, {
          id,
          model,
          // As VS Code counts it: cache reads within the input.
          inputTokens:
            (usage?.input_tokens ?? 0) +
            cached +
            (usage?.cache_creation_input_tokens ?? 0),
          cachedTokens: cached,
          startedAt: Date.now(),
        });
        return { sessionId };
      }
      return undefined;
    }
    const call = started.get(sessionId);
    const outputTokens = event.usage?.output_tokens;
    if (
      event.type !== "message_delta" ||
      !call ||
      typeof outputTokens !== "number"
    ) {
      return undefined;
    }
    started.delete(sessionId);
    const { startedAt, ...rest } = call;
    return {
      sessionId,
      call: { ...rest, outputTokens, durationMs: Date.now() - startedAt },
    };
  };
};

/** Claude Code's own commands in claude-agent-acp's list (0.68.0); the rest
 *  are skills, bundled ones included. */
// ponytail: hand-kept, a new built-in shows mid-prompt until added here.
const BUILTIN_COMMANDS = new Set([
  "agents",
  "auto-mode-setup",
  "autocompact",
  "color",
  "compact",
  "config",
  "context",
  "cost",
  "effort",
  "extra-usage",
  "fast",
  "goal",
  "heapdump",
  "init",
  "insights",
  "mcp",
  "model",
  "pr-comments",
  "recap",
  "release-notes",
  "reload-skills",
  "rename",
  "review",
  "security-review",
  "team-onboarding",
  "todos",
  "usage",
  "usage-credits",
  "workflow-launch-exec",
]);

export const claude: AgentKind = {
  label: "Claude",
  description: "Spawns @agentclientprotocol/claude-agent-acp",
  bridge: {
    packageName: "@agentclientprotocol/claude-agent-acp",
    binName: "claude-agent-acp",
    cli: "claude",
    cliEnv: "CLAUDE_CODE_EXECUTABLE",
    // Where `claude migrate-installer` puts it.
    cliDirs: [path.join(os.homedir(), ".claude", "local")],
  },
  permissionsKey: "permissionMode",
  mapUpdate: update => sharedToolCall(compactSummaryAsToolCall(update)),
  // MCP prompts (`mcp:`) and hidden commands (`__`) aren't skills either.
  skillText: ({ name }) =>
    BUILTIN_COMMANDS.has(name) || /^(mcp:|__)/.test(name)
      ? undefined
      : `/${name}`,
  // AskUserQuestion's form follows each select with a `<key>_custom` box for
  // its "Other" answer.
  formOf: request => {
    const form = withFreeText(
      plainForm(request),
      select => `${select.key}_custom`,
    );
    // A lone question without a text of its own (AskUserQuestion's, a declined
    // request's retry, an MCP server's one field) is asked by the form's
    // message, which Chat stops showing once it's answered: the question
    // keeps it as its own.
    const [only, ...rest] = form.questions;
    return only && !rest.length && !only.property.description
      ? {
          ...form,
          questions: [
            {
              ...only,
              property: { ...only.property, description: form.message },
            },
          ],
        }
      : form;
  },
  sessionOwner,
  removeJob: removeClaudeJob,
  modelCalls: {
    sessionMeta: {
      claudeCode: { emitRawSDKMessages: [{ type: "stream_event" }] },
    },
    method: "_claude/sdkMessage",
    tracker: modelCallTracker,
  },
};
