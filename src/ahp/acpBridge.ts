import {
  RequestError,
  type AvailableCommand,
  type CreateElicitationResponse,
  type PermissionOption,
  type SessionConfigOption,
  type SessionInfo,
  type SessionUpdate,
  type StopReason,
  type ToolCallContent,
  type ToolCallUpdate,
  type ToolKind,
  type Usage,
} from "@agentclientprotocol/sdk/unstable";
import {
  ActionType,
  AhpErrorCodes,
  BackgroundWorkKind,
  ChatInteractivity,
  ChatOriginKind,
  ChatSourceKind,
  ConfirmationOptionKind,
  ContentEncoding,
  JsonRpcErrorCodes,
  MessageAttachmentKind,
  MessageKind,
  PendingMessageKind,
  ResponsePartKind,
  SessionLifecycle,
  SessionStatus,
  ToolCallConfirmationReason,
  ToolResultContentType,
  type AgentInfo,
  type ChatInputAnswer,
  type ChatState,
  type ChatSummary,
  type ChatToolCallConfirmedAction,
  type CompletionsParams,
  type CompletionsResult,
  type CreateChatParams,
  type CreateSessionParams,
  type Message,
  type PendingMessage,
  type ResourceReadResult,
  type SessionChatSummary,
  type SessionState,
  type SessionSummary,
  type StateAction,
  type ToolResultContent,
  type UsageInfo,
} from "@microsoft/agent-host-protocol";
import { diffLines } from "diff";
import { createHash, randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  describeError,
  heldBy,
  isInvalidCursor,
  rewindCursorOf,
  type AgentClient,
  type Attachment,
  type ElicitationRequestEvent,
  type SessionListChanges,
} from "../acp/agentClient.ts";
import type { AgentConnectionPool } from "../acp/agentPool.ts";
import type { AgentConfig } from "../acp/agents/config.ts";
import { KINDS, type ModelCall } from "../acp/agents/kinds.ts";
import { agentProcessEnv } from "../acp/bridges.ts";
import { text, toolMetaOf } from "../acp/toolMeta.ts";
import type { Disposable, Output } from "../shared/events.ts";
import { sequentially } from "../shared/sequentially.ts";
import { asJetbrainsAirMeta, asRecord } from "../shared/untyped.ts";
import {
  TRIGGER_CHARACTERS,
  commandItems,
  fileItems,
  listFiles,
  mentionToken,
  slashToken,
} from "./completions.ts";
import {
  accepts,
  choices,
  configSchema,
  configValues,
  modelOption,
  modelsOf,
  resolveConfig,
  resolveModelConfig,
  type ConfigValue,
} from "./configOptions.ts";
import { elicitationResponseOf, inputRequestOf } from "./elicitation.ts";
import { AhpRequestError, AhpServer, ROOT_CHANNEL } from "./server.ts";

const DEFAULT_CHAT_TITLE = "New chat";
const TITLE_FROM_PROMPT_LENGTH = 60;

const flat = (text: string) => text.replace(/\s+/g, " ").trim();

/** Whether `title` is `prompt`'s start, ours or the agent's (whitespace
 *  collapsed, maybe cut with "…"). */
export const isPromptTitle = (title: string, prompt: string): boolean =>
  flat(prompt).startsWith(flat(title).replace(/…$/, "").trimEnd());

/** Where a tool call is in the AHP lifecycle — tracked separately from the
 *  reducer's state because ACP updates don't say which AHP transition they
 *  correspond to, and some transitions are only legal from certain states
 *  (e.g. re-sending `toolCallReady` with `confirmed` would silently approve
 *  a call that's still waiting on the user). */
interface ToolCallTracking {
  /** The turn it started in. */
  turnId: string;
  title: string;
  phase: "running" | "pending" | "done";
  kind?: ToolKind;
  /** The title is the call's intention, not the agent's title. */
  described?: boolean;
  /** Its input has a shell command: a terminal tool. */
  command?: boolean;
  /** It runs a subagent; see `ToolMeta.subagent`. */
  subagent?: { prompt?: string };
  /** Its subagent runs on past the turn that started it, as the chat's
   *  background work (see `toBackground`), until it ends. */
  background?: boolean;
  /** It hands a subagent's report back, which its chat shows as its answer
   *  instead of the call. */
  handback?: { reported?: boolean };
  permission?: { requestId: string; options: PermissionOption[] };
  // ACP's completing update usually omits content, and an absent `content`
  // in `toolCallComplete` would wipe what was shown while it ran.
  content?: ToolResultContent[];
}

/** A prompt this host is running. */
interface Run {
  /** The turn it answers now: steering moves the rest of the prompt on to a
   *  turn of the steering message. */
  turnId: string;
  /** A steering message the agent took, still to get its turn. */
  steered?: PendingMessage;
  /** The agent started a model call since it took `steered`: the first to
   *  answer it (see `promoteSteered`). */
  steeredCall?: boolean;
  /** Settles when the agent has answered the prompt. */
  settled: Promise<void>;
  /** The prompt is sent: until then, what the agent sends belongs to the
   *  previous, cancelled one. */
  prompting?: boolean;
  /** The prompt returned: the agent may still answer (see `untilIdle`), but
   *  takes no steering, so a message steered now runs as the next turn. */
  returned?: boolean;
  /** The agent reported a model call of it (see `onModelCall`). */
  tracked?: boolean;
}

/** VS Code's per-model token totals of a turn (`_meta.turnTokenTotals`). */
type ModelTotals = Omit<ModelCall, "id" | "durationMs">;

/** A chat the agent's output goes to, and its running turn. */
interface Lane {
  readonly chatUri: string;
  turnId?: string;
  turnStartedAt: number;
  markdownPartId?: string;
  reasoningPartId?: string;
  /** The agent message its text is of: another one starts a new part. */
  messageId?: string;
  readonly toolCalls: Map<string, ToolCallTracking>;
  /** Set on a subagent's chat: the call that runs the subagent. */
  readonly spawnedBy?: string;
  /** A subagent's chat's entry in its session's catalog, kept for a
   *  session made after it, e.g. once a load has replayed it. */
  summary?: ChatSummary;
  /** Set on a subagent's chat: the report it handed back last, which its
   *  call's end, carrying none, shows once it ran in the background. */
  report?: string;
}

/** A form asked in a turn: the agent's, or one of this host's own, which
 *  `answer` takes instead of the agent. */
type Input = ElicitationRequestEvent & {
  answer?: (response: CreateElicitationResponse) => void;
};

/** One ACP session exposed as one AHP session with exactly one chat. */
interface Binding extends Lane {
  readonly agent: AgentConfig;
  readonly sessionUri: string;
  readonly cwd: string;
  /** The session's other directories (the `/add-dir` set); `cwd` is the
   *  primary. */
  additionalDirectories: string[];
  /** The session's first chat. Forked chats (`createChat`) share its URI,
   *  directories and config but each runs its own ACP session. */
  readonly primary: boolean;
  /** The agent's last context window reading (primary chat only), kept
   *  for when the session channel is (re)created. */
  contextUsage?: Record<string, number>;
  /** Set on a forked chat: where it branched off. */
  readonly origin?: { chat: string; turnId: string };
  /** Per turn, the ACP id of its last agent message: the point a fork of
   *  that turn is cut at. */
  readonly turnMessages: Map<string, string>;
  /** The session's status as its last listing reported it (archived, ...). */
  listedStatus?: SessionStatus;
  /** When the chat last saw activity: its listing's `updatedAt`, else when
   *  this host made it. Chat opens a session on its most recently modified
   *  chat. */
  modifiedAt: string;
  /** What else runs the session, e.g. "a terminal": Chat only watches it
   *  then. Settled when Chat opens the chat. */
  owner?: string;
  /** Where the last read of a session its owner runs left off, and the next
   *  read while the owner runs it (see `readOwned`). */
  readCursor?: string;
  followTimer?: ReturnType<typeof setTimeout>;
  /** A prompt the agent refused as the owner held the session: reading the
   *  history again drops it, so it's shown again once the owner is idle. */
  refused?: { text: string; notice: string };
  /** Its history is loading; `stale` asks for another load once it's done,
   *  `forgetLater` for `unsubscribed` then. */
  loading?: boolean;
  stale?: boolean;
  forgetLater?: boolean;
  /** Pending `unload`, once Chat stopped showing the chat; `unloadWhenIdle`
   *  when it came while the chat was busy, `closing` while the agent
   *  unloads it. */
  unloadTimer?: NodeJS.Timeout;
  unloadWhenIdle?: boolean;
  /** Ends the wait of `untilIdle`. */
  idle?: () => void;
  /** Ends it if no row comes: one that does says how long to wait. */
  idleTimer?: NodeJS.Timeout;
  /** Its session's row last said it runs. */
  rowRunning?: boolean;
  closing?: Promise<void>;
  /** The directory set changed during a turn; applied when it ends. */
  directoriesDirty?: boolean;
  title: string;
  sessionId?: string;
  /** Settles once the ACP session is live on its connection (created, or its
   *  history loaded) — turns wait on it. */
  ready?: Promise<void>;
  /** Makes the ACP session, which the agent refused until signed in: the
   *  first turn signs in, then makes it. */
  create?: () => Promise<void>;
  /** Stops the sign-in the running turn waits on. */
  signingIn?: AbortController;
  /** True while `session/load` is replaying history: user chunks then mark
   *  turn boundaries instead of being `prompt()`'s own echo. */
  replaying: boolean;
  pendingUserText?: string;
  /** A turn was sent from this host, so the agent stores the session. */
  prompted?: boolean;
  /** The prompt this host is running. */
  run?: Run;
  /** The cursor before each turn's user message that a rewind can go back
   *  to, keyed by the turn before it ("" for none): the turn a truncation
   *  keeps up to. */
  rewindCursors?: Map<string, { turnId: string; cursorId: string }>;
  /** Settles once a truncation's rewind is through: the next prompt waits. */
  rewinding?: Promise<void>;
  /** A steering message is on its way to the agent. */
  steering?: boolean;
  /** A turn completed while a steering message was on its way: the pending
   *  messages run once it's back. */
  drainPending?: boolean;
  /** The chats of the subagents its tool calls ran, by the running call's
   *  id. Chat shows each within that call's card. */
  subagents?: Map<string, Lane>;
  /** The running turn is one the agent started on its own (see
   *  `startAgentTurn`). */
  agentTurn?: boolean;
  /** That turn waits out the subagents a prompt left running. */
  waitingTurn?: boolean;
  /** Token totals per model of a turn's finished model calls so far. */
  modelTotals?: { turnId: string; byModel: Map<string, ModelTotals> };
  /** The running turn's unanswered forms, by input request id. */
  inputs?: Map<string, Input>;
  /** The ACP session's config options, once it's created or loaded. */
  configOptions?: SessionConfigOption[];
  /** The ACP session's slash commands, once the agent has announced them. */
  commands?: AvailableCommand[];
}

/** The bridge's session index (`sessionIndex`) reports each row's activity
 *  and archive state in `_meta.jetbrains.air`. Without it, rows are idle. */
export const rowStatus = (info: SessionInfo): SessionStatus => {
  const air = asJetbrainsAirMeta(info._meta);
  const state =
    air.state === "running"
      ? SessionStatus.InProgress
      : air.state === "error"
        ? SessionStatus.Error
        : air.state === "requires_action"
          ? SessionStatus.InputNeeded
          : SessionStatus.Idle;
  return air.archived ? state | SessionStatus.IsArchived : state;
};

/** Why Chat can't send to a chat something else runs. */
const ownedNotice = (owner: string): string =>
  `This session is running in ${owner}. Continue it there, or stop it and open this chat again.`;

/** The agent refuses until the user signs in (ACP's `auth_required`). */
const isAuthRequired = (err: unknown): boolean =>
  err instanceof RequestError && err.code === RequestError.authRequired().code;

/** The ACP session a listed one was forked from, if the session index knows:
 *  it only reads that from the head of the transcript. */
const forkedFrom = (info: SessionInfo): string | undefined =>
  text(asJetbrainsAirMeta(info._meta).forkedFrom);

const directoryUris = (binding: Binding): string[] =>
  [binding.cwd, ...binding.additionalDirectories].map(
    dir => pathToFileURL(dir).href,
  );

/** Whether either directory is inside the other. A workspace folder can
 *  contain a session's cwd, or be nested inside that cwd. */
const directoriesIntersect = (left: string, right: string): boolean => {
  const isWithin = (parent: string, child: string): boolean => {
    const relative = path.relative(parent, child);
    return (
      relative === "" ||
      (relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative))
    );
  };
  return (
    isWithin(path.resolve(left), path.resolve(right)) ||
    isWithin(path.resolve(right), path.resolve(left))
  );
};

/** `command` without a leading `cd` into `cwd`, which Claude starts most of
 *  its commands with. Chat's terminal card shows nothing but the command, so
 *  this hides the `cd` there too, as VS Code's own Copilot host does. */
export const withoutCdInto = (command: string, cwd: string): string => {
  const match = /^cd ("[^"]*"|'[^']*'|\S+) *(?:&&|;|\r?\n)\s*(\S[\s\S]*)$/.exec(
    command,
  );
  return match &&
    path.resolve(cwd, match[1].replace(/^(["'])(.*)\1$/, "$2")) ===
      path.resolve(cwd)
    ? match[2]
    : command;
};

/** A tool call's input as Chat takes it, if the update has one. Chat shows a
 *  terminal tool's card with the input's `command`, labelled with the call's
 *  intention as it was when the card first showed. So a call whose input is
 *  streamed in (the command can come before the intention) becomes one once
 *  its intention is in, or `whole` input is, or it completes. A command
 *  starting with a `cd` into `cwd` is shown without it, unless no `cwd` is
 *  given: one asking for permission is shown as it will run. */
const inputFields = (
  tracking: ToolCallTracking,
  rawInput: unknown,
  whole: boolean,
  cwd?: string,
): { toolInput?: string; _meta?: Record<string, unknown> } => {
  if (rawInput === undefined) {
    return {};
  }
  const command = tracking.kind === "execute" && asRecord(rawInput).command;
  tracking.command ||= typeof command === "string";
  return {
    toolInput: JSON.stringify(
      typeof command === "string" && cwd !== undefined
        ? { ...asRecord(rawInput), command: withoutCdInto(command, cwd) }
        : rawInput,
      null,
      2,
    ),
    ...((whole || tracking.described || tracking.subagent) &&
      cardMeta(tracking)),
  };
};

/** The card Chat shows a call as, beyond a plain tool's: a subagent's, or a
 *  terminal's. */
const cardMeta = (
  tracking: ToolCallTracking,
): { _meta?: Record<string, unknown> } =>
  tracking.subagent
    ? {
        _meta: {
          toolKind: "subagent",
          subagentDescription: tracking.title,
        },
      }
    : tracking.command
      ? { _meta: { toolKind: "terminal" } }
      : {};

/** Takes a call's new title and kind. A shell call's title may be its whole
 *  command line, which Chat's terminal card shows anyway: its intention,
 *  once known, is the title and sticks. */
const retitle = (tracking: ToolCallTracking, call: ToolCallUpdate): void => {
  tracking.kind = call.kind ?? tracking.kind;
  const { intention, subagent } = toolMetaOf(call);
  if (subagent) {
    tracking.subagent = {
      prompt: subagent.prompt ?? tracking.subagent?.prompt,
    };
  }
  if (tracking.kind === "execute" && intention) {
    tracking.title = intention;
    tracking.described = true;
  } else if (call.title && !tracking.described) {
    tracking.title = call.title;
  }
};

/** A shell call's text content as Chat's terminal card shows it: as output.
 *  Text repeating its intention, which the card's title already has, isn't
 *  output. */
const shellOutput = (
  tracking: ToolCallTracking,
  text: string,
): string | undefined =>
  tracking.described && text === tracking.title ? undefined : text;

/** `promise`, or a rejection once `ms` have passed without it settling. */
const withTimeout = <T>(
  promise: Promise<T>,
  ms: number,
  what: string,
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${what} in ${ms / 1000}s`)),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
};

/** Why a subagent that ended unfinished did (see `ToolMeta.unfinished`). */
const UNFINISHED_SUBAGENT = {
  cancelled: "Stopped before it finished",
  disconnected: "Interrupted: its session ended while it ran",
} as const;

/** A failed tool call's own error: its text content, else its raw output's
 *  text — capped. */
const failureText = (
  tracking: ToolCallTracking,
  update: ToolCallUpdate,
): string | undefined => {
  const texts = (update.content ?? []).flatMap(item => {
    if (item.type !== "content" || item.content.type !== "text") {
      return [];
    }
    const text =
      tracking.kind === "execute"
        ? shellOutput(tracking, item.content.text)
        : item.content.text;
    return text === undefined ? [] : [text];
  });
  const raw = update.rawOutput;
  if (!texts.length && typeof raw === "string") {
    texts.push(raw);
  } else if (!texts.length && Array.isArray(raw)) {
    texts.push(
      ...raw.flatMap(item =>
        typeof item?.text === "string" ? [item.text] : [],
      ),
    );
  }
  const text = texts.join("\n").trim();
  // A failed command's output can be huge; the result content has it whole.
  return text.length > 500 ? `${text.slice(0, 500)}…` : text || undefined;
};

/** Content URIs of diff sides; see `storeContent`. */
const CONTENT_SCHEME = "acpcode-content";

/** A subagent's chat is its parent chat's URI plus this and the id of the
 *  call that runs it. */
const SUBAGENT_PATH = "/subagent/";

/** AHP provider IDs double as URI schemes VS Code builds draft-session
 *  resources from (`<provider>:/untitled-<uuid>`), so they must be
 *  scheme-safe — agent display names aren't. */
const providerId = (agent: AgentConfig): string =>
  `acp-${agent.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")}`;

/** The option a plain approve or deny stands for: the one-time kind first,
 *  so a confirmation without an explicit choice never grants "always" (Claude
 *  lists "Yes, and use auto mode" first when leaving plan mode). */
const plainChoice = (
  options: PermissionOption[],
  approved: boolean,
): PermissionOption | undefined => {
  const kind = approved ? "allow" : "reject";
  return (
    options.find(o => o.kind === `${kind}_once`) ??
    options.find(o => o.kind.startsWith(kind))
  );
};

/** The session `_meta` key VS Code reads its context window gauge from
 *  (`{currentTokens, tokenLimit, messagesLength}`, all integers). */
const CONTEXT_USAGE_META = "copilot.usageInfo";

/** The usage `_meta` key VS Code reads a model call's timing from, for the
 *  output speed in its live response stats. It drops the call without
 *  `schemaVersion: 1`, `sdkSessionId` and `eventId`. */
const MODEL_CALL_META = "vscode.modelCall";

/** A turn's ACP usage as AHP's. VS Code counts cache reads within the input
 *  tokens; agents differ on that (Claude's input excludes the cache), but
 *  both bundled ones count every prompt token in the total. */
const turnUsage = (usage: Usage, totals?: ModelTotals[]): UsageInfo => ({
  ...(totals && { _meta: { turnTokenTotals: totals } }),
  inputTokens: Math.max(0, usage.totalTokens - (usage.outputTokens ?? 0)),
  outputTokens: usage.outputTokens ?? 0,
  ...(typeof usage.cachedReadTokens === "number"
    ? { cacheReadTokens: usage.cachedReadTokens }
    : {}),
});

/** A turn's per-model totals. VS Code's live token count is their output
 *  sum; without them it adds up every usage report's `outputTokens`. */
const turnTokenTotals = (
  binding: Binding,
  turnId: string,
): ModelTotals[] | undefined =>
  binding.modelTotals?.turnId === turnId
    ? [...binding.modelTotals.byModel.values()]
    : undefined;

/** A chat's oldest pending message of a kind. Both kinds share
 *  `queuedMessages`; `steeringMessage` only mirrors the newest steering one. */
const oldestPending = (
  chat: ChatState | undefined,
  kind: PendingMessageKind,
): PendingMessage | undefined =>
  chat?.queuedMessages?.find(
    message => (message.kind ?? PendingMessageKind.Queued) === kind,
  );

/** The subagent chats with a turn running: their subagent works. */
const liveSubagents = (binding: Binding): Lane[] =>
  [...(binding.subagents?.values() ?? [])].filter(lane => lane.turnId);

/** Its row runs with no subagent left: it turns idle at the turn's end
 *  (Claude's, once its reply to one is over). Claude's row runs as long as
 *  its background subagents do, which says nothing of the turn. */
const rowEnds = (binding: Binding): boolean =>
  !!binding.rowRunning && !liveSubagents(binding).length;

/** The agent asks the user something, or a call of turn `turnId` runs. */
const openInTurn = (binding: Binding, turnId: string | undefined): boolean =>
  !!binding.inputs?.size ||
  [...binding.toolCalls.values()].some(
    call => call.turnId === turnId && call.phase !== "done",
  );

/** The updates that are the agent's work, which a turn shows. */
const AGENT_WORK = new Set<SessionUpdate["sessionUpdate"]>([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
]);

/** The message of a turn the agent started on its own. */
const AGENT_TURN_TEXT = "The agent continued on its own.";
/** The message of the turn that waits out a prompt's background subagents. */
const SUBAGENTS_TURN_TEXT = "Waiting for background subagents.";

/** What to tell the user when a turn stopped short; a normal end or a
 *  cancel needs no word. */
const stopNotice = (stopReason: StopReason): string | undefined => {
  switch (stopReason) {
    case "refusal":
      return "Stopped: the agent refused to continue.";
    case "max_tokens":
      return "Stopped: the response reached the token limit.";
    case "max_turn_requests":
      return "Stopped: the turn reached its request limit.";
    default:
      return undefined;
  }
};

/** VS Code-side attachments → the shape `AgentClient.prompt()` already
 *  knows how to turn into ACP content blocks. */
const toAttachments = (message: Message): Attachment[] =>
  (message.attachments ?? []).flatMap((attachment): Attachment[] => {
    if (attachment.type === MessageAttachmentKind.Resource) {
      const lines: Pick<Attachment, "line" | "endLine"> = {};
      const range = attachment.selection?.range;
      if (range) {
        // 0-based → 1-based; a selection ending at column 0 doesn't take in
        // that last line (a whole-line selection ends on the next line).
        const { start, end } = range;
        const last =
          end.character === 0 && end.line > start.line
            ? end.line
            : end.line + 1;
        lines.line = start.line + 1;
        if (last > lines.line) {
          lines.endLine = last;
        }
      }
      return [
        {
          name: attachment.label,
          uri: attachment.uri,
          mimeType: attachment.contentType,
          ...lines,
        },
      ];
    }
    if (
      attachment.type === MessageAttachmentKind.Simple &&
      attachment.modelRepresentation
    ) {
      return [
        {
          name: attachment.label,
          mimeType: "text/plain",
          data: Buffer.from(attachment.modelRepresentation).toString("base64"),
        },
      ];
    }
    if (attachment.type === MessageAttachmentKind.EmbeddedResource) {
      return [
        {
          name: attachment.label,
          data: attachment.data,
          mimeType: attachment.contentType,
        },
      ];
    }
    return [];
  });

/** What the host needs from wherever it runs: the extension reads these from
 *  VS Code settings and workspace folders. */
export interface AgentHostEnvironment {
  agents: () => AgentConfig[];
  /** Folders whose sessions to list; the first one is the default cwd. */
  folders: () => string[];
  /** Whether to list only the sessions of `folders()`, not every project's. */
  filterByWorkspace: () => boolean;
  /** How long a chat Chat stopped showing stays loaded; see `unload`. */
  unloadAfterMs: () => number;
  /** Last-seen ACP config options per agent name, persisted so model lists
   *  and config pickers are there before any of its sessions is opened. */
  configCache: JsonCache<SessionConfigOption[]>;
  /** Per agent name, whether it accepts image prompts — VS Code only lets
   *  users attach images to models that say so. */
  imageCache: JsonCache<boolean>;
  /** Per `${agent}\0${sessionId}`, a session's directories beyond its cwd:
   *  the agents' session lists don't report them, so a reload would lose
   *  them. */
  directoryCache: JsonCache<string[]>;
}

/** A persisted per-key record. */
export interface JsonCache<T> {
  load: () => Record<string, T>;
  save: (cache: Record<string, T>) => void;
}

/** Exposes the configured ACP agents through an `AhpServer`, so VS Code's
 *  native Chat can drive them. Call
 *  `agentsChanged()` when `env.agents()` would return something new, and
 *  `bridgesChanged()` after a bridge install. */
export class AcpAgentHost implements Disposable {
  readonly server: AhpServer;
  private readonly pool: AgentConnectionPool;
  private readonly output: Output;
  private readonly bindings = new Map<string, Binding>(); // by session and chat URI
  private readonly byAcpSession = new Map<string, Binding>(); // by `${agent}\0${sessionId}`
  private readonly hookedClients = new WeakSet<AgentClient>();
  /** `claude agents` job removals in flight, by `${agent}\0${sessionId}`. */
  private readonly removingJobs = new Map<string, Promise<void>>();
  /** Sessions Chat deleted, by `${agent}\0${sessionId}`. Their rows are
   *  ignored: one can still arrive while the agent deletes it (a stopping job
   *  writes its transcript), which would bring it back. */
  private readonly deleted = new Set<string>();
  /** Those of `deleted` the agent is deleting right now. */
  private readonly deleting = new Set<string>();
  /** `${agent}\0${cwd}` of the session lists the agent is pushing changes
   *  for (`_session/list/subscribe`, one per directory). */
  private readonly watchedLists = new Set<string>();
  /** Agents whose bridge has no session index (nothing to subscribe to). */
  private readonly unindexed = new Set<string>();
  private readonly env: AgentHostEnvironment;
  private readonly knownOptions: Record<string, SessionConfigOption[]>;
  private readonly imageSupport: Record<string, boolean>;
  /** Diff sides served by `resourceRead`, by content URI. */
  private readonly contents = new Map<string, { chat: string; text: string }>();
  /** The binding whose subagent ran in each subagent chat. */
  private readonly subagentChats = new Map<string, Binding>();
  private readonly directories: Record<string, string[]>;
  // Agents whose last listing failed; see `bridgesChanged()`.
  private readonly unlisted = new Set<string>();
  /** How long an agent gets to load a session's history. */
  loadTimeoutMs = 60_000;
  /** How long `untilIdle` waits at most. */
  idleWaitMs = 3_000;
  /** How long it waits for a row that ends the turn (see `rowEnds`)
   *  without any of the agent's work, in case it never turns idle. */
  rowWaitMs = 30_000;
  /** How often a chat follows its session while its owner runs a turn. */
  followMs = 1_500;
  /** How long a rewind the agent refused as busy waits before trying again:
   *  `_session/rewind` doesn't wait for Claude to stop after a cancel. */
  rewindRetryMs = 250;
  /** Listings run to restore the sessions Chat resubscribes to, by agent. */
  private readonly restoring = new Map<string, Promise<void>>();
  private readonly unrestorable = new Set<string>();

  constructor(
    pool: AgentConnectionPool,
    output: Output,
    env: AgentHostEnvironment,
  ) {
    this.pool = pool;
    this.output = output;
    this.env = env;
    this.knownOptions = env.configCache.load();
    this.imageSupport = env.imageCache.load();
    this.directories = env.directoryCache.load();
    this.server = new AhpServer(
      {
        handlers: {
          listSessions: this.listSessions,
          createSession: this.createSession,
          disposeSession: ({ channel }: { channel: string }) =>
            this.deleteSession(channel),
          createChat: (params: CreateChatParams) => this.createChat(params),
          disposeChat: ({ channel }: { channel: string }) =>
            this.deleteChat(channel),
          resolveSessionConfig: ({
            provider,
            config,
          }: {
            provider?: string;
            config?: Record<string, unknown>;
          }) => {
            const agent = this.env
              .agents()
              .find(a => providerId(a) === provider);
            if (!agent) {
              return { schema: { type: "object", properties: {} }, values: {} };
            }
            const options = this.knownOptions[agent.name] ?? [];
            return {
              schema: configSchema(options, agent.kind),
              values: { ...configValues(options, agent.kind), ...config },
            };
          },
          sessionConfigCompletions: () => ({ items: [] }),
          resourceRead: (params: { uri: string }) => this.readContent(params),
          completions: this.completions,
        },
        completionTriggerCharacters: TRIGGER_CHARACTERS,
        materialize: this.materialize,
        onClientAction: this.onClientAction,
        rejectClientAction: this.rejectClientAction,
        unsubscribed: this.unsubscribed,
      },
      output,
      () => this.defaultCwd() && pathToFileURL(this.defaultCwd()).href,
    );
    this.server.create(ROOT_CHANNEL, {
      kind: "root",
      state: { agents: this.agentInfos() },
    });
  }

  /** A turn is running (possibly waiting on a permission prompt). */
  get busy(): boolean {
    return [...this.bindings.values()].some(binding => binding.turnId);
  }

  agentsChanged(): void {
    this.server.dispatch(ROOT_CHANNEL, {
      type: ActionType.RootAgentsChanged,
      agents: this.agentInfos(),
    });
  }

  private agentInfos(): AgentInfo[] {
    return this.env.agents().map(agent => {
      const provider = providerId(agent);
      // Until one of its sessions has been opened, the agent's models aren't
      // known; "Default" leaves the choice to the agent.
      const models = modelsOf(
        this.knownOptions[agent.name] ?? [],
        provider,
      ) ?? [{ id: "default", provider, name: "Default" }];
      // ponytail: ACP advertises image support per agent, not per model, so
      // every model of an image-capable agent claims vision.
      const supportsVision = this.imageSupport[agent.name];
      return {
        provider,
        displayName: agent.name,
        description: `${agent.kind} via ACP`,
        models: models.map(model => ({ ...model, supportsVision })),
        // The primary is the session's cwd, which fixes where its transcript
        // lives, so only the rest of the set can change.
        capabilities: {
          multipleWorkingDirectories: { immutablePrimary: true },
          multipleChats: { fork: true },
        },
      };
    });
  }

  /** Records a session's current options; they also become the agent's
   *  defaults for model lists and new sessions. */
  private rememberOptions(
    binding: Binding,
    options: SessionConfigOption[],
  ): void {
    binding.configOptions = options;
    const name = binding.agent.name;
    const provider = providerId(binding.agent);
    const modelsBefore = JSON.stringify(
      modelsOf(this.knownOptions[name] ?? [], provider),
    );
    this.knownOptions[name] = options;
    this.env.configCache.save(this.knownOptions);
    if (JSON.stringify(modelsOf(options, provider)) !== modelsBefore) {
      this.agentsChanged();
    }
  }

  /** Sets one ACP config option if it isn't already `value`; the agent
   *  answers with the full, possibly changed, option list. */
  private async setOption(
    binding: Binding,
    option: SessionConfigOption,
    value: ConfigValue,
  ): Promise<void> {
    if (option.currentValue === value) {
      return;
    }
    const client = await this.connect(binding);
    const options = await client.setConfigOption(
      binding.sessionId!,
      option.id,
      value,
    );
    this.rememberOptions(binding, options);
  }

  /** Switches the ACP session to the model (and effort etc.) the message
   *  was sent with. */
  private async applyModelSelection(
    binding: Binding,
    message: Message,
  ): Promise<void> {
    const options = () => binding.configOptions ?? [];
    const model = modelOption(options());
    if (model && accepts(model, message.model?.id)) {
      await this.setOption(binding, model, message.model.id);
    }
    // Looked up again after each change: the agent may change the list.
    await sequentially(
      Object.entries(message.model?.config ?? {}),
      async ([key, value]) => {
        const target = resolveModelConfig(options(), key, value);
        if (target) {
          await this.setOption(binding, target.option, target.value);
        }
      },
    );
  }

  /** Runs `call` on the session's connection if the bridge has a session
   *  index; without one, the change stays in Chat only. */
  private async withIndex(
    binding: Binding,
    call: (client: AgentClient) => Promise<void>,
  ): Promise<void> {
    try {
      await binding.ready;
      const client = await this.connect(binding);
      if (client.canIndexSessions() && binding.sessionId) {
        await call(client);
      }
    } catch (err) {
      this.output.appendLine(`[sessionIndex] ${describeError(err)}`);
    }
  }

  /** A client changed the session's directory set (already applied to its
   *  state): hand the new set to every ACP session of the session's chats. */
  private syncDirectories(sessionUri: string): void {
    const state = this.server.sessionState(sessionUri)!;
    const [, ...rest] = (state.workingDirectories ?? [])
      .filter(uri => uri.startsWith("file:"))
      .map(uri => fileURLToPath(uri));
    // Chat's own list of the set follows what it just changed.
    this.server.notify("root/sessionSummaryChanged", {
      channel: ROOT_CHANNEL,
      session: sessionUri,
      changes: { workingDirectories: state.workingDirectories },
    });
    this.chatsOf(sessionUri)
      // Adding a directory the session has, or removing one it lacks, is
      // nothing to tell the agent (and resuming rebuilds its session).
      .filter(
        chat =>
          chat.additionalDirectories.length !== rest.length ||
          chat.additionalDirectories.some((dir, i) => dir !== rest[i]),
      )
      .forEach(chat => {
        if (chat.turnId) {
          // Resuming rebuilds the agent's session, which ends a running turn.
          chat.directoriesDirty = true;
        } else {
          void this.applyDirectories(chat);
        }
      });
  }

  private applyDirectories(binding: Binding): Promise<void> {
    const state = this.server.sessionState(binding.sessionUri)!;
    const [, ...rest] = (state.workingDirectories ?? [])
      .filter(uri => uri.startsWith("file:"))
      .map(uri => fileURLToPath(uri));
    binding.additionalDirectories = rest;
    this.rememberDirectories(binding);
    if (binding.create) {
      return Promise.resolve(); // the session is made with them
    }
    const resume = () =>
      this.connect(binding)
        .then(client =>
          client.resumeSession(binding.sessionId!, binding.cwd, rest),
        )
        .then(options => {
          if (options) {
            this.rememberOptions(binding, options);
          }
        })
        .catch(err =>
          this.output.appendLine(`[directories] ${describeError(err)}`),
        );
    if (!binding.ready) {
      return resume();
    }
    // Turns wait on `ready`: one sent meanwhile goes to the resumed session.
    binding.ready = binding.ready.then(resume);
    return binding.ready.catch(() => undefined);
  }

  private rememberDirectories(binding: Binding): void {
    if (!binding.sessionId) {
      return;
    }
    const key = `${binding.agent.name}\0${binding.sessionId}`;
    const before = JSON.stringify(this.directories[key] ?? []);
    if (before === JSON.stringify(binding.additionalDirectories)) {
      return;
    }
    if (binding.additionalDirectories.length) {
      this.directories[key] = binding.additionalDirectories;
    } else {
      delete this.directories[key];
    }
    this.saveDirectories();
  }

  private saveDirectories(): void {
    try {
      this.env.directoryCache.save(this.directories);
    } catch (err) {
      this.output.appendLine(`[directories] ${describeError(err)}`);
    }
  }

  /** The primary directory is the agent's cwd, which fixes where its session
   *  lives: Chat may add to the set but not remove or replace the first. */
  private rejectClientAction = (
    channel: string,
    action: StateAction,
  ): string | undefined => {
    const binding = this.bindings.get(channel);
    if (
      binding?.owner &&
      (action.type === ActionType.ChatTurnStarted ||
        action.type === ActionType.ChatPendingMessageSet ||
        action.type === ActionType.ChatTruncated ||
        action.type === ActionType.SessionConfigChanged)
    ) {
      return ownedNotice(binding.owner);
    }
    if (
      binding &&
      action.type === ActionType.ChatIsArchivedChanged &&
      this.pool.get(binding.agent.name)?.canIndexSessions() === false
    ) {
      // Nowhere to keep it: the chat would come back on the next listing.
      return `${binding.agent.name} can't archive chats`;
    }
    if (
      binding?.sessionUri !== channel ||
      (action.type !== ActionType.SessionWorkingDirectoryRemoved &&
        action.type !== ActionType.SessionWorkingDirectoryReplaced)
    ) {
      return undefined;
    }
    return action.directory.startsWith("file:") &&
      path.resolve(fileURLToPath(action.directory)) ===
        path.resolve(binding.cwd)
      ? "the primary working directory can't be changed"
      : undefined;
  };

  /** Applies AHP config values (`acp.<id>` keys) to the ACP session, then
   *  publishes what the agent actually ended up with. */
  private async applyConfig(
    binding: Binding,
    config: Record<string, unknown>,
  ): Promise<void> {
    if (binding.create) {
      return; // applied once signing in makes the session (see `create`)
    }
    try {
      await this.whenReady(binding);
      await sequentially(Object.entries(config), async ([key, value]) => {
        const target = resolveConfig(
          binding.configOptions ?? [],
          binding.agent.kind,
          key,
          value,
        );
        if (target) {
          await this.setOption(binding, target.option, target.value);
        }
      });
    } catch (err) {
      this.output.appendLine(`[config] ${describeError(err)}`);
    }
    if (binding.configOptions) {
      this.server.dispatch(binding.sessionUri, {
        type: ActionType.SessionConfigChanged,
        config: configValues(binding.configOptions, binding.agent.kind),
      });
    }
  }

  private defaultCwd(): string {
    return this.env.folders()[0] ?? os.homedir();
  }

  private async connect(binding: Binding): Promise<AgentClient> {
    const client = await this.pool.connect(binding.agent, binding.cwd);
    if (!this.hookedClients.has(client)) {
      this.hookedClients.add(client);
      const agentName = binding.agent.name;
      if (this.imageSupport[agentName] !== client.canSendImages()) {
        this.imageSupport[agentName] = client.canSendImages();
        this.env.imageCache.save(this.imageSupport);
        this.agentsChanged();
      }
      client.onSessionUpdate(({ sessionId, update }) => {
        const target = this.byAcpSession.get(`${agentName}\0${sessionId}`);
        if (target) {
          this.onSessionUpdate(target, update);
        }
      });
      client.onModelCall(({ sessionId, call }) => {
        const target = this.byAcpSession.get(`${agentName}\0${sessionId}`);
        if (target && call) {
          this.onModelCall(target, sessionId, call);
        } else if (target?.run?.steered) {
          target.run.steeredCall = true;
          this.promoteSteered(target, target.run);
        }
      });
      client.onSessionListChanges(changes =>
        this.onListChanges(binding.agent, changes),
      );
      // A restarted bridge has no subscriptions; the next listing makes them.
      client.onConnectionStateChanged(({ state }) => {
        if (state !== "connected") {
          this.watchedLists.forEach(key => {
            if (key.startsWith(`${agentName}\0`)) {
              this.watchedLists.delete(key);
            }
          });
          // Its rows are gone with them, until the next listing.
          this.byAcpSession.forEach((live, key) => {
            if (key.startsWith(`${agentName}\0`)) {
              live.rowRunning = undefined;
            }
          });
        }
      });
      client.onPermissionRequest(request => {
        const target = this.byAcpSession.get(
          `${agentName}\0${request.sessionId}`,
        );
        if (target) {
          this.onPermissionRequest(target, request);
        } else {
          client.resolvePermission(request.requestId, null); // no chat to ask in
        }
      });
      client.onElicitationRequest(request =>
        this.onElicitationRequest(
          client,
          this.byAcpSession.get(`${agentName}\0${request.sessionId}`),
          request,
        ),
      );
    }
    return client;
  }

  private bind(binding: Binding, sessionId: string): void {
    binding.sessionId = sessionId;
    this.byAcpSession.set(`${binding.agent.name}\0${sessionId}`, binding);
  }

  private register(
    agent: AgentConfig,
    sessionUri: string,
    chatUri: string,
    cwd: string,
    additionalDirectories: string[] = [],
    primary = true,
  ): Binding {
    const binding: Binding = {
      agent,
      sessionUri,
      chatUri,
      cwd,
      additionalDirectories,
      primary,
      turnMessages: new Map(),
      replaying: false,
      turnStartedAt: 0,
      modifiedAt: new Date().toISOString(),
      title: DEFAULT_CHAT_TITLE,
      toolCalls: new Map(),
    };
    if (primary) {
      this.bindings.set(sessionUri, binding);
    }
    this.bindings.set(chatUri, binding);
    return binding;
  }

  // --- session catalogue -----------------------------------------------------

  private listSessions = (): Promise<{ items: SessionSummary[] }> =>
    this.listAgents(this.env.agents()).then(items => ({ items }));

  /** A bridge was installed or updated: lists the agents whose last listing
   *  failed (e.g. their bridge wasn't installed yet) and announces their
   *  sessions one by one, as AHP has no "list changed" notification and VS
   *  Code only lists on connect. Agents that were listed keep the bridge
   *  they're connected to until the host restarts. */
  async bridgesChanged(): Promise<void> {
    this.unindexed.clear(); // an updated bridge may have a session index now
    const agents = this.env.agents().filter(a => this.unlisted.has(a.name));
    (await this.listAgents(agents)).forEach(summary =>
      this.server.notify("root/sessionAdded", {
        channel: ROOT_CHANNEL,
        summary,
      }),
    );
  }

  private async listAgents(agents: AgentConfig[]): Promise<SessionSummary[]> {
    const folders = this.env.filterByWorkspace() ? this.env.folders() : [];
    const perAgent = await Promise.all(
      agents.map(async agent => {
        try {
          const client = await this.pool.connect(agent, this.defaultCwd());
          const lists = await Promise.all(
            folders.length
              ? folders.map(folder => client.listSessions(folder, true))
              : [client.listSessions(undefined, true)],
          );
          this.unlisted.delete(agent.name);
          const listed = new Map(
            lists
              .flat()
              // Some ACP CLIs ignore the optional `cwd` on session/list.
              // Enforce the workspace boundary here as well, so the AHP
              // catalogue doesn't expose sessions from other directories.
              .filter(
                info =>
                  !folders.length ||
                  folders.some(folder =>
                    directoriesIntersect(info.cwd, folder),
                  ),
              )
              .filter(i => !this.wasDeleted(agent, i.sessionId))
              .map(i => [i.sessionId, i]),
          );
          // Forks first, so their sessions' summaries list them as chats.
          const sessions = [...listed.values()].filter(info => {
            // A fork already shown as a session of its own (listed before its
            // parent was) stays one until the host restarts, rather than
            // being pulled from under Chat.
            const sessionUri = this.byAcpSession.get(
              `${agent.name}\0${info.sessionId}`,
            )?.primary
              ? undefined
              : this.forkRoot(agent, info, listed);
            if (sessionUri) {
              this.bindForkRow(agent, info, sessionUri);
            }
            return !sessionUri;
          });
          return sessions.flatMap(info => this.summaryFor(agent, info) ?? []);
        } catch (err) {
          this.unlisted.add(agent.name);
          this.output.appendLine(
            `[listSessions] ${agent.name}: ${describeError(err)}`,
          );
          return [];
        }
      }),
    );
    // Multi-root workspaces (e.g. git worktrees) can list one session twice.
    const items = new Map(perAgent.flat().map(s => [s.resource, s]));
    return [...items.values()];
  }

  /** The session a listed fork is a chat of: that of its earliest ancestor
   *  this host runs or `listed` has. None when it isn't a fork, or its parent
   *  is gone, so it's a session of its own. */
  private forkRoot(
    agent: AgentConfig,
    info: SessionInfo,
    listed: Map<string, SessionInfo>,
  ): string | undefined {
    const walk = (
      id: string | undefined,
      root: string | undefined,
      seen: Set<string>,
    ): string | undefined => {
      if (!id || seen.has(id)) {
        return root;
      }
      const live = this.byAcpSession.get(`${agent.name}\0${id}`);
      if (live) {
        return live.sessionUri;
      }
      const row = listed.get(id);
      return row
        ? walk(
            forkedFrom(row),
            `ahp-session:/${providerId(agent)}/${encodeURIComponent(id)}`,
            seen.add(id),
          )
        : root;
    };
    return walk(forkedFrom(info), undefined, new Set([info.sessionId]));
  }

  /** A listed fork as a chat of `sessionUri` — e.g. one made before the host
   *  restarted. Its fork point isn't known any more, so it has no origin. */
  private bindForkRow(
    agent: AgentConfig,
    info: SessionInfo,
    sessionUri: string,
  ): Binding {
    const status = rowStatus(info);
    const live = this.byAcpSession.get(`${agent.name}\0${info.sessionId}`);
    if (live) {
      live.listedStatus = status;
      live.modifiedAt = info.updatedAt ?? live.modifiedAt;
      return live;
    }
    const binding = this.register(
      agent,
      sessionUri,
      `ahp-chat:/${providerId(agent)}/${encodeURIComponent(info.sessionId)}`,
      info.cwd,
      info.additionalDirectories ??
        this.directories[`${agent.name}\0${info.sessionId}`] ??
        [],
      false,
    );
    this.bind(binding, info.sessionId);
    binding.title = info.title || binding.title;
    binding.listedStatus = status;
    binding.modifiedAt = info.updatedAt ?? binding.modifiedAt;
    return binding;
  }

  /** A forked chat's ACP session is listed too, but it's a chat of its
   *  parent's session, not a session of its own. */
  private summaryFor(
    agent: AgentConfig,
    info: SessionInfo,
  ): SessionSummary | undefined {
    const { binding, summary } = this.bindRow(agent, info);
    if (!binding.primary) {
      return undefined;
    }
    this.watchList(agent, binding.cwd);
    return summary;
  }

  /** Listed sessions get URIs derived from their ACP identity, so the same
   *  session keeps the same URI across listings and VS Code reloads. */
  private bindRow(
    agent: AgentConfig,
    info: SessionInfo,
  ): { binding: Binding; summary: SessionSummary } {
    const key = `${providerId(agent)}/${encodeURIComponent(info.sessionId)}`;
    const sessionUri = `ahp-session:/${key}`;
    const chatUri = `ahp-chat:/${key}`;
    // A session this host already runs (e.g. one Chat created, under its own
    // URI) keeps its binding; its row only refreshes the status.
    const binding =
      this.byAcpSession.get(`${agent.name}\0${info.sessionId}`) ??
      this.bindings.get(sessionUri) ??
      this.register(
        agent,
        sessionUri,
        chatUri,
        info.cwd,
        info.additionalDirectories ??
          this.directories[`${agent.name}\0${info.sessionId}`] ??
          [],
      );
    if (!binding.sessionId) {
      this.bind(binding, info.sessionId);
    }
    const status = rowStatus(info);
    binding.listedStatus = status;
    if (binding.primary) {
      binding.title = info.title || binding.title;
    }
    binding.modifiedAt = info.updatedAt ?? binding.modifiedAt;
    const summary = this.summary(binding, binding.modifiedAt, status);
    return { binding, summary };
  }

  /** Asks an index-capable bridge to push changes of the sessions in `cwd`,
   *  which keeps Chat's list fresh without it having to re-list. */
  private watchList(agent: AgentConfig, cwd: string): void {
    const key = `${agent.name}\0${cwd}`;
    // The bridge allows 128 subscriptions per connection.
    if (
      this.unindexed.has(agent.name) ||
      this.watchedLists.has(key) ||
      this.watchedLists.size >= 100
    ) {
      return;
    }
    this.watchedLists.add(key);
    void this.pool
      .connect(agent, this.defaultCwd())
      .then(client => {
        if (!client.canIndexSessions()) {
          this.unindexed.add(agent.name);
          this.watchedLists.delete(key);
          return;
        }
        return client.subscribeSessionList(cwd);
      })
      .catch(err => {
        this.watchedLists.delete(key);
        this.output.appendLine(`[listSubscribe] ${describeError(err)}`);
      });
  }

  /** The session is open in Chat: its own channel follows a rename or an
   *  archive made elsewhere, as the root list does. */
  private mirrorRow(binding: Binding, summary: SessionSummary): void {
    const state = this.server.sessionState(binding.sessionUri);
    if (!state) {
      return;
    }
    if (summary.title !== state.title && !binding.turnId) {
      this.setTitle(binding, summary.title);
    }
    const archived = (summary.status & SessionStatus.IsArchived) !== 0;
    if (archived !== ((state.status & SessionStatus.IsArchived) !== 0)) {
      this.server.dispatch(binding.sessionUri, {
        type: ActionType.SessionIsArchivedChanged,
        isArchived: archived,
      });
    }
  }

  /** A forked chat follows its ACP session's row: its activity, and an
   *  archive made elsewhere. */
  private mirrorChatRow(binding: Binding, status: SessionStatus): void {
    const was = binding.listedStatus ?? SessionStatus.Idle;
    if (status === was) {
      binding.listedStatus = status;
      return;
    }
    const archived = (status & SessionStatus.IsArchived) !== 0;
    if (archived !== ((was & SessionStatus.IsArchived) !== 0)) {
      this.server.dispatch(binding.chatUri, {
        type: ActionType.ChatIsArchivedChanged,
        isArchived: archived,
      });
    }
    this.setChatStatus(binding, status);
  }

  /** Publishes a chat's status in its session's chat catalog. */
  private setChatStatus(binding: Binding, status: SessionStatus): void {
    binding.listedStatus = status;
    this.server.dispatch(binding.sessionUri, {
      type: ActionType.SessionChatUpdated,
      chat: binding.chatUri,
      changes: { status },
    });
    this.announceChats(binding);
  }

  private onListChanges(agent: AgentConfig, changes: SessionListChanges): void {
    changes.sessions.forEach(info => {
      if (this.wasDeleted(agent, info.sessionId)) {
        return;
      }
      const live = this.byAcpSession.get(`${agent.name}\0${info.sessionId}`);
      // A row without its state (no session index) says nothing.
      const { state } = asJetbrainsAirMeta(info._meta);
      if (live && state !== undefined) {
        live.rowRunning = state === "running";
      }
      if (state === "running") {
        if (live) {
          this.waitOnRow(live);
        }
      } else if (state !== undefined) {
        live?.idle?.();
      }
      if (live && !live.primary) {
        // A forked chat isn't a row of the session list.
        this.mirrorChatRow(live, rowStatus(info));
        this.refreshWatched(live);
        return;
      }
      const forkOf = live ? undefined : this.forkRoot(agent, info, new Map());
      if (forkOf) {
        this.addChat(this.bindForkRow(agent, info, forkOf));
        return;
      }
      const known =
        live ??
        this.bindings.get(
          `ahp-session:/${providerId(agent)}/${encodeURIComponent(info.sessionId)}`,
        );
      const previousTitle = known?.title;
      const { binding, summary } = this.bindRow(agent, info);
      if (known) {
        const {
          resource: _,
          provider: __,
          createdAt: ___,
          chats,
          defaultChat: _____,
          workingDirectories: ______, // Chat's own state is the authority
          ...changed
        } = summary;
        this.mirrorRow(binding, summary);
        this.refreshWatched(binding);
        this.server.notify("root/sessionSummaryChanged", {
          channel: ROOT_CHANNEL,
          session: binding.sessionUri,
          // Chat's list labels a session with its default chat's title. The
          // catalog is the host's own, so it's only resent when that changes.
          changes:
            binding.title === previousTitle ? changed : { ...changed, chats },
        });
      } else {
        this.server.notify("root/sessionAdded", {
          channel: ROOT_CHANNEL,
          summary,
        });
      }
    });
    changes.removed.forEach(sessionId => {
      const gone =
        this.byAcpSession.get(`${agent.name}\0${sessionId}`) ??
        this.bindings.get(
          `ahp-session:/${providerId(agent)}/${encodeURIComponent(sessionId)}`,
        );
      // Never from under a turn that's running.
      if (gone && !gone.turnId) {
        if (gone.primary) {
          this.disposeSession(gone.sessionUri);
        } else {
          this.disposeChat(gone.chatUri);
        }
      }
      const key = `${agent.name}\0${sessionId}`;
      if (key in this.directories) {
        delete this.directories[key];
        this.saveDirectories();
      }
    });
  }

  private summary(
    binding: Binding,
    modifiedAt: string,
    status = SessionStatus.Idle,
  ): SessionSummary {
    return {
      resource: binding.sessionUri,
      provider: providerId(binding.agent),
      title: binding.title,
      status,
      createdAt: modifiedAt,
      modifiedAt,
      workingDirectories: directoryUris(binding),
      defaultChat: binding.chatUri,
      chats: this.chatCatalog(binding.sessionUri, binding),
    };
  }

  private chatSummary = (chat: Binding): ChatSummary => {
    const status = chat.listedStatus ?? SessionStatus.Idle;
    return {
      resource: chat.chatUri,
      title: chat.title,
      // Only a fork's row keeps this current (`mirrorChatRow`); a primary
      // chat's activity would go stale, so it only carries the archive flag.
      status: chat.primary
        ? SessionStatus.Idle | (status & SessionStatus.IsArchived)
        : status,
      modifiedAt: chat.modifiedAt,
      ...(chat.owner && { interactivity: ChatInteractivity.ReadOnly }),
      ...(chat.origin && {
        origin: { kind: ChatOriginKind.Fork, ...chat.origin },
      }),
    };
  };

  private sessionState(binding: Binding): SessionState {
    const { title } = binding;
    const options =
      binding.configOptions ?? this.knownOptions[binding.agent.name] ?? [];
    const chats = this.chatsOf(binding.sessionUri);
    return {
      provider: providerId(binding.agent),
      title,
      status: binding.listedStatus ?? SessionStatus.Idle,
      lifecycle: SessionLifecycle.Ready,
      activeClients: [],
      chats: (chats.length ? chats : [binding]).flatMap(c => [
        this.chatSummary(c),
        ...[...(c.subagents?.values() ?? [])].flatMap(lane =>
          lane.summary ? [lane.summary] : [],
        ),
      ]),
      defaultChat: binding.chatUri,
      workingDirectories: directoryUris(binding),
      // AHP can't change a session's config schema later, only its values,
      // so a session created before its options are known uses the agent's
      // last-seen ones.
      config: {
        schema: configSchema(options, binding.agent.kind),
        values: configValues(options, binding.agent.kind),
      },
      ...(binding.contextUsage
        ? { _meta: { [CONTEXT_USAGE_META]: binding.contextUsage } }
        : {}),
    };
  }

  /** A session's chats, its first one first. */
  private chatsOf(sessionUri: string): Binding[] {
    const chats = new Map<string, Binding>();
    this.bindings.forEach(binding => {
      if (binding.sessionUri === sessionUri) {
        chats.set(binding.chatUri, binding);
      }
    });
    return [...chats.values()].sort(
      (a, b) => Number(b.primary) - Number(a.primary),
    );
  }

  private chatCatalog(
    sessionUri: string,
    fallback: Binding,
  ): SessionChatSummary[] {
    const chats = this.chatsOf(sessionUri);
    return (chats.length ? chats : [fallback]).map(chat => ({
      resource: chat.chatUri,
      title: chat.title,
      // Chat's list reads a chat's archived flag from here.
      ...(chat.listedStatus !== undefined && { status: chat.listedStatus }),
      ...(chat.origin && {
        origin: { kind: ChatOriginKind.Fork, ...chat.origin },
      }),
    }));
  }

  /** The root list carries each session's chat catalog. */
  private announceChats(binding: Binding): void {
    this.server.notify("root/sessionSummaryChanged", {
      channel: ROOT_CHANNEL,
      session: binding.sessionUri,
      changes: { chats: this.chatCatalog(binding.sessionUri, binding) },
    });
  }

  private chatState = (binding: Binding): ChatState => ({
    resource: binding.chatUri,
    title: binding.title,
    status: SessionStatus.Idle,
    modifiedAt: binding.modifiedAt,
    turns: [],
    ...(binding.owner && { interactivity: ChatInteractivity.ReadOnly }),
    ...(binding.origin && {
      origin: { kind: ChatOriginKind.Fork, ...binding.origin },
    }),
  });

  /** Branches a chat off at a completed turn: forks the ACP session at that
   *  turn's last agent message, then loads the fork so its history replays
   *  into the new chat like any listed session's. */
  private async createChat(params: CreateChatParams): Promise<null> {
    const { source } = params;
    const parent = source && this.bindings.get(source.chat);
    if (source?.kind !== ChatSourceKind.Fork || !parent?.sessionId) {
      throw new AhpRequestError(
        JsonRpcErrorCodes.InvalidParams,
        "Only forks of an open chat are supported",
      );
    }
    if (this.bindings.has(params.chat)) {
      throw new AhpRequestError(
        JsonRpcErrorCodes.InvalidParams,
        `Chat ${params.chat} already exists`,
      );
    }
    const messageId = parent.turnMessages.get(source.turnId);
    if (!messageId) {
      throw new AhpRequestError(
        JsonRpcErrorCodes.InvalidParams,
        `Turn ${source.turnId} has no agent message to fork at`,
      );
    }
    await parent.ready;
    const client = await this.connect(parent);
    const forked = await client.forkSession(parent.sessionId, parent.cwd, {
      additionalDirectories: parent.additionalDirectories,
      atMessageId: messageId,
    });
    const binding: Binding = {
      ...parent,
      additionalDirectories: [...parent.additionalDirectories],
      chatUri: params.chat,
      primary: false,
      origin: { chat: source.chat, turnId: source.turnId },
      turnMessages: new Map(),
      toolCalls: new Map(),
      subagents: undefined,
      directoriesDirty: false,
      listedStatus: undefined,
      sessionId: undefined,
      ready: undefined,
      turnId: undefined,
      markdownPartId: undefined,
      reasoningPartId: undefined,
      pendingUserText: undefined,
      replaying: false,
      modifiedAt: new Date().toISOString(),
      title: params.title ?? parent.title,
    };
    this.bind(binding, forked.sessionId);
    this.rememberDirectories(binding);
    if (params.title) {
      // The agent titles a fork after its parent; keep the one Chat chose.
      const title = params.title;
      void this.withIndex(binding, client =>
        client.renameSession(binding.sessionId!, title),
      );
    }
    this.bindings.set(params.chat, binding);
    this.server.create(params.chat, {
      kind: "chat",
      state: this.chatState(binding),
    });
    const loaded = this.ensureLoaded(binding);
    // A fork made with an edited message: the message is the new chat's
    // first turn, so it starts once the copied history has replayed.
    const { initialMessage } = params;
    void loaded.then(
      () => {
        if (initialMessage) {
          const turnId = randomUUID();
          this.server.dispatch(binding.chatUri, {
            type: ActionType.ChatTurnStarted,
            turnId,
            startedAt: new Date().toISOString(),
            message: initialMessage,
          });
          void this.runTurn(binding, turnId, initialMessage);
        }
      },
      err => {
        this.output.appendLine(`[createChat] ${describeError(err)}`);
        if (initialMessage) {
          // Show the failure in the chat the message was meant for.
          const turnId = randomUUID();
          this.beginTurn(binding, turnId);
          this.server.dispatch(binding.chatUri, {
            type: ActionType.ChatTurnStarted,
            turnId,
            startedAt: new Date().toISOString(),
            message: initialMessage,
          });
          this.failTurn(binding, turnId, describeError(err));
        }
      },
    );
    this.addChat(binding);
    return null;
  }

  /** Announces a session's new chat to Chat. */
  private addChat(binding: Binding): void {
    this.server.dispatch(binding.sessionUri, {
      type: ActionType.SessionChatAdded,
      summary: this.chatSummary(binding),
    });
    this.announceChats(binding);
  }

  /** The chat holding the call `toolCallId`: a subagent's, or the binding's
   *  own. */
  private laneHolding = (binding: Binding, toolCallId: string): Lane =>
    [...(binding.subagents?.values() ?? [])].find(lane =>
      lane.toolCalls.has(toolCallId),
    ) ?? binding;

  /** A read-only chat for the subagent the call `toolCallId` runs, which
   *  Chat shows within that call's card, as with its own hosts. */
  // ponytail: kept until its chat is released or unloaded, even once an
  // edit drops the turn that ran it; drop it with that turn if they pile up.
  private addSubagent(binding: Binding, toolCallId: string): Lane {
    const holder = this.laneHolding(binding, toolCallId);
    const lane: Lane = {
      // A replayed subagent's id has colons.
      chatUri: `${binding.chatUri}${SUBAGENT_PATH}${encodeURIComponent(toolCallId)}`,
      turnStartedAt: 0,
      toolCalls: new Map(),
      spawnedBy: toolCallId,
    };
    (binding.subagents ??= new Map()).set(toolCallId, lane);
    this.subagentChats.set(lane.chatUri, binding);
    const summary: ChatSummary = {
      resource: lane.chatUri,
      title: holder.toolCalls.get(toolCallId)?.title ?? "Subagent",
      status: SessionStatus.Idle,
      modifiedAt: new Date().toISOString(),
      interactivity: ChatInteractivity.ReadOnly,
      origin: { kind: ChatOriginKind.Tool, chat: holder.chatUri, toolCallId },
    };
    lane.summary = summary;
    this.server.create(lane.chatUri, {
      kind: "chat",
      state: { ...summary, turns: [] },
    });
    if (this.server.has(binding.sessionUri)) {
      this.server.dispatch(binding.sessionUri, {
        type: ActionType.SessionChatAdded,
        summary,
      });
    }
    return lane;
  }

  /** Forgets a chat's subagent chats along with it. */
  private dropSubagents(binding: Binding): void {
    binding.subagents?.forEach(lane => {
      this.subagentChats.delete(lane.chatUri);
      this.forgetContents(lane.chatUri);
      this.server.delete(lane.chatUri);
      if (this.server.has(binding.sessionUri)) {
        this.server.dispatch(binding.sessionUri, {
          type: ActionType.SessionChatRemoved,
          chat: lane.chatUri,
        });
      }
    });
    binding.subagents = undefined;
  }

  /** Stops tracking a chat on this host; its ACP session is left alone,
   *  apart from stopping a turn that's still running. */
  private releaseChat(chat: Binding): void {
    if (chat.turnId && chat.sessionId) {
      this.pool.get(chat.agent.name)?.cancelPrompt(chat.sessionId);
    }
    this.bindings.delete(chat.chatUri);
    this.forgetContents(chat.chatUri);
    this.dropSubagents(chat);
    if (chat.sessionId) {
      this.byAcpSession.delete(`${chat.agent.name}\0${chat.sessionId}`);
    }
    this.server.delete(chat.chatUri);
  }

  private forgetContents(chatUri: string): void {
    this.contents.forEach((content, uri) => {
      if (content.chat === chatUri) {
        this.contents.delete(uri);
      }
    });
  }

  /** Forgets a forked chat on this host; its ACP session stays listed. */
  private disposeChat(chatUri: string): null {
    const binding = this.bindings.get(chatUri);
    if (binding && !binding.primary) {
      this.releaseChat(binding);
      this.server.dispatch(binding.sessionUri, {
        type: ActionType.SessionChatRemoved,
        chat: chatUri,
      });
      this.announceChats(binding);
    }
    return null;
  }

  /** First subscribe to a listed session/chat: load the ACP session so its
   *  history replays into the chat's turns, and its config options are known,
   *  before either snapshot is taken. Unknown URIs (incl. VS Code's
   *  `<provider>:/untitled-…` drafts) are left alone and answer NotFound. */
  private materialize = async (channel: string): Promise<void> => {
    // Only its chat's run or load makes a subagent's chat.
    if (channel.includes(SUBAGENT_PATH)) {
      return;
    }
    if (!this.bindings.has(channel)) {
      await this.restore(channel);
    }
    const binding = this.bindings.get(channel);
    if (!binding) {
      return;
    }
    if (!this.server.has(binding.chatUri)) {
      const owner = await this.ownerOf(binding);
      // Another subscribe may have made it meanwhile.
      if (!this.server.has(binding.chatUri)) {
        binding.owner = owner;
        this.server.create(binding.chatUri, {
          kind: "chat",
          state: this.chatState(binding),
        });
        if (owner) {
          this.watch(binding, owner);
        }
      }
    }
    const loaded = this.ensureLoaded(binding);
    // The session opens even if its history can't be loaded; subscribing to
    // the chat reports why.
    await loaded.catch(() => undefined);
    if (!this.server.has(binding.sessionUri)) {
      // A fork's session is its primary chat's.
      this.server.create(binding.sessionUri, {
        kind: "session",
        state: this.sessionState(
          this.bindings.get(binding.sessionUri) ?? binding,
        ),
      });
    }
    if (channel === binding.chatUri) {
      await loaded;
    }
  };

  /** Chat only watches a chat `owner` runs (see `readOwned`). */
  private watch(binding: Binding, owner: string): void {
    binding.owner = owner;
    if (this.server.has(binding.sessionUri)) {
      this.server.dispatch(binding.sessionUri, {
        type: ActionType.SessionChatUpdated,
        chat: binding.chatUri,
        changes: { interactivity: ChatInteractivity.ReadOnly },
      });
    }
  }

  /** What else runs a chat's ACP session, per `AgentKind.sessionOwner`. */
  private ownerOf(binding: Binding): Promise<string | undefined> {
    const { sessionOwner } = KINDS[binding.agent.kind];
    if (!sessionOwner || !binding.sessionId) {
      return Promise.resolve(undefined);
    }
    return sessionOwner(
      agentProcessEnv(binding.agent),
      binding.sessionId,
    ).catch(err => {
      this.output.appendLine(`[owner] ${describeError(err)}`);
      return undefined;
    });
  }

  /** Chat stopped showing a chat that something else runs: it's forgotten
   *  here, so opening it again shows it as it is then — its own, if its
   *  owner is gone. Chat can't be told a chat stopped being read-only.
   *  One of its own is unloaded a while later. */
  private unsubscribed = (channel: string): void => {
    const binding = this.bindings.get(channel);
    if (!binding || channel !== binding.chatUri) {
      return;
    }
    if (!binding.owner) {
      clearTimeout(binding.unloadTimer);
      binding.unloadTimer = setTimeout(
        () => this.unload(binding),
        this.env.unloadAfterMs(),
      );
      return;
    }
    if (binding.loading) {
      binding.forgetLater = true;
      return;
    }
    clearTimeout(binding.followTimer);
    binding.readCursor = binding.refused = undefined;
    this.endTurn(binding, ActionType.ChatTurnComplete);
    this.server.delete(binding.chatUri);
    this.dropSubagents(binding);
    binding.owner = undefined;
    binding.ready = undefined;
    binding.toolCalls.clear();
    binding.turnMessages.clear();
    if (this.server.has(binding.sessionUri)) {
      this.server.dispatch(binding.sessionUri, {
        type: ActionType.SessionChatUpdated,
        chat: binding.chatUri,
        changes: { interactivity: ChatInteractivity.Full },
      });
    }
  };

  /** Chat stopped showing a chat of its own a while ago: the agent unloads
   *  it, so a terminal or the Claude agents UI can continue it, and it's
   *  forgotten here, so opening it again loads it again. Work still going on
   *  in it puts that off until it's done; Chat showing it again, for good. */
  private unload(binding: Binding): void {
    binding.unloadTimer = undefined;
    binding.unloadWhenIdle = false;
    const client = this.pool.get(binding.agent.name);
    if (
      this.bindings.get(binding.chatUri) !== binding ||
      this.server.isSubscribed(binding.chatUri) ||
      !binding.ready ||
      !binding.sessionId ||
      !client?.canCloseSessions()
    ) {
      return;
    }
    const chat = this.server.chatState(binding.chatUri);
    if (
      binding.turnId ||
      binding.run ||
      binding.loading ||
      // Closing the session would stop its background subagents.
      liveSubagents(binding).length ||
      chat?.queuedMessages?.length
    ) {
      binding.unloadWhenIdle = true; // see `idle`
      return;
    }
    this.server.delete(binding.chatUri);
    this.forgetContents(binding.chatUri);
    this.dropSubagents(binding);
    binding.ready = undefined;
    binding.toolCalls.clear();
    binding.turnMessages.clear();
    // Loading it again waits for this: the agent would drop that load.
    binding.closing = client
      .closeSession(binding.sessionId)
      .catch(err => this.output.appendLine(`[unload] ${describeError(err)}`))
      .finally(() => (binding.closing = undefined));
  }

  /** A turn, load or background subagent is over: a chat left while it ran
   *  is unloaded now. */
  private idle(binding: Binding): void {
    if (binding.unloadWhenIdle) {
      this.unload(binding);
    }
  }

  /** A chat something else runs follows it: its history is read again as
   *  the session's row changes, e.g. as a turn there ends, and every
   *  `followMs` while one runs there (see `readOwned`). */
  private refreshWatched(binding: Binding): void {
    if (!binding.owner || !this.server.has(binding.chatUri)) {
      return;
    }
    if (!this.server.isSubscribed(binding.chatUri)) {
      // Not shown: not loaded again, which starts `claude` on it, until it is.
      this.unsubscribed(binding.chatUri);
      return;
    }
    if (binding.loading) {
      binding.stale = true; // once this load is done
      return;
    }
    binding.ready = undefined;
    this.ensureLoaded(binding).catch(err =>
      this.output.appendLine(`[refresh] ${describeError(err)}`),
    );
  }

  /** A load is done, however it went: what waited for it goes ahead. */
  private loadSettled(binding: Binding): void {
    binding.loading = false;
    if (binding.forgetLater) {
      binding.forgetLater = false;
      if (!this.server.isSubscribed(binding.chatUri)) {
        this.unsubscribed(binding.chatUri);
        return;
      }
    }
    if (binding.stale) {
      binding.stale = false;
      this.refreshWatched(binding);
    }
    this.idle(binding);
  }

  /** After a host restart, Chat resubscribes to the sessions it shows before
   *  it lists them again. Their URIs name the agent, whose listing binds them
   *  as it would have, directories and forks included. A URI the listing
   *  doesn't bind (a deleted session, one outside the workspace) isn't
   *  listed for again. */
  private restore(channel: string): Promise<void> {
    const provider = /^ahp-(?:chat|session):\/([^/]+)\//.exec(channel)?.[1];
    const agents = this.env.agents().filter(a => providerId(a) === provider);
    if (agents.length !== 1 || this.unrestorable.has(channel)) {
      return Promise.resolve(); // none, or names that collide
    }
    const [agent] = agents;
    let listing = this.restoring.get(agent.name);
    if (!listing) {
      // Chat missed its sessions when the host last failed to list them.
      const missed = this.unlisted.has(agent.name);
      listing = this.listAgents([agent])
        .then(summaries => {
          if (missed && !this.unlisted.has(agent.name)) {
            summaries.forEach(summary =>
              this.server.notify("root/sessionAdded", {
                channel: ROOT_CHANNEL,
                summary,
              }),
            );
          }
        })
        .finally(() => this.restoring.delete(agent.name));
      this.restoring.set(agent.name, listing);
    }
    return listing.then(() => {
      if (!this.bindings.has(channel)) {
        this.unrestorable.add(channel);
      }
    });
  }

  /** `ready`, or else the session loaded — resumed instead, without its
   *  history, while a turn runs: its replay would take that turn over. */
  private whenReady(binding: Binding): Promise<void> {
    const create = binding.create;
    if (create && !binding.ready) {
      const ready = create().then(
        () => {
          binding.create = undefined;
        },
        err => {
          if (binding.ready === ready) {
            binding.ready = undefined;
          }
          throw err;
        },
      );
      binding.ready = ready;
      return ready;
    }
    if (binding.ready) {
      // A creation the agent refused until signed in settles all the same.
      return binding.ready.then(() =>
        binding.create ? this.whenReady(binding) : undefined,
      );
    }
    if (!binding.turnId) {
      return this.ensureLoaded(binding);
    }
    binding.ready = this.connect(binding)
      .then(client =>
        client.resumeSession(
          binding.sessionId!,
          binding.cwd,
          binding.additionalDirectories,
        ),
      )
      .then(options => {
        if (options) {
          this.rememberOptions(binding, options);
        }
      })
      .catch(err => {
        binding.ready = undefined;
        throw err;
      });
    return binding.ready;
  }

  /** The replayed history is whole. Its last turn may be one still running
   *  elsewhere, e.g. in a terminal; it ends here all the same. */
  private endReplay(binding: Binding): void {
    if (!binding.replaying) {
      return;
    }
    this.flushReplayedUserMessage(binding);
    this.endTurn(binding, ActionType.ChatTurnComplete);
    binding.replaying = false;
  }

  private ensureLoaded(binding: Binding): Promise<void> {
    if (binding.ready) {
      return binding.ready;
    }
    binding.loading = true;
    let reading = false;
    binding.ready = (async () => {
      await binding.closing;
      const client = await this.connect(binding);
      if (binding.owner && client.canReadSessions()) {
        reading = true;
        await this.readOwned(binding, client);
        return;
      }
      const shown = this.server.chatState(binding.chatUri);
      if (!binding.run && (shown?.turns.length || shown?.activeTurn)) {
        // A retry, after a load that failed or timed out part way: its
        // replay rebuilds the history rather than adding to it.
        // Not under a prompt of ours, which owns its turn.
        this.server.dispatch(binding.chatUri, {
          type: ActionType.ChatTruncated,
        });
      }
      binding.replaying = true;
      binding.rewindCursors = undefined; // the replay announces them again
      let held: string | undefined;
      try {
        // claude-agent-acp never answers when the Claude process it resumes
        // fails to start, e.g. while the session runs in a terminal.
        // ponytail: its replay may still trickle in after the timeout; with
        // no turn of ours it's dropped.
        const response = await withTimeout(
          client.loadSession(
            binding.sessionId!,
            binding.cwd,
            binding.additionalDirectories,
          ),
          this.loadTimeoutMs,
          "the agent didn't load the session",
        ).catch(err => {
          // Held by a process `ownerOf` doesn't know of.
          held = heldBy(err);
          if (!held || !client.canReadSessions()) {
            throw err;
          }
        });
        if (response?.configOptions) {
          this.rememberOptions(binding, response.configOptions);
        }
      } finally {
        this.endReplay(binding); // however the load did
      }
      if (held) {
        this.watch(binding, held);
        reading = true;
        await this.readOwned(binding, client);
        return;
      }
      // Chat queues what's sent while the history replays.
      this.runPending(binding);
    })()
      .catch(err => {
        if (binding.owner && !reading) {
          // Its owner keeps it: a background job's isn't loaded again. The
          // history has replayed all the same.
          this.output.appendLine(
            `[load] ${binding.owner}: ${describeError(err)}`,
          );
          return;
        }
        binding.ready = undefined; // let the next subscribe retry
        throw new AhpRequestError(
          JsonRpcErrorCodes.InternalError,
          `Couldn't load session: ${describeError(err)}`,
        );
      })
      .finally(() => this.loadSettled(binding));
    return binding.ready;
  }

  /** Replays the history of a session something else runs, as a load would
   *  but without making a second writer of it, and follows it: from the last
   *  read's cursor, a read adds what was added since. The last turn stays
   *  open while the owner's row runs, as it then goes on. */
  private async readOwned(
    binding: Binding,
    client: AgentClient,
  ): Promise<void> {
    clearTimeout(binding.followTimer);
    const read = (cursor?: string) => {
      if (!cursor) {
        // From the start: what's shown is read again.
        this.endTurn(binding, ActionType.ChatTurnComplete);
        const shown = this.server.chatState(binding.chatUri);
        if (shown?.turns.length) {
          this.server.dispatch(binding.chatUri, {
            type: ActionType.ChatTruncated,
          });
        }
      }
      return withTimeout(
        client.readSession(binding.sessionId!, binding.cwd, cursor),
        this.loadTimeoutMs,
        "the agent didn't read the session",
      );
    };
    const running = () =>
      ((binding.listedStatus ?? SessionStatus.Idle) &
        ~SessionStatus.IsArchived) ===
      SessionStatus.InProgress;
    let following = false;
    binding.replaying = true;
    try {
      const { cursorId } = await read(binding.readCursor).catch(err => {
        if (!binding.readCursor || !isInvalidCursor(err)) {
          throw err;
        }
        return read(); // rewound or compacted there
      });
      binding.readCursor = cursorId;
      following = !!cursorId && running();
    } catch (err) {
      following = running(); // tried again shortly, as the turn there goes on
      throw err;
    } finally {
      this.flushReplayedUserMessage(binding);
      binding.replaying = false;
      if (!following) {
        this.endTurn(binding, ActionType.ChatTurnComplete);
        if (binding.refused) {
          this.startTurn(binding, binding.refused.text);
          this.failTurn(binding, binding.turnId!, binding.refused.notice);
          binding.refused = undefined;
        }
      }
      if (following) {
        binding.followTimer = setTimeout(
          () => this.refreshWatched(binding),
          this.followMs,
        );
      }
    }
  }

  private createSession = (params: CreateSessionParams): Promise<null> => {
    const agent = this.env
      .agents()
      .find(a => providerId(a) === params.provider);
    if (!agent) {
      throw new AhpRequestError(
        AhpErrorCodes.ProviderNotFound,
        `Unknown provider ${params.provider}`,
      );
    }
    if (this.bindings.has(params.channel) || this.server.has(params.channel)) {
      // A retry would otherwise orphan the first one's ACP session.
      throw new AhpRequestError(
        AhpErrorCodes.SessionAlreadyExists,
        `${params.channel} already exists`,
      );
    }
    const [cwd = this.defaultCwd(), ...additional] = (
      params.workingDirectories ?? []
    )
      .filter(uri => uri.startsWith("file:"))
      .map(uri => fileURLToPath(uri));
    const binding = this.register(
      agent,
      params.channel,
      `ahp-chat:/${randomUUID()}`,
      cwd,
      additional,
    );
    this.server.create(binding.chatUri, {
      kind: "chat",
      state: this.chatState(binding),
    });
    const open = () =>
      this.connect(binding)
        .then(client => client.newSession(cwd, binding.additionalDirectories))
        .then(response => {
          this.bind(binding, response.sessionId);
          this.rememberDirectories(binding);
          if (response.configOptions) {
            this.rememberOptions(binding, response.configOptions);
          }
        });
    const ready = open().catch(err => {
      if (!isAuthRequired(err)) {
        throw err;
      }
      // Ready all the same: its first turn signs in (see `signIn`).
      if (binding.ready === ready) {
        binding.ready = undefined;
      }
      // Config changes made meanwhile are in the session's state.
      binding.create = () =>
        open().then(() => {
          binding.create = undefined;
          void this.applyConfig(
            binding,
            this.server.sessionState(binding.sessionUri)!.config?.values ?? {},
          );
        });
    });
    binding.ready = ready;
    // The session's config schema can't change once it's published, so the
    // first session of an agent waits until its options are known.
    const known = agent.name in this.knownOptions;
    return (known ? Promise.resolve() : ready.catch(() => undefined)).then(
      () => {
        const initial = this.sessionState(binding);
        this.server.create(binding.sessionUri, {
          kind: "session",
          state: {
            ...initial,
            lifecycle: SessionLifecycle.Creating,
            config: initial.config && {
              ...initial.config,
              values: { ...initial.config.values, ...params.config },
            },
          },
        });
        ready.then(
          () => {
            this.server.dispatch(binding.sessionUri, {
              type: ActionType.SessionReady,
            });
            if (!binding.create) {
              void this.applyConfig(binding, params.config ?? {});
            }
          },
          err =>
            this.server.dispatch(binding.sessionUri, {
              type: ActionType.SessionCreationFailed,
              error: { errorType: "agentError", message: describeError(err) },
            }),
        );
        this.server.notify("root/sessionAdded", {
          channel: ROOT_CHANNEL,
          summary: this.summary(binding, binding.modifiedAt),
        });
        return null;
      },
    );
  };

  /** Chat deleted the session: its chats' ACP sessions go too, for good. */
  private deleteSession = (sessionUri: string): null => {
    // Read before disposing: that forgets the session's chats.
    const chats = this.chatsOf(sessionUri);
    this.disposeSession(sessionUri);
    chats.forEach(this.deleteFromAgent);
    return null;
  };

  /** Chat deleted a forked chat: its ACP session goes too, for good. */
  private deleteChat = (chatUri: string): null => {
    const chat = this.bindings.get(chatUri);
    this.disposeChat(chatUri);
    if (chat && !chat.primary) {
      void this.deleteFromAgent(chat);
    }
    return null;
  };

  /** Deletes a chat's ACP session — its transcript — and its `claude agents`
   *  job. Only one the agent has stored (listed, forked or prompted): Chat
   *  also disposes the drafts it never sent. */
  private deleteFromAgent = async (chat: Binding): Promise<void> => {
    if (chat.listedStatus === undefined && !chat.origin && !chat.prompted) {
      return;
    }
    const key = () => `${chat.agent.name}\0${chat.sessionId}`;
    if (chat.sessionId) {
      // A load can take long.
      this.deleted.add(key());
      this.deleting.add(key());
    }
    // Not while it's still being created or loaded: the session id may only
    // be known then. The agent ends a loaded session itself.
    await chat.ready?.catch(() => undefined);
    if (!chat.sessionId) {
      return;
    }
    this.deleted.add(key());
    this.deleting.add(key());
    // The job first: one that stops writes to its transcript, which would
    // bring it back.
    await this.removeJob(chat);
    await this.deleteAcpSession(this.connect(chat), chat.sessionId, key());
  };

  /** Whether Chat deleted `sessionId`. One whose row comes back once its
   *  delete is over (a job's last write recreated the transcript) is deleted
   *  again; otherwise it would be listed again after a host restart. */
  private wasDeleted(agent: AgentConfig, sessionId: string): boolean {
    const key = `${agent.name}\0${sessionId}`;
    if (!this.deleted.has(key)) {
      return false;
    }
    if (!this.deleting.has(key)) {
      this.deleting.add(key);
      void this.deleteAcpSession(
        this.pool.connect(agent, this.defaultCwd()),
        sessionId,
        key,
      );
    }
    return true;
  }

  private async deleteAcpSession(
    client: Promise<AgentClient>,
    sessionId: string,
    key: string,
  ): Promise<void> {
    try {
      await (await client).deleteSession(sessionId);
    } catch (err) {
      // Not deleted after all: its next row shows it again.
      this.deleted.delete(key);
      this.output.appendLine(`[delete] ${describeError(err)}`);
    } finally {
      this.deleting.delete(key);
    }
  }

  /** Archives or unarchives a chat's ACP session; archiving removes its
   *  `claude agents` job first. A job that stops writes its own title last,
   *  which would unarchive the session. */
  private async archive(binding: Binding, archived: boolean): Promise<void> {
    if (archived) {
      await this.removeJob(binding);
    }
    await this.withIndex(binding, client =>
      client.archiveSession(binding.sessionId!, archived),
    );
  }

  /** Removes what the agent keeps running for the session, per
   *  `AgentKind.removeJob`. */
  private removeJob(binding: Binding): Promise<void> {
    const { agent, sessionId } = binding;
    const { removeJob } = KINDS[agent.kind];
    if (!removeJob || !sessionId) {
      return Promise.resolve();
    }
    // Archiving the primary chat can arrive as both the session's and the
    // chat's action: one removal serves both.
    const key = `${agent.name}\0${sessionId}`;
    const inFlight = this.removingJobs.get(key);
    if (inFlight) {
      return inFlight;
    }
    const removal = Promise.resolve()
      .then(() => removeJob(agentProcessEnv(agent), sessionId))
      .then(
        printed => {
          if (printed) {
            this.output.appendLine(`[remove job] ${printed}`);
          }
        },
        err => this.output.appendLine(`[remove job] ${describeError(err)}`),
      )
      .finally(() => this.removingJobs.delete(key));
    this.removingJobs.set(key, removal);
    return removal;
  }

  /** Forgets the session on this host only — the agent keeps its transcript,
   *  so it shows up again on the next listing. */
  private disposeSession(sessionUri: string): null {
    this.chatsOf(sessionUri).forEach(chat => this.releaseChat(chat));
    this.bindings.delete(sessionUri);
    this.server.delete(sessionUri);
    this.server.notify("root/sessionRemoved", {
      channel: ROOT_CHANNEL,
      session: sessionUri,
    });
    return null;
  }

  /** Names a new session after its first turn, if its kind makes titles
   *  and the chat is still open with the first prompt's title: a rename
   *  meanwhile wins. */
  private generateTitle(binding: Binding, prompt: string): Promise<void> {
    const { titleOf } = KINDS[binding.agent.kind];
    if (!titleOf) {
      return Promise.resolve();
    }
    const models = modelOption(binding.configOptions ?? []);
    return Promise.resolve()
      .then(() =>
        titleOf(
          agentProcessEnv(binding.agent),
          prompt,
          models ? choices(models).map(choice => choice.value) : [],
        ),
      )
      .then(title => {
        if (
          this.bindings.get(binding.chatUri) !== binding ||
          !isPromptTitle(binding.title, prompt)
        ) {
          return;
        }
        this.setTitle(binding, title);
        return this.withIndex(binding, client =>
          client.renameSession(binding.sessionId!, title),
        );
      })
      .catch((err: unknown) => {
        this.output.appendLine(`[title] ${describeError(err)}`);
      });
  }

  private setTitle(binding: Binding, title: string): void {
    binding.title = title;
    if (binding.primary) {
      this.server.dispatch(binding.sessionUri, {
        type: ActionType.SessionTitleChanged,
        title,
      });
    }
    // VS Code's session list shows the *chat* title, not the session's, and
    // reads it from the root list's chat catalog.
    this.server.dispatch(binding.sessionUri, {
      type: ActionType.SessionChatUpdated,
      chat: binding.chatUri,
      changes: { title },
    });
    this.server.notify("root/sessionSummaryChanged", {
      channel: ROOT_CHANNEL,
      session: binding.sessionUri,
      changes: {
        ...(binding.primary && { title }),
        chats: this.chatCatalog(binding.sessionUri, binding),
      },
    });
  }

  // --- input completions -----------------------------------------------------

  private completions = (
    params: CompletionsParams,
  ): CompletionsResult | Promise<CompletionsResult> => {
    // VS Code only asks once a chat's session exists, so there's always one.
    const binding = this.bindings.get(params.channel);
    if (!binding) {
      return { items: [] };
    }
    const slash = slashToken(params.text, params.offset);
    if (slash) {
      // Empty until the agent announces its commands, just after the session
      // starts; they're per session (a project can add its own).
      return {
        items: commandItems(
          binding.commands ?? [],
          slash,
          KINDS[binding.agent.kind].skillText,
        ),
      };
    }
    const mention = mentionToken(params.text, params.offset);
    if (!mention) {
      return { items: [] };
    }
    return listFiles(binding.cwd).then(files => ({
      items: fileItems(binding.cwd, files, mention),
    }));
  };

  // --- client actions --------------------------------------------------------

  private onClientAction = (channel: string, action: StateAction): void => {
    const subagentOf = this.subagentChats.get(channel);
    if (subagentOf) {
      // Read-only: Chat only answers its calls' permission requests.
      if (action.type === ActionType.ChatToolCallConfirmed) {
        this.confirmToolCall(subagentOf, action);
      }
      return;
    }
    const binding = this.bindings.get(channel);
    if (!binding) {
      return;
    }
    if (channel === binding.sessionUri) {
      if (action.type === ActionType.SessionConfigChanged) {
        void this.applyConfig(binding, action.config);
      } else if (action.type === ActionType.SessionTitleChanged) {
        binding.title = action.title;
        this.server.dispatch(binding.sessionUri, {
          type: ActionType.SessionChatUpdated,
          chat: binding.chatUri,
          changes: { title: action.title },
        });
        void this.withIndex(binding, client =>
          client.renameSession(binding.sessionId!, action.title),
        );
      } else if (action.type === ActionType.SessionIsArchivedChanged) {
        void this.archive(binding, action.isArchived);
      } else if (
        action.type === ActionType.SessionWorkingDirectorySet ||
        action.type === ActionType.SessionWorkingDirectoryRemoved ||
        action.type === ActionType.SessionWorkingDirectoryReplaced
      ) {
        this.syncDirectories(binding.sessionUri);
      }
      return;
    }
    switch (action.type) {
      case ActionType.ChatTurnStarted:
        void this.runTurn(binding, action.turnId, action.message);
        return;
      case ActionType.ChatPendingMessageSet:
        if (!binding.turnId) {
          this.runPending(binding);
        } else if (action.kind === PendingMessageKind.Steering) {
          this.steer(binding);
        }
        return;
      case ActionType.ChatIsArchivedChanged: {
        // A chat is its own ACP session: a fork's, or for the primary chat
        // the session's, whose row then archives the session as well.
        const status = binding.listedStatus ?? SessionStatus.Idle;
        this.setChatStatus(
          binding,
          action.isArchived
            ? status | SessionStatus.IsArchived
            : status & ~SessionStatus.IsArchived,
        );
        void this.archive(binding, action.isArchived);
        return;
      }
      case ActionType.ChatTurnCancelled:
      // Drops a running turn too: editing a request truncates the chat back
      // to before it, then starts a turn of the edit. The agent's history is
      // cut back to match (see `rewind`).
      case ActionType.ChatTruncated:
        if (
          action.type === ActionType.ChatTurnCancelled &&
          action.turnId !== binding.turnId
        ) {
          return; // e.g. one a previous host ran, which Chat still shows
        }
        if (binding.turnId && binding.sessionId) {
          this.pool.get(binding.agent.name)?.cancelPrompt(binding.sessionId);
        }
        this.clearTurn(binding);
        if (action.type === ActionType.ChatTruncated) {
          this.rewind(binding, action.turnId);
        }
        return;
      case ActionType.ChatInputCompleted: {
        const pending = binding.inputs?.get(action.requestId);
        if (!pending) {
          return;
        }
        binding.inputs!.delete(action.requestId);
        // Applied already: its answers are the drafts plus the action's.
        const part = this.server
          .chatState(binding.chatUri)
          ?.activeTurn?.responseParts.find(
            p =>
              p.kind === ResponsePartKind.InputRequest &&
              p.request.id === action.requestId,
          );
        this.answerInput(
          binding,
          pending,
          elicitationResponseOf(
            pending.form,
            action.response,
            part?.kind === ResponsePartKind.InputRequest
              ? part.request.answers
              : action.answers,
          ),
        );
        return;
      }
      case ActionType.ChatToolCallConfirmed:
        this.confirmToolCall(binding, action);
        return;
    }
  };

  private confirmToolCall(
    binding: Binding,
    action: ChatToolCallConfirmedAction,
  ): void {
    const tracking = this.laneHolding(binding, action.toolCallId).toolCalls.get(
      action.toolCallId,
    );
    const permission = tracking?.permission;
    if (!tracking || !permission) {
      return;
    }
    const optionId =
      action.selectedOptionId ??
      plainChoice(permission.options, action.approved)?.optionId ??
      null;
    this.pool
      .get(binding.agent.name)
      ?.resolvePermission(permission.requestId, optionId);
    tracking.permission = undefined;
    tracking.phase = action.approved ? "running" : "done";
    if (binding.run) {
      this.promoteSteered(binding, binding.run);
    }
  }

  private async runTurn(
    binding: Binding,
    turnId: string,
    message: Message,
  ): Promise<void> {
    this.beginTurn(binding, turnId);
    const previous = binding.run;
    const { promise: settled, resolve } = Promise.withResolvers<void>();
    const run: Run = { turnId, settled };
    binding.run = run;
    let completed = false;
    binding.prompted = true;
    const firstPrompt =
      binding.title === DEFAULT_CHAT_TITLE ? message.text.trim() : "";
    if (firstPrompt) {
      this.setTitle(binding, firstPrompt.slice(0, TITLE_FROM_PROMPT_LENGTH));
    }
    try {
      // A cancelled prompt ends before the agent takes the next one, and a
      // truncation's rewind before it runs on the cut history.
      await previous?.settled;
      await binding.rewinding;
      const send = () =>
        this.whenReady(binding)
          .then(() => this.applyModelSelection(binding, message))
          .then(() => this.connect(binding))
          .then(client => {
            if (binding.run !== run || binding.turnId !== run.turnId) {
              return undefined; // cancelled or truncated meanwhile
            }
            if (binding.owner) {
              throw new Error(ownedNotice(binding.owner)); // found loading it
            }
            // Its row says when the agent is done (see `untilIdle`).
            this.watchList(binding.agent, binding.cwd);
            run.prompting = true;
            return client
              .prompt(binding.sessionId!, message.text, toAttachments(message))
              .then(result => ({ client, ...result }));
          });
      const sent = await send().catch(err => {
        if (!isAuthRequired(err)) {
          throw err;
        }
        // Nothing reaches the refusing agent while the user signs in.
        run.prompting = false;
        return this.signIn(binding, run).then(signedIn =>
          signedIn ? send() : undefined,
        );
      });
      if (!sent) {
        return;
      }
      const { client, stopReason, failureTitle, usage } = sent;
      run.returned = true;
      // With background subagents running, the agent has answered: its row
      // runs on with them, and what it says once they're done is a turn of
      // its own (see `startAgentTurn`).
      if (
        !failureTitle &&
        stopReason !== "cancelled" &&
        !liveSubagents(binding).length
      ) {
        await this.untilIdle(binding, client);
      }
      // A steering message the agent took is answered by now.
      if (!failureTitle && stopReason !== "cancelled") {
        this.promoteSteered(binding, run, true);
      }
      // A steered run's prompt usage covers all its turns. Its last turn
      // takes it only with that turn's own totals (VS Code counts those), or
      // when the agent reports no model calls: else VS Code would add all
      // the prompt's output to that turn.
      // ponytail: the input figures stay the whole prompt's.
      const totals = turnTokenTotals(binding, run.turnId);
      if (usage && (totals || !run.tracked)) {
        this.server.dispatch(binding.chatUri, {
          type: ActionType.ChatUsage,
          turnId: run.turnId,
          usage: turnUsage(usage, totals),
        });
      }
      if (failureTitle) {
        this.failTurn(binding, run.turnId, failureTitle);
      } else if (stopReason === "cancelled") {
        this.endTurn(binding, ActionType.ChatTurnCancelled, run.turnId);
      } else {
        const notices = [
          stopNotice(stopReason),
          // Chat shows the forms as skipped.
          ...new Set(
            [...(binding.inputs?.values() ?? [])].map(
              ({ form }) => form.unansweredNotice,
            ),
          ),
        ].filter(notice => notice !== undefined);
        if (binding.turnId === run.turnId) {
          notices.forEach(content =>
            this.server.dispatch(binding.chatUri, {
              type: ActionType.ChatResponsePart,
              turnId: run.turnId,
              part: { kind: ResponsePartKind.SystemNotification, content },
            }),
          );
        }
        this.endTurn(binding, ActionType.ChatTurnComplete, run.turnId);
        completed = true;
        if (firstPrompt) {
          void this.generateTitle(binding, firstPrompt);
        }
      }
    } catch (err) {
      const held = heldBy(err);
      this.failTurn(
        binding,
        run.turnId,
        held ? ownedNotice(held) : describeError(err),
      );
      if (held) {
        binding.refused = { text: message.text, notice: ownedNotice(held) };
        // The agent let go of the session: the next change of its row reads
        // it (see `refreshWatched`).
        this.watch(binding, held);
        binding.ready = undefined;
      }
    } finally {
      if (binding.run === run) {
        binding.run = undefined;
      }
      resolve();
      if (run.steered) {
        // Handed to the agent, but its turn didn't complete.
        this.server.dispatch(binding.chatUri, {
          type: ActionType.ChatPendingMessageRemoved,
          kind: PendingMessageKind.Steering,
          id: run.steered.id,
        });
      }
    }
    if (completed) {
      this.runPending(binding);
      // Chat shows work in progress only in a running turn: one waits out
      // the subagents it left running (see `startAgentTurn`).
      if (
        !binding.turnId &&
        liveSubagents(binding).some(lane => this.inBackground(binding, lane))
      ) {
        this.startAgentTurn(binding, SUBAGENTS_TURN_TEXT);
      }
    }
    this.idle(binding);
  }

  /** The next pending message, steering first, as a turn of its own: Chat
   *  leaves running them to the host once the chat is idle. Queued messages
   *  wait out a cancelled or failed turn, as with Chat's own hosts. */
  private runPending(binding: Binding): void {
    if (binding.turnId || binding.run) {
      return;
    }
    if (binding.steering) {
      binding.drainPending = true;
      return;
    }
    const chat = this.server.chatState(binding.chatUri);
    const next =
      oldestPending(chat, PendingMessageKind.Steering) ??
      oldestPending(chat, PendingMessageKind.Queued);
    if (!next) {
      return;
    }
    const turnId = randomUUID();
    this.server.dispatch(binding.chatUri, {
      type: ActionType.ChatTurnStarted,
      turnId,
      startedAt: new Date().toISOString(),
      message: next.message,
      queuedMessageId: next.id,
    });
    void this.runTurn(binding, turnId, next.message);
  }

  /** Injects the steering message into the running prompt; see
   *  `promoteSteered`. One the agent doesn't take stays pending, to run as
   *  the next turn. */
  private steer(binding: Binding): void {
    const run = binding.run;
    const client = this.pool.get(binding.agent.name);
    const pending = oldestPending(
      this.server.chatState(binding.chatUri),
      PendingMessageKind.Steering,
    );
    if (
      !run?.prompting ||
      run.returned ||
      run.steered || // one at a time: `promoteSteered` sends the next
      !pending ||
      binding.steering ||
      !binding.sessionId ||
      !client?.canSteer()
    ) {
      return;
    }
    binding.steering = true;
    void client
      .steer(
        binding.sessionId,
        pending.message.text,
        toAttachments(pending.message),
      )
      .then(
        ({ outcome }) => {
          if (outcome !== "injected" && outcome !== "startedNewTurn") {
            return;
          }
          if (binding.run !== run || binding.turnId !== run.turnId) {
            // Taken, but the turn ended meanwhile.
            this.server.dispatch(binding.chatUri, {
              type: ActionType.ChatPendingMessageRemoved,
              kind: PendingMessageKind.Steering,
              id: pending.id,
            });
            return;
          }
          run.steered = pending;
          this.promoteSteered(binding, run);
        },
        err => this.output.appendLine(`[steering] ${describeError(err)}`),
      )
      .finally(() => {
        binding.steering = false;
        const next = oldestPending(
          this.server.chatState(binding.chatUri),
          PendingMessageKind.Steering,
        );
        if (binding.drainPending) {
          binding.drainPending = false;
          this.runPending(binding);
        } else if (binding.run && next && next.id !== pending.id) {
          this.steer(binding); // one more set while this one was on its way
        }
      });
  }

  /** Once the agent took a steering message, the turn so far completes and
   *  the rest of the prompt answers a turn of the message, as with Chat's
   *  own hosts. That waits for the turn's tool calls (`force` aside, at the
   *  prompt's end): ending a turn cancels its unfinished ones. Not for its
   *  subagents, which run on in the background. An agent that reports its
   *  model calls reads the message at the next one, and what it says until
   *  then still answers the turn: that waits for the call too. */
  // ponytail: Claude holds a message steered while a permission or form is
  // open until its turn's last call, so that one's turn starts early.
  private promoteSteered(binding: Binding, run: Run, force = false): void {
    const steered = run.steered;
    if (
      !steered ||
      binding.run !== run ||
      binding.turnId !== run.turnId ||
      (!force && !run.steeredCall && !!KINDS[binding.agent.kind].modelCalls) ||
      (!force &&
        [...binding.toolCalls].some(
          ([id, call]) =>
            call.turnId === run.turnId &&
            call.phase !== "done" &&
            !binding.subagents?.get(id)?.turnId,
        ))
    ) {
      return;
    }
    this.toBackground(binding, run.turnId);
    run.steered = undefined;
    run.steeredCall = undefined;
    // The agent still waits on the turn's open forms, which Chat stops
    // asking once the turn ends: asked again in the next, drafts and all.
    const parts =
      this.server.chatState(binding.chatUri)?.activeTurn?.responseParts ?? [];
    const open = [...(binding.inputs ?? [])].map(([id, request]) => {
      const part = parts.find(
        p => p.kind === ResponsePartKind.InputRequest && p.request.id === id,
      );
      return {
        request,
        answers:
          part?.kind === ResponsePartKind.InputRequest
            ? part.request.answers
            : undefined,
      };
    });
    binding.inputs?.clear();
    // Not `endTurn`: the prompt goes on, so nothing waiting on its end
    // (directory changes) may run yet.
    this.server.dispatch(binding.chatUri, {
      type: ActionType.ChatTurnComplete,
      turnId: run.turnId,
      duration: Date.now() - binding.turnStartedAt,
    });
    run.turnId = randomUUID();
    this.beginTurn(binding, run.turnId);
    this.server.dispatch(binding.chatUri, {
      type: ActionType.ChatTurnStarted,
      turnId: run.turnId,
      startedAt: new Date().toISOString(),
      message: steered.message,
      queuedMessageId: steered.id,
    });
    open.forEach(({ request, answers }) =>
      this.askInput(binding, request, answers),
    );
    this.steer(binding); // one that replaced it meanwhile
  }

  /** Once a prompt returns, its agent may still answer: claude-agent-acp
   *  returns it once its own turn ends with no subagent running, though one
   *  that finished meanwhile gets an answer after. It's done once its
   *  session's row turns idle (see `onListChanges`), or the turn is
   *  cancelled. With no row saying it still runs, the wait is `idleWaitMs`
   *  at most; a bridge without a session index isn't waited for, unless
   *  `always` (a turn the agent started, which may have no row to end it). */
  // ponytail: an idle row that comes before the prompt returns is missed,
  // and the wait runs out instead: it can't be told from one of before the
  // turn.
  private untilIdle(
    binding: Binding,
    client: AgentClient,
    always = false,
  ): Promise<void> {
    if (!this.idleWaitMs || (!always && !client.canIndexSessions())) {
      return Promise.resolve();
    }
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(binding.idleTimer);
        binding.idle = binding.idleTimer = undefined;
        resolve();
      };
      // Rows may not come, e.g. for a list the bridge failed to watch. A
      // turn waiting on subagents re-checks for as long as they run: that
      // keeps no process alive.
      binding.idleTimer = setTimeout(done, this.idleWaitMs).unref();
      binding.idle = done;
    });
  }

  private endTurn(
    binding: Binding,
    type: ActionType.ChatTurnComplete | ActionType.ChatTurnCancelled,
    turnId = binding.turnId,
  ): void {
    // Already ended, e.g. the client cancelled it and has its own echo.
    if (!turnId || binding.turnId !== turnId) {
      return;
    }
    if (type === ActionType.ChatTurnComplete && !binding.replaying) {
      this.toBackground(binding, turnId);
    }
    this.server.dispatch(binding.chatUri, {
      type,
      turnId,
      duration: Date.now() - binding.turnStartedAt,
    });
    this.clearTurn(binding, type);
  }

  /** A turn is over, however it ended: a directory change that arrived
   *  during it can be applied now. Its own subagents end with it unless it
   *  completed; background ones run on until the agent ends them, except on
   *  a cancel we sent, as the agent ends every subagent then (AIR's draft). */
  private clearTurn(
    binding: Binding,
    ended:
      | ActionType.ChatTurnComplete
      | ActionType.ChatTurnCancelled = ActionType.ChatTurnCancelled,
    failed = false,
  ): void {
    const cancelled =
      ended === ActionType.ChatTurnCancelled && !failed && !!binding.turnId;
    binding.turnId = undefined;
    binding.agentTurn = false;
    binding.waitingTurn = false;
    binding.idle?.();
    const runsOn = ended === ActionType.ChatTurnComplete && !failed;
    liveSubagents(binding)
      .filter(lane => (this.inBackground(binding, lane) ? cancelled : !runsOn))
      .forEach(lane => this.endBackground(binding, lane, ended, failed));
    // Chat can't answer them now; the agent stops waiting.
    binding.inputs?.forEach(input =>
      this.answerInput(binding, input, { action: "cancel" }),
    );
    binding.inputs?.clear();
    binding.signingIn?.abort();
    if (binding.directoriesDirty) {
      binding.directoriesDirty = false;
      void this.applyDirectories(binding);
    }
  }

  private failTurn(binding: Binding, turnId: string, message: string): void {
    this.server.dispatch(binding.chatUri, {
      type: ActionType.ChatError,
      turnId,
      duration: Date.now() - binding.turnStartedAt,
      part: {
        kind: ResponsePartKind.Error,
        error: { errorType: "agentError", message },
      },
    });
    if (binding.turnId === turnId) {
      this.clearTurn(binding, ActionType.ChatTurnCancelled, true);
    }
  }

  // --- ACP → AHP mapping -----------------------------------------------------

  private beginTurn = (lane: Lane, turnId: string): void => {
    lane.turnId = turnId;
    lane.turnStartedAt = Date.now();
    lane.markdownPartId = undefined;
    lane.reasoningPartId = undefined;
  };

  /** Where a tool call or text goes, and the turn there: a subagent's go
   *  to its chat, where a turn runs while the subagent does. None for a
   *  call there's nothing left to show of. */
  private laneOf(
    binding: Binding,
    update: Pick<ToolCallUpdate, "_meta"> & { toolCallId?: string },
    turnId: string,
  ): { lane: Lane; turnId: string } | undefined {
    const parent = toolMetaOf(update).parentToolCallId;
    // An update that names no parent goes where its call is.
    const lane = parent
      ? (binding.subagents?.get(parent) ?? this.addSubagent(binding, parent))
      : update.toolCallId
        ? this.laneHolding(binding, update.toolCallId)
        : binding;
    if (!lane.spawnedBy) {
      return { lane, turnId };
    }
    if (
      !lane.turnId &&
      update.toolCallId &&
      lane.toolCalls.get(update.toolCallId)?.phase === "done"
    ) {
      return undefined; // a late report of a call its subagent finished
    }
    return { lane, turnId: this.subagentTurn(binding, lane) };
  }

  /** Whether an update or request is a subagent's, or of a call running
   *  one: its chat takes it, whether a turn runs here or not. */
  private ofSubagent(
    binding: Binding,
    update: Pick<ToolCallUpdate, "_meta"> & { toolCallId?: string },
  ): boolean {
    const id = update.toolCallId;
    return (
      !!toolMetaOf(update).parentToolCallId ||
      (!!id &&
        (!!binding.subagents?.has(id) ||
          this.laneHolding(binding, id) !== binding))
    );
  }

  /** The agent is still at work in a turn it started: the turn ends after
   *  a quiet spell, a long one when its row ends it (see `rowEnds`). */
  private stillWorking(binding: Binding): void {
    if (!binding.idle) {
      return;
    }
    clearTimeout(binding.idleTimer);
    binding.idleTimer = setTimeout(
      binding.idle,
      rowEnds(binding) ? this.rowWaitMs : this.idleWaitMs,
    ).unref();
  }

  /** The running turn of a subagent's chat, started if there's none. */
  private subagentTurn(binding: Binding, lane: Lane): string {
    if (lane.turnId) {
      return lane.turnId;
    }
    const spawn = lane.spawnedBy
      ? this.laneHolding(binding, lane.spawnedBy).toolCalls.get(lane.spawnedBy)
      : undefined;
    const laneTurn = randomUUID();
    this.beginTurn(lane, laneTurn);
    lane.report = undefined; // a resumed one's earlier task's
    this.server.dispatch(lane.chatUri, {
      type: ActionType.ChatTurnStarted,
      turnId: laneTurn,
      startedAt: new Date().toISOString(),
      message: {
        text: spawn?.subagent?.prompt ?? spawn?.title ?? "",
        origin: { kind: MessageKind.Tool },
      },
    });
    this.setSubagentStatus(binding, lane, SessionStatus.InProgress);
    return laneTurn;
  }

  private endSubagentTurn(
    binding: Binding,
    lane: Lane,
    type: ActionType.ChatTurnComplete | ActionType.ChatTurnCancelled,
    failed = false,
  ): void {
    if (!lane.turnId) {
      return;
    }
    this.server.dispatch(lane.chatUri, {
      type,
      turnId: lane.turnId,
      duration: Date.now() - lane.turnStartedAt,
    });
    lane.turnId = undefined;
    this.setSubagentStatus(
      binding,
      lane,
      failed ? SessionStatus.Error : SessionStatus.Idle,
    );
  }

  /** The card of a call that ran a subagent links to the subagent's chat. */
  private subagentLink = (lane: Lane, tracking: ToolCallTracking) => ({
    type: ToolResultContentType.Subagent as const,
    resource: lane.chatUri,
    title: tracking.title,
  });

  /** Moves the subagents still running at the end of turn `turnId` to the
   *  background: the agent answered without waiting for them. Their cards
   *  complete (ending the turn would cancel them), and the chat lists them as
   *  its background work until they end (see `updateToolCall`). */
  private toBackground(binding: Binding, turnId: string): void {
    binding.toolCalls.forEach((tracking, id) => {
      const lane = binding.subagents?.get(id);
      if (
        tracking.turnId !== turnId ||
        tracking.phase === "done" ||
        !lane?.turnId
      ) {
        return;
      }
      tracking.phase = "done";
      tracking.background = true;
      this.server.dispatch(binding.chatUri, {
        type: ActionType.ChatToolCallComplete,
        turnId,
        toolCallId: id,
        ...cardMeta(tracking),
        result: {
          // ponytail: AHP has no neutral result; the wording says it isn't done.
          success: true,
          pastTenseMessage: `${tracking.title} (in the background)`,
          content: [
            ...(tracking.content ?? []),
            this.subagentLink(lane, tracking),
          ],
        },
      });
      this.listInBackground(binding, lane, tracking);
    });
  }

  private listInBackground(
    binding: Binding,
    lane: Lane,
    tracking: ToolCallTracking,
  ): void {
    this.server.dispatch(binding.chatUri, {
      type: ActionType.ChatBackgroundWorkSet,
      work: {
        kind: BackgroundWorkKind.Subagent,
        id: lane.chatUri,
        label: tracking.title,
        startedAt: new Date(lane.turnStartedAt).toISOString(),
        chat: lane.chatUri,
      },
    });
  }

  /** Whether a subagent runs in the background: its call's turn is over, or
   *  it's a subagent's of one that does. */
  private inBackground(binding: Binding, lane: Lane): boolean {
    const holder = this.laneHolding(binding, lane.spawnedBy!);
    return holder === binding
      ? !!binding.toolCalls.get(lane.spawnedBy!)?.background
      : this.inBackground(binding, holder);
  }

  /** A subagent's work is over: its chat's turn ends, and it's no longer
   *  background work. */
  private endBackground(
    binding: Binding,
    lane: Lane,
    type: ActionType.ChatTurnComplete | ActionType.ChatTurnCancelled,
    failed = false,
  ): void {
    this.endSubagentTurn(binding, lane, type, failed);
    const spawn = binding.toolCalls.get(lane.spawnedBy!);
    if (spawn?.background) {
      spawn.background = false;
      this.server.dispatch(binding.chatUri, {
        type: ActionType.ChatBackgroundWorkRemoved,
        id: lane.chatUri,
      });
    }
  }

  /** A background subagent answered: Chat shows its answer in a turn the
   *  agent's reply to it continues, the one running or one of the agent's
   *  own. Not in a chat something else runs, whose turns are its own. */
  private showBackgroundAnswer(
    binding: Binding,
    lane: Lane,
    tracking: ToolCallTracking,
    update: ToolCallUpdate,
    failed: boolean,
  ): void {
    if (binding.owner) {
      return;
    }
    const { title } = tracking;
    // The turn that waited for it, with nothing of it open: the answer and
    // the agent's reply get a turn of their own. Any other takes it, so a
    // reply to another one isn't cut.
    if (binding.waitingTurn && !openInTurn(binding, binding.turnId)) {
      this.endTurn(binding, ActionType.ChatTurnComplete);
    }
    const turnId =
      binding.turnId ?? this.startAgentTurn(binding, `Message from ${title}`);
    if (!turnId) {
      return;
    }
    const toolCallId = randomUUID();
    this.server.dispatch(binding.chatUri, {
      type: ActionType.ChatToolCallStart,
      turnId,
      toolCallId,
      toolName: "subagent",
      displayName: title,
    });
    this.server.dispatch(binding.chatUri, {
      type: ActionType.ChatToolCallReady,
      turnId,
      toolCallId,
      invocationMessage: title,
      confirmed: ToolCallConfirmationReason.NotNeeded,
    });
    // Claude's subagent ends with no content: its answer is its report.
    const answer =
      this.toolContent(binding, tracking, update.content) ??
      (lane.report
        ? [{ type: ToolResultContentType.Text as const, text: lane.report }]
        : []);
    this.server.dispatch(binding.chatUri, {
      type: ActionType.ChatToolCallComplete,
      turnId,
      toolCallId,
      ...cardMeta(tracking),
      result: {
        success: !failed,
        pastTenseMessage: title,
        content: [...answer, this.subagentLink(lane, tracking)],
        ...(failed && {
          error: { message: failureText(tracking, update) ?? title },
        }),
      },
    });
  }

  /** The agent resumed a subagent whose call is over, e.g. to give it a
   *  background command's result: its chat runs a turn of the new task, and
   *  it's background work again. */
  private resumeSubagent(
    binding: Binding,
    lane: Lane,
    tracking: ToolCallTracking,
    update: ToolCallUpdate,
  ): void {
    if (lane.turnId) {
      return;
    }
    retitle(tracking, update);
    this.subagentTurn(binding, lane);
    if (!binding.replaying) {
      tracking.background = true;
      this.listInBackground(binding, lane, tracking);
    }
  }

  /** A turn for what the agent does on its own, with no prompt of ours
   *  running: once its prompt returned, e.g. answering a background
   *  subagent's result. It ends when the agent's row turns idle, or after
   *  `idleWaitMs` without any of its work and none of its calls running
   *  or asking. Live subagents keep it running, as Chat shows them as work
   *  in progress only then, unless a message is pending: the agent takes a
   *  prompt while they run. None for a chat something else
   *  runs, which Chat only watches, nor while a prompt of ours is out: what
   *  comes then is a cancelled one's tail. */
  private startAgentTurn(
    binding: Binding,
    text = AGENT_TURN_TEXT,
  ): string | undefined {
    const client = this.pool.get(binding.agent.name);
    if (
      binding.run ||
      binding.owner ||
      !binding.sessionId ||
      !client ||
      !this.server.has(binding.chatUri)
    ) {
      return undefined;
    }
    const turnId = randomUUID();
    this.beginTurn(binding, turnId);
    binding.agentTurn = true;
    binding.waitingTurn = text === SUBAGENTS_TURN_TEXT;
    this.server.dispatch(binding.chatUri, {
      type: ActionType.ChatTurnStarted,
      turnId,
      startedAt: new Date().toISOString(),
      message: {
        text,
        origin: { kind: MessageKind.SystemNotification },
      },
    });
    // Not while it asks the user something, a call of it runs, or, with
    // no message waiting, a subagent does.
    const busy = () =>
      binding.turnId === turnId &&
      (openInTurn(binding, turnId) ||
        (!!liveSubagents(binding).length &&
          !this.server.chatState(binding.chatUri)?.queuedMessages?.length));
    const done = (): Promise<void> =>
      this.untilIdle(binding, client, true).then(() =>
        this.idleWaitMs && busy() ? done() : undefined,
      );
    void done().then(() => {
      this.endTurn(binding, ActionType.ChatTurnComplete, turnId);
      this.runPending(binding);
      this.idle(binding);
    });
    this.waitOnRow(binding);
    return turnId;
  }

  /** A short quiet spell would cut short a turn its row ends: the wait
   *  is the long one then. */
  private waitOnRow(binding: Binding): void {
    if (rowEnds(binding)) {
      this.stillWorking(binding);
    }
  }

  /** Chat reads a subagent's state off its chat's catalog entry. */
  private setSubagentStatus(
    binding: Binding,
    lane: Lane,
    status: SessionStatus,
  ): void {
    const changes = { status, modifiedAt: new Date().toISOString() };
    if (lane.summary) {
      lane.summary = { ...lane.summary, ...changes };
    }
    if (this.server.has(binding.sessionUri)) {
      this.server.dispatch(binding.sessionUri, {
        type: ActionType.SessionChatUpdated,
        chat: lane.chatUri,
        changes,
      });
    }
  }

  private startTurn(binding: Binding, text: string): void {
    const turnId = randomUUID();
    this.beginTurn(binding, turnId);
    this.server.dispatch(binding.chatUri, {
      type: ActionType.ChatTurnStarted,
      turnId,
      startedAt: new Date().toISOString(),
      message: { text, origin: { kind: MessageKind.User } },
    });
  }

  /** A cursor the agent announced once it took a user message in: live,
   *  while our prompt of it runs; in a replay, after the message's chunks.
   *  It belongs to that turn, so a truncation keeping the turn before it
   *  rewinds to it. The first one per turn: a steering message gets a
   *  cursor of its own while its turn is still the one it was sent in.
   *  ponytail: so a steered turn can't be rewound to; it'd need the cursor
   *  moved over when `promoteSteered` splits the turn. */
  private rememberRewindCursor(binding: Binding, cursorId: string): void {
    if (binding.replaying) {
      this.flushReplayedUserMessage(binding);
    }
    const turnId = binding.replaying
      ? binding.turnId
      : binding.run?.prompting
        ? binding.run.turnId
        : undefined;
    if (!turnId || binding.turnId !== turnId) {
      return;
    }
    const before =
      this.server.chatState(binding.chatUri)?.turns.at(-1)?.id ?? "";
    binding.rewindCursors ??= new Map();
    if (binding.rewindCursors.get(before)?.turnId !== turnId) {
      binding.rewindCursors.set(before, { turnId, cursorId });
    }
  }

  /** Cuts the agent's history back to the chat's after a truncation that
   *  kept the turns up to `kept`, once the cancelled prompt is over. Where
   *  there's no cursor to go back to (the first turn has none, nor a steered
   *  one) or the agent refuses (e.g. background work runs), it keeps the
   *  dropped turns, as before rewinds. */
  private rewind(binding: Binding, kept: string | undefined): void {
    const shown = new Set(
      this.server.chatState(binding.chatUri)?.turns.map(turn => turn.id),
    );
    const point = binding.rewindCursors?.get(kept ?? "");
    // The dropped turns' cursors go, and the one rewound to.
    binding.rewindCursors?.forEach((_, before) => {
      if (before === (kept ?? "") || (before && !shown.has(before))) {
        binding.rewindCursors!.delete(before);
      }
    });
    const sessionId = binding.sessionId;
    if (!point || !sessionId) {
      if (sessionId) {
        this.output.appendLine(
          `[rewind] ${sessionId}: no cursor to go back to; the agent keeps the dropped turns`,
        );
      }
      return;
    }
    // ponytail: a fixed number of tries; waiting on the session's row going
    // idle would be exact, but rows are what turns wait on.
    const attempt = (client: AgentClient, tries: number) =>
      client
        .rewindSession(sessionId, point.cursorId)
        .then((refused): Promise<string | undefined> | string | undefined =>
          refused === "busy" && tries > 1
            ? delay(this.rewindRetryMs).then(() => attempt(client, tries - 1))
            : refused,
        );
    binding.rewinding = Promise.all([binding.run?.settled, binding.rewinding])
      .then(() => this.connect(binding))
      .then(client => attempt(client, 8))
      .then(refused => {
        if (refused) {
          this.output.appendLine(
            `[rewind] ${sessionId}: the agent refused (${refused}); it keeps the dropped turns`,
          );
        }
      })
      .catch((err: unknown) => {
        this.output.appendLine(
          `[rewind] ${sessionId}: ${describeError(err)}; the agent keeps the dropped turns`,
        );
      });
  }

  /** During history replay a turn's user message can arrive as several
   *  chunks, so the turn is only started once something else follows it. */
  private flushReplayedUserMessage(binding: Binding): void {
    if (binding.pendingUserText === undefined) {
      return;
    }
    this.endTurn(binding, ActionType.ChatTurnComplete);
    this.startTurn(binding, binding.pendingUserText);
    binding.pendingUserText = undefined;
  }

  /** Adds a finished model call to the running turn's usage, which drives
   *  VS Code's live response stats: the token count from the per-model
   *  totals, the speed from `vscode.modelCall`. The turn is our prompt's
   *  once it's sent (before, calls are the cancelled one's), or one the agent
   *  started on its own. */
  private onModelCall(
    binding: Binding,
    sessionId: string,
    call: ModelCall,
  ): void {
    const run = binding.run;
    const turnId = run
      ? run.prompting && run.turnId
      : binding.agentTurn && binding.turnId;
    if (!turnId || binding.turnId !== turnId) {
      return;
    }
    if (run) {
      run.tracked = true;
    }
    if (binding.modelTotals?.turnId !== turnId) {
      binding.modelTotals = { turnId, byModel: new Map() };
    }
    const { byModel } = binding.modelTotals;
    const sum = byModel.get(call.model);
    byModel.set(call.model, {
      model: call.model,
      inputTokens: (sum?.inputTokens ?? 0) + call.inputTokens,
      cachedTokens: (sum?.cachedTokens ?? 0) + call.cachedTokens,
      outputTokens: (sum?.outputTokens ?? 0) + call.outputTokens,
    });
    this.server.dispatch(binding.chatUri, {
      type: ActionType.ChatUsage,
      turnId,
      usage: {
        inputTokens: call.inputTokens,
        outputTokens: call.outputTokens,
        cacheReadTokens: call.cachedTokens,
        model: call.model,
        _meta: {
          turnTokenTotals: [...byModel.values()],
          [MODEL_CALL_META]: {
            schemaVersion: 1,
            sdkSessionId: sessionId,
            eventId: call.id,
            model: call.model,
            durationMs: call.durationMs,
            inputTokens: call.inputTokens,
            outputTokens: call.outputTokens,
            cacheReadTokens: call.cachedTokens,
          },
        },
      },
    });
  }

  private onSessionUpdate(binding: Binding, update: SessionUpdate): void {
    const cursorId = rewindCursorOf(update);
    if (cursorId) {
      this.rememberRewindCursor(binding, cursorId);
      return;
    }
    if (update.sessionUpdate === "user_message_chunk") {
      // Outside replay this is `AgentClient.prompt()` echoing our own prompt
      // — the turn already exists.
      if (binding.replaying && update.content.type === "text") {
        binding.pendingUserText =
          (binding.pendingUserText ?? "") + update.content.text;
      }
      return;
    }
    if (update.sessionUpdate === "available_commands_update") {
      binding.commands = update.availableCommands;
      return;
    }
    if (update.sessionUpdate === "config_option_update") {
      this.rememberOptions(binding, update.configOptions);
      if (binding.primary) {
        this.server.dispatch(binding.sessionUri, {
          type: ActionType.SessionConfigChanged,
          config: configValues(update.configOptions, binding.agent.kind),
        });
      }
      return;
    }
    if (update.sessionUpdate === "usage_update") {
      // ponytail: the gauge is per AHP session, so only the primary chat
      // fills it; a fork's own context isn't shown. VS Code drops a gauge
      // whose values aren't integers or whose limit is 0.
      if (
        !binding.primary ||
        !Number.isInteger(update.used) ||
        !Number.isInteger(update.size) ||
        update.used < 0 ||
        update.size <= 0
      ) {
        return;
      }
      binding.contextUsage = {
        currentTokens: update.used,
        tokenLimit: update.size,
        messagesLength:
          this.server.chatState(binding.chatUri)?.turns.length ?? 0,
      };
      // Before the session channel exists (e.g. during a load), its
      // creation picks the reading up.
      const state = this.server.sessionState(binding.sessionUri);
      if (state) {
        this.server.dispatch(binding.sessionUri, {
          type: ActionType.SessionMetaChanged,
          _meta: { ...state._meta, [CONTEXT_USAGE_META]: binding.contextUsage },
        });
      }
      return;
    }
    if (update.sessionUpdate === "session_info_update") {
      if (update.title) {
        this.setTitle(binding, update.title);
      }
      if (
        binding.replaying &&
        asJetbrainsAirMeta(update._meta).loadReplayEnd === true
      ) {
        this.endReplay(binding);
      }
      return;
    }
    if (binding.replaying) {
      this.flushReplayedUserMessage(binding);
      if (!binding.turnId) {
        this.startTurn(binding, ""); // agent output before any user message
      }
    }
    if (!AGENT_WORK.has(update.sessionUpdate)) {
      return; // ponytail: plan, usage and mode updates aren't mapped yet.
    }
    if (!binding.replaying && binding.run && !binding.run.prompting) {
      return; // the tail of a cancelled prompt
    }
    // With no turn running, a subagent's work still goes to its chat, and
    // the agent's own is a turn it started.
    const call = update as {
      toolCallId?: string;
      _meta?: ToolCallUpdate["_meta"];
    };
    const ofSubagent = this.ofSubagent(binding, call);
    let turnId = binding.turnId;
    if (!turnId && !ofSubagent) {
      if (call.toolCallId && binding.toolCalls.has(call.toolCallId)) {
        return; // a late report of a call whose turn is over
      }
      turnId = this.startAgentTurn(binding);
      if (!turnId) {
        return;
      }
    }
    if (binding.agentTurn && !ofSubagent) {
      this.stillWorking(binding);
    }
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const routed = this.laneOf(binding, update, turnId ?? "");
        if (!routed?.turnId) {
          return;
        }
        const { lane, turnId: laneTurn } = routed;
        if (
          lane === binding &&
          update.sessionUpdate === "agent_message_chunk" &&
          update.messageId
        ) {
          binding.turnMessages.set(laneTurn, update.messageId);
        }
        if (update.messageId && update.messageId !== lane.messageId) {
          lane.messageId = update.messageId;
          lane.markdownPartId = undefined;
          lane.reasoningPartId = undefined;
        }
        if (update.content.type === "text") {
          this.appendText(
            lane,
            laneTurn,
            update.sessionUpdate === "agent_message_chunk",
            update.content.text,
          );
        }
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        const routed = this.laneOf(binding, update, turnId ?? "");
        if (!routed) {
          return;
        }
        const { lane, turnId: laneTurn } = routed;
        const tracking = lane.toolCalls.get(update.toolCallId);
        const spawned =
          lane === binding
            ? binding.subagents?.get(update.toolCallId)
            : undefined;
        if (spawned && tracking?.phase === "done") {
          // A call whose subagent outlives it, or is back.
          if (update.sessionUpdate === "tool_call") {
            this.resumeSubagent(binding, spawned, tracking, update);
          } else {
            this.updateToolCall(binding, lane, laneTurn, update);
          }
          return;
        }
        if (!laneTurn) {
          return;
        }
        if (toolMetaOf(update).handback) {
          this.handBack(binding, lane, laneTurn, update);
          return;
        }
        if (
          update.sessionUpdate === "tool_call" ||
          !lane.toolCalls.has(update.toolCallId)
        ) {
          this.startToolCall(binding, lane, laneTurn, update);
        }
        this.updateToolCall(binding, lane, laneTurn, update);
        // Its subagent's chat runs from when it's given its task.
        const spawn = lane.toolCalls.get(update.toolCallId);
        if (spawn?.subagent?.prompt && spawn.phase !== "done") {
          this.subagentTurn(
            binding,
            binding.subagents?.get(update.toolCallId) ??
              this.addSubagent(binding, update.toolCallId),
          );
        }
        return;
      }
    }
  }

  /** Streams agent text into the turn: consecutive chunks of the same kind
   *  extend one part; switching kinds starts a new one. */
  private appendText(
    lane: Lane,
    turnId: string,
    isMessage: boolean,
    text: string,
  ): void {
    const current = isMessage ? lane.markdownPartId : lane.reasoningPartId;
    const partId = current ?? randomUUID();
    lane.markdownPartId = isMessage ? partId : undefined;
    lane.reasoningPartId = isMessage ? undefined : partId;
    if (current) {
      this.server.dispatch(lane.chatUri, {
        type: isMessage ? ActionType.ChatDelta : ActionType.ChatReasoning,
        turnId,
        partId,
        content: text,
      });
    } else {
      const kind = isMessage
        ? ResponsePartKind.Markdown
        : ResponsePartKind.Reasoning;
      this.server.dispatch(lane.chatUri, {
        type: ActionType.ChatResponsePart,
        turnId,
        part: { kind, id: partId, content: text },
      });
    }
  }

  /** ACP can't tell up front whether a call will need permission, so every
   *  call starts out running; a later permission request moves it back to
   *  pending-confirmation (a legal `toolCallReady` transition). */
  private startToolCall(
    binding: Binding,
    lane: Lane,
    turnId: string,
    call: ToolCallUpdate,
  ): void {
    lane.markdownPartId = undefined;
    lane.reasoningPartId = undefined;
    const tracking: ToolCallTracking = {
      turnId,
      title: "Tool call",
      phase: "running",
    };
    retitle(tracking, call);
    const { title } = tracking;
    lane.toolCalls.set(call.toolCallId, tracking);
    this.server.dispatch(lane.chatUri, {
      type: ActionType.ChatToolCallStart,
      turnId,
      toolCallId: call.toolCallId,
      toolName: toolMetaOf(call).toolName ?? call.kind ?? "other",
      displayName: title,
    });
    this.server.dispatch(lane.chatUri, {
      type: ActionType.ChatToolCallReady,
      turnId,
      toolCallId: call.toolCallId,
      invocationMessage: title,
      ...(tracking.described && { intention: title }),
      ...inputFields(tracking, call.rawInput, true, binding.cwd),
      confirmed: ToolCallConfirmationReason.NotNeeded,
    });
    this.setToolContent(lane, turnId, call);
  }

  private toolContent(
    lane: Lane,
    tracking: ToolCallTracking,
    content: ToolCallContent[] | null | undefined,
  ): ToolResultContent[] | undefined {
    if (!content?.length) {
      return undefined;
    }
    const result = content.flatMap((item): ToolResultContent[] => {
      if (item.type === "content" && item.content.type === "text") {
        const text =
          tracking.kind === "execute"
            ? shellOutput(tracking, item.content.text)
            : item.content.text;
        return text === undefined
          ? []
          : [{ type: ToolResultContentType.Text, text }];
      }
      if (item.type === "diff") {
        const file = pathToFileURL(item.path).href;
        const side = (text: string) => ({
          uri: file,
          content: {
            uri: this.storeContent(lane, text),
            contentType: "text/plain",
          },
        });
        const changes = diffLines(item.oldText ?? "", item.newText);
        const lines = (kind: "added" | "removed") =>
          changes
            .filter(change => change[kind])
            .reduce((sum, change) => sum + (change.count ?? 0), 0);
        const added = lines("added");
        const removed = lines("removed");
        return [
          {
            type: ToolResultContentType.FileEdit,
            // No old text: the file is new.
            ...(typeof item.oldText === "string" && {
              before: side(item.oldText),
            }),
            after: side(item.newText),
            diff: { added, removed },
          },
        ];
      }
      return [];
    });
    // Nothing Chat shows: what it shows already stays.
    return result.length ? result : undefined;
  }

  /** Keeps a diff side for Chat to `resourceRead`, while the chat is open.
   *  Its URI is a hash: a plain path survives Chat's URI round trip, and a
   *  side sent again (each update repeats it) is kept once. */
  private storeContent(lane: Lane, text: string): string {
    const hash = createHash("sha256")
      .update(lane.chatUri)
      .update("\0")
      .update(text)
      .digest("hex");
    const uri = `${CONTENT_SCHEME}:/${hash}`;
    this.contents.set(uri, { chat: lane.chatUri, text });
    return uri;
  }

  private readContent({ uri }: { uri: string }): ResourceReadResult {
    const data = this.contents.get(uri)?.text;
    if (data === undefined) {
      throw new AhpRequestError(AhpErrorCodes.NotFound, `${uri} not found`);
    }
    return { data, encoding: ContentEncoding.Utf8, contentType: "text/plain" };
  }

  private setToolContent(
    lane: Lane,
    turnId: string,
    update: ToolCallUpdate,
  ): void {
    const tracking = lane.toolCalls.get(update.toolCallId);
    const content =
      tracking && this.toolContent(lane, tracking, update.content);
    if (!tracking || !content) {
      return;
    }
    tracking.content = content;
    this.server.dispatch(lane.chatUri, {
      type: ActionType.ChatToolCallContentChanged,
      turnId,
      toolCallId: update.toolCallId,
      content,
    });
  }

  /** Takes an update of a call in `lane`, the binding's chat or one of its
   *  subagents'. */
  private updateToolCall(
    binding: Binding,
    lane: Lane,
    turnId: string,
    update: ToolCallUpdate,
  ): void {
    const tracking = lane.toolCalls.get(update.toolCallId);
    const spawned = binding.subagents?.get(update.toolCallId);
    const ended = update.status === "completed" || update.status === "failed";
    // A subagent that didn't finish: its chat's turn is cancelled, not failed.
    const unfinished = spawned && toolMetaOf(update).unfinished;
    const subagentEnd = unfinished
      ? ActionType.ChatTurnCancelled
      : ActionType.ChatTurnComplete;
    const failed = update.status === "failed" && !unfinished;
    if (
      tracking?.phase === "done" &&
      spawned &&
      (spawned.turnId || tracking.background) &&
      ended
    ) {
      // Its card is over (in the background, or its chat ran on, e.g. after
      // a truncation): only its chat shows the end, and the chat a
      // background one's answer. Its hand-back may have ended its chat's
      // turn already.
      const showAnswer =
        tracking.background && !unfinished && !binding.replaying;
      this.endBackground(binding, spawned, subagentEnd, failed);
      if (showAnswer) {
        this.showBackgroundAnswer(binding, spawned, tracking, update, failed);
      }
      this.waitOnRow(binding); // its last subagent may have ended
      this.idle(binding);
      return;
    }
    if (!tracking || tracking.phase === "done") {
      return;
    }
    retitle(tracking, update);
    if (ended) {
      tracking.phase = "done";
      const content =
        this.toolContent(lane, tracking, update.content) ?? tracking.content;
      // Its subagent is done: Chat links the card to the subagent's chat.
      if (spawned) {
        this.endSubagentTurn(binding, spawned, subagentEnd, failed);
      }
      this.server.dispatch(lane.chatUri, {
        type: ActionType.ChatToolCallComplete,
        turnId,
        toolCallId: update.toolCallId,
        // A shell call it never knew the description of.
        ...cardMeta(tracking),
        result: {
          success: update.status === "completed",
          pastTenseMessage: tracking.title,
          content: spawned
            ? [...(content ?? []), this.subagentLink(spawned, tracking)]
            : content,
          ...(update.status === "failed"
            ? {
                error: {
                  message:
                    (unfinished
                      ? UNFINISHED_SUBAGENT[unfinished]
                      : failureText(tracking, update)) ?? tracking.title,
                },
              }
            : {}),
        },
      });
      if (binding.run) {
        this.promoteSteered(binding, binding.run);
      }
      return;
    }
    if (tracking.phase !== "running") {
      return;
    }
    // Agents that stream a tool's input send it whole in a later update.
    if (update.title || update.rawInput !== undefined) {
      this.server.dispatch(lane.chatUri, {
        type: ActionType.ChatToolCallReady,
        turnId,
        toolCallId: update.toolCallId,
        invocationMessage: tracking.title,
        ...(tracking.described && { intention: tracking.title }),
        ...inputFields(tracking, update.rawInput, false, binding.cwd),
        confirmed: ToolCallConfirmationReason.NotNeeded,
      });
    }
    this.setToolContent(lane, turnId, update);
  }

  /** A subagent's hand-back: its chat shows the report as the subagent's
   *  answer, and its turn ends with it. The call is kept, unshown, so its later
   *  updates, which may not name the subagent, find this chat. */
  private handBack(
    binding: Binding,
    lane: Lane,
    turnId: string,
    update: ToolCallUpdate,
  ): void {
    let tracking = lane.toolCalls.get(update.toolCallId);
    if (!tracking) {
      tracking = { turnId, title: "", phase: "running", handback: {} };
      lane.toolCalls.set(update.toolCallId, tracking);
    }
    const report = toolMetaOf(update).handback?.report;
    // Only a subagent's chat shows its report.
    if (report && lane.spawnedBy && !tracking.handback?.reported) {
      tracking.handback = { reported: true };
      lane.report = report;
      lane.markdownPartId = undefined;
      lane.reasoningPartId = undefined;
      this.appendText(lane, turnId, true, report);
    }
    if (update.status === "completed" || update.status === "failed") {
      tracking.phase = "done";
      if (update.status === "completed" && lane.spawnedBy) {
        this.endSubagentTurn(binding, lane, ActionType.ChatTurnComplete);
      }
    }
  }

  private onPermissionRequest(
    binding: Binding,
    request: {
      requestId: string;
      toolCall: ToolCallUpdate;
      options: PermissionOption[];
    },
  ): void {
    const { toolCall } = request;
    // With no turn running, a subagent asks in its chat, and the agent in a
    // turn it started.
    const turnId =
      binding.turnId ??
      (this.ofSubagent(binding, toolCall) ? "" : this.startAgentTurn(binding));
    // A finished call doesn't ask: one that does is the binding's own.
    const { lane, turnId: laneTurn } = this.laneOf(
      binding,
      toolCall,
      turnId ?? "",
    ) ?? { lane: binding, turnId: turnId ?? "" };
    if (!laneTurn || (binding.run && !binding.run.prompting)) {
      // Nowhere to ask, or a cancelled prompt's, sent before the agent saw
      // the cancel: the agent mustn't wait on it.
      this.pool
        .get(binding.agent.name)
        ?.resolvePermission(request.requestId, null);
      return;
    }
    if (!lane.toolCalls.has(toolCall.toolCallId)) {
      this.startToolCall(binding, lane, laneTurn, toolCall);
    }
    const tracking = lane.toolCalls.get(toolCall.toolCallId)!;
    retitle(tracking, toolCall);
    tracking.phase = "pending";
    tracking.permission = {
      requestId: request.requestId,
      options: request.options,
    };
    this.server.dispatch(lane.chatUri, {
      type: ActionType.ChatToolCallReady,
      turnId: laneTurn,
      toolCallId: toolCall.toolCallId,
      invocationMessage: tracking.title,
      confirmationTitle: tracking.title,
      ...(tracking.described && { intention: tracking.title }),
      ...inputFields(tracking, toolCall.rawInput, true),
      options: request.options.map(option => ({
        id: option.optionId,
        label: option.name,
        kind: option.kind.startsWith("allow")
          ? ConfirmationOptionKind.Approve
          : ConfirmationOptionKind.Deny,
      })),
    });
  }

  /** Asks the agent's form in the running turn, as questions Chat shows
   *  inline. */
  private onElicitationRequest(
    client: AgentClient,
    binding: Binding | undefined,
    request: ElicitationRequestEvent,
  ): void {
    // Asked in a turn the agent started if none runs.
    const turnId = binding && (binding.turnId ?? this.startAgentTurn(binding));
    // None to show it in, or a cancelled prompt's.
    if (!binding || !turnId || (binding.run && !binding.run.prompting)) {
      client.resolveElicitation(request.requestId, { action: "cancel" });
      return;
    }
    this.askInput(binding, request);
  }

  /** Asks in the running turn how to sign the agent in, then signs in: the
   *  agent opens the browser. False if the turn ended meanwhile. */
  private signIn(binding: Binding, run: Run): Promise<boolean> {
    const name = binding.agent.name;
    const live = () => binding.run === run && binding.turnId === run.turnId;
    const notice = (content: string) =>
      this.server.dispatch(binding.chatUri, {
        type: ActionType.ChatResponsePart,
        turnId: run.turnId,
        part: { kind: ResponsePartKind.SystemNotification, content },
      });
    return this.connect(binding).then(client => {
      if (!live()) {
        return false; // e.g. cancelled while the refused request ran
      }
      const methods = client.signInMethods();
      if (!methods.length) {
        throw new Error(`${name} isn't signed in: sign in with its CLI.`);
      }
      return new Promise<CreateElicitationResponse>(answer =>
        this.askInput(binding, {
          requestId: "sign-in", // unused: `answer` takes the answer
          sessionId: binding.sessionId ?? "",
          form: {
            message: `${name} isn't signed in.`,
            questions: [
              {
                key: "method",
                required: true,
                property: {
                  type: "string",
                  title: "Sign in with",
                  oneOf: methods.map(m => ({
                    const: m.id,
                    title: m.name,
                    description: m.description,
                  })),
                },
              },
            ],
          },
          answer,
        }),
      ).then(response => {
        const { method } =
          response.action === "accept" ? asRecord(response.content) : {};
        if (!live()) {
          return false;
        }
        if (typeof method !== "string") {
          notice(`${name} isn't signed in, so your message wasn't sent.`);
          this.endTurn(binding, ActionType.ChatTurnCancelled, run.turnId);
          return false;
        }
        notice(`Finish signing in to ${name} in your browser.`);
        const abort = new AbortController();
        binding.signingIn = abort;
        return client
          .signIn(method, abort.signal)
          .finally(() => {
            if (binding.signingIn === abort) {
              binding.signingIn = undefined;
            }
          })
          .then(
            () => client.authStatus().catch(() => undefined),
            err => {
              if (live()) {
                throw err;
              }
              return null; // stopped with its turn
            },
          )
          .then(status => {
            if (status === null || !live()) {
              return false;
            }
            const account =
              status?.accounts?.find(a => a.active) ?? status?.accounts?.[0];
            const who = account && [
              account.label,
              account.email ?? account.name,
            ];
            notice(
              who
                ? `Signed in to ${name} (${who.filter(Boolean).join(", ")}).`
                : `Signed in to ${name}.`,
            );
            return true;
          });
      });
    });
  }

  private answerInput(
    binding: Binding,
    input: Input,
    response: CreateElicitationResponse,
  ): void {
    if (input.answer) {
      input.answer(response);
    } else {
      this.pool
        .get(binding.agent.name)
        ?.resolveElicitation(input.requestId, response);
    }
  }

  /** Asks a form in the binding's running turn. Each asking has its own id:
   *  Chat cancels the one it stops showing. */
  private askInput(
    binding: Binding,
    request: Input,
    answers?: Record<string, ChatInputAnswer>,
  ): void {
    binding.markdownPartId = undefined;
    binding.reasoningPartId = undefined;
    const id = randomUUID();
    (binding.inputs ??= new Map()).set(id, request);
    this.server.dispatch(binding.chatUri, {
      type: ActionType.ChatInputRequested,
      request: {
        ...inputRequestOf(id, request.form),
        ...(answers && { answers }),
      },
    });
  }

  dispose(): void {
    for (const binding of this.bindings.values()) {
      clearTimeout(binding.followTimer);
    }
    this.server.dispose();
  }
}
