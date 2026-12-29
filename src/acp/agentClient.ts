import {
  client as createClientApp,
  CreateElicitationRequest,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AgentCapabilities,
  type AnyMessage,
  type AnyNotification,
  type AnyRequest,
  type AuthMethod,
  type AuthStatusResponse,
  type ClientContext,
  type CompactionStatus,
  type ContentBlock,
  type CreateElicitationResponse,
  type ForkSessionResponse,
  type LoadSessionResponse,
  type NewSessionResponse,
  type PermissionOption,
  type PromptCapabilities,
  type PromptResponse,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionConfigValueId,
  type SessionId,
  type SessionInfo,
  type SessionUpdate,
  type SetSessionConfigOptionResponse,
  type StopReason,
  type ToolCallUpdate,
  type Usage,
} from "@agentclientprotocol/sdk/unstable";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { isMatching, match, P } from "ts-pattern";
import { Emitter, type Disposable, type Output } from "../shared/events.ts";
import { asRecord } from "../shared/untyped.ts";
import type { AgentConfig } from "./agents/config.ts";
import { KINDS, type AgentKind, type ModelCallEvent } from "./agents/kinds.ts";
import { agentProcessEnv, bridgeEntryPoint } from "./bridges.ts";
import { plainForm, type Form } from "./forms.ts";
import { text, type ToolMeta } from "./toolMeta.ts";

/** Pulls the AIR extension's session-failure title out of a response's
 *  `_meta`, but only when `severity` is "error" — see `prompt()`'s doc
 *  comment for why this needs checking at all. */
const extractAirFailureTitle = (
  meta: { [key: string]: unknown } | null | undefined,
): string | undefined =>
  match(meta)
    .with(
      {
        jetbrains: {
          air: {
            sessionFailure: { severity: "error", title: P.select(P.string) },
          },
        },
      },
      title => title,
    )
    .otherwise(() => undefined);

type CompactionEvent = Extract<
  SessionUpdate,
  { sessionUpdate: "compaction_update" | "compaction_summary_chunk" }
>;

/** ACP compaction updates turned into the "Compact conversation" tool call
 *  claude-agent-acp sends to clients without `session.compaction`, so both
 *  frontends show them as before. We advertise the capability for replay:
 *  without it, a compacted session's history shows the summary as a huge user
 *  message (see the Claude kind's `mapUpdate` for bridges that still do).
 *  `compactions` holds each one's summary so far and error, keyed by session
 *  and compaction id; a missing key means a new compaction. */
const compactionAsToolCall = (
  sessionId: SessionId,
  update: CompactionEvent,
  compactions: Map<string, Compaction>,
): SessionUpdate => {
  const key = `${sessionId}\0${update.compactionId}`;
  const known = compactions.get(key);
  const compaction = updateCompaction(known ?? { summary: "" }, update);
  compactions.set(key, compaction);
  const card = {
    sessionUpdate: known ? "tool_call_update" : "tool_call",
    toolCallId: update.compactionId,
    title: "Compact conversation",
    kind: "think",
    // VS Code Chat only shows a tool call's output when it has input.
    ...(!known && { rawInput: {} }),
    _meta: { acpcode: { toolName: "compact" } satisfies ToolMeta },
  } as const;

  return match<CompactionEvent, SessionUpdate>(update)
    .with({ sessionUpdate: "compaction_summary_chunk" }, () =>
      // The summary so far is only sent with the next compaction update: each
      // chunk resending all of it would grow quadratically.
      known
        ? { sessionUpdate: "tool_call_update", toolCallId: update.compactionId }
        : { ...card, status: "in_progress" },
    )
    .with({ sessionUpdate: "compaction_update" }, ({ status }) => {
      const text = compactionText(status, compaction);
      return {
        ...card,
        // ACP tool calls can't be cancelled.
        status: match(status)
          .with(P.union("in_progress", "completed"), done => done)
          .otherwise(() => "failed" as const),
        content: text
          ? [{ type: "content", content: { type: "text", text } }]
          : [],
      };
    })
    .exhaustive();
};

type Compaction = { summary: string; error?: string };

const blockText = (block: ContentBlock): string =>
  block.type === "text" ? block.text : "";

/** What's known about a compaction after `update`. A compaction update's
 *  `summary` and `error` are patches: absent keeps, null clears. */
const updateCompaction = (
  compaction: Compaction,
  update: CompactionEvent,
): Compaction =>
  match(update)
    .with({ sessionUpdate: "compaction_summary_chunk" }, ({ content }) => ({
      ...compaction,
      summary: compaction.summary + blockText(content),
    }))
    .with({ sessionUpdate: "compaction_update" }, ({ summary, error }) => ({
      summary: summary?.map(blockText).join("") ?? compaction.summary,
      error: error ?? compaction.error,
    }))
    .exhaustive();

const compactionText = (
  status: CompactionStatus,
  { summary, error }: Compaction,
): string =>
  match([status, error])
    .with(["cancelled", P._], () => "Compaction cancelled")
    .with([P._, P.string.minLength(1)], () => `Compaction failed: ${error}`)
    .otherwise(() => summary);

/** The updates of a subagent's session that `foldSubagent` keeps. */
const SUBAGENT_WORK = P.union(
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
);

/** The call that runs a subagent, from its session's id: Claude resumes a
 *  finished subagent (a background one's result arriving) in a session of
 *  its own, `<id>:generation:<n>`, which is still the same subagent. */
const subagentCall = (sessionId: string) =>
  sessionId.replace(/:generation:\d+$/, "");

/** An announcement of a session cursor. We keep only the ones a rewind can
 *  go back to (`rewindCursorOf`); `readSession`'s comes in its answer. */
const isCursorUpdate = (message: AnyMessage): boolean =>
  "method" in message &&
  message.method === methods.client.session.update &&
  asRecord(asRecord(message.params).update).sessionUpdate === "cursor_update";

/** A cursor a rewind can go back to, as the SDK lets it through: its v1
 *  schema has no `rewind` capability and would drop it, so it rides in
 *  `_meta.acpcode` instead. A subagent's cursors aren't its root's. */
const asRewindCursor = (
  message: AnyMessage,
  subagents: Map<string, string>,
): AnyMessage | undefined => {
  const params = asRecord("params" in message ? message.params : undefined);
  const update = asRecord(params.update);
  return typeof params.sessionId === "string" &&
    !subagents.has(params.sessionId) &&
    typeof update.cursorId === "string" &&
    asRecord(update.capabilities).rewind
    ? {
        ...message,
        params: {
          ...params,
          update: {
            sessionUpdate: "cursor_update",
            cursorId: update.cursorId,
            _meta: { acpcode: { rewind: true } },
          },
        },
      }
    : undefined;
};

/** The id of a cursor `rewindSession` takes, from its announcement. */
export const rewindCursorOf = (update: SessionUpdate): string | undefined =>
  update.sessionUpdate === "cursor_update" &&
  asRecord(update._meta?.acpcode).rewind === true
    ? update.cursorId
    : undefined;

/** Why a read from a cursor failed: the history changed under it. */
export const isInvalidCursor = (err: unknown): boolean =>
  err instanceof RequestError && asRecord(err.data).reason === "invalid_cursor";

/** What runs a session the agent refused to write to another process: its
 *  writer guard's `thread_active_writer`. */
export const heldBy = (err: unknown): string | undefined =>
  err instanceof RequestError &&
  asRecord(err.data).reason === "thread_active_writer"
    ? "another Claude Code process"
    : undefined;

/** claude-agent-acp runs each subagent in a session of its own (AIR's
 *  `nativeSubagentSessions`), which we fold back into its root session
 *  before the SDK, which doesn't know AIR's draft, reads it: its launch,
 *  `subagent_spawned`, is the call that runs it, with the subagent's session
 *  id for the call's, and each of its updates and requests names that call as
 *  its parent, as a subagent's own calls do (see `ToolMeta`). Its end,
 *  `subagent_state_update`, completes the call. `subagents` maps each
 *  subagent's session to its root's; `undefined` drops the message. */
const foldSubagent = (
  message: AnyMessage,
  subagents: Map<string, string>,
): AnyMessage | undefined =>
  match(message)
    .with({ method: P.string, params: { sessionId: P.string } }, message =>
      foldSessionMessage(message, message.params as SessionParams, subagents),
    )
    .otherwise(() => message);

type SessionParams = {
  sessionId: string;
  update?: Record<string, unknown>;
  toolCall?: Record<string, unknown>;
};

const foldSessionMessage = (
  message: AnyRequest | AnyNotification,
  params: SessionParams,
  subagents: Map<string, string>,
): AnyMessage | undefined => {
  const { sessionId } = params;
  const rootSessionId = subagents.get(sessionId) ?? sessionId;
  const isUpdate = message.method === methods.client.session.update;
  const isNested = rootSessionId !== sessionId;
  // A subagent's subagent runs from a call of its parent's; a root's own
  // subagent (its spawn and end) has none.
  const under = (call: Record<string, unknown>, meta: ToolMeta = {}) => {
    const _meta = asRecord(call._meta);
    return {
      ...call,
      _meta: {
        ..._meta,
        acpcode: {
          ...asRecord(_meta.acpcode),
          ...meta,
          ...(isNested && { parentToolCallId: subagentCall(sessionId) }),
        },
      },
    };
  };
  const folded = (changes: object): AnyMessage => ({
    ...message,
    params: { ...params, sessionId: rootSessionId, ...changes },
  });
  const spawned = P.select(P.string.minLength(1));

  return (
    match({ isUpdate, isNested, update: params.update ?? {} })
      .with(
        {
          update: {
            sessionUpdate: "subagent_spawned",
            subagentSessionId: spawned,
          },
        },
        (id, { update }) => {
          subagents.set(id, rootSessionId);
          // A replayed one has only its task.
          const prompt = text(update.prompt) ?? text(update.task);
          return folded({
            update: under(
              {
                sessionUpdate: "tool_call",
                toolCallId: subagentCall(id),
                title: text(update.name) ?? "Subagent",
                kind: "think",
                status: "in_progress",
                // VS Code Chat only shows a tool call's output when it has input.
                rawInput: { prompt },
              },
              { toolName: "Agent", subagent: { prompt } },
            ),
          });
        },
      )
      .with(
        {
          update: {
            sessionUpdate: "subagent_state_update",
            subagentSessionId: spawned,
          },
        },
        (id, { update }) => {
          // Ended for good: AIR's draft sends no more of it.
          subagents.delete(id);
          const { state } = update;
          return folded({
            update: under(
              {
                sessionUpdate: "tool_call_update",
                toolCallId: subagentCall(id),
                status: state === "completed" ? "completed" : "failed",
              },
              state === "cancelled" || state === "disconnected"
                ? { unfinished: state }
                : {},
            ),
          });
        },
      )
      .with({ isNested: false }, () => message)
      // A permission request's call; a form needs no more.
      .with({ isUpdate: false }, () =>
        folded(params.toolCall ? { toolCall: under(params.toolCall) } : {}),
      )
      // Only what it does: its settings, usage and commands aren't its root's,
      // and a replayed one's task starts its chat already.
      .with({ update: { sessionUpdate: SUBAGENT_WORK } }, ({ update }) =>
        folded({ update: under(update) }),
      )
      .otherwise(() => undefined)
  );
};

export type ConnectionState = {
  state: "connecting" | "connected" | "error";
  error?: string;
};
/** `_session/list/changes`: rows that changed, and ids that are gone. */
export interface SessionListChanges {
  sessions: SessionInfo[];
  removed: string[];
}

const isSessionListChanges = isMatching({
  sessions: P.array({ sessionId: P.string, cwd: P.string }),
  removed: P.array(P.string),
});

export type SessionUpdateEvent = {
  sessionId: SessionId;
  update: SessionUpdate;
};
export type PermissionRequestEvent = {
  requestId: string;
  sessionId: SessionId;
  toolCall: ToolCallUpdate;
  options: PermissionOption[];
};
/** A form the agent asks the user to fill in (ACP elicitation), for a
 *  session; answer with `resolveElicitation`. */
export type ElicitationRequestEvent = {
  requestId: string;
  sessionId: SessionId;
  form: Form;
};

/** A way of signing in that the agent offers and this client can run. */
export interface SignInMethod {
  id: string;
  name: string;
  description?: string;
}

/** One file or image sent with a prompt: `uri` when it has a path the agent
 *  can read itself, else `data` (base64). `line`/`endLine` (1-based,
 *  `endLine` only past `line`) narrow it to an editor selection. */
export interface Attachment {
  name: string;
  mimeType?: string;
  uri?: string;
  data?: string;
  line?: number;
  endLine?: number;
}

export type SteeringResponse =
  | { outcome: "injected" }
  | { outcome: "startedNewTurn" }
  | { outcome: "promptRequired"; reason: "noRunningTurn" }
  | { outcome: "failed" };

/** The output a call's `rawOutput` holds that its content doesn't: codex's
 *  command output and MCP tool results (or errors). Not any other `rawOutput` — Claude's
 *  repeats what its content shows, or says less (an edit's diff stays). */
const rawOutputText = (raw: unknown): string | undefined => {
  const { formatted_output: output, result, error } = asRecord(raw);
  if (typeof output === "string") {
    return output || undefined;
  }
  const blocks = asRecord(result).content;
  const text = Array.isArray(blocks)
    ? blocks
        .flatMap(block => (typeof block?.text === "string" ? [block.text] : []))
        .join("\n")
    : "";
  const message = asRecord(error).message;
  return text || (typeof message === "string" && message) || undefined;
};

/** A `_meta` delta's chunk: `{ data }`. */
const deltaData = (delta: unknown): string | undefined => {
  const data = asRecord(delta).data;
  return typeof data === "string" ? data : undefined;
};

/** A call's update with its output as plain text content every consumer
 *  shows: its `_meta.terminal_output_delta` chunks (codex's command output),
 *  else its `rawOutput`, else its `_meta.mcp_output_delta` progress (what a
 *  codex MCP tool says while it runs, until its result). `toolOutput` holds
 *  each running call's output so far, keyed by session and call: an update
 *  carries only its own chunk. */
export const normalizeToolCallOutput = <T extends ToolCallUpdate>(
  sessionId: SessionId,
  update: T,
  toolOutput: Map<string, string>,
): T => {
  const key = JSON.stringify([sessionId, update.toolCallId]);
  const progressKey = JSON.stringify([sessionId, update.toolCallId, "mcp"]);
  const meta = update._meta as Record<string, unknown> | null | undefined;
  let terminal = toolOutput.get(key);
  const chunk = deltaData(meta?.terminal_output_delta);
  if (chunk !== undefined) {
    terminal = (terminal ?? "") + chunk;
    toolOutput.set(key, terminal);
  }
  let progress = toolOutput.get(progressKey);
  const line = deltaData(meta?.mcp_output_delta);
  if (line) {
    progress = progress ? `${progress}\n${line}` : line;
    toolOutput.set(progressKey, progress);
  }

  const shown = update.content?.some(item => item.type === "content");
  const text =
    terminal ??
    (shown ? undefined : (rawOutputText(update.rawOutput) ?? progress));
  // ponytail: each chunk resends the whole output so far, O(n²) for a long
  // log in small chunks; batch chunks per tick if big outputs lag.
  const content: T["content"] =
    text === undefined
      ? update.content
      : [
          ...(update.content ?? []).filter(item => item.type !== "terminal"),
          { type: "content", content: { type: "text", text } },
        ];

  if (update.status === "completed" || update.status === "failed") {
    toolOutput.delete(key);
    toolOutput.delete(progressKey);
  }
  return content === update.content ? update : { ...update, content };
};

/** `RequestError`'s `message` is often just the generic JSON-RPC category
 *  (e.g. "Internal error") — the agent-specific detail, when present, is in
 *  `.data`, which `String(err)` drops entirely. An *uncaught* exception in the
 *  bridge's request handler (as opposed to one it deliberately throws as a
 *  `RequestError` with its own message) gets wrapped by the ACP SDK itself as
 *  `internalError({ details: <original message> })` — unwrap that shape
 *  directly instead of dumping raw JSON at the user. */
export const describeError = (err: unknown): string => {
  if (err instanceof RequestError) {
    const data = err.data;
    if (
      data &&
      typeof data === "object" &&
      "details" in data &&
      typeof data.details === "string"
    ) {
      return data.details;
    }
    const detail = data !== undefined ? ` ${JSON.stringify(data)}` : "";
    return `${err.message}${detail}`;
  }
  return err instanceof Error ? err.message : String(err);
};

const isTextual = (mimeType: string | undefined): boolean =>
  !mimeType || /^text\/|[+/](json|xml|yaml|javascript)$/.test(mimeType);

/** One live ACP connection to an agent's bridge subprocess. Owns the child
 *  process and the session lifecycle; consumers (the AHP host) subscribe
 *  to its events rather than the client knowing
 *  about any particular UI's message shape. */
export class AgentClient implements Disposable {
  /** See `normalizeToolCallOutput`.
   *  ponytail: a call that never ends (agent crash, disconnect) keeps its
   *  output here, as `compactions` keeps theirs; clear both in
   *  `disconnectChild` if a long-lived client grows. */
  private readonly toolOutput = new Map<string, string>();
  private child?: ChildProcessWithoutNullStreams;
  private agent?: ClientContext;
  // Set in `connect()`.
  private kind?: AgentKind;
  private readonly pendingPermissions = new Map<
    string,
    {
      sessionId: SessionId;
      resolve: (response: RequestPermissionResponse) => void;
    }
  >();
  private readonly pendingElicitations = new Map<
    string,
    {
      sessionId: SessionId;
      resolve: (response: CreateElicitationResponse) => void;
    }
  >();
  private readonly output: Output;
  private permissionCounter = 0;
  private elicitationCounter = 0;
  /** See `compactionAsToolCall`. */
  // ponytail: kept for the connection's lifetime, a few KB per compaction.
  private readonly compactions = new Map<string, Compaction>();
  /** See `foldSubagent`. */
  // ponytail: kept for the connection's lifetime, an id pair per subagent.
  private readonly subagents = new Map<string, string>();
  private readonly cwd: string;
  private readonly elicitation: boolean;
  // Advertised via InitializeResponse._meta.steering.supported (the agreed
  // ACP steering wire protocol, "_session/steering" — not yet a built-in
  // method in the SDK's schema, called through the generic request() escape
  // hatch).
  private steeringSupported = false;
  // From InitializeResponse.agentCapabilities.promptCapabilities — `text` and
  // `resource_link` are baseline (every agent MUST accept them per the ACP
  // spec), everything else needs this check before it's safe to send.
  private promptCapabilities: PromptCapabilities = {};
  /** What the agent advertised in `initialize`; ACP's optional session
   *  methods are only called when it did. */
  private agentCapabilities: AgentCapabilities = {};
  /** `_meta.jetbrains.air.capabilities` the bridge advertised back, e.g.
   *  `sessionIndex` once we've declared it. */
  private airCapabilities = new Set<string>();
  /** The agent offers `_session/read` (see `readSession`). */
  private sessionReads = false;
  /** The sign-ins the agent offers (ACP `authMethods`). */
  private authMethods: AuthMethod[] = [];
  /** How the bridge was started: a terminal sign-in reruns it. */
  private launch?: { entryPoint: string; env: NodeJS.ProcessEnv };

  private readonly connectionStateEmitter = new Emitter<ConnectionState>();
  private readonly sessionUpdateEmitter = new Emitter<SessionUpdateEvent>();
  private readonly permissionRequestEmitter =
    new Emitter<PermissionRequestEvent>();
  private readonly elicitationRequestEmitter =
    new Emitter<ElicitationRequestEvent>();

  readonly onConnectionStateChanged = this.connectionStateEmitter.event;
  readonly onSessionUpdate = this.sessionUpdateEmitter.event;
  private readonly sessionListChangesEmitter =
    new Emitter<SessionListChanges>();
  /** Pushed rows of the lists subscribed with `subscribeSessionList`. */
  readonly onSessionListChanges = this.sessionListChangesEmitter.event;
  readonly onPermissionRequest = this.permissionRequestEmitter.event;
  /** Only with `elicitation` on; see the constructor. */
  readonly onElicitationRequest = this.elicitationRequestEmitter.event;
  private readonly modelCallEmitter = new Emitter<ModelCallEvent>();
  /** The main agent's model calls, for an agent whose kind reports
   *  them (see `AgentKind.modelCalls`). */
  readonly onModelCall = this.modelCallEmitter.event;

  /** `elicitation`: tell the agent it can ask the user to fill in forms,
   *  for a frontend that answers `onElicitationRequest`. The agent waits for
   *  each answer. */
  constructor(
    cwd: string,
    output: Output,
    options: { elicitation?: boolean } = {},
  ) {
    this.cwd = cwd;
    this.output = output;
    this.elicitation = options.elicitation ?? false;
  }

  /** Spawns the agent's bridge, installing it first if needed (see
   *  `bridgeEntryPoint`); `entryPoint` overrides which bridge install. */
  async connect(agent: AgentConfig, entryPoint?: string): Promise<void> {
    this.disconnectChild();
    this.kind = KINDS[agent.kind];
    this.connectionStateEmitter.fire({ state: "connecting" });

    let env: NodeJS.ProcessEnv;
    try {
      env = { ...agentProcessEnv(agent), ELECTRON_RUN_AS_NODE: "1" };
      entryPoint ??= await bridgeEntryPoint(agent.kind);
    } catch (err) {
      this.connectionStateEmitter.fire({ state: "error", error: String(err) });
      throw err;
    }
    this.output.appendLine(`[acpcode] Bridge: ${entryPoint}`);
    this.launch = { entryPoint, env };
    const child = spawn(process.execPath, [entryPoint], {
      cwd: this.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"] as const,
    });
    this.child = child;
    child.stderr.on("data", (chunk: Buffer) =>
      this.output.append(chunk.toString()),
    );
    child.on("error", err =>
      this.connectionStateEmitter.fire({ state: "error", error: String(err) }),
    );
    child.on("exit", (code, signal) => {
      if (this.child === child) {
        this.child = undefined;
        this.agent = undefined;
      }
      if (code !== 0 && code !== null) {
        this.connectionStateEmitter.fire({
          state: "error",
          error: `agent bridge exited (code ${code}, signal ${signal ?? "none"})`,
        });
      }
    });

    const input = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
    const output = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
    const raw = ndJsonStream(input, output);
    const stream = {
      writable: raw.writable,
      readable: raw.readable.pipeThrough(
        new TransformStream<AnyMessage, AnyMessage>({
          transform: (message, out) => {
            const folded = isCursorUpdate(message)
              ? asRewindCursor(message, this.subagents)
              : foldSubagent(message, this.subagents);
            if (folded) {
              out.enqueue(folded);
            }
          },
        }),
      ),
    };

    const app = createClientApp({ name: "acpcode" })
      .onRequest(
        methods.client.session.requestPermission,
        ctx =>
          new Promise<RequestPermissionResponse>(resolve => {
            const requestId = `perm-${++this.permissionCounter}`;
            this.pendingPermissions.set(requestId, {
              sessionId: ctx.params.sessionId,
              resolve,
            });
            ctx.signal.addEventListener("abort", () => {
              if (this.pendingPermissions.delete(requestId)) {
                resolve({ outcome: { outcome: "cancelled" } });
              }
            });
            this.permissionRequestEmitter.fire({
              requestId,
              sessionId: ctx.params.sessionId,
              toolCall: this.mapToolCall(ctx.params.toolCall),
              options: ctx.params.options,
            });
          }),
      )
      .onNotification(
        "_session/list/changes",
        {
          parse: params => {
            if (!isSessionListChanges(params)) {
              throw RequestError.invalidParams(params);
            }
            return params;
          },
        },
        ctx => this.sessionListChangesEmitter.fire(ctx.params),
      )
      .onNotification(methods.client.session.update, ctx => {
        const { sessionId } = ctx.params;
        const update =
          ctx.params.update.sessionUpdate === "tool_call" ||
          ctx.params.update.sessionUpdate === "tool_call_update"
            ? normalizeToolCallOutput(
                sessionId,
                ctx.params.update,
                this.toolOutput,
              )
            : ctx.params.update;
        this.sessionUpdateEmitter.fire({
          sessionId,
          update:
            update.sessionUpdate === "compaction_update" ||
            update.sessionUpdate === "compaction_summary_chunk"
              ? compactionAsToolCall(sessionId, update, this.compactions)
              : (this.kind?.mapUpdate?.(update) ?? update),
        });
      })
      // After `session/update`: the SDK passes each incoming message down its
      // handlers in order, an await each, while answers settle at once; a
      // prompt's last update must still beat its answer.
      .onRequest(methods.client.elicitation.create, ctx => {
        const request = ctx.params;
        // Only forms are advertised; a request outside a session (e.g. one
        // tied to a pending `session/new`) has no chat to show it in.
        if (
          !CreateElicitationRequest.isForm(request) ||
          !("sessionId" in request)
        ) {
          return { action: "decline" };
        }
        return new Promise<CreateElicitationResponse>(resolve => {
          const requestId = `elicit-${++this.elicitationCounter}`;
          this.pendingElicitations.set(requestId, {
            sessionId: request.sessionId,
            resolve,
          });
          ctx.signal.addEventListener("abort", () =>
            this.resolveElicitation(requestId, { action: "cancel" }),
          );
          this.elicitationRequestEmitter.fire({
            requestId,
            sessionId: request.sessionId,
            form: (this.kind?.formOf ?? plainForm)({
              message: request.message,
              requestedSchema: request.requestedSchema,
              _meta: request._meta,
            }),
          });
        });
      });

    const modelCalls = this.kind?.modelCalls;
    if (modelCalls) {
      const track = modelCalls.tracker();
      app.onNotification(
        modelCalls.method,
        { parse: params => params },
        ctx => {
          const event = track(ctx.params);
          if (event) {
            this.modelCallEmitter.fire(event);
          }
        },
      );
    }

    const connection = app.connect(stream);
    this.agent = connection.agent;

    try {
      const response = await this.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        // Unlocks the "AIR" session-failure extension (claude-agent-acp's
        // session-failure-extension.js): without declaring this, the bridge
        // silently drops connection/retry status (e.g. "Retrying Claude,
        // attempt 2 of 10") instead of sending it as a session_info_update.
        clientCapabilities: {
          // See `compactionAsToolCall`. `cursors` gets `readSession` its
          // cursor, and the cursors `rewindSession` takes (see `connect`).
          session: { compaction: {}, cursors: {} },
          // We rerun the bridge with the method's args (see `signIn`).
          auth: { terminal: true },
          ...(this.elicitation && { elicitation: { form: {} } }),
          _meta: {
            terminal_output_delta: true,
            jetbrains: {
              air: {
                version: 1,
                // sessionIndex: session/list rows carry `_meta.jetbrains.air`
                // (forkedFrom, lastPromptAt, model, state, archived) and
                // the bridge offers rename/archive/list-change methods.
                // loadReplayEnd: a load says when its history has replayed,
                // ahead of answering (which also waits for Claude to start).
                // nativeSubagentSessions: each subagent runs in a session of
                // its own, replayed with its parent's (see `foldSubagent`).
                // backgroundSubagents: a prompt returns at the agent's answer
                // while its background subagents run on, instead of after
                // them; their work comes after it.
                // sessionWriterGuard: a load, resume or prompt of a session
                // another Claude process holds is refused (see `heldBy`),
                // rather than making a second writer of its transcript.
                // sessionRewind: `_session/rewind` cuts the session's history
                // back to a cursor (see `rewindSession`). v1 has no
                // `session/rewind` since SDK 2.16; both bridges take this.
                capabilities: [
                  "sessionFailure",
                  "sessionIndex",
                  "loadReplayEnd",
                  "nativeSubagentSessions",
                  "backgroundSubagents",
                  "sessionWriterGuard",
                  "sessionRewind",
                ],
              },
            },
          },
        },
        clientInfo: { name: "acpcode", version: "0.0.1" },
      });
      // An agent that can't speak the requested version answers with the
      // latest one it does speak.
      if (response.protocolVersion !== PROTOCOL_VERSION) {
        this.disconnectChild();
        throw new Error(
          `the agent bridge speaks ACP protocol v${response.protocolVersion}, ACP Code needs v${PROTOCOL_VERSION}`,
        );
      }
      this.steeringSupported = isMatching(
        { steering: { supported: true } },
        response._meta,
      );
      this.agentCapabilities = response.agentCapabilities ?? {};
      this.promptCapabilities =
        response.agentCapabilities?.promptCapabilities ?? {};
      this.airCapabilities = new Set(
        match(response._meta)
          .with(
            {
              jetbrains: { air: { capabilities: P.select(P.array(P.string)) } },
            },
            capabilities => capabilities,
          )
          .otherwise(() => []),
      );
      this.sessionReads =
        asRecord(response._meta?.sessionRead).supported === true;
      this.authMethods = response.authMethods ?? [];
      this.connectionStateEmitter.fire({ state: "connected" });
    } catch (err) {
      this.connectionStateEmitter.fire({ state: "error", error: String(err) });
      throw err;
    }
  }

  /** ACP: a client MUST NOT call an optional method the agent didn't
   *  advertise — fails here instead. */
  private requireCapability = (method: string, advertised: unknown): void => {
    if (!advertised) {
      throw new Error(`the agent doesn't support ${method}`);
    }
  };

  /** `additionalDirectories`, for an agent that takes them. */
  private directories(additionalDirectories: string[] | undefined): {
    additionalDirectories?: string[];
  } {
    return additionalDirectories?.length &&
      this.agentCapabilities.sessionCapabilities?.additionalDirectories
      ? { additionalDirectories }
      : {};
  }

  /** A throwaway connection to a freshly installed bridge; see `BridgeProbe`. */
  static probe = async (
    agent: AgentConfig,
    entryPoint: string,
    cwd: string,
    output: Output,
  ): Promise<void> => {
    const client = new AgentClient(cwd, output);
    try {
      await client.connect(agent, entryPoint);
    } finally {
      client.disconnectChild();
    }
  };

  /** The sign-ins `signIn` can run: not those that need a key or gateway
   *  settings from the user. */
  signInMethods(): SignInMethod[] {
    return this.runnableAuthMethods().map(m => ({
      id: m.id,
      name: m.name,
      ...(m.description && { description: m.description }),
    }));
  }

  private runnableAuthMethods(): AuthMethod[] {
    return this.authMethods.filter(
      m => !m._meta?.["api-key"] && !m._meta?.gateway,
    );
  }

  /** Runs one of `signInMethods`: a terminal one reruns the bridge with its
   *  args (a zero exit is a sign-in), any other is the agent's own
   *  `authenticate`. Both open the browser themselves. */
  signIn(methodId: string, signal: AbortSignal): Promise<void> {
    const method = this.runnableAuthMethods().find(m => m.id === methodId);
    if (!method || !this.launch) {
      return Promise.reject(new Error(`no sign-in method ${methodId}`));
    }
    if (!("type" in method) || method.type !== "terminal") {
      return this.requireAgent()
        .request(
          methods.agent.authenticate,
          { methodId },
          { cancellationSignal: signal, stopWaitingOnCancel: true },
        )
        .then(() => undefined);
    }
    const { entryPoint, env } = this.launch;
    return new Promise((resolve, reject) => {
      // ponytail: no input, so a sign-in that asks for a pasted code (the
      // browser didn't open, e.g. a remote host) waits until cancelled.
      const child = spawn(
        process.execPath,
        [entryPoint, ...(method.args ?? [])],
        {
          cwd: this.cwd,
          env: { ...env, ...method.env },
          stdio: ["ignore", "pipe", "pipe"],
          signal,
        },
      );
      // Only the last line says why it failed.
      let lastLine = "";
      const collect = (chunk: Buffer) => {
        const text = chunk.toString();
        this.output.append(text);
        lastLine = text.trim().split("\n").at(-1) || lastLine;
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      child.on("error", reject);
      child.on("close", code =>
        code === 0
          ? resolve()
          : reject(
              new Error(
                `${method.name} sign-in failed: ${lastLine || `exit ${code}`}`,
              ),
            ),
      );
    });
  }

  /** Who the agent is signed in as, for an agent that says. */
  authStatus(): Promise<AuthStatusResponse | undefined> {
    // A rejection, not a throw, should the connection be gone.
    return Promise.resolve().then(() =>
      this.agentCapabilities.auth?.status
        ? this.requireAgent().request(methods.agent.auth.status, {})
        : undefined,
    );
  }

  /** Whether session/list rows carry the index metadata, and the
   *  `_session/*` methods below exist. */
  canIndexSessions(): boolean {
    return this.airCapabilities.has("sessionIndex");
  }

  /** ACP's `session/set_title` where the agent advertises it, else the
   *  session index's `_session/rename`, which it replaces. */
  async renameSession(sessionId: SessionId, title: string): Promise<void> {
    await this.requireAgent().request(
      this.agentCapabilities.sessionCapabilities?.title
        ? methods.agent.session.setTitle
        : "_session/rename",
      { sessionId, title },
    );
  }

  /** ACP's `session/archive` / `session/unarchive` where the agent advertises
   *  them, else the session index's `_session/*` ones. */
  async archiveSession(sessionId: SessionId, archived: boolean): Promise<void> {
    const standard = this.agentCapabilities.sessionCapabilities?.archive;
    await this.requireAgent().request(
      archived
        ? standard
          ? methods.agent.session.archive
          : "_session/archive"
        : standard
          ? methods.agent.session.unarchive
          : "_session/unarchive",
      { sessionId },
    );
  }

  /** Starts pushing `onSessionListChanges` for the sessions of `cwd`. */
  async subscribeSessionList(cwd: string): Promise<string> {
    const response = await this.requireAgent().request<{
      subscriptionId: string;
    }>("_session/list/subscribe", { cwd });
    return response.subscriptionId;
  }

  canSteer(): boolean {
    return this.steeringSupported;
  }

  /** Whether a pathless image attachment (pasted clipboard bytes, no source
   *  file) can be sent as an inline `image` content block. A file attachment,
   *  or an image that DOES have a source `uri`, never needs this — those fall
   *  back to `resource_link`, which every agent accepts. */
  canSendImages(): boolean {
    return !!this.promptCapabilities.image;
  }

  private requireAgent(): ClientContext {
    if (!this.agent) {
      throw new Error("Not connected to an agent");
    }
    return this.agent;
  }

  /** `cwd` filters to that project directory (and its git worktrees); omit
   *  it to list sessions across every project the agent knows about. */
  async listSessions(
    cwd?: string,
    includeArchived = false,
  ): Promise<SessionInfo[]> {
    // The bridge pages its list (at most 200 rows a page with its session
    // index, see `sessionIndex` below).
    this.requireCapability(
      "session/list",
      this.agentCapabilities.sessionCapabilities?.list,
    );
    const page = (
      cursor: string | undefined,
      seen: Set<string>,
    ): Promise<SessionInfo[]> =>
      this.requireAgent()
        .request(methods.agent.session.list, {
          ...(cwd ? { cwd } : {}),
          ...(cursor ? { cursor } : {}),
          // Archived rows come too when asked (flagged in `_meta`); the index
          // lists 50 rows a page unless told otherwise.
          _meta: {
            jetbrains: {
              air: {
                list: {
                  limit: 200,
                  ...(includeArchived && { archived: "all" }),
                },
              },
            },
          },
        })
        .then(response => {
          const next = response.nextCursor ?? undefined;
          // A repeated cursor would loop.
          return next && !seen.has(next)
            ? page(next, seen.add(next)).then(rest => [
                ...response.sessions,
                ...rest,
              ])
            : response.sessions;
        });
    return page(undefined, new Set([""]));
  }

  /** A session request's `_meta`: the kind's ask for model calls, and
   *  `extra`. */
  private sessionMeta(extra?: Record<string, unknown>): {
    _meta?: Record<string, unknown>;
  } {
    const _meta = { ...this.kind?.modelCalls?.sessionMeta, ...extra };
    return Object.keys(_meta).length ? { _meta } : {};
  }

  async newSession(
    cwd?: string,
    additionalDirectories?: string[],
  ): Promise<NewSessionResponse> {
    return this.requireAgent().request<NewSessionResponse>(
      methods.agent.session.new,
      {
        ...this.sessionMeta(),
        cwd: cwd ?? this.cwd,
        mcpServers: [],
        ...this.directories(additionalDirectories),
      },
    );
  }

  /** Re-applies a live session's directory set: the bridge rebuilds the
   *  session (keeping its history and permission mode) when it differs from
   *  the one it runs with, which is how `/add-dir` takes effect. Also
   *  makes a session live without replaying its history. Resolves to the
   *  session's config options, if the agent sent them. */
  async resumeSession(
    sessionId: SessionId,
    cwd: string,
    additionalDirectories: string[],
  ): Promise<SessionConfigOption[] | undefined> {
    this.requireCapability(
      "session/resume",
      this.agentCapabilities.sessionCapabilities?.resume,
    );
    const response = await this.requireAgent().request(
      methods.agent.session.resume,
      {
        ...this.sessionMeta(),
        sessionId,
        cwd,
        mcpServers: [],
        // Sent even when empty: that drops the ones the session had.
        ...(this.agentCapabilities.sessionCapabilities
          ?.additionalDirectories && { additionalDirectories }),
      },
    );
    return response.configOptions ?? undefined;
  }

  canCloseSessions(): boolean {
    return !!this.agentCapabilities.sessionCapabilities?.close;
  }

  /** Unloads a session from the agent. claude-agent-acp ends its Claude
   *  process, which lets other clients (a terminal, the Claude agents view)
   *  continue the session; loading it again brings it back here. */
  closeSession(sessionId: SessionId): Promise<void> {
    this.requireCapability(
      "session/close",
      this.agentCapabilities.sessionCapabilities?.close,
    );
    return this.requireAgent()
      .request(methods.agent.session.close, { sessionId })
      .then(() => undefined);
  }

  async deleteSession(sessionId: SessionId): Promise<void> {
    this.requireCapability(
      "session/delete",
      this.agentCapabilities.sessionCapabilities?.delete,
    );
    await this.requireAgent().request(methods.agent.session.delete, {
      sessionId,
    });
  }

  /** Loads (and replays the history of) a session on this connection. Replay
   *  arrives as ordinary `onSessionUpdate` events scoped to `sessionId`.
   *
   *  `cwd` must be the session's own recorded working directory (from its
   *  `SessionInfo.cwd`), not this connection's spawn cwd — the bridge uses it
   *  to locate the session's on-disk transcript (organized per-project), and
   *  a mismatch fails with "Resource not found" even though the session is
   *  real. Falls back to this connection's cwd for the case where a session
   *  is known to live there already (e.g. one just created on it). */
  async loadSession(
    sessionId: SessionId,
    cwd?: string,
    additionalDirectories?: string[],
  ): Promise<LoadSessionResponse | void> {
    this.requireCapability("session/load", this.agentCapabilities.loadSession);
    return this.requireAgent().request<LoadSessionResponse | void>(
      methods.agent.session.load,
      {
        ...this.sessionMeta(),
        sessionId,
        cwd: cwd ?? this.cwd,
        mcpServers: [],
        ...this.directories(additionalDirectories),
      },
    );
  }

  canReadSessions(): boolean {
    return this.sessionReads;
  }

  /** Cuts a session's history back to `cursorId` (from `rewindCursorOf`):
   *  the user message after it and everything since are gone, in the same
   *  session. Answers why the agent left the history as it was (`busy`,
   *  `backgroundWork`, ...), if it did. Sends nothing to replay. */
  rewindSession(
    sessionId: SessionId,
    cursorId: string,
  ): Promise<string | undefined> {
    return this.airCapabilities.has("sessionRewind")
      ? this.requireAgent()
          .request<{ rewound?: boolean; reason?: string }>("_session/rewind", {
            sessionId,
            cursorId,
          })
          .then(({ rewound, reason }) =>
            rewound ? undefined : (reason ?? "refused"),
          )
      : Promise.resolve("unsupported");
  }

  /** Replays a session's history without loading it, as `loadSession` would:
   *  for one another process runs, which a load would make a second writer
   *  of. From `cursor`, a read replays only what was added since the read
   *  that answered it. Fails with `isInvalidCursor` once the history changed
   *  other than by additions (a rewind, a compaction). */
  async readSession(
    sessionId: SessionId,
    cwd?: string,
    cursor?: string,
  ): Promise<{ cursorId?: string }> {
    return this.requireAgent().request<{ cursorId?: string }>("_session/read", {
      sessionId,
      cwd: cwd ?? this.cwd,
      replayFrom: cursor
        ? { type: "cursor", cursorId: cursor }
        : { type: "start" },
    });
  }

  /** Forks a session: resumes its history under a *new* session id instead of
   *  the original one. The only available fallback when `loadSession` fails
   *  because the original is currently owned by a live `claude --bg`
   *  background-agent process elsewhere — ACP has no way to attach to that
   *  process, only to branch off a copy of its history. */
  async forkSession(
    sessionId: SessionId,
    cwd?: string,
    options: { additionalDirectories?: string[]; atMessageId?: string } = {},
  ): Promise<ForkSessionResponse> {
    const { additionalDirectories, atMessageId } = options;
    this.requireCapability(
      "session/fork",
      this.agentCapabilities.sessionCapabilities?.fork,
    );
    return this.requireAgent().request<ForkSessionResponse>(
      methods.agent.session.fork,
      {
        sessionId,
        cwd: cwd ?? this.cwd,
        mcpServers: [],
        ...this.directories(additionalDirectories),
        // claude-agent-acp's fork point (its AIR extension): copy the history
        // up to this message instead of all of it.
        ...this.sessionMeta(
          atMessageId
            ? {
                jetbrains: {
                  air: { fork: { version: 1, messageId: atMessageId } },
                },
              }
            : undefined,
        ),
      },
    );
  }

  /** Builds one `ContentBlock` per attachment, in the cheapest form the
   *  connected agent accepts: an image with a source `uri` (or any
   *  non-image) becomes a baseline `resource_link` — the agent reads it off
   *  disk itself, no bytes cross the wire. Only a pathless image (pasted
   *  clipboard bytes with nowhere else to point) needs inlining as a base64
   *  `image` block, and only when `canSendImages()`. */
  private attachmentToBlock(
    attachment: Attachment,
  ): Promise<ContentBlock | undefined> {
    const isImage = attachment.mimeType?.startsWith("image/") ?? false;
    if (isImage && this.canSendImages() && attachment.data) {
      return Promise.resolve({
        type: "image",
        data: attachment.data,
        mimeType: attachment.mimeType!,
        uri: attachment.uri,
      });
    }
    if (isImage && this.canSendImages() && attachment.uri) {
      // ponytail: file: URIs only (vscode.workspace.fs also read untitled:/
      // virtual documents); a non-file URI rejects instead of throwing.
      return Promise.resolve(attachment.uri)
        .then(uri => fs.promises.readFile(fileURLToPath(uri)))
        .then(bytes => ({
          type: "image",
          data: Buffer.from(bytes).toString("base64"),
          mimeType: attachment.mimeType!,
          uri: attachment.uri,
        }));
    }
    if (attachment.uri) {
      // A selection travels as a `#L10-20` fragment: resource_link has no
      // range field, and agents render the uri as the mention text.
      const fragment = attachment.line
        ? `#L${attachment.line}${attachment.endLine ? `-${attachment.endLine}` : ""}`
        : "";
      return Promise.resolve({
        type: "resource_link",
        uri: attachment.uri + fragment,
        name: attachment.name,
        mimeType: attachment.mimeType,
      });
    }
    if (!attachment.data) {
      return Promise.resolve(undefined);
    }
    // Inline content without a URI: sent as is rather than dropped. Only
    // text: claude-agent-acp ignores blob resources, and ACP has no way to
    // tell which agents take them.
    if (isTextual(attachment.mimeType)) {
      const text = Buffer.from(attachment.data, "base64").toString("utf8");
      return Promise.resolve(
        this.promptCapabilities.embeddedContext
          ? {
              type: "resource",
              resource: {
                uri: `attachment:${encodeURIComponent(attachment.name)}`,
                mimeType: attachment.mimeType,
                text,
              },
            }
          : { type: "text", text: `${attachment.name}:\n${text}` },
      );
    }
    return Promise.reject(
      new Error(`the agent can't take ${attachment.name} as an attachment`),
    );
  }

  private buildContentBlocks(
    text: string,
    attachments: Attachment[],
  ): Promise<ContentBlock[]> {
    return Promise.all(
      attachments.map(attachment => this.attachmentToBlock(attachment)),
    ).then(blocks => {
      const resolved = blocks.filter(
        (block): block is ContentBlock => block !== undefined,
      );
      return text ? [{ type: "text", text }, ...resolved] : resolved;
    });
  }

  /** `failureTitle` surfaces an AIR session failure (see
   *  session-failure-extension.js's `sessionFailureMeta`) that settled the
   *  turn WITHOUT a `RequestError` — e.g. hitting a spend/usage limit ends
   *  the turn normally (`stopReason: "end_turn"`) with the real reason
   *  attached only to this response's `_meta`, not thrown. Miss it here and
   *  the caller has no way to know the turn "succeeded" into silence. Only
   *  `severity: "error"` failures are reported; `"warning"` ones (e.g.
   *  transient retry notices) arrive separately as `session_info_update`. */
  async prompt(
    sessionId: SessionId,
    text: string,
    attachments: Attachment[] = [],
  ): Promise<{
    stopReason: StopReason;
    failureTitle?: string;
    usage?: Usage;
  }> {
    const blocks = await this.buildContentBlocks(text, attachments);
    // ponytail: SDK 2.16 dropped `usage` from the type (deprecated for
    // `token_usage` updates) but passes it through; the bridges still send
    // it while the client doesn't advertise `session.tokenUsage`.
    const response: PromptResponse & { usage?: Usage | null } =
      await this.requireAgent().request(methods.agent.session.prompt, {
        sessionId,
        prompt: blocks,
      });
    return {
      stopReason: response.stopReason as StopReason,
      failureTitle: extractAirFailureTitle(response._meta),
      usage: response.usage ?? undefined,
    };
  }

  /** Injects a follow-up message into a turn that's already running, instead
   *  of queuing a fresh `session/prompt` behind it. Calling `prompt()` again
   *  while one is in flight sends an un-marked message the running turn
   *  treats as an interrupt (matching the interactive CLI's "type to steer,
   *  it interrupts" behavior) — `_session/steering` is the purpose-built
   *  method that instead marks the message so the SDK folds it into the
   *  active turn. Only call this when `canSteer()` is true and the caller
   *  already knows (client-side) that a turn is genuinely in flight. */
  async steer(
    sessionId: SessionId,
    text: string,
    attachments: Attachment[] = [],
  ): Promise<SteeringResponse> {
    const blocks = await this.buildContentBlocks(text, attachments);
    return this.requireAgent().request<SteeringResponse>("_session/steering", {
      sessionId,
      prompt: blocks,
      _meta: { steering: { idleBehavior: "promptRequired" } },
    });
  }

  /** A permission request's tool call in shared terms, as its updates are.
   *  (Claude's names neither the tool nor the parent call to an AIR client
   *  like us: the call reported them already.) */
  private mapToolCall(toolCall: ToolCallUpdate): ToolCallUpdate {
    const mapped = this.kind?.mapUpdate?.({
      sessionUpdate: "tool_call_update",
      ...toolCall,
    });
    if (mapped?.sessionUpdate !== "tool_call_update") {
      return toolCall;
    }
    const { sessionUpdate: _, ...call } = mapped;
    return call;
  }

  cancelPrompt(sessionId: SessionId): void {
    void this.requireAgent().notify(methods.agent.session.cancel, {
      sessionId,
    });
    // ACP prompt-turn: the client MUST answer the session's pending
    // permission requests with `cancelled` once it has cancelled the turn.
    this.pendingPermissions.forEach((pending, requestId) => {
      if (pending.sessionId === sessionId) {
        this.resolvePermission(requestId, null);
      }
    });
    this.pendingElicitations.forEach((pending, requestId) => {
      if (pending.sessionId === sessionId) {
        this.resolveElicitation(requestId, { action: "cancel" });
      }
    });
  }

  async setConfigOption(
    sessionId: SessionId,
    configId: string,
    value: string | boolean,
  ): Promise<SessionConfigOption[]> {
    const request =
      typeof value === "boolean"
        ? { sessionId, configId, value, type: "boolean" as const }
        : { sessionId, configId, value: value as SessionConfigValueId };
    const response =
      await this.requireAgent().request<SetSessionConfigOptionResponse>(
        methods.agent.session.setConfigOption,
        request,
      );
    return response.configOptions;
  }

  resolvePermission(requestId: string, optionId: string | null): void {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      return;
    }
    this.pendingPermissions.delete(requestId);
    pending.resolve({
      outcome: optionId
        ? { outcome: "selected", optionId }
        : { outcome: "cancelled" },
    });
  }

  resolveElicitation(
    requestId: string,
    response: CreateElicitationResponse,
  ): void {
    this.pendingElicitations.get(requestId)?.resolve(response);
    this.pendingElicitations.delete(requestId);
  }

  private disconnectChild(): void {
    if (this.child) {
      this.child.kill();
      this.child = undefined;
    }
    this.agent = undefined;
    this.authMethods = [];
    this.pendingPermissions.forEach(({ resolve }) =>
      resolve({ outcome: { outcome: "cancelled" } }),
    );
    this.pendingPermissions.clear();
  }

  dispose(): void {
    this.disconnectChild();
    this.output.dispose();
    this.connectionStateEmitter.dispose();
    this.sessionUpdateEmitter.dispose();
    this.permissionRequestEmitter.dispose();
  }
}
