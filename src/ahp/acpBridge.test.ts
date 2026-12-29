// node --test src/ahp/acpBridge.test.ts
import {
  type PermissionOption,
  RequestError,
  type SessionInfo,
  type SessionUpdate,
  type ToolCallUpdate,
} from "@agentclientprotocol/sdk/unstable";
import {
  ActionType,
  AhpErrorCodes,
  ChatInputAnswerState,
  ChatInputAnswerValueKind,
  ChatInputResponseKind,
  ChatInteractivity,
  ChatSourceKind,
  type FileEdit,
  PendingMessageKind,
  type ResponsePart,
  ResponsePartKind,
  type SessionChatSummary,
  SessionStatus,
  type StateAction,
  ToolCallStatus,
  TurnState,
} from "@microsoft/agent-host-protocol";
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type {
  AgentClient,
  ElicitationRequestEvent,
  SessionListChanges,
  SteeringResponse,
} from "../acp/agentClient.ts";
import type { AgentConnectionPool } from "../acp/agentPool.ts";
import type { AgentConfig } from "../acp/agents/config.ts";
import type { ModelCall, ModelCallEvent } from "../acp/agents/kinds.ts";
import { fakeClaude, fakeCodex, waitFor } from "../acp/fakeClaude.test-util.ts";
import { AcpAgentHost, isPromptTitle, withoutCdInto } from "./acpBridge.ts";
import type { AhpServerHooks } from "./server.ts";

const agent: AgentConfig = {
  name: "Claude",
  kind: "claude",
  // No `claude agents` jobs to find, and no CLI to run.
  env: {
    CLAUDE_CONFIG_DIR: "/nonexistent",
    CLAUDE_CODE_EXECUTABLE: "/bin/false",
  },
};
const SESSION = "ahp-session:/acp-claude/s1";
const CHAT = "ahp-chat:/acp-claude/s1";

/** A bridge whose `s1` replays one turn ending in agent message `m1`. */
const setup = (
  directories: Record<string, string[]> = {},
  {
    indexed = true,
    claudeEnv,
    deleteFails = false,
    agentKind = "claude",
    steering,
    duringLoad,
    failedLoads = 0,
    afterReplay,
    closable = true,
    closing,
    signedOut,
    signIn = () => {
      signedOut = undefined;
      return Promise.resolve();
    },
    signInMethods = [
      { id: "login", name: "Subscription" },
      { id: "console", name: "Console" },
    ],
    knownOptions = false,
    held,
    beforeRead,
    canRead = true,
    filterByWorkspace = false,
    folders = ["/w"],
    rewindRefusals = [],
  }: {
    indexed?: boolean;
    /** The agent's env: a fake `claude` and its config dir. */
    claudeEnv?: Record<string, string>;
    deleteFails?: boolean;
    agentKind?: AgentConfig["kind"];
    /** What the agent answers a steering message; none can't steer. */
    steering?: SteeringResponse | Promise<SteeringResponse>;
    /** Runs while `s1`'s history replays. */
    duringLoad?: () => void;
    /** How many history loads fail before they work. */
    failedLoads?: number;
    /** What a load does once it has replayed the history. */
    afterReplay?: () => Promise<undefined>;
    /** Whether the agent can close sessions, and what closing one does. */
    closable?: boolean;
    closing?: Promise<void>;
    /** What the agent refuses until signed in: making sessions, or prompts. */
    signedOut?: "sessions" | "prompts";
    /** What signing in does; by default it signs in. */
    signIn?: (signal: AbortSignal) => Promise<void>;
    signInMethods?: { id: string; name: string }[];
    /** Whether the agent's options are cached from an earlier session. */
    knownOptions?: boolean;
    /** What the agent's writer guard refuses: another process holds the
     *  session. */
    held?: "load" | "prompt";
    /** Runs before a read of a session's history replays it. */
    beforeRead?: () => Promise<void>;
    /** Whether the agent offers `_session/read`. */
    canRead?: boolean;
    filterByWorkspace?: boolean;
    folders?: string[];
    /** Why the agent refuses each rewind, in turn; then it rewinds. */
    rewindRefusals?: string[];
  } = {},
) => {
  const theAgent = {
    ...agent,
    name: agentKind === "codex" ? "Codex" : agent.name,
    kind: agentKind,
    ...(claudeEnv && { env: claudeEnv }),
  };
  const calls: { method: string; args: unknown[] }[] = [];
  const logged: string[] = [];
  /** What the agent's session list returns. */
  const listed: SessionInfo[] = [];
  const updateListeners: ((e: {
    sessionId: string;
    update: SessionUpdate;
  }) => void)[] = [];
  const replay = (sessionId: string, update: SessionUpdate) =>
    updateListeners.forEach(l => l({ sessionId, update }));
  /** What a load or read of `s1` replays: its stored history, which another process
   *  may add to. A cursor is how much of it a read replayed. */
  const history: SessionUpdate[] = [
    {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "hello" },
    },
    {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "hi" },
      messageId: "m1",
    },
  ];
  /** Rewound or compacted elsewhere: no cursor continues the history. */
  const rewrite = (updates: SessionUpdate[]) => {
    history.splice(0, history.length, ...updates);
    cursorsValid = false;
  };
  let cursorsValid = true;
  const heldError = () =>
    new RequestError(-32600, "in use", {
      reason: "thread_active_writer",
      held: { entrypoint: "cli" },
    });
  const permissionListeners: ((request: {
    sessionId: string;
    requestId: string;
    toolCall: ToolCallUpdate;
    options: PermissionOption[];
  }) => void)[] = [];
  /** The agent asking permission for a tool call. */
  const askPermission = (
    request: Parameters<(typeof permissionListeners)[number]>[0],
  ) => permissionListeners.forEach(l => l(request));
  const elicitationListeners: ((request: ElicitationRequestEvent) => void)[] =
    [];
  /** The agent asking the user to fill in a form. */
  const askForm = (request: ElicitationRequestEvent) =>
    elicitationListeners.forEach(l => l(request));
  const prompts: ((result: {
    stopReason: string;
    usage?: unknown;
    failureTitle?: string;
  }) => void)[] = [];
  /** The agent ending its oldest unanswered prompt. */
  const endPrompt = (
    stopReason = "end_turn",
    usage?: unknown,
    failureTitle?: string,
  ) => prompts.shift()!({ stopReason, usage, failureTitle });
  const modelCallListeners: ((e: ModelCallEvent) => void)[] = [];
  /** The agent finishing a model call of a session's main agent. */
  const finishModelCall = (sessionId: string, call: ModelCall) =>
    modelCallListeners.forEach(l => l({ sessionId, call }));
  /** The agent starting a model call of a session's main agent. */
  const startModelCall = (sessionId: string) =>
    modelCallListeners.forEach(l => l({ sessionId }));
  const disposable = { dispose: () => undefined };
  const client = {
    onModelCall: (l: (typeof modelCallListeners)[number]) => {
      modelCallListeners.push(l);
      return disposable;
    },
    canSendImages: () => false,
    canIndexSessions: () => indexed,
    onSessionUpdate: (l: (typeof updateListeners)[number]) => {
      updateListeners.push(l);
      return disposable;
    },
    onSessionListChanges: () => disposable,
    onConnectionStateChanged: () => disposable,
    onPermissionRequest: (l: (typeof permissionListeners)[number]) => {
      permissionListeners.push(l);
      return disposable;
    },
    resolvePermission: (...args: unknown[]) => {
      calls.push({ method: "resolvePermission", args });
    },
    onElicitationRequest: (l: (typeof elicitationListeners)[number]) => {
      elicitationListeners.push(l);
      return disposable;
    },
    resolveElicitation: (...args: unknown[]) => {
      calls.push({ method: "resolveElicitation", args });
    },
    subscribeSessionList: (...args: unknown[]) => {
      calls.push({ method: "subscribeSessionList", args });
      return Promise.resolve("sub");
    },
    loadSession: (sessionId: string) => {
      calls.push({ method: "loadSession", args: [sessionId] });
      if (held === "load") {
        return Promise.reject(heldError());
      }
      if (failedLoads-- > 0) {
        return Promise.reject(new Error("load failed"));
      }
      history.forEach(update => replay(sessionId, update));
      duringLoad?.();
      return afterReplay?.() ?? Promise.resolve(undefined);
    },
    canReadSessions: () => canRead,
    readSession: async (sessionId: string, _cwd: string, cursor?: string) => {
      calls.push({ method: "readSession", args: [sessionId, cursor] });
      await beforeRead?.();
      if (cursor && !cursorsValid) {
        cursorsValid = true;
        throw new RequestError(-32602, "invalid", { reason: "invalid_cursor" });
      }
      history
        .slice(cursor ? Number(cursor) : 0)
        .forEach(update => replay(sessionId, update));
      return { cursorId: String(history.length) };
    },
    forkSession: (...args: unknown[]) => {
      calls.push({ method: "forkSession", args });
      return Promise.resolve({ sessionId: "fork-1" });
    },
    listSessions: (...args: unknown[]) => {
      calls.push({ method: "listSessions", args });
      return Promise.resolve(listed);
    },
    resumeSession: (...args: unknown[]) => {
      calls.push({ method: "resumeSession", args });
      return Promise.resolve();
    },
    archiveSession: (...args: unknown[]) => {
      calls.push({ method: "archiveSession", args });
      return Promise.resolve();
    },
    newSession: () => {
      calls.push({ method: "newSession", args: [] });
      return signedOut === "sessions"
        ? Promise.reject(RequestError.authRequired())
        : Promise.resolve({ sessionId: "draft" });
    },
    // Turns run until the test ends them with `endPrompt`.
    prompt: (...args: unknown[]) => {
      calls.push({ method: "prompt", args });
      if (held === "prompt") {
        return Promise.reject(heldError());
      }
      return signedOut === "prompts"
        ? Promise.reject(RequestError.authRequired())
        : new Promise(resolve => prompts.push(resolve));
    },
    signInMethods: () => signInMethods,
    signIn: (method: string, signal: AbortSignal) => {
      calls.push({ method: "signIn", args: [method, signal] });
      return signIn(signal);
    },
    authStatus: () =>
      Promise.resolve({
        state: "authenticated",
        accounts: [{ label: "Max", email: "me@example.com", active: true }],
      }),
    canSteer: () => steering !== undefined,
    steer: (...args: unknown[]) => {
      calls.push({ method: "steer", args });
      return Promise.resolve(steering);
    },
    cancelPrompt: (...args: unknown[]) => {
      calls.push({ method: "cancelPrompt", args });
    },
    rewindSession: (...args: unknown[]) => {
      calls.push({ method: "rewindSession", args });
      return Promise.resolve(rewindRefusals.shift());
    },
    canCloseSessions: () => closable,
    closeSession: (...args: unknown[]) => {
      calls.push({ method: "closeSession", args });
      return closing ?? Promise.resolve();
    },
    renameSession: (...args: unknown[]) => {
      calls.push({ method: "renameSession", args });
      return Promise.resolve();
    },
    deleteSession: (...args: unknown[]) => {
      calls.push({ method: "deleteSession", args });
      return deleteFails
        ? Promise.reject(new Error("delete failed"))
        : Promise.resolve();
    },
  } as unknown as AgentClient;
  const pool = {
    connect: () => Promise.resolve(client),
    get: () => client,
  } as unknown as AgentConnectionPool;

  const saved: Record<string, string[]>[] = [];
  const host = new AcpAgentHost(
    pool,
    { appendLine: (line: string) => logged.push(line) } as never,
    {
      agents: () => [theAgent],
      folders: () => folders,
      filterByWorkspace: () => filterByWorkspace,
      unloadAfterMs: () => 0,
      configCache: {
        load: () => (knownOptions ? { [theAgent.name]: [] } : {}),
        save: () => undefined,
      },
      imageCache: { load: () => ({}), save: () => undefined },
      directoryCache: {
        load: () => directories,
        save: cache => saved.push(structuredClone(cache)),
      },
    },
  );
  // Turns end as their prompt does, unless a test waits for the row.
  host.idleWaitMs = 0;
  host.rewindRetryMs = 0;
  const notified: { method: string; params: Record<string, unknown> }[] = [];
  host.server.notify = (method, params) =>
    notified.push({ method, params: params as Record<string, unknown> });
  const hooks = (host.server as unknown as { hooks: AhpServerHooks }).hooks;
  const listChanged = (changes: Partial<SessionListChanges>) =>
    (
      host as unknown as {
        onListChanges: (a: AgentConfig, c: SessionListChanges) => void;
      }
    ).onListChanges(theAgent, {
      sessions: [],
      removed: [],
      ...changes,
    });
  /** What a client dispatching `action` on `channel` goes through. */
  const clientAction = (channel: string, action: StateAction) => {
    const rejection = hooks.rejectClientAction?.(channel, action);
    if (!rejection) {
      host.server.dispatch(channel, action);
      hooks.onClientAction(channel, action);
    }
    return rejection;
  };
  return {
    host,
    hooks,
    calls,
    logged,
    listed,
    saved,
    notified,
    listChanged,
    clientAction,
    replay,
    askPermission,
    askForm,
    endPrompt,
    finishModelCall,
    startModelCall,
    history,
    rewrite,
  };
};

const row = (sessionId: string, title?: string): SessionInfo => ({
  sessionId,
  cwd: "/w",
  title,
});

const settle = () => new Promise(setImmediate);

test("list changes add, update and remove session rows", () => {
  const { notified, saved, listChanged } = setup({
    "Claude\0s1": ["/extra"],
  });

  listChanged({ sessions: [row("s1", "First")] });
  listChanged({ sessions: [row("s1", "Renamed")] });
  listChanged({ sessions: [row("s1", "Renamed")] });
  listChanged({ removed: ["s1"] });

  assert.deepEqual(
    notified.map(n => n.method),
    [
      "root/sessionAdded",
      "root/sessionSummaryChanged",
      "root/sessionSummaryChanged",
      "root/sessionRemoved",
    ],
  );
  const changes = notified[1].params.changes as Record<string, unknown>;
  assert.equal(changes.title, "Renamed");
  // Chat labels the row with its default chat's title.
  assert.deepEqual(
    (changes.chats as SessionChatSummary[]).map(c => c.title),
    ["Renamed"],
  );
  // Chat owns the session's directories; an unchanged title resends no chats.
  assert.equal("workingDirectories" in changes, false);
  assert.equal("chats" in (notified[2].params.changes as object), false);
  // The removed session's extra directories are forgotten on disk too.
  assert.deepEqual(saved.at(-1), {});
});

test("the primary working directory can't be removed or replaced", async () => {
  const { hooks, listChanged, clientAction } = setup({
    "Claude\0s1": ["/extra"],
  });
  listChanged({ sessions: [row("s1")] });
  await hooks.materialize(SESSION);

  (
    [
      ActionType.SessionWorkingDirectoryRemoved,
      ActionType.SessionWorkingDirectoryReplaced,
    ] as const
  ).forEach(type =>
    assert.match(
      clientAction(SESSION, {
        type,
        directory: "file:///w",
        ...(type === ActionType.SessionWorkingDirectoryReplaced && {
          replacement: "file:///other",
        }),
      } as StateAction) ?? "",
      /primary working directory/,
    ),
  );
  assert.equal(
    clientAction(SESSION, {
      type: ActionType.SessionWorkingDirectoryRemoved,
      directory: "file:///extra",
    }),
    undefined,
  );
});

test("an added directory resumes the idle session with the new set", async () => {
  const { hooks, calls, saved, listChanged, clientAction } = setup();
  listChanged({ sessions: [row("s1")] });
  await hooks.materialize(SESSION);

  clientAction(SESSION, {
    type: ActionType.SessionWorkingDirectorySet,
    directory: "file:///more",
  });
  await settle();

  assert.deepEqual(
    calls.filter(c => c.method === "resumeSession").map(c => c.args),
    [["s1", "/w", ["/more"]]],
  );
  assert.deepEqual(saved.at(-1), { "Claude\0s1": ["/more"] });
});

test("Codex resumes the idle session when an extra directory is added", async () => {
  const { hooks, calls, saved, listChanged, clientAction } = setup(
    {},
    { agentKind: "codex" },
  );
  const session = "ahp-session:/acp-codex/s1";
  listChanged({ sessions: [row("s1")] });
  await hooks.materialize(session);

  clientAction(session, {
    type: ActionType.SessionWorkingDirectorySet,
    directory: "file:///more",
  });
  await settle();

  assert.deepEqual(
    calls.filter(c => c.method === "resumeSession").map(c => c.args),
    [["s1", "/w", ["/more"]]],
  );
  assert.deepEqual(saved.at(-1), { "Codex\0s1": ["/more"] });
});

test("a fork branches at its turn's last agent message and isn't listed", async () => {
  const { host, hooks, calls, notified, listChanged } = setup();
  listChanged({ sessions: [row("s1")] });
  await hooks.materialize(CHAT);
  const [turn] = host.server.chatState(CHAT)!.turns;

  await (hooks.handlers.createChat as (p: unknown) => Promise<null>)({
    channel: SESSION,
    chat: "ahp-chat:/fork",
    source: { kind: ChatSourceKind.Fork, chat: CHAT, turnId: turn.id },
  });

  assert.deepEqual(
    calls.filter(c => c.method === "forkSession").map(c => c.args),
    [["s1", "/w", { additionalDirectories: [], atMessageId: "m1" }]],
  );
  assert.equal(host.server.has("ahp-chat:/fork"), true);
  // The fork's own ACP session is a chat of s1, not a row of the list.
  const before = notified.length;
  listChanged({ sessions: [row("fork-1")] });
  assert.equal(notified.length, before);
});

test("a fork created with a title keeps it, here and in the agent's session list", async () => {
  const { host, hooks, calls, listChanged } = setup();
  listChanged({ sessions: [row("s1")] });
  await hooks.materialize(CHAT);
  const [turn] = host.server.chatState(CHAT)!.turns;

  await (hooks.handlers.createChat as (p: unknown) => Promise<null>)({
    channel: SESSION,
    chat: "ahp-chat:/fork",
    source: { kind: ChatSourceKind.Fork, chat: CHAT, turnId: turn.id },
    title: "Try the other approach",
  });
  await waitFor(() => calls.some(c => c.method === "renameSession"));

  assert.equal(
    host.server.chatState("ahp-chat:/fork")!.title,
    "Try the other approach",
  );
  assert.deepEqual(
    calls.filter(c => c.method === "renameSession").map(c => c.args),
    [["fork-1", "Try the other approach"]],
  );
});

test("a fork made here is its session's most recently modified chat", async () => {
  const { host, hooks, listChanged } = setup();
  listChanged({
    sessions: [{ ...row("s1"), updatedAt: "2026-01-01T00:00:00.000Z" }],
  });
  await hooks.materialize(CHAT);
  const [turn] = host.server.chatState(CHAT)!.turns;

  await (hooks.handlers.createChat as (p: unknown) => Promise<null>)({
    channel: SESSION,
    chat: "ahp-chat:/fork",
    source: { kind: ChatSourceKind.Fork, chat: CHAT, turnId: turn.id },
  });

  const [primary, fork] = host.server.sessionState(SESSION)!.chats;
  assert.equal(fork.resource, "ahp-chat:/fork");
  assert.ok(fork.modifiedAt > primary.modifiedAt);
});

test("archiving a fork archives its ACP session and its catalog entry", async () => {
  const { host, hooks, calls, notified, listChanged, clientAction } = setup();
  listChanged({ sessions: [row("s1")] });
  await hooks.materialize(CHAT);
  const [turn] = host.server.chatState(CHAT)!.turns;
  await (hooks.handlers.createChat as (p: unknown) => Promise<null>)({
    channel: SESSION,
    chat: "ahp-chat:/fork",
    source: { kind: ChatSourceKind.Fork, chat: CHAT, turnId: turn.id },
  });
  const forkStatus = () =>
    (
      notified.findLast(n => n.method === "root/sessionSummaryChanged")!.params
        .changes as { chats: SessionChatSummary[] }
    ).chats.find(c => c.resource === "ahp-chat:/fork")?.status;

  clientAction("ahp-chat:/fork", {
    type: ActionType.ChatIsArchivedChanged,
    isArchived: true,
  });
  // After looking for its `claude agents` job.
  await waitFor(() => calls.some(c => c.method === "archiveSession"));

  assert.deepEqual(
    calls.filter(c => c.method === "archiveSession").map(c => c.args),
    [["fork-1", true]],
  );
  assert.equal(forkStatus(), SessionStatus.Idle | SessionStatus.IsArchived);

  // Unarchived elsewhere: the fork's row brings the chat back.
  listChanged({ sessions: [row("fork-1")] });
  assert.equal(forkStatus(), SessionStatus.Idle);
  assert.equal(
    host.server.chatState("ahp-chat:/fork")!.status & SessionStatus.IsArchived,
    0,
  );
});

/** A row as an index-capable bridge lists it (`_meta.jetbrains.air`). */
const indexedRow = (
  sessionId: string,
  air: Record<string, unknown>,
): SessionInfo => ({
  ...row(sessionId, sessionId),
  _meta: { jetbrains: { air } },
});

const forkRow = (sessionId: string, parent: string): SessionInfo =>
  indexedRow(sessionId, { forkedFrom: parent });

type Listed = { resource: string; chats: SessionChatSummary[] };

const listSessions = (hooks: AhpServerHooks) =>
  (hooks.handlers.listSessions as () => Promise<{ items: Listed[] }>)();

test("workspace filtering keeps sessions intersecting any workspace folder", async () => {
  const { hooks, listed } = setup(
    {},
    {
      filterByWorkspace: true,
      folders: ["/workspace/one", "/workspace/two"],
    },
  );
  listed.push(
    { ...row("nested-one"), cwd: "/workspace/one/project" },
    { ...row("nested-two"), cwd: "/workspace/two" },
    { ...row("contains-workspace"), cwd: "/workspace" },
    { ...row("outside"), cwd: "/other/project" },
  );

  const { items } = await listSessions(hooks);

  assert.deepEqual(items.map(item => item.resource).sort(), [
    "ahp-session:/acp-claude/contains-workspace",
    "ahp-session:/acp-claude/nested-one",
    "ahp-session:/acp-claude/nested-two",
  ]);
});

/** The chats of `session` as Chat's list last heard of them. */
const lastCatalog = (
  items: Listed[],
  notified: { method: string; params: Record<string, unknown> }[],
  session: string,
): SessionChatSummary[] => {
  const changed = notified.findLast(
    n =>
      n.method === "root/sessionSummaryChanged" &&
      n.params.session === session &&
      "chats" in (n.params.changes as object),
  );
  return changed
    ? (changed.params.changes as { chats: SessionChatSummary[] }).chats
    : items.find(i => i.resource === session)!.chats;
};

test("listed forks are chats of their earliest listed ancestor's session", async () => {
  const { host, hooks, listed } = setup();
  listed.push(
    forkRow("f2", "f1"),
    forkRow("f1", "s1"),
    row("s1", "Root"),
    forkRow("orphan", "gone"),
  );

  const { items } = await (
    hooks.handlers.listSessions as () => Promise<{
      items: { resource: string; chats: SessionChatSummary[] }[];
    }>
  )();

  assert.deepEqual(
    items.map(i => [
      i.resource,
      // The primary chat first; the forks in the listing's order.
      [
        i.chats[0].resource,
        ...i.chats
          .slice(1)
          .map(c => c.resource)
          .sort(),
      ],
    ]),
    [
      [SESSION, [CHAT, "ahp-chat:/acp-claude/f1", "ahp-chat:/acp-claude/f2"]],
      ["ahp-session:/acp-claude/orphan", ["ahp-chat:/acp-claude/orphan"]],
    ],
  );
  // Opening a fork first still gives its session the primary chat's state.
  await hooks.materialize("ahp-chat:/acp-claude/f1");
  const session = host.server.sessionState(SESSION)!;
  assert.equal(session.defaultChat, CHAT);
  assert.equal(session.chats.length, 3);
});

test("a session's chats carry their listed activity time, so Chat opens the latest", async () => {
  const { host, hooks, listed } = setup();
  listed.push(
    { ...row("s1", "Root"), updatedAt: "2026-01-01T00:00:00.000Z" },
    { ...forkRow("f1", "s1"), updatedAt: "2026-02-01T00:00:00.000Z" },
  );

  await listSessions(hooks);
  await hooks.materialize(SESSION);

  assert.deepEqual(
    host.server
      .sessionState(SESSION)!
      .chats.map(c => [c.resource, c.modifiedAt]),
    [
      [CHAT, "2026-01-01T00:00:00.000Z"],
      ["ahp-chat:/acp-claude/f1", "2026-02-01T00:00:00.000Z"],
    ],
  );
});

test("a fork's row added or removed later adds or removes its chat", () => {
  const { notified, listChanged } = setup();
  listChanged({ sessions: [row("s1")] });
  const catalog = () =>
    (
      notified.findLast(n => n.method === "root/sessionSummaryChanged")!.params
        .changes as { chats: SessionChatSummary[] }
    ).chats.map(c => c.resource);

  listChanged({ sessions: [forkRow("f1", "s1")] });
  assert.deepEqual(catalog(), [CHAT, "ahp-chat:/acp-claude/f1"]);
  assert.equal(
    notified.filter(n => n.method === "root/sessionAdded").length,
    1,
  );

  listChanged({ removed: ["f1"] });
  assert.deepEqual(catalog(), [CHAT]);
});

test("archiving the primary chat archives the session's ACP session", async () => {
  const { hooks, calls, listChanged, clientAction } = setup();
  listChanged({ sessions: [row("s1")] });
  await hooks.materialize(CHAT);

  clientAction(CHAT, {
    type: ActionType.ChatIsArchivedChanged,
    isArchived: true,
  });
  await waitFor(() => calls.some(c => c.method === "archiveSession"));

  assert.deepEqual(
    calls.filter(c => c.method === "archiveSession").map(c => c.args),
    [["s1", true]],
  );
});

test("a fork of an open fork listed later is a chat of the original session", async () => {
  const { host, hooks, notified, listChanged } = setup();
  listChanged({ sessions: [row("s1")] });
  await hooks.materialize(CHAT);
  const [turn] = host.server.chatState(CHAT)!.turns;
  await (hooks.handlers.createChat as (p: unknown) => Promise<null>)({
    channel: SESSION,
    chat: "ahp-chat:/fork",
    source: { kind: ChatSourceKind.Fork, chat: CHAT, turnId: turn.id },
  });

  listChanged({ sessions: [forkRow("f2", "fork-1")] });

  assert.deepEqual(
    lastCatalog([], notified, SESSION).map(c => c.resource),
    [CHAT, "ahp-chat:/fork", "ahp-chat:/acp-claude/f2"],
  );
});

test("a listed fork archived elsewhere is listed as archived", async () => {
  const { hooks, listed, notified, listChanged } = setup();
  listed.push(row("s1"), forkRow("f1", "s1"));
  const { items } = await listSessions(hooks);

  listChanged({
    sessions: [indexedRow("f1", { forkedFrom: "s1", archived: true })],
  });

  const fork = lastCatalog(items, notified, SESSION).find(
    c => c.resource === "ahp-chat:/acp-claude/f1",
  );
  assert.equal(
    (fork?.status ?? 0) & SessionStatus.IsArchived,
    SessionStatus.IsArchived,
  );
});

test("a fork first listed without its parent link stays listed once the link shows up", async () => {
  const { hooks, listed } = setup();
  listed.push(row("s1"), row("f1"));
  await listSessions(hooks);
  listed.splice(0, Infinity, row("s1"), forkRow("f1", "s1"));

  const { items } = await listSessions(hooks);

  const shown = items.flatMap(i => [
    i.resource,
    ...i.chats.map(c => c.resource),
  ]);
  assert.ok(
    shown.includes("ahp-session:/acp-claude/f1") ||
      shown.includes("ahp-chat:/acp-claude/f1"),
    `f1 is gone from ${JSON.stringify(shown)}`,
  );
});

test("a listed fork that stops running is listed as idle", async () => {
  const { hooks, listed, notified, listChanged } = setup();
  listed.push(
    row("s1"),
    indexedRow("f1", { forkedFrom: "s1", state: "running" }),
  );
  const { items } = await listSessions(hooks);

  listChanged({
    sessions: [indexedRow("f1", { forkedFrom: "s1", state: "idle" })],
  });

  const fork = lastCatalog(items, notified, SESSION).find(
    c => c.resource === "ahp-chat:/acp-claude/f1",
  );
  assert.equal(fork?.status, SessionStatus.Idle);
});

const lastSummaryChange = (
  notified: { method: string; params: Record<string, unknown> }[],
) =>
  notified.findLast(n => n.method === "root/sessionSummaryChanged")!.params
    .changes as { title?: string; chats: SessionChatSummary[] };

test("a title the agent announces relabels the session's row", async () => {
  const { hooks, notified, listChanged, replay } = setup();
  listChanged({ sessions: [row("s1", "the whole first prompt")] });
  await hooks.materialize(CHAT);

  replay("s1", { sessionUpdate: "session_info_update", title: "Short title" });

  const changes = lastSummaryChange(notified);
  assert.equal(changes.title, "Short title");
  assert.deepEqual(
    changes.chats.map(c => [c.resource, c.title]),
    [[CHAT, "Short title"]],
  );
});

test("a title the agent announces for a fork relabels only its chat", async () => {
  const { host, hooks, notified, listChanged, replay } = setup();
  listChanged({ sessions: [row("s1", "Root")] });
  await hooks.materialize(CHAT);
  const [turn] = host.server.chatState(CHAT)!.turns;
  await (hooks.handlers.createChat as (p: unknown) => Promise<null>)({
    channel: SESSION,
    chat: "ahp-chat:/fork",
    source: { kind: ChatSourceKind.Fork, chat: CHAT, turnId: turn.id },
  });

  replay("fork-1", { sessionUpdate: "session_info_update", title: "Fork" });

  const changes = lastSummaryChange(notified);
  assert.equal("title" in changes, false);
  assert.deepEqual(
    changes.chats.map(c => [c.resource, c.title]),
    [
      [CHAT, "Root"],
      ["ahp-chat:/fork", "Fork"],
    ],
  );
});

test("a session listed as running doesn't keep its chat running", async () => {
  const { host, hooks, listChanged } = setup();
  listChanged({ sessions: [indexedRow("s1", { state: "running" })] });

  await hooks.materialize(SESSION);

  const { chats } = host.server.sessionState(SESSION)!;
  assert.equal(chats[0].status, SessionStatus.Idle);
});

test("a chat of an agent without a session index can't be archived", async () => {
  const { hooks, calls, listChanged, clientAction } = setup(
    {},
    { indexed: false },
  );
  listChanged({ sessions: [row("s1")] });
  await hooks.materialize(CHAT);

  const rejection = clientAction(CHAT, {
    type: ActionType.ChatIsArchivedChanged,
    isArchived: true,
  });
  await settle();

  assert.match(rejection ?? "", /can't archive/);
  assert.equal(
    calls.some(c => c.method === "archiveSession"),
    false,
  );
});

test("deleting a session deletes its chats' ACP sessions, not an unsent draft", async () => {
  const { host, hooks, calls, listChanged } = setup();
  listChanged({ sessions: [row("s1")] });
  await hooks.materialize(CHAT);
  const [turn] = host.server.chatState(CHAT)!.turns;
  await (hooks.handlers.createChat as (p: unknown) => Promise<null>)({
    channel: SESSION,
    chat: "ahp-chat:/fork",
    source: { kind: ChatSourceKind.Fork, chat: CHAT, turnId: turn.id },
  });
  await (hooks.handlers.createSession as (p: unknown) => Promise<null>)({
    channel: "ahp-session:/acp-claude/draft",
    provider: "acp-claude",
  });

  assert.ok(calls.some(c => c.method === "newSession"));
  const dispose = hooks.handlers.disposeSession as (p: unknown) => null;
  dispose({ channel: SESSION });
  dispose({ channel: "ahp-session:/acp-claude/draft" });
  await waitFor(
    () => calls.filter(c => c.method === "deleteSession").length >= 2,
  );
  await settle();

  assert.deepEqual(
    calls
      .filter(c => c.method === "deleteSession")
      .map(c => c.args)
      .sort(),
    [["fork-1"], ["s1"]],
  );
  assert.equal(host.server.has(CHAT), false);
});

/** `s1` listed and open, with a fork `fork-1` of its turn. */
const withFork = async (t: ReturnType<typeof setup>) => {
  t.listChanged({ sessions: [row("s1")] });
  await t.hooks.materialize(CHAT);
  const [turn] = t.host.server.chatState(CHAT)!.turns;
  await (t.hooks.handlers.createChat as (p: unknown) => Promise<null>)({
    channel: SESSION,
    chat: "ahp-chat:/fork",
    source: { kind: ChatSourceKind.Fork, chat: CHAT, turnId: turn.id },
  });
};

const deleted = (calls: { method: string; args: unknown[] }[]) =>
  calls.filter(c => c.method === "deleteSession").map(c => c.args);

test("sessions and forks gone from the listing aren't deleted on the agent", async () => {
  const t = setup();
  await withFork(t);

  t.listChanged({ removed: ["fork-1"] });
  t.listChanged({ removed: ["s1"] });
  await settle();

  assert.equal(t.host.server.has(CHAT), false);
  assert.deepEqual(deleted(t.calls), []);
});

test("deleting a fork deletes only its ACP session; the primary chat can't be", async () => {
  const t = setup();
  await withFork(t);
  const disposeChat = t.hooks.handlers.disposeChat as (p: unknown) => null;

  disposeChat({ channel: CHAT });
  disposeChat({ channel: "ahp-chat:/fork" });
  await waitFor(() => deleted(t.calls).length > 0);
  await settle();

  assert.deepEqual(deleted(t.calls), [["fork-1"]]);
});

test("a session deleted during its unanswered first turn is deleted on the agent", async () => {
  const t = setup();
  const draft = "ahp-session:/acp-claude/draft";
  await (t.hooks.handlers.createSession as (p: unknown) => Promise<null>)({
    channel: draft,
    provider: "acp-claude",
  });
  const chat = t.host.server.sessionState(draft)!.defaultChat!;
  t.clientAction(chat, {
    type: ActionType.ChatTurnStarted,
    turnId: "t1",
    message: { text: "hello" },
  } as StateAction);
  await settle();

  (t.hooks.handlers.disposeSession as (p: unknown) => null)({
    channel: draft,
  });
  await waitFor(() => deleted(t.calls).length > 0);

  assert.deepEqual(deleted(t.calls), [["draft"]]);
});

/** A bridge listing `s1`, open, whose `claude agents` job is `abc12345`. */
const withJob = async (ctx: TestContext, options = {}) => {
  const claude = fakeClaude(ctx);
  claude.job("abc12345", JSON.stringify({ sessionId: "s1" }));
  const t = setup({}, { claudeEnv: claude.env, ...options });
  t.listChanged({ sessions: [row("s1")] });
  await t.hooks.materialize(CHAT);
  return { ...t, claude };
};

test("archiving a session removes its claude agents job once", async ctx => {
  const { claude, clientAction } = await withJob(ctx);

  // Chat may send both for one archive.
  clientAction(SESSION, {
    type: ActionType.SessionIsArchivedChanged,
    isArchived: true,
  });
  clientAction(CHAT, {
    type: ActionType.ChatIsArchivedChanged,
    isArchived: true,
  });
  await waitFor(() => claude.calls().includes("rm abc12345"));

  assert.deepEqual(claude.calls(), ["stop abc12345", "rm abc12345"]);
});

test("deleting a session removes its job even if its transcript can't be", async ctx => {
  const { claude, hooks, logged } = await withJob(ctx, { deleteFails: true });

  (hooks.handlers.disposeSession as (p: unknown) => null)({ channel: SESSION });
  await waitFor(() => logged.some(line => line.startsWith("[delete]")));

  assert.deepEqual(claude.calls(), ["stop abc12345", "rm abc12345"]);
});

test("a plain approve or deny picks the one-time option, never an always one", async () => {
  const t = setup();
  const draft = "ahp-session:/acp-claude/draft";
  await (t.hooks.handlers.createSession as (p: unknown) => Promise<null>)({
    channel: draft,
    provider: "acp-claude",
  });
  const chat = t.host.server.sessionState(draft)!.defaultChat!;
  t.clientAction(chat, {
    type: ActionType.ChatTurnStarted,
    turnId: "t1",
    message: { text: "plan it" },
  } as StateAction);
  await settle();
  // Claude's options for leaving plan mode, in its order, plus a reject
  // "always" ahead of the one-time reject.
  const options: PermissionOption[] = [
    { kind: "allow_always", name: "Yes, and use auto mode", optionId: "auto" },
    { kind: "allow_once", name: "Yes, and approve edits", optionId: "default" },
    { kind: "reject_always", name: "No, and stop asking", optionId: "never" },
    { kind: "reject_once", name: "No, keep planning", optionId: "plan" },
  ];
  const decide = (toolCallId: string, approved: boolean) => {
    t.askPermission({
      sessionId: "draft",
      requestId: `perm-${toolCallId}`,
      toolCall: { toolCallId, title: "Ready to code?" },
      options,
    });
    t.clientAction(chat, {
      type: ActionType.ChatToolCallConfirmed,
      turnId: "t1",
      toolCallId,
      approved,
    } as StateAction);
  };

  decide("approved", true);
  decide("denied", false);

  assert.deepEqual(
    t.calls.filter(c => c.method === "resolvePermission").map(c => c.args),
    [
      ["perm-approved", "default"],
      ["perm-denied", "plan"],
    ],
  );
});

/** A new session's chat with turn `t1` running. */
const withRunningTurn = async (options: Parameters<typeof setup>[1] = {}) => {
  const t = setup({}, options);
  const provider = `acp-${options.agentKind ?? "claude"}`;
  const draft = `ahp-session:/${provider}/draft`;
  await (t.hooks.handlers.createSession as (p: unknown) => Promise<null>)({
    channel: draft,
    provider,
  });
  const chat = t.host.server.sessionState(draft)!.defaultChat!;
  t.clientAction(chat, {
    type: ActionType.ChatTurnStarted,
    turnId: "t1",
    startedAt: new Date().toISOString(),
    message: { text: "first" },
  } as StateAction);
  await settle();
  const pend = (kind: PendingMessageKind, id: string, text: string) =>
    t.clientAction(chat, {
      type: ActionType.ChatPendingMessageSet,
      kind,
      id,
      message: { text },
    } as StateAction);
  const state = () => t.host.server.chatState(chat)!;
  const prompted = () =>
    t.calls.filter(c => c.method === "prompt").map(c => c.args[1]);
  return { ...t, draft, chat, pend, state, prompted };
};

test("a queued message runs as the next turn once the running one completes", async () => {
  const t = await withRunningTurn();

  t.pend(PendingMessageKind.Queued, "q1", "second");
  await settle();
  const promptedWhileBusy = t.prompted();
  t.endPrompt();
  await settle();

  assert.deepEqual(promptedWhileBusy, ["first"]);
  assert.deepEqual(t.prompted(), ["first", "second"]);
  assert.equal(t.state().activeTurn?.message.text, "second");
  assert.equal(t.state().queuedMessages, undefined);
});

test("a turn runs on after its prompt returns, until its session's row turns idle", async () => {
  const t = await withRunningTurn();
  t.host.idleWaitMs = 1_000;
  t.endPrompt();
  await settle();
  // Claude answers a subagent that finished before its own turn did.
  t.replay("draft", {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Both done." },
  });
  t.listChanged({ sessions: [indexedRow("draft", { state: "running" })] });
  // A row that doesn't tell its state, e.g. a new title, says nothing.
  t.listChanged({ sessions: [row("draft", "Renamed")] });
  await settle();
  const whileRunning = t.state().activeTurn?.id;
  t.listChanged({ sessions: [indexedRow("draft", { state: "idle" })] });
  await settle();

  assert.equal(whileRunning, "t1");
  assert.equal(t.state().activeTurn, undefined);
  assert.deepEqual(
    t
      .state()
      .turns[0].responseParts.flatMap(p =>
        p.kind === ResponsePartKind.Markdown ? [p.content] : [],
      ),
    ["Both done."],
  );
});

test("a turn whose session's row never turns idle ends as its wait runs out", async () => {
  const t = await withRunningTurn();
  t.host.idleWaitMs = 20;
  t.endPrompt();
  await settle();
  const waiting = t.state().activeTurn?.id;

  await new Promise(resolve => setTimeout(resolve, 40));

  assert.equal(waiting, "t1");
  assert.equal(t.state().activeTurn, undefined);
});

test("a turn whose agent still runs waits past the time limit, for its idle row", async () => {
  const t = await withRunningTurn();
  t.host.idleWaitMs = 20;
  t.endPrompt();
  await settle();
  // Claude works on, e.g. on a subagent's result.
  t.listChanged({ sessions: [indexedRow("draft", { state: "running" })] });

  await new Promise(resolve => setTimeout(resolve, 40));
  const pastTheLimit = t.state().activeTurn?.id;
  t.listChanged({ sessions: [indexedRow("draft", { state: "idle" })] });
  await settle();

  assert.equal(pastTheLimit, "t1");
  assert.equal(t.state().activeTurn, undefined);
});

test("a turn watches its folder's session list, which says when its agent is done", async () => {
  const t = await withRunningTurn();
  await settle();

  assert.deepEqual(
    t.calls.filter(c => c.method === "subscribeSessionList").map(c => c.args),
    [["/w"]],
  );
});

test("a turn cancelled while its agent finishes ends the wait for the next one", async () => {
  const t = await withRunningTurn();
  t.host.idleWaitMs = 1_000;
  t.endPrompt();
  await settle();

  t.clientAction(t.chat, {
    type: ActionType.ChatTurnCancelled,
    turnId: "t1",
    duration: 0,
  } as StateAction);
  t.clientAction(t.chat, {
    type: ActionType.ChatTurnStarted,
    turnId: "t2",
    startedAt: new Date().toISOString(),
    message: { text: "second" },
  } as StateAction);
  await settle();

  assert.deepEqual(t.prompted(), ["first", "second"]);
});

test("a queued message waits for the agent to finish", async () => {
  const t = await withRunningTurn();
  t.host.idleWaitMs = 1_000;
  t.pend(PendingMessageKind.Queued, "q1", "second");
  t.endPrompt();
  await settle();
  const whileFinishing = t.prompted();

  t.listChanged({ sessions: [indexedRow("draft", { state: "idle" })] });
  await settle();

  assert.deepEqual(whileFinishing, ["first"]);
  assert.deepEqual(t.prompted(), ["first", "second"]);
});

test("a message steered while the agent finishes runs as the next turn", async () => {
  const t = await withRunningTurn({ steering: { outcome: "injected" } });
  t.host.idleWaitMs = 1_000;
  t.endPrompt();
  await settle();

  t.pend(PendingMessageKind.Steering, "s1", "also this");
  await settle();
  t.listChanged({ sessions: [indexedRow("draft", { state: "idle" })] });
  await settle();

  assert.deepEqual(
    t.calls.filter(c => c.method === "steer"),
    [],
  );
  assert.deepEqual(t.prompted(), ["first", "also this"]);
});

test("a queued message waits out a cancelled turn", async () => {
  const t = await withRunningTurn();

  t.pend(PendingMessageKind.Queued, "q1", "second");
  t.endPrompt("cancelled");
  await settle();

  assert.deepEqual(t.prompted(), ["first"]);
  assert.equal(t.state().queuedMessages?.length, 1);
});

test("a message queued in an idle chat runs right away", async () => {
  const t = await withRunningTurn();
  t.endPrompt();
  await settle();

  t.pend(PendingMessageKind.Queued, "q1", "second");
  await settle();

  assert.deepEqual(t.prompted(), ["first", "second"]);
});

test("a steering message the agent takes completes the turn and answers a new one", async () => {
  const t = await withRunningTurn({ steering: { outcome: "injected" } });

  t.pend(PendingMessageKind.Steering, "s1", "also this");
  await settle();
  t.startModelCall("draft");
  t.replay("draft", {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "on it" },
  });
  t.endPrompt();
  await settle();

  assert.deepEqual(
    t.calls.filter(c => c.method === "steer").map(c => c.args[1]),
    ["also this"],
  );
  assert.deepEqual(t.prompted(), ["first"]);
  const turns = t.state().turns;
  assert.deepEqual(
    turns.map(turn => turn.message.text),
    ["first", "also this"],
  );
  assert.equal(turns[0].responseParts.length, 0);
  assert.equal(turns[1].responseParts.length, 1);
  assert.equal(
    t.state().queuedMessages?.find(m => m.kind === PendingMessageKind.Steering),
    undefined,
  );
  assert.equal(t.state().activeTurn, undefined);
});

test("what the agent says after taking a steering message still answers its turn, until its next model call", async () => {
  const t = await withRunningTurn({ steering: { outcome: "injected" } });

  t.pend(PendingMessageKind.Steering, "s1", "also this");
  await settle();
  t.replay("draft", {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Done with the first." },
  });
  const turnBeforeCall = t.state().activeTurn?.id;
  t.startModelCall("draft");
  t.replay("draft", {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "On it." },
  });

  const markdown = (turn?: { responseParts: readonly ResponsePart[] }) =>
    turn?.responseParts.map(p =>
      p.kind === ResponsePartKind.Markdown ? p.content : p.kind,
    );
  assert.equal(turnBeforeCall, "t1");
  assert.deepEqual(markdown(t.state().turns[0]), ["Done with the first."]);
  assert.equal(t.state().activeTurn?.message.text, "also this");
  assert.deepEqual(markdown(t.state().activeTurn), ["On it."]);
});

test("an agent that reports no model calls starts a steering message's turn once it takes it", async () => {
  const t = await withRunningTurn({
    agentKind: "codex",
    steering: { outcome: "injected" },
  });

  t.pend(PendingMessageKind.Steering, "s1", "also this");
  await settle();

  assert.equal(t.state().activeTurn?.message.text, "also this");
});

test("a steering message an agent can't take runs as the next turn", async () => {
  const t = await withRunningTurn();

  t.pend(PendingMessageKind.Steering, "s1", "also this");
  await settle();
  t.endPrompt();
  await settle();

  assert.deepEqual(t.prompted(), ["first", "also this"]);
  assert.equal(
    t.state().queuedMessages?.find(m => m.kind === PendingMessageKind.Steering),
    undefined,
  );
});

test("steering messages an agent can't take run as the next turns in the order sent, before queued ones", async () => {
  const t = await withRunningTurn();

  t.pend(PendingMessageKind.Queued, "q1", "queued");
  t.pend(PendingMessageKind.Steering, "s1", "also this");
  t.pend(PendingMessageKind.Steering, "s2", "and that");
  await settle();
  t.endPrompt();
  await settle();
  t.endPrompt();
  await settle();
  t.endPrompt();
  await settle();

  assert.deepEqual(t.prompted(), ["first", "also this", "and that", "queued"]);
  assert.equal(t.state().queuedMessages, undefined);
});

test("a queued message switched to steering is steered once, not also run from the queue", async () => {
  const t = await withRunningTurn({ steering: { outcome: "injected" } });

  t.pend(PendingMessageKind.Queued, "q1", "also this");
  t.pend(PendingMessageKind.Steering, "q1", "also this");
  await settle();
  t.endPrompt();
  await settle();

  assert.deepEqual(
    t.calls.filter(c => c.method === "steer").map(c => c.args[1]),
    ["also this"],
  );
  assert.deepEqual(t.prompted(), ["first"]);
  assert.deepEqual(
    t.state().turns.map(turn => turn.message.text),
    ["first", "also this"],
  );
  assert.equal(t.state().queuedMessages, undefined);
});

test("a second steering message is sent once the agent took the first", async () => {
  const t = await withRunningTurn({ steering: { outcome: "injected" } });
  t.askPermission({
    sessionId: "draft",
    requestId: "perm-1",
    toolCall: { toolCallId: "tc1", title: "Run tests" },
    options: [{ kind: "allow_once", name: "Allow", optionId: "allow" }],
  });
  t.pend(PendingMessageKind.Steering, "s1", "also this");
  t.pend(PendingMessageKind.Steering, "s2", "and that");
  await settle();

  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "tc1",
    status: "completed",
  });
  t.startModelCall("draft");
  await settle();
  t.endPrompt();
  await settle();

  assert.deepEqual(
    t.calls.filter(c => c.method === "steer").map(c => c.args[1]),
    ["also this", "and that"],
  );
  assert.deepEqual(
    t.state().turns.map(turn => turn.message.text),
    ["first", "also this", "and that"],
  );
  assert.equal(t.state().queuedMessages, undefined);
});

test("a steering message taken during a tool call waits for it to finish", async () => {
  const t = await withRunningTurn({ steering: { outcome: "injected" } });
  t.askPermission({
    sessionId: "draft",
    requestId: "perm-1",
    toolCall: { toolCallId: "tc1", title: "Run tests" },
    options: [{ kind: "allow_once", name: "Allow", optionId: "allow" }],
  });

  t.pend(PendingMessageKind.Steering, "s1", "also this");
  await settle();
  const turnWhileAsking = t.state().activeTurn?.id;
  t.clientAction(t.chat, {
    type: ActionType.ChatToolCallConfirmed,
    turnId: "t1",
    toolCallId: "tc1",
    approved: true,
  } as StateAction);
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "tc1",
    status: "completed",
  });
  t.startModelCall("draft");

  assert.equal(turnWhileAsking, "t1");
  const [first] = t.state().turns;
  assert.equal(first.id, "t1");
  assert.deepEqual(
    first.responseParts.map(part =>
      part.kind === ResponsePartKind.ToolCall
        ? part.toolCall.status
        : part.kind,
    ),
    [ToolCallStatus.Completed],
  );
  assert.equal(t.state().activeTurn?.message.text, "also this");
});

test("a cancelled turn doesn't run the queue when its steering message is back", async () => {
  const { promise: steering, resolve: answer } =
    Promise.withResolvers<SteeringResponse>();
  const t = await withRunningTurn({ steering });
  t.pend(PendingMessageKind.Queued, "q1", "second");
  t.pend(PendingMessageKind.Steering, "s1", "also this");
  await settle();

  t.clientAction(t.chat, {
    type: ActionType.ChatTurnCancelled,
    turnId: "t1",
    duration: 0,
  } as StateAction);
  t.endPrompt("cancelled");
  await settle();
  answer({ outcome: "injected" });
  await settle();

  assert.deepEqual(t.prompted(), ["first"]);
  assert.equal(
    t.state().queuedMessages?.find(m => m.kind === PendingMessageKind.Steering),
    undefined,
  );
  assert.equal(t.state().queuedMessages?.length, 1);
});

test("a message queued while the history replays runs after it", async () => {
  const t = setup(
    {},
    {
      duringLoad: () =>
        t.clientAction(CHAT, {
          type: ActionType.ChatPendingMessageSet,
          kind: PendingMessageKind.Queued,
          id: "q1",
          message: { text: "later" },
        } as StateAction),
    },
  );
  t.listChanged({ sessions: [row("s1")] });

  await t.hooks.materialize(CHAT);
  await settle();

  assert.deepEqual(
    t.calls.filter(c => c.method === "prompt").map(c => c.args[1]),
    ["later"],
  );
});

test("a steering message replaced before its turn starts is sent once that turn has", async () => {
  const t = await withRunningTurn({ steering: { outcome: "injected" } });
  t.askPermission({
    sessionId: "draft",
    requestId: "perm-1",
    toolCall: { toolCallId: "tc1", title: "Run tests" },
    options: [{ kind: "allow_once", name: "Allow", optionId: "allow" }],
  });
  t.pend(PendingMessageKind.Steering, "s1", "also this");
  await settle();

  t.pend(PendingMessageKind.Steering, "s2", "and that");
  await settle();
  const steeredWhileWaiting = t.calls.filter(c => c.method === "steer").length;
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "tc1",
    status: "completed",
  });
  // The first call starts "also this", by then sent; the next, "and that".
  t.startModelCall("draft");
  await settle();
  t.startModelCall("draft");

  assert.equal(steeredWhileWaiting, 1);
  assert.deepEqual(
    t.state().turns.map(turn => turn.message.text),
    ["first", "also this"],
  );
  assert.equal(t.state().activeTurn?.message.text, "and that");
});

test("editing a request during its turn cancels it, and the edit waits for that", async () => {
  const t = await withRunningTurn();

  t.clientAction(t.chat, { type: ActionType.ChatTruncated } as StateAction);
  t.clientAction(t.chat, {
    type: ActionType.ChatTurnStarted,
    turnId: "t2",
    startedAt: new Date().toISOString(),
    message: { text: "edited" },
  } as StateAction);
  await settle();
  const promptedBeforeCancelled = t.prompted();
  t.endPrompt("cancelled");
  await settle();

  assert.deepEqual(
    t.calls.filter(c => c.method === "cancelPrompt").map(c => c.args),
    [["draft"]],
  );
  assert.deepEqual(promptedBeforeCancelled, ["first"]);
  assert.deepEqual(t.prompted(), ["first", "edited"]);
  assert.equal(t.state().activeTurn?.id, "t2");
  assert.deepEqual(t.state().turns, []);
});

/** The agent's announcement of the cursor before a user message, which a
 *  rewind can go back to (as `AgentClient` passes it on). */
const rewindCursor = (cursorId: string): SessionUpdate => ({
  sessionUpdate: "cursor_update",
  cursorId,
  _meta: { acpcode: { rewind: true } },
});

/** `withRunningTurn`, with `t1` ("first") done and `t2` ("second") done,
 *  the agent having announced `cursor` once it took "second" in. */
const withTwoTurns = async (options: Parameters<typeof setup>[1] = {}) => {
  const t = await withRunningTurn(options);
  t.endPrompt();
  await settle();
  t.clientAction(t.chat, {
    type: ActionType.ChatTurnStarted,
    turnId: "t2",
    startedAt: new Date().toISOString(),
    message: { text: "second" },
  } as StateAction);
  await settle();
  t.replay("draft", rewindCursor("before-second"));
  t.endPrompt();
  await settle();
  return t;
};

/** Chat's edit of the request after `kept`: truncate, then the edit. */
const editAfter = (
  t: Awaited<ReturnType<typeof withRunningTurn>>,
  kept: string | undefined,
  text: string,
) => {
  t.clientAction(t.chat, {
    type: ActionType.ChatTruncated,
    turnId: kept,
  } as StateAction);
  t.clientAction(t.chat, {
    type: ActionType.ChatTurnStarted,
    turnId: "t3",
    startedAt: new Date().toISOString(),
    message: { text },
  } as StateAction);
};

const rewindsAndPrompts = (calls: { method: string; args: unknown[] }[]) =>
  calls
    .filter(c => c.method === "rewindSession" || c.method === "prompt")
    .map(c => [c.method, c.args[1]]);

test("editing a request rewinds the agent to before it, then runs the edit", async () => {
  const t = await withTwoTurns();

  editAfter(t, "t1", "second, edited");
  await settle();

  assert.deepEqual(rewindsAndPrompts(t.calls), [
    ["prompt", "first"],
    ["prompt", "second"],
    ["rewindSession", "before-second"],
    ["prompt", "second, edited"],
  ]);
  assert.deepEqual(
    t.state().turns.map(turn => turn.id),
    ["t1"],
  );
});

test("editing a request still running rewinds only once its cancelled prompt is over", async () => {
  const t = await withRunningTurn();
  t.endPrompt();
  await settle();
  t.clientAction(t.chat, {
    type: ActionType.ChatTurnStarted,
    turnId: "t2",
    startedAt: new Date().toISOString(),
    message: { text: "second" },
  } as StateAction);
  await settle();
  t.replay("draft", rewindCursor("before-second"));

  editAfter(t, "t1", "second, edited");
  await settle();
  const beforeCancelled = rewindsAndPrompts(t.calls);
  t.endPrompt("cancelled");
  await settle();

  assert.deepEqual(beforeCancelled, [
    ["prompt", "first"],
    ["prompt", "second"],
  ]);
  assert.deepEqual(rewindsAndPrompts(t.calls), [
    ["prompt", "first"],
    ["prompt", "second"],
    ["rewindSession", "before-second"],
    ["prompt", "second, edited"],
  ]);
});

test("an edit runs on the agent's whole history when the agent refuses the rewind", async () => {
  const t = await withTwoTurns({ rewindRefusals: ["backgroundWork"] });

  editAfter(t, "t1", "second, edited");
  await settle();

  assert.deepEqual(rewindsAndPrompts(t.calls).at(-1), [
    "prompt",
    "second, edited",
  ]);
  assert.ok(t.logged.some(line => line.includes("refused (backgroundWork)")));
});

test("a rewind the agent refuses while it's still stopping is tried again before the edit runs", async () => {
  const t = await withTwoTurns({ rewindRefusals: ["busy", "busy"] });

  editAfter(t, "t1", "second, edited");
  await waitFor(() => t.prompted().length === 3);

  assert.deepEqual(rewindsAndPrompts(t.calls).slice(2), [
    ["rewindSession", "before-second"],
    ["rewindSession", "before-second"],
    ["rewindSession", "before-second"],
    ["prompt", "second, edited"],
  ]);
  assert.ok(!t.logged.some(line => line.includes("[rewind]")));
});

test("editing the first request has no cursor to rewind to, and runs the edit", async () => {
  const t = await withTwoTurns();

  editAfter(t, undefined, "first, edited");
  await settle();

  assert.deepEqual(rewindsAndPrompts(t.calls), [
    ["prompt", "first"],
    ["prompt", "second"],
    ["prompt", "first, edited"],
  ]);
});

test("a cursor a steering message gets leaves its turn's own cursor the one to rewind to", async () => {
  const t = await withTwoTurns();
  t.clientAction(t.chat, {
    type: ActionType.ChatTurnStarted,
    turnId: "t3",
    startedAt: new Date().toISOString(),
    message: { text: "third" },
  } as StateAction);
  await settle();
  t.replay("draft", rewindCursor("before-third"));
  t.replay("draft", rewindCursor("before-steered"));
  t.endPrompt();
  await settle();

  t.clientAction(t.chat, {
    type: ActionType.ChatTruncated,
    turnId: "t2",
  } as StateAction);
  await settle();

  assert.deepEqual(
    t.calls.filter(c => c.method === "rewindSession").map(c => c.args),
    [["draft", "before-third"]],
  );
});

test("a replayed history's cursors rewind the agent when a replayed request is edited", async () => {
  const t = setup();
  t.history.push(
    {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "next" },
    },
    rewindCursor("before-next"),
    {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "ok" },
      messageId: "m2",
    },
  );
  t.listChanged({ sessions: [row("s1")] });
  await t.hooks.materialize(CHAT);
  const [first] = t.host.server.chatState(CHAT)!.turns;

  t.clientAction(CHAT, {
    type: ActionType.ChatTruncated,
    turnId: first.id,
  } as StateAction);
  await settle();

  assert.equal(first.message.text, "hello");
  assert.deepEqual(
    t.calls.filter(c => c.method === "rewindSession").map(c => c.args),
    [["s1", "before-next"]],
  );
});

test("a turn dropped while waiting for the cancelled prompt never prompts", async () => {
  const t = await withRunningTurn();
  const edit = (turnId: string, text: string) => {
    t.clientAction(t.chat, { type: ActionType.ChatTruncated } as StateAction);
    t.clientAction(t.chat, {
      type: ActionType.ChatTurnStarted,
      turnId,
      startedAt: new Date().toISOString(),
      message: { text },
    } as StateAction);
  };

  edit("t2", "edited");
  await settle();
  t.replay("draft", {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "tail of first" },
  });
  t.askPermission({
    sessionId: "draft",
    requestId: "perm-late",
    toolCall: { toolCallId: "late", title: "Late" },
    options: [{ kind: "allow_once", name: "Allow", optionId: "allow" }],
  });
  const editedParts = t.state().activeTurn?.responseParts;
  edit("t3", "edited again");
  t.endPrompt("cancelled");
  await settle();

  assert.deepEqual(t.prompted(), ["first", "edited again"]);
  assert.deepEqual(editedParts, []);
  assert.deepEqual(
    t.calls.filter(c => c.method === "resolvePermission").map(c => c.args),
    [["perm-late", null]],
  );
  assert.equal(t.state().activeTurn?.id, "t3");
});

test("a turn in a chat whose history didn't load resumes the session instead", async () => {
  const t = setup({}, { failedLoads: 1 });
  t.listChanged({ sessions: [row("s1")] });
  await assert.rejects(t.hooks.materialize(CHAT));

  t.clientAction(CHAT, {
    type: ActionType.ChatTurnStarted,
    turnId: "t1",
    startedAt: new Date().toISOString(),
    message: { text: "still there?" },
  } as StateAction);
  await settle();

  assert.deepEqual(
    t.calls
      .filter(c => /^(load|resume)Session$/.test(c.method))
      .map(c => c.method),
    ["loadSession", "resumeSession"],
  );
  assert.deepEqual(
    t.calls.filter(c => c.method === "prompt").map(c => c.args[1]),
    ["still there?"],
  );
  const chat = t.host.server.chatState(CHAT)!;
  assert.equal(chat.activeTurn?.id, "t1");
  assert.deepEqual(chat.turns, []);
});

test("a turn the agent stops short says why", async () => {
  const t = await withRunningTurn();

  t.endPrompt("max_tokens");
  await settle();

  const [turn] = t.state().turns;
  assert.deepEqual(turn.responseParts, [
    {
      kind: ResponsePartKind.SystemNotification,
      content: "Stopped: the response reached the token limit.",
    },
  ]);
});

test("a turn's token usage reaches its AHP turn, counting cache reads as input", async () => {
  const t = await withRunningTurn();

  t.endPrompt("end_turn", {
    inputTokens: 10,
    cachedReadTokens: 500,
    cachedWriteTokens: 90,
    outputTokens: 40,
    totalTokens: 640,
  });
  await settle();

  assert.deepEqual(t.state().turns[0].usage, {
    inputTokens: 600,
    outputTokens: 40,
    cacheReadTokens: 500,
  });
});

const modelCall = (id: string, outputTokens: number, model = "opus") => ({
  id,
  model,
  inputTokens: 600,
  cachedTokens: 500,
  outputTokens,
  durationMs: 2000,
});

test("each finished model call updates the running turn's usage for VS Code's live stats", async () => {
  const t = await withRunningTurn();

  t.finishModelCall("draft", modelCall("msg_1", 74));
  t.finishModelCall("draft", modelCall("msg_2", 160));
  t.finishModelCall("draft", modelCall("msg_3", 16, "haiku"));
  await settle();

  assert.deepEqual(t.state().activeTurn?.usage, {
    inputTokens: 600,
    outputTokens: 16,
    cacheReadTokens: 500,
    model: "haiku",
    _meta: {
      turnTokenTotals: [
        {
          model: "opus",
          inputTokens: 1200,
          cachedTokens: 1000,
          outputTokens: 234,
        },
        {
          model: "haiku",
          inputTokens: 600,
          cachedTokens: 500,
          outputTokens: 16,
        },
      ],
      "vscode.modelCall": {
        schemaVersion: 1,
        sdkSessionId: "draft",
        eventId: "msg_3",
        model: "haiku",
        durationMs: 2000,
        inputTokens: 600,
        outputTokens: 16,
        cacheReadTokens: 500,
      },
    },
  });
});

test("a turn's final usage keeps its model calls' totals, so VS Code doesn't count them twice", async () => {
  const t = await withRunningTurn();
  t.finishModelCall("draft", modelCall("msg_1", 40));

  // The prompt's own usage differs from the call's: the turn's figures are
  // the prompt's, only the totals are the calls'.
  t.endPrompt("end_turn", {
    inputTokens: 10,
    cachedReadTokens: 700,
    cachedWriteTokens: 290,
    outputTokens: 40,
    totalTokens: 1040,
  });
  await settle();

  assert.deepEqual(t.state().turns[0].usage, {
    _meta: {
      turnTokenTotals: [
        {
          model: "opus",
          inputTokens: 600,
          cachedTokens: 500,
          outputTokens: 40,
        },
      ],
    },
    inputTokens: 1000,
    outputTokens: 40,
    cacheReadTokens: 700,
  });
});

test("a model call with no turn running reports no usage", async () => {
  const t = await withRunningTurn();
  t.endPrompt();
  await settle();

  t.finishModelCall("draft", modelCall("msg_1", 40));
  await settle();

  assert.equal(t.state().turns[0].usage, undefined);
  assert.equal(t.state().activeTurn, undefined);
});

test("a turn the agent starts on its own gets its model calls' usage too", async () => {
  const t = await withSubagent();
  t.endPrompt();
  await settle();
  t.host.idleWaitMs = 20;
  t.replay("draft", {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "The subagent is done." },
  });
  t.listChanged({ sessions: [indexedRow("draft", { state: "running" })] });

  t.finishModelCall("draft", modelCall("msg_9", 50));

  assert.equal(
    t.state().activeTurn?.message.origin?.kind,
    "systemNotification",
  );
  assert.deepEqual(t.state().activeTurn?.usage?._meta?.turnTokenTotals, [
    { model: "opus", inputTokens: 600, cachedTokens: 500, outputTokens: 50 },
  ]);
});

/** A prompt whose first turn made a model call and a steering message the
 *  agent took, which runs on as a turn of its own. */
const withSteeredTurn = async () => {
  const t = await withRunningTurn({ steering: { outcome: "injected" } });
  t.finishModelCall("draft", modelCall("msg_1", 40));
  t.pend(PendingMessageKind.Steering, "s1", "also this");
  await settle();
  return t;
};
const promptUsage = {
  inputTokens: 10,
  cachedReadTokens: 700,
  cachedWriteTokens: 290,
  outputTokens: 65,
  totalTokens: 1065,
};

test("a steered turn counts only its own model calls", async () => {
  const t = await withSteeredTurn();

  t.startModelCall("draft");
  t.finishModelCall("draft", modelCall("msg_2", 25));
  t.endPrompt("end_turn", promptUsage);
  await settle();

  const [first, steered] = t.state().turns;
  assert.deepEqual(
    [
      first.usage?._meta?.turnTokenTotals,
      steered.usage?._meta?.turnTokenTotals,
    ],
    [
      [
        {
          model: "opus",
          inputTokens: 600,
          cachedTokens: 500,
          outputTokens: 40,
        },
      ],
      [
        {
          model: "opus",
          inputTokens: 600,
          cachedTokens: 500,
          outputTokens: 25,
        },
      ],
    ],
  );
});

test("a steered turn without model calls of its own isn't given the whole prompt's usage", async () => {
  const t = await withSteeredTurn();

  t.endPrompt("end_turn", promptUsage);
  await settle();

  const [first, steered] = t.state().turns;
  assert.equal(first.usage?.outputTokens, 40);
  assert.equal(steered.usage, undefined);
});

test("the agent's context window usage fills the session's context gauge", async () => {
  const t = await withRunningTurn();
  const session = "ahp-session:/acp-claude/draft";
  t.host.server.dispatch(session, {
    type: ActionType.SessionMetaChanged,
    _meta: { other: 1 },
  } as StateAction);

  t.replay("draft", {
    sessionUpdate: "usage_update",
    used: 1200,
    size: 200000,
  });
  t.endPrompt();
  await settle();
  t.replay("draft", {
    sessionUpdate: "usage_update",
    used: 1500,
    size: 200000,
  });

  assert.deepEqual(t.host.server.sessionState(session)!._meta, {
    other: 1,
    "copilot.usageInfo": {
      currentTokens: 1500,
      tokenLimit: 200000,
      messagesLength: 1,
    },
  });
  assert.equal(t.state().turns[0].usage, undefined);
});

test("a turn without token usage reports none", async () => {
  const t = await withRunningTurn();

  t.endPrompt();
  await settle();

  assert.equal(t.state().turns[0].usage, undefined);
});

test("context window usage sent while a session loads shows once it opens", async () => {
  const t = setup(
    {},
    {
      duringLoad: () =>
        t.replay("s1", {
          sessionUpdate: "usage_update",
          used: 900,
          size: 1000,
        }),
    },
  );
  t.listChanged({ sessions: [row("s1")] });

  await t.hooks.materialize(CHAT);

  assert.deepEqual(t.host.server.sessionState(SESSION)!._meta, {
    "copilot.usageInfo": {
      currentTokens: 900,
      tokenLimit: 1000,
      messagesLength: 0,
    },
  });
});

test("only the primary chat's valid context window readings fill the gauge", async () => {
  const t = setup();
  t.listChanged({ sessions: [row("s1")] });
  await t.hooks.materialize(CHAT);
  const [turn] = t.host.server.chatState(CHAT)!.turns;
  await (t.hooks.handlers.createChat as (p: unknown) => Promise<null>)({
    channel: SESSION,
    chat: "ahp-chat:/fork",
    source: { kind: ChatSourceKind.Fork, chat: CHAT, turnId: turn.id },
  });
  t.replay("s1", { sessionUpdate: "usage_update", used: 100, size: 1000 });

  t.replay("fork-1", { sessionUpdate: "usage_update", used: 500, size: 1000 });
  t.replay("s1", { sessionUpdate: "usage_update", used: 200, size: 0 });
  t.replay("s1", { sessionUpdate: "usage_update", used: 1.5, size: 1000 });

  assert.deepEqual(t.host.server.sessionState(SESSION)!._meta, {
    "copilot.usageInfo": {
      currentTokens: 100,
      tokenLimit: 1000,
      messagesLength: 1,
    },
  });
});

test("creating a session that already exists fails without a second ACP session", async () => {
  const t = setup();
  const create = t.hooks.handlers.createSession as (
    p: unknown,
  ) => Promise<null>;
  const params = {
    channel: "ahp-session:/acp-claude/draft",
    provider: "acp-claude",
  };
  await create(params);

  await assert.rejects(
    async () => create(params),
    (err: { code?: number }) => err.code === AhpErrorCodes.SessionAlreadyExists,
  );
  assert.equal(t.calls.filter(c => c.method === "newSession").length, 1);
});

test("a simple attachment reaches the agent as its model representation", async () => {
  const t = setup();
  const draft = "ahp-session:/acp-claude/draft";
  await (t.hooks.handlers.createSession as (p: unknown) => Promise<null>)({
    channel: draft,
    provider: "acp-claude",
  });
  const chat = t.host.server.sessionState(draft)!.defaultChat!;

  t.clientAction(chat, {
    type: ActionType.ChatTurnStarted,
    turnId: "t1",
    startedAt: new Date().toISOString(),
    message: {
      text: "look",
      attachments: [
        { type: "simple", label: "Problems", modelRepresentation: "2 errors" },
      ],
    },
  } as StateAction);
  await settle();

  const [prompt] = t.calls.filter(c => c.method === "prompt");
  assert.deepEqual(prompt.args[2], [
    {
      name: "Problems",
      mimeType: "text/plain",
      data: Buffer.from("2 errors").toString("base64"),
    },
  ]);
});

test("an attached editor selection reaches the agent as its line span", async () => {
  const t = setup();
  const draft = "ahp-session:/acp-claude/draft";
  await (t.hooks.handlers.createSession as (p: unknown) => Promise<null>)({
    channel: draft,
    provider: "acp-claude",
  });
  const chat = t.host.server.sessionState(draft)!.defaultChat!;
  const selected = (start: number, end: number, endCharacter: number) => ({
    type: "resource",
    label: "a.ts",
    uri: "file:///w/a.ts",
    selection: {
      range: {
        start: { line: start, character: 0 },
        end: { line: end, character: endCharacter },
      },
    },
  });

  t.clientAction(chat, {
    type: ActionType.ChatTurnStarted,
    turnId: "t1",
    startedAt: new Date().toISOString(),
    message: {
      text: "look",
      // Lines 10-12 to column 4; whole lines 10-12 (ends at 13:0); in line 10.
      attachments: [selected(9, 11, 4), selected(9, 12, 0), selected(9, 9, 4)],
    },
  } as StateAction);
  await settle();

  const [prompt] = t.calls.filter(c => c.method === "prompt");
  assert.deepEqual(
    (prompt.args[2] as { line?: number; endLine?: number }[]).map(
      ({ line, endLine }) => [line, endLine],
    ),
    [
      [10, 12],
      [10, 12],
      [10, undefined],
    ],
  );
});

test("an edit shows as a file edit whose sides Chat reads from the host", async () => {
  const t = await withRunningTurn();
  const read = t.hooks.handlers.resourceRead as (p: unknown) => {
    data: string;
  };

  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "e1",
    title: "Edit a.txt",
    kind: "edit",
    content: [
      {
        type: "diff",
        path: "/w/a.txt",
        oldText: "a\nb\n",
        newText: "a\nc\nd\n",
      },
    ],
  });

  const part = t.state().activeTurn?.responseParts[0];
  assert.equal(part?.kind, ResponsePartKind.ToolCall);
  const [edit] = (part as { toolCall: { content: FileEdit[] } }).toolCall
    .content;
  assert.equal(edit.before?.uri, "file:///w/a.txt");
  // Plain paths: Chat sends back what its URI parser makes of them.
  assert.match(edit.after!.content.uri, /^acpcode-content:\/[0-9a-f]+$/);
  assert.deepEqual(edit.diff, { added: 2, removed: 1 });
  assert.equal(read({ uri: edit.before!.content.uri }).data, "a\nb\n");
  assert.equal(read({ uri: edit.after!.content.uri }).data, "a\nc\nd\n");

  (t.hooks.handlers.disposeSession as (p: unknown) => null)({
    channel: "ahp-session:/acp-claude/draft",
  });
  assert.throws(() => read({ uri: edit.after!.content.uri }), /not found/);
});

test("a tool call keeps the agent's tool name and a failure its error", async () => {
  const t = await withRunningTurn();

  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "b1",
    title: "Run the tests",
    kind: "execute",
    _meta: { acpcode: { toolName: "Bash" } },
  });
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "b1",
    status: "failed",
    rawOutput: [{ type: "text", text: "npm ERR! missing script: tests" }],
  });

  const part = t.state().activeTurn?.responseParts[0] as {
    toolCall: { toolName: string; error?: { message: string } };
  };
  assert.equal(part.toolCall.toolName, "Bash");
  assert.equal(part.toolCall.error?.message, "npm ERR! missing script: tests");
});

test("a shell command becomes a terminal once Chat can label it", async () => {
  const t = await withRunningTurn();
  const toolCall = (id: string) =>
    t
      .state()
      .activeTurn?.responseParts.map(
        p =>
          (
            p as {
              toolCall: {
                toolCallId: string;
                toolInput?: string;
                intention?: string;
                _meta?: object;
              };
            }
          ).toolCall,
      )
      .find(c => c.toolCallId === id);
  const terminal = { toolKind: "terminal" };

  // Claude streams the input, the command before its description.
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "b1",
    title: "Terminal",
    kind: "execute",
    rawInput: {},
  });
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "b1",
    rawInput: { command: "npm test" },
  });
  const partial = { ...toolCall("b1") };
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "b1",
    rawInput: { command: "npm test" },
    _meta: { acpcode: { intention: "Run the tests" } },
  });
  // Sent whole, without an intention.
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "c1",
    title: "npm test",
    kind: "execute",
    rawInput: { command: "npm test", cwd: "/w" },
  });
  // Run in the session's directory, which it says.
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "cd1",
    title: "npm test",
    kind: "execute",
    rawInput: { command: "cd /w && npm test", timeout: 5 },
  });
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "n1",
    title: "Terminal",
    kind: "execute",
    rawInput: {},
  });
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "n1",
    rawInput: { command: "ls" },
  });
  const undescribed = { ...toolCall("n1") };
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "n1",
    status: "completed",
  });
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "d1",
    title: "A dynamic tool",
    kind: "execute",
    rawInput: { arguments: {} },
  });

  assert.deepEqual(JSON.parse(partial.toolInput!), { command: "npm test" });
  assert.equal(partial._meta, undefined);
  assert.deepEqual(toolCall("b1")!._meta, terminal);
  assert.equal(toolCall("b1")!.intention, "Run the tests");
  assert.deepEqual(toolCall("c1")!._meta, terminal);
  assert.deepEqual(JSON.parse(toolCall("cd1")!.toolInput!), {
    command: "npm test",
    timeout: 5,
  });
  assert.equal(undescribed._meta, undefined);
  assert.deepEqual(toolCall("n1")!._meta, terminal);
  assert.equal(toolCall("d1")!._meta, undefined);
});

test("a shell command is titled with its intention, not its command line", async () => {
  const t = await withRunningTurn();
  const call = (id: string) =>
    t
      .state()
      .activeTurn?.responseParts.map(
        p =>
          (
            p as {
              toolCall: {
                toolCallId: string;
                invocationMessage?: string;
                intention?: string;
                _meta?: object;
                confirmationTitle?: string;
                pastTenseMessage?: string;
                toolInput?: string;
              };
            }
          ).toolCall,
      )
      .find(c => c.toolCallId === id);
  const titleOf = (id: string) => call(id)?.invocationMessage;

  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "b1",
    title: "Terminal",
    kind: "execute",
    rawInput: {},
  });
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "b1",
    title: "npm test -- --long --flags",
    rawInput: { command: "npm test -- --long --flags" },
    _meta: { acpcode: { intention: "Run the tests" } },
  });
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "b1",
    title: "npm test -- --long --flags",
  });
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "i1",
    title: "Create an issue",
    kind: "other",
    rawInput: {},
    _meta: { acpcode: { intention: "A long issue body" } },
  });
  t.askPermission({
    sessionId: "draft",
    requestId: "perm-p1",
    toolCall: {
      toolCallId: "p1",
      title: "rm -rf build",
      kind: "execute",
      rawInput: { command: "cd /w && rm -rf build" },
      _meta: { acpcode: { intention: "Remove the build" } },
    },
    options: [{ optionId: "ok", name: "Allow", kind: "allow_once" }],
  });
  const asked = { ...call("p1") };
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "b1",
    status: "completed",
  });

  assert.equal(titleOf("b1"), "Run the tests");
  assert.equal(titleOf("i1"), "Create an issue");
  assert.equal(asked.confirmationTitle, "Remove the build");
  // What Chat's terminal card is labelled with.
  assert.equal(asked.intention, "Remove the build");
  assert.deepEqual(asked._meta, { toolKind: "terminal" });
  // What it's asked for runs as it is, `cd` and all.
  assert.deepEqual(JSON.parse(asked.toolInput!), {
    command: "cd /w && rm -rf build",
  });
  assert.equal(call("b1")?.intention, "Run the tests");
  assert.equal(call("i1")?.intention, undefined);
  assert.equal(call("b1")?.pastTenseMessage, "Run the tests");
});

const form = (requestId: string): ElicitationRequestEvent => ({
  requestId,
  sessionId: "draft",
  form: {
    message: "Which database?",
    questions: [
      {
        key: "question_0",
        property: {
          type: "string",
          oneOf: [
            { const: "Postgres", title: "Postgres" },
            { const: "Redis", title: "Redis" },
          ],
        },
        required: false,
        freeText: "question_0_custom",
      },
    ],
  },
});

const UNANSWERED_NOTICE = "Went ahead without your answer.";

// A form the agent goes on without.
const asyncForm = (requestId: string): ElicitationRequestEvent => {
  const event = form(requestId);
  return {
    ...event,
    form: { ...event.form, unansweredNotice: UNANSWERED_NOTICE },
  };
};

const noticesOf = (turn: { responseParts: readonly ResponsePart[] }) =>
  turn.responseParts.flatMap(part =>
    part.kind === ResponsePartKind.SystemNotification ? [part.content] : [],
  );

const elicitationsResolved = (calls: { method: string; args: unknown[] }[]) =>
  calls.filter(c => c.method === "resolveElicitation").map(c => c.args);

/** Chat answering the turn's sign-in question with `method`, or declining. */
const answerSignIn = (
  t: Awaited<ReturnType<typeof withRunningTurn>>,
  method?: string,
) => {
  const part = t.state().activeTurn?.responseParts.at(-1);
  assert.equal(part?.kind, ResponsePartKind.InputRequest);
  const { request } = part as { request: { id: string; message?: string } };
  assert.match(request.message ?? "", /isn't signed in/);
  t.clientAction(t.chat, {
    type: ActionType.ChatInputCompleted,
    requestId: request.id,
    response: method
      ? ChatInputResponseKind.Accept
      : ChatInputResponseKind.Decline,
    answers: method && {
      method: {
        state: ChatInputAnswerState.Submitted,
        value: { kind: ChatInputAnswerValueKind.Selected, value: method },
      },
    },
  } as StateAction);
  return settle();
};

const signIns = (calls: { method: string; args: unknown[] }[]) =>
  calls.filter(c => c.method === "signIn").map(c => c.args[0]);

const errorOf = (
  turn: { responseParts: readonly ResponsePart[] } | undefined,
) =>
  turn?.responseParts.flatMap(part =>
    part.kind === ResponsePartKind.Error ? [part.error.message] : [],
  );

const cancelTurn = (t: Awaited<ReturnType<typeof withRunningTurn>>) => {
  t.clientAction(t.chat, {
    type: ActionType.ChatTurnCancelled,
    turnId: "t1",
    duration: 0,
  } as StateAction);
  return settle();
};

test("a prompt the agent refuses until signed in asks how to sign in, then runs again", async () => {
  const t = await withRunningTurn({ signedOut: "prompts" });

  await answerSignIn(t, "console");
  await settle();

  assert.deepEqual(signIns(t.calls), ["console"]);
  assert.deepEqual(t.prompted(), ["first", "first"]);
  t.endPrompt();
  await settle();
  assert.deepEqual(noticesOf(t.state().turns[0]), [
    "Finish signing in to Claude in your browser.",
    "Signed in to Claude (Max, me@example.com).",
  ]);
});

test("a session the agent refuses until signed in is made by its first turn, once signed in", async () => {
  const t = await withRunningTurn({
    agentKind: "codex",
    signedOut: "sessions",
  });

  // Created all the same, so the turn can ask.
  assert.equal(t.host.server.sessionState(t.draft)!.lifecycle, "ready");
  await answerSignIn(t, "login");
  await settle();

  // The prompt goes to the session made once signed in.
  assert.deepEqual(
    t.calls.filter(c => c.method === "prompt").map(c => c.args[0]),
    ["draft"],
  );
  assert.equal(
    noticesOf(t.state().activeTurn!).at(-1),
    "Signed in to Codex (Max, me@example.com).",
  );
});

test("a first turn sent before a refused creation settles still signs in", async () => {
  const t = await withRunningTurn({
    agentKind: "codex",
    signedOut: "sessions",
    knownOptions: true,
  });

  await answerSignIn(t, "login");
  await settle();

  assert.deepEqual(
    t.calls.filter(c => c.method === "prompt").map(c => c.args[0]),
    ["draft"],
  );
});

test("declining to sign in ends the turn quietly, saying the message wasn't sent", async () => {
  const t = await withRunningTurn({ signedOut: "prompts" });

  await answerSignIn(t);

  const turn = t.state().turns.at(-1);
  assert.equal(turn?.state, TurnState.Cancelled);
  assert.deepEqual(noticesOf(turn!), [
    "Claude isn't signed in, so your message wasn't sent.",
  ]);
  assert.deepEqual(signIns(t.calls), []);
});

test("a session waiting to sign in is only made by its first turn, with the config and directories set meanwhile", async () => {
  const t = setup({}, { agentKind: "codex", signedOut: "sessions" });
  const draft = "ahp-session:/acp-codex/draft";
  await (t.hooks.handlers.createSession as (p: unknown) => Promise<null>)({
    channel: draft,
    provider: "acp-codex",
  });
  await settle();

  t.clientAction(draft, {
    type: ActionType.SessionConfigChanged,
    config: { "acp.mode": "plan" },
  } as StateAction);
  t.clientAction(draft, {
    type: ActionType.SessionWorkingDirectorySet,
    directory: "file:///more",
  });
  await settle();

  // Only the refused creation: nothing else asks the agent meanwhile.
  assert.deepEqual(
    t.calls
      .map(c => c.method)
      .filter(m => ["newSession", "resumeSession"].includes(m)),
    ["newSession"],
  );
  assert.equal(
    t.host.server.sessionState(draft)!.config?.values["acp.mode"],
    "plan",
  );
});

test("a failed sign-in fails the turn with its reason", async () => {
  const t = await withRunningTurn({
    signedOut: "prompts",
    signIn: () =>
      Promise.reject(new Error("Subscription sign-in failed: nope")),
  });

  await answerSignIn(t, "login");
  await settle();

  assert.deepEqual(errorOf(t.state().turns.at(-1)), [
    "Subscription sign-in failed: nope",
  ]);
  assert.deepEqual(t.prompted(), ["first"]);
});

test("a prompt refused again after signing in fails the turn instead of asking again", async () => {
  const t = await withRunningTurn({
    signedOut: "prompts",
    signIn: () => Promise.resolve(), // stays signed out
  });

  await answerSignIn(t, "login");
  await settle();

  assert.deepEqual(signIns(t.calls), ["login"]);
  assert.deepEqual(t.prompted(), ["first", "first"]);
  assert.equal(t.state().turns.at(-1)?.state, TurnState.Error);
});

test("an agent with no sign-in to offer fails the turn without asking", async () => {
  const t = await withRunningTurn({ signedOut: "prompts", signInMethods: [] });

  assert.equal(t.state().activeTurn, undefined);
  assert.deepEqual(errorOf(t.state().turns.at(-1)), [
    "Claude isn't signed in: sign in with its CLI.",
  ]);
});

test("stopping the turn while it asks how to sign in signs nothing in", async () => {
  const t = await withRunningTurn({ signedOut: "prompts" });

  await cancelTurn(t);

  assert.deepEqual(signIns(t.calls), []);
  assert.deepEqual(t.prompted(), ["first"]);
  assert.notEqual(t.state().turns.at(-1)?.state, TurnState.Error);
});

test("stopping the turn while signing in stops the sign-in", async () => {
  const t = await withRunningTurn({
    signedOut: "prompts",
    signIn: signal =>
      new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("aborted"))),
      ),
  });
  await answerSignIn(t, "login");

  await cancelTurn(t);

  const [[, signal]] = t.calls
    .filter(c => c.method === "signIn")
    .map(c => c.args as [string, AbortSignal]);
  assert.equal(signal.aborted, true);
  assert.deepEqual(t.prompted(), ["first"]);
  assert.notEqual(t.state().turns.at(-1)?.state, TurnState.Error);
});

test("an agent's form is asked in the running turn and answered with Chat's answers", async () => {
  const t = await withRunningTurn();

  t.askForm(form("elicit-1"));
  const part = t.state().activeTurn?.responseParts.at(-1);
  assert.equal(part?.kind, ResponsePartKind.InputRequest);
  const { request } = part as { request: { id: string; message?: string } };
  assert.equal(request.message, "Which database?");
  // A draft Chat synced, then the submit without answers of its own.
  t.clientAction(t.chat, {
    type: ActionType.ChatInputAnswerChanged,
    requestId: request.id,
    questionId: "question_0",
    answer: {
      state: ChatInputAnswerState.Submitted,
      value: { kind: ChatInputAnswerValueKind.Selected, value: "Redis" },
    },
  } as StateAction);
  t.clientAction(t.chat, {
    type: ActionType.ChatInputCompleted,
    requestId: request.id,
    response: ChatInputResponseKind.Accept,
  } as StateAction);

  assert.deepEqual(elicitationsResolved(t.calls), [
    ["elicit-1", { action: "accept", content: { question_0: "Redis" } }],
  ]);
});

test("a form still unanswered when its turn ends is cancelled", async () => {
  const t = await withRunningTurn();

  t.askForm(form("elicit-1"));
  t.endPrompt();
  await settle();

  assert.deepEqual(elicitationsResolved(t.calls), [
    ["elicit-1", { action: "cancel" }],
  ]);
  // Only Codex's questions go on without an answer.
  assert.deepEqual(noticesOf(t.state().turns[0]), []);
});

test("Codex's question still unanswered when its turn ends says Codex went ahead", async () => {
  const t = await withRunningTurn();

  t.askForm(asyncForm("elicit-1"));
  t.endPrompt();
  await settle();

  assert.deepEqual(elicitationsResolved(t.calls), [
    ["elicit-1", { action: "cancel" }],
  ]);
  assert.deepEqual(noticesOf(t.state().turns[0]), [UNANSWERED_NOTICE]);
});

test("a turn stopped short with Codex's question open says both why and that it went ahead", async () => {
  const t = await withRunningTurn();

  t.askForm(asyncForm("elicit-1"));
  t.endPrompt("max_tokens");
  await settle();

  assert.deepEqual(noticesOf(t.state().turns[0]), [
    "Stopped: the response reached the token limit.",
    UNANSWERED_NOTICE,
  ]);
});

test("a turn with Codex's question answered, or one that's cancelled, doesn't say it went ahead", async () => {
  const answered = await withRunningTurn();
  answered.askForm(asyncForm("elicit-1"));
  const { request } = answered.state().activeTurn!.responseParts.at(-1) as {
    request: { id: string };
  };
  answered.clientAction(answered.chat, {
    type: ActionType.ChatInputCompleted,
    requestId: request.id,
    response: ChatInputResponseKind.Decline,
  } as StateAction);
  answered.endPrompt();
  const cancelled = await withRunningTurn();
  cancelled.askForm(asyncForm("elicit-1"));
  cancelled.endPrompt("cancelled");
  await settle();

  assert.deepEqual(noticesOf(answered.state().turns[0]), []);
  assert.deepEqual(noticesOf(cancelled.state().turns[0]), []);
});

test("a form open when a steering message completes its turn is asked again in the next, with its drafts", async () => {
  // Claude reads the message only at its next model call, once the form's
  // answered.
  const t = await withRunningTurn({
    agentKind: "codex",
    steering: { outcome: "injected" },
  });
  t.askForm(form("elicit-1"));
  const inputOf = () =>
    t
      .state()
      .activeTurn!.responseParts.findLast(
        p => p.kind === ResponsePartKind.InputRequest,
      ) as { request: { id: string; answers?: unknown } };
  const first = inputOf().request.id;
  const draft = {
    state: ChatInputAnswerState.Draft,
    value: { kind: ChatInputAnswerValueKind.Selected, value: "Redis" },
  };
  t.clientAction(t.chat, {
    type: ActionType.ChatInputAnswerChanged,
    requestId: first,
    questionId: "question_0",
    answer: draft,
  } as StateAction);

  t.pend(PendingMessageKind.Steering, "s1", "also this");
  await settle();
  const again = inputOf().request;
  // Chat cancels the one it stopped showing.
  t.clientAction(t.chat, {
    type: ActionType.ChatInputCompleted,
    requestId: first,
    response: ChatInputResponseKind.Cancel,
  } as StateAction);
  t.clientAction(t.chat, {
    type: ActionType.ChatInputCompleted,
    requestId: again.id,
    response: ChatInputResponseKind.Accept,
  } as StateAction);

  assert.equal(t.state().activeTurn?.message.text, "also this");
  assert.notEqual(again.id, first);
  assert.deepEqual(again.answers, { question_0: draft });
  assert.deepEqual(elicitationsResolved(t.calls), [
    ["elicit-1", { action: "accept", content: { question_0: "Redis" } }],
  ]);
});

test("Codex's question carried past a steering message says it went ahead in the turn it ends in", async () => {
  const t = await withRunningTurn({ steering: { outcome: "injected" } });
  t.askForm(asyncForm("elicit-1"));

  t.pend(PendingMessageKind.Steering, "s1", "also this");
  await settle();
  t.endPrompt();
  await settle();

  const [steeredFrom, steered] = t.state().turns;
  assert.deepEqual(noticesOf(steeredFrom), []);
  assert.deepEqual(noticesOf(steered), [UNANSWERED_NOTICE]);
});

test("a form is declined when Chat declines it, and cancelled when the turn is stopped", async () => {
  const t = await withRunningTurn();
  const idOf = () =>
    (
      t.state().activeTurn?.responseParts.at(-1) as {
        request: { id: string };
      }
    ).request.id;

  t.askForm(form("elicit-1"));
  t.clientAction(t.chat, {
    type: ActionType.ChatInputCompleted,
    requestId: idOf(),
    response: ChatInputResponseKind.Decline,
  } as StateAction);
  t.askForm(form("elicit-2"));
  t.clientAction(t.chat, {
    type: ActionType.ChatTurnCancelled,
    turnId: "t1",
    duration: 0,
  } as StateAction);

  assert.deepEqual(elicitationsResolved(t.calls), [
    ["elicit-1", { action: "decline" }],
    ["elicit-2", { action: "cancel" }],
  ]);
});

/** Stops a turn the agent started, which a test leaves asking. */
const stopAgentTurn = (t: ReturnType<typeof setup>, chat: string) => {
  const turn = t.host.server.chatState(chat)?.activeTurn;
  if (turn) {
    t.clientAction(chat, {
      type: ActionType.ChatTurnCancelled,
      turnId: turn.id,
      duration: 0,
    } as StateAction);
  }
};

test("a form asked with no turn running is asked in a turn the agent started", async ctx => {
  const t = setup();
  t.host.idleWaitMs = 1_000;
  await (t.hooks.handlers.createSession as (p: unknown) => Promise<null>)({
    channel: "ahp-session:/acp-claude/draft",
    provider: "acp-claude",
  });
  const chat = t.host.server.sessionState(
    "ahp-session:/acp-claude/draft",
  )!.defaultChat!;
  ctx.after(() => stopAgentTurn(t, chat));

  t.askForm(form("elicit-1"));

  const turn = t.host.server.chatState(chat)!.activeTurn;
  assert.equal(turn?.message.origin?.kind, "systemNotification");
  assert.equal(turn?.responseParts.at(-1)?.kind, ResponsePartKind.InputRequest);
  assert.deepEqual(elicitationsResolved(t.calls), []);
});

test("a form of a session with no chat here is cancelled", async () => {
  const t = setup();
  await (t.hooks.handlers.createSession as (p: unknown) => Promise<null>)({
    channel: "ahp-session:/acp-claude/draft",
    provider: "acp-claude",
  });

  t.askForm({ ...form("elicit-1"), sessionId: "unknown" });

  assert.deepEqual(elicitationsResolved(t.calls), [
    ["elicit-1", { action: "cancel" }],
  ]);
});

test("a turn the agent started stays open while it asks permission, and ends once answered", async ctx => {
  const t = await withRunningTurn();
  t.endPrompt();
  await settle();
  t.host.idleWaitMs = 20;
  ctx.after(() => stopAgentTurn(t, t.chat));

  t.askPermission({
    sessionId: "draft",
    requestId: "perm-1",
    toolCall: { toolCallId: "e1", title: "Edit a.ts" },
    options: [{ kind: "allow_once", name: "Allow", optionId: "allow" }],
  });
  const turn = t.state().activeTurn!.id;
  await new Promise(resolve => setTimeout(resolve, 60));
  const openWhileAsking = t.state().activeTurn?.id;
  t.clientAction(t.chat, {
    type: ActionType.ChatToolCallConfirmed,
    turnId: turn,
    toolCallId: "e1",
    approved: true,
  } as StateAction);
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "e1",
    status: "completed",
  });

  assert.equal(openWhileAsking, turn);
  await waitFor(() => !t.state().activeTurn, 500);
});

test("a turn the agent started stays open while a call of it runs", async ctx => {
  const t = await withRunningTurn();
  t.endPrompt();
  await settle();
  t.host.idleWaitMs = 20;
  ctx.after(() => stopAgentTurn(t, t.chat));

  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "b1",
    title: "Build",
    kind: "execute",
    status: "in_progress",
  });
  const turn = t.state().activeTurn!.id;
  await new Promise(resolve => setTimeout(resolve, 60));
  const openWhileRunning = t.state().activeTurn?.id;
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "b1",
    status: "completed",
  });

  assert.equal(openWhileRunning, turn);
  await waitFor(() => !t.state().activeTurn, 500);
});

test("a shell command's card shows its output, not text repeating its intention", async () => {
  const t = await withRunningTurn();
  const text = (value: string) => ({
    type: "content" as const,
    content: { type: "text" as const, text: value },
  });
  const contentOf = (index = 0) =>
    (
      t.state().activeTurn?.responseParts[index] as {
        toolCall: {
          content?: { text: string }[];
          invocationMessage?: string;
          error?: { message: string };
        };
      }
    ).toolCall;

  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "b1",
    title: "git status --short",
    kind: "execute",
    rawInput: { command: "git status --short" },
    _meta: { acpcode: { intention: "Show changes" } },
    content: [text("Show changes")],
  });
  const running = contentOf();
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "b1",
    status: "completed",
    content: [text(" M a.ts")],
  });

  // A failure: output first, then an update with only the intention.
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "b2",
    title: "npm test",
    kind: "execute",
    rawInput: { command: "npm test" },
    _meta: { acpcode: { intention: "Run the tests" } },
  });
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "b2",
    content: [text("1 failing")],
  });
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "b2",
    status: "failed",
    content: [text("Run the tests")],
  });
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "b3",
    title: "npm run lint",
    kind: "execute",
    rawInput: { command: "npm run lint" },
    _meta: { acpcode: { intention: "Lint" } },
  });
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "b3",
    status: "failed",
    content: [text("2 problems")],
  });

  assert.equal(running.invocationMessage, "Show changes");
  assert.equal(running.content, undefined);
  assert.deepEqual(
    contentOf().content?.map(c => c.text),
    [" M a.ts"],
  );
  assert.deepEqual(
    contentOf(1).content?.map(c => c.text),
    ["1 failing"],
  );
  assert.equal(contentOf(1).error?.message, "Run the tests");
  assert.equal(contentOf(2).error?.message, "2 problems");
});

/** A running turn whose agent started a subagent with the call `a1`, as
 *  `foldSubagent` makes it of the subagent's launch. */
const withSubagent = async () => {
  const t = await withRunningTurn();
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "a1",
    title: "Find the config",
    kind: "think",
    status: "in_progress",
    rawInput: { prompt: "Look for X" },
    _meta: {
      acpcode: { toolName: "Agent", subagent: { prompt: "Look for X" } },
    },
  });
  const subagentChat = `${t.chat}/subagent/a1`;
  const toolCallsOf = (turn: { responseParts: readonly ResponsePart[] }) =>
    turn.responseParts.flatMap(p =>
      p.kind === ResponsePartKind.ToolCall ? [p.toolCall] : [],
    );
  const subagentState = () => t.host.server.chatState(subagentChat);
  const catalogEntry = () =>
    t.host.server
      .sessionState(t.draft)!
      .chats.find(c => c.resource === subagentChat);
  return { ...t, subagentChat, toolCallsOf, subagentState, catalogEntry };
};

test("a subagent's tool calls run in its own chat, which its call's card shows", async () => {
  const t = await withSubagent();

  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "r1",
    title: "Read a.ts",
    kind: "read",
    _meta: { acpcode: { parentToolCallId: "a1" } },
  });
  // A later update of it may not name its parent.
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "r1",
    status: "completed",
  });
  const whileRunning = t.catalogEntry();
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "completed",
  });

  const [spawn] = t.toolCallsOf(t.state().activeTurn!);
  assert.deepEqual(
    t.toolCallsOf(t.state().activeTurn!).map(c => c.toolCallId),
    ["a1"],
  );
  assert.deepEqual(spawn._meta, {
    toolKind: "subagent",
    subagentDescription: "Find the config",
  });
  assert.deepEqual(
    spawn.status === ToolCallStatus.Completed ? spawn.content : undefined,
    [
      {
        type: "subagent",
        resource: t.subagentChat,
        title: "Find the config",
      },
    ],
  );
  assert.deepEqual(
    {
      origin: whileRunning?.origin,
      interactivity: whileRunning?.interactivity,
      status: whileRunning?.status,
    },
    {
      origin: { kind: "tool", chat: t.chat, toolCallId: "a1" },
      interactivity: ChatInteractivity.ReadOnly,
      status: SessionStatus.InProgress,
    },
  );
  assert.equal(t.catalogEntry()?.status, SessionStatus.Idle);
  const [turn] = t.subagentState()!.turns;
  assert.equal(turn.message.text, "Look for X");
  assert.deepEqual(
    t.toolCallsOf(turn).map(c => [c.toolCallId, c.status]),
    [["r1", ToolCallStatus.Completed]],
  );
  assert.equal(t.subagentState()!.activeTurn, undefined);
});

test("a subagent stopped before it finished cancels its chat's turn, and its card says so", async () => {
  const t = await withSubagent();

  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "failed",
    _meta: { acpcode: { unfinished: "cancelled" } },
  });

  const [card] = t.toolCallsOf(t.state().activeTurn!);
  assert.deepEqual(card.status === ToolCallStatus.Completed && card.error, {
    message: "Stopped before it finished",
  });
  assert.deepEqual(
    t.subagentState()!.turns.map(turn => turn.state),
    [TurnState.Cancelled],
  );
  assert.equal(t.catalogEntry()?.status, SessionStatus.Idle);
});

test("a subagent whose session ended while it ran cancels its chat's turn, and its card says so", async () => {
  const t = await withSubagent();

  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "failed",
    _meta: { acpcode: { unfinished: "disconnected" } },
  });

  const [card] = t.toolCallsOf(t.state().activeTurn!);
  assert.deepEqual(card.status === ToolCallStatus.Completed && card.error, {
    message: "Interrupted: its session ended while it ran",
  });
  assert.deepEqual(
    t.subagentState()!.turns.map(turn => turn.state),
    [TurnState.Cancelled],
  );
});

test("a background subagent stopped before it finished cancels its chat's turn and leaves the background", async () => {
  const t = await withSubagent();
  t.endPrompt();
  await settle();

  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "failed",
    _meta: { acpcode: { unfinished: "cancelled" } },
  });

  assert.deepEqual(
    t.subagentState()!.turns.map(turn => turn.state),
    [TurnState.Cancelled],
  );
  assert.deepEqual(t.state().backgroundWork, []);
  // It has no answer to show.
  assert.equal(t.state().activeTurn, undefined);
});

test("a subagent's text goes to its chat, and leaves the agent's own unbroken", async () => {
  const t = await withSubagent();
  const say = (text: string, parentToolCallId?: string) =>
    t.replay("draft", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text },
      ...(parentToolCallId && { _meta: { acpcode: { parentToolCallId } } }),
    });

  say("**Waiting");
  say("I'll look for X.", "a1");
  say(" for it**");
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "completed",
  });

  const markdownOf = (turn: { responseParts: readonly ResponsePart[] }) =>
    turn.responseParts.flatMap(p =>
      p.kind === ResponsePartKind.Markdown ? [p.content] : [],
    );
  assert.deepEqual(markdownOf(t.state().activeTurn!), ["**Waiting for it**"]);
  assert.deepEqual(markdownOf(t.subagentState()!.turns[0]), [
    "I'll look for X.",
  ]);
});

test("each agent message is a part of its own", async () => {
  const t = await withRunningTurn();
  const say = (text: string, messageId: string) =>
    t.replay("draft", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text },
      messageId,
    });

  say("I'll pass on its reply", "m1");
  say(" when it does.", "m1");
  say("It finished.", "m2");

  assert.deepEqual(
    t
      .state()
      .activeTurn!.responseParts.flatMap(p =>
        p.kind === ResponsePartKind.Markdown ? [p.content] : [],
      ),
    ["I'll pass on its reply when it does.", "It finished."],
  );
});

test("a subagent's chat runs from when its call is given its task", async () => {
  const t = await withSubagent();

  assert.equal(t.subagentState()!.activeTurn?.message.text, "Look for X");
  assert.equal(t.catalogEntry()?.status, SessionStatus.InProgress);
});

test("a subagent's hand-back is its chat's answer, and ends its turn", async () => {
  const t = await withSubagent();

  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "h1",
    title: "SubagentHandback",
    _meta: {
      acpcode: { handback: { report: "Found X" }, parentToolCallId: "a1" },
    },
  });
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "h1",
    status: "completed",
    _meta: { acpcode: { handback: {} } },
  });
  // A late, parentless report of it stays out of the parent chat.
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "h1",
    status: "completed",
  });

  const [turn] = t.subagentState()!.turns;
  assert.deepEqual(
    turn.responseParts.map(p =>
      p.kind === ResponsePartKind.Markdown ? p.content : p.kind,
    ),
    ["Found X"],
  );
  assert.equal(t.subagentState()!.activeTurn, undefined);
  assert.equal(t.catalogEntry()?.status, SessionStatus.Idle);
  assert.deepEqual(
    t.toolCallsOf(t.state().activeTurn!).map(c => c.toolCallId),
    ["a1"],
  );
});

test("a failed hand-back leaves its subagent working, until its call returns", async () => {
  const t = await withSubagent();
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "h1",
    title: "SubagentHandback",
    status: "failed",
    _meta: {
      acpcode: { handback: { report: "Found X" }, parentToolCallId: "a1" },
    },
  });
  const statusAfterHandback = t.catalogEntry()?.status;

  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "completed",
  });

  assert.equal(statusAfterHandback, SessionStatus.InProgress);
  assert.equal(t.subagentState()!.activeTurn, undefined);
  assert.equal(t.catalogEntry()?.status, SessionStatus.Idle);
});

test("a hand-back that names no subagent shows nowhere", async () => {
  const t = await withRunningTurn();

  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "h1",
    title: "SubagentHandback",
    status: "completed",
    _meta: { acpcode: { handback: { report: "Found X" } } },
  });

  assert.deepEqual(t.state().activeTurn!.responseParts, []);
});

test("a subagent still running when its turn completes moves to the background, which its card says", async () => {
  const t = await withSubagent();
  t.pend(PendingMessageKind.Queued, "q1", "meanwhile");

  t.endPrompt();
  await settle();

  const [spawn] = t.toolCallsOf(t.state().turns[0]);
  assert.deepEqual(
    spawn.status === ToolCallStatus.Completed
      ? [spawn.success, spawn.pastTenseMessage, spawn.content]
      : spawn.status,
    [
      true,
      "Find the config (in the background)",
      [
        {
          type: "subagent",
          resource: t.subagentChat,
          title: "Find the config",
        },
      ],
    ],
  );
  assert.deepEqual(
    t.state().backgroundWork?.map(w => [w.kind, w.id, w.label]),
    [["subagent", t.subagentChat, "Find the config"]],
  );
  assert.equal(t.state().activeTurn?.message.text, "meanwhile");
});

test("a background subagent's work goes to its chat, until it ends and leaves the background", async () => {
  const t = await withSubagent();
  t.pend(PendingMessageKind.Queued, "q1", "meanwhile");
  t.endPrompt();
  await settle();

  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "r1",
    title: "Read a.ts",
    kind: "read",
    _meta: { acpcode: { parentToolCallId: "a1" } },
  });
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "completed",
  });

  const [turn] = t.subagentState()!.turns;
  assert.deepEqual(
    t.toolCallsOf(turn).map(c => c.toolCallId),
    ["r1"],
  );
  assert.equal(turn.state, TurnState.Complete);
  assert.deepEqual(t.state().backgroundWork, []);
  assert.equal(t.catalogEntry()?.status, SessionStatus.Idle);
  // The running turn shows only that it answered.
  assert.equal(t.state().activeTurn?.message.text, "meanwhile");
  assert.deepEqual(
    t.toolCallsOf(t.state().activeTurn!).map(c => c.displayName),
    ["Find the config"],
  );
});

test("a background subagent's answer opens a turn that names it, with its report, which the agent's reply continues", async () => {
  const t = await withSubagent();
  t.host.idleWaitMs = 20;
  t.endPrompt();
  await settle();
  const waiting = t.state().activeTurn?.id;

  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "h1",
    title: "SubagentHandback",
    status: "completed",
    _meta: {
      acpcode: { handback: { report: "Found X" }, parentToolCallId: "a1" },
    },
  });
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "completed",
  });
  t.replay("draft", {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "X is in a.ts." },
  });

  const turn = t.state().activeTurn!;
  const [card] = t.toolCallsOf(turn);
  assert.equal(t.state().turns.at(-1)?.id, waiting);
  assert.equal(t.state().turns.at(-1)?.state, TurnState.Complete);
  assert.deepEqual(t.state().backgroundWork, []);
  assert.deepEqual(
    [turn.message.text, turn.message.origin?.kind],
    ["Message from Find the config", "systemNotification"],
  );
  assert.deepEqual(
    card.status === ToolCallStatus.Completed
      ? [card.success, card.pastTenseMessage, card.content]
      : card.status,
    [
      true,
      "Find the config",
      [
        { type: "text", text: "Found X" },
        {
          type: "subagent",
          resource: t.subagentChat,
          title: "Find the config",
        },
      ],
    ],
  );
  assert.deepEqual(
    turn.responseParts.map(p =>
      p.kind === ResponsePartKind.Markdown ? p.content : p.kind,
    ),
    [ResponsePartKind.ToolCall, "X is in a.ts."],
  );
});

test("a subagent the agent resumes once its call is over runs again in the background", async () => {
  const t = await withSubagent();
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "h1",
    title: "SubagentHandback",
    status: "completed",
    _meta: {
      acpcode: { handback: { report: "Found X" }, parentToolCallId: "a1" },
    },
  });
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "completed",
  });
  t.endPrompt();
  await settle();

  // e.g. Claude giving it a background command's result.
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "a1",
    title: "Find the config",
    kind: "think",
    status: "in_progress",
    _meta: {
      acpcode: { toolName: "Agent", subagent: { prompt: "It finished" } },
    },
  });
  const resumed = {
    turn: t.subagentState()!.activeTurn?.message.text,
    background: t.state().backgroundWork?.map(w => w.id),
    parentTurn: t.state().activeTurn,
  };
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "completed",
  });

  assert.deepEqual(resumed, {
    turn: "It finished",
    background: [t.subagentChat],
    parentTurn: undefined,
  });
  assert.deepEqual(
    t.subagentState()!.turns.map(turn => turn.state),
    [TurnState.Complete, TurnState.Complete],
  );
  assert.deepEqual(t.state().backgroundWork, []);
  assert.equal(t.state().turns.length, 1);
  // Its answer has no report of this task: the one it handed back is the
  // earlier task's.
  const answer = t.state().activeTurn!;
  assert.equal(answer.message.text, "Message from Find the config");
  assert.deepEqual(
    t
      .toolCallsOf(answer)
      .map(c => (c.status === ToolCallStatus.Completed ? c.content : c.status)),
    [
      [
        {
          type: "subagent",
          resource: t.subagentChat,
          title: "Find the config",
        },
      ],
    ],
  );
});

test("a background subagent's permission request is asked in its chat; one with nowhere to go isn't left waiting", async () => {
  const t = await withSubagent();
  t.endPrompt();
  await settle();

  t.askPermission({
    sessionId: "draft",
    requestId: "perm-1",
    toolCall: {
      toolCallId: "e1",
      title: "Edit a.ts",
      _meta: { acpcode: { parentToolCallId: "a1" } },
    },
    options: [{ kind: "allow_once", name: "Allow", optionId: "allow" }],
  });
  t.askPermission({
    sessionId: "unknown",
    requestId: "perm-2",
    toolCall: { toolCallId: "x1", title: "Edit b.ts" },
    options: [{ kind: "allow_once", name: "Allow", optionId: "allow" }],
  });

  assert.equal(
    t.toolCallsOf(t.subagentState()!.activeTurn!)[0]?.status,
    ToolCallStatus.PendingConfirmation,
  );
  assert.equal(t.state().activeTurn, undefined);
  assert.deepEqual(
    t.calls.filter(c => c.method === "resolvePermission").map(c => c.args),
    [["perm-2", null]],
  );
});

test("what the agent does after its prompt returned is a turn of its own, until its row turns idle", async () => {
  const t = await withRunningTurn();
  t.host.idleWaitMs = 1_000;
  t.endPrompt();
  await settle();
  t.listChanged({ sessions: [indexedRow("draft", { state: "idle" })] });
  await settle();

  t.replay("draft", {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "The subagent found X." },
  });
  t.pend(PendingMessageKind.Queued, "q1", "thanks");
  await settle();
  const agentTurn = t.state().activeTurn;
  t.listChanged({ sessions: [indexedRow("draft", { state: "idle" })] });
  await settle();

  assert.deepEqual(
    {
      origin: agentTurn?.message.origin?.kind,
      parts: agentTurn?.responseParts.map(p =>
        p.kind === ResponsePartKind.Markdown ? p.content : p.kind,
      ),
    },
    { origin: "systemNotification", parts: ["The subagent found X."] },
  );
  assert.equal(t.state().turns.at(-1)?.id, agentTurn?.id);
  assert.equal(t.state().activeTurn?.message.text, "thanks");
});

test("a background subagent's answer runs through the agent's reply, pauses too, until its running row turns idle", async () => {
  const t = await withSubagent();
  t.host.idleWaitMs = 20;
  t.endPrompt();
  await settle();
  const waiting = t.state().activeTurn?.id;
  const pause = () => new Promise(resolve => setTimeout(resolve, 60));
  const chunk = (text: string) =>
    t.replay("draft", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text },
    });
  t.listChanged({ sessions: [indexedRow("draft", { state: "running" })] });

  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "completed",
  });
  const answer = t.state().activeTurn?.id;
  await pause(); // the first token
  chunk("X is in a.ts. ");
  await pause(); // thinking, unseen
  chunk("It's used by b.ts.");
  await pause();
  const beforeIdle = t.state().activeTurn?.id;
  t.listChanged({ sessions: [indexedRow("draft", { state: "idle" })] });

  await waitFor(() => !t.state().activeTurn, 500);
  assert.notEqual(answer, waiting);
  assert.equal(beforeIdle, answer);
  assert.deepEqual(
    t
      .state()
      .turns.at(-1)
      ?.responseParts.map(p =>
        p.kind === ResponsePartKind.Markdown ? p.content : p.kind,
      ),
    [ResponsePartKind.ToolCall, "X is in a.ts. It's used by b.ts."],
  );
});

test("with no row to end it, the agent's reply to a background subagent runs on while it streams, until a quiet spell", async () => {
  const t = await withSubagent();
  t.host.idleWaitMs = 20;
  t.endPrompt();
  await settle();
  const tick = () => new Promise(resolve => setTimeout(resolve, 10));

  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "completed",
  });
  const answer = t.state().activeTurn?.id;
  for (const text of ["X ", "is ", "in ", "a.ts", "."]) {
    await tick();
    t.replay("draft", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text },
    });
  }
  const afterStreaming = t.state().activeTurn?.id;

  await waitFor(() => !t.state().activeTurn, 500);
  assert.equal(afterStreaming, answer);
  assert.equal(t.state().turns.at(-1)?.id, answer);
});

test("the last background subagent's answer, in a turn still at work, leaves its end to the running row", async () => {
  const t = await withSubagent();
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "a2",
    title: "Find the tests",
    kind: "think",
    status: "in_progress",
    _meta: {
      acpcode: { toolName: "Agent", subagent: { prompt: "Look for Y" } },
    },
  });
  t.host.idleWaitMs = 20;
  t.endPrompt();
  await settle();
  t.listChanged({ sessions: [indexedRow("draft", { state: "running" })] });
  const end = (toolCallId: string) =>
    t.replay("draft", {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "completed",
    });

  end("a1");
  const answer = t.state().activeTurn?.id;
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "e1",
    title: "Run the tests",
    kind: "execute",
    status: "in_progress",
  });
  end("a2"); // its card goes to the turn at work
  end("e1");
  await new Promise(resolve => setTimeout(resolve, 60));
  const beforeIdle = t.state().activeTurn?.id;
  t.listChanged({ sessions: [indexedRow("draft", { state: "idle" })] });

  await waitFor(() => !t.state().activeTurn, 500);
  assert.equal(beforeIdle, answer);
  assert.deepEqual(
    t.toolCallsOf(t.state().turns.at(-1)!).map(c => c.displayName),
    ["Find the config", "Run the tests", "Find the tests"],
  );
});

test("another background subagent's answer, while the agent replies to one, joins that reply's turn", async () => {
  const t = await withSubagent();
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "a2",
    title: "Find the tests",
    kind: "think",
    status: "in_progress",
    _meta: {
      acpcode: { toolName: "Agent", subagent: { prompt: "Look for Y" } },
    },
  });
  t.host.idleWaitMs = 20;
  t.endPrompt();
  await settle();
  const end = (toolCallId: string) =>
    t.replay("draft", {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "completed",
    });

  end("a1");
  const answer = t.state().activeTurn!;
  t.replay("draft", {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "X is in a.ts." },
  });
  end("a2");

  const turn = t.state().activeTurn!;
  assert.equal(turn.id, answer.id);
  assert.equal(turn.message.text, "Message from Find the config");
  assert.deepEqual(
    turn.responseParts.map(p =>
      p.kind === ResponsePartKind.Markdown ? p.content : p.kind,
    ),
    [ResponsePartKind.ToolCall, "X is in a.ts.", ResponsePartKind.ToolCall],
  );
});

test("a turn its running row ends still ends after a long quiet spell, should the row never turn idle", async () => {
  const t = await withSubagent();
  t.host.idleWaitMs = 20;
  t.host.rowWaitMs = 100;
  t.endPrompt();
  await settle();
  t.listChanged({ sessions: [indexedRow("draft", { state: "running" })] });

  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "completed",
  });
  const answer = t.state().activeTurn?.id;
  await new Promise(resolve => setTimeout(resolve, 40));
  const pastShortSpell = t.state().activeTurn?.id;

  await waitFor(() => !t.state().activeTurn, 500);
  assert.equal(pastShortSpell, answer);
  assert.equal(t.state().turns.at(-1)?.id, answer);
});

test("a prompt that leaves subagents running hands over to a turn that waits for them, through quiet spells, until they're done", async () => {
  const t = await withSubagent();
  t.host.idleWaitMs = 20;
  t.endPrompt();
  await settle();
  const waiting = t.state().activeTurn;

  t.replay("draft", {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Still waiting on it." },
  });
  t.listChanged({ sessions: [indexedRow("draft", { state: "running" })] });
  await new Promise(resolve => setTimeout(resolve, 100));
  const afterQuietSpell = t.state().activeTurn?.id;
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "completed",
  });
  t.listChanged({ sessions: [indexedRow("draft", { state: "idle" })] });

  await waitFor(() => !t.state().activeTurn, 500);
  assert.deepEqual(
    [waiting?.message.text, waiting?.message.origin?.kind],
    ["Waiting for background subagents.", "systemNotification"],
  );
  assert.equal(afterQuietSpell, waiting?.id);
  assert.deepEqual(
    t
      .state()
      .turns.at(-1)
      ?.responseParts.map(p =>
        p.kind === ResponsePartKind.Markdown ? p.content : p.kind,
      ),
    [ResponsePartKind.ToolCall],
  );
  assert.deepEqual(
    t
      .state()
      .turns.at(-2)
      ?.responseParts.map(p =>
        p.kind === ResponsePartKind.Markdown ? p.content : p.kind,
      ),
    ["Still waiting on it."],
  );
});

test("a message sent while a turn waits for subagents runs once the agent is quiet, as the agent takes prompts while they run", async () => {
  const t = await withSubagent();
  t.host.idleWaitMs = 20;
  t.endPrompt();
  await settle();
  const waiting = t.state().activeTurn?.id;

  t.pend(PendingMessageKind.Queued, "q1", "meanwhile");

  await waitFor(() => t.state().activeTurn?.message.text === "meanwhile", 500);
  assert.equal(t.state().turns.at(-1)?.id, waiting);
  assert.deepEqual(t.prompted(), ["first", "meanwhile"]);
  assert.equal(t.subagentState()!.activeTurn?.message.text, "Look for X");
});

test("a late report of a call whose turn is over starts no turn", async () => {
  const t = await withRunningTurn();
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "r1",
    title: "Read a.ts",
    kind: "read",
    status: "completed",
  });
  t.endPrompt();
  await settle();

  // e.g. Claude's PostToolUse hook, which can come after the result.
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "r1",
    status: "completed",
  });

  assert.equal(t.state().activeTurn, undefined);
  assert.equal(t.state().turns.length, 1);
});

test("a steering message the agent takes while its subagent runs starts its turn at its next model call", async () => {
  const t = await withRunningTurn({ steering: { outcome: "injected" } });
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "a1",
    title: "Find the config",
    kind: "think",
    status: "in_progress",
    _meta: { acpcode: { subagent: { prompt: "Look for X" } } },
  });

  t.pend(PendingMessageKind.Steering, "s1", "also this");
  await settle();
  t.startModelCall("draft");

  assert.equal(t.state().activeTurn?.message.text, "also this");
  assert.deepEqual(
    t.state().backgroundWork?.map(w => w.id),
    [`${t.chat}/subagent/a1`],
  );
});

test("cancelling a turn ends the background subagents too, as the agent does", async () => {
  const t = await withSubagent();
  t.endPrompt();
  await settle();
  t.clientAction(t.chat, {
    type: ActionType.ChatTurnStarted,
    turnId: "t2",
    startedAt: new Date().toISOString(),
    message: { text: "again" },
  } as StateAction);
  await settle();
  const before = {
    running: !!t.subagentState()!.activeTurn,
    background: t.state().backgroundWork?.length,
  };

  t.clientAction(t.chat, {
    type: ActionType.ChatTurnCancelled,
    turnId: "t2",
    duration: 0,
  } as StateAction);

  assert.deepEqual(before, { running: true, background: 1 });
  assert.equal(t.subagentState()!.activeTurn, undefined);
  assert.deepEqual(t.state().backgroundWork, []);
});

test("a background subagent runs on through a truncation or a failed turn, which send the agent no cancel", async () => {
  const t = await withSubagent();
  t.endPrompt();
  await settle();

  t.clientAction(t.chat, { type: ActionType.ChatTruncated } as StateAction);
  t.clientAction(t.chat, {
    type: ActionType.ChatTurnStarted,
    turnId: "t2",
    startedAt: new Date().toISOString(),
    message: { text: "again" },
  } as StateAction);
  await settle();
  t.endPrompt("end_turn", undefined, "Out of credits");
  await settle();

  assert.equal(t.state().turns.at(-1)?.state, TurnState.Error);
  assert.ok(t.subagentState()!.activeTurn);
  assert.equal(t.state().backgroundWork?.length, 1);
  assert.equal(t.calls.filter(c => c.method === "cancelPrompt").length, 0);
});

test("a background subagent that fails shows the failure in its chat and leaves the background", async () => {
  const t = await withSubagent();
  t.endPrompt();
  await settle();

  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "failed",
  });

  assert.equal(t.catalogEntry()?.status, SessionStatus.Error);
  assert.equal(t.subagentState()!.turns[0].state, TurnState.Complete);
  assert.deepEqual(t.state().backgroundWork, []);
  const [card] = t.toolCallsOf(t.state().activeTurn!);
  assert.deepEqual(
    card.status === ToolCallStatus.Completed
      ? [card.success, card.error?.message]
      : card.status,
    [false, "Find the config"],
  );
});

test("what a cancelled prompt still sends starts no turn of the agent's own", async () => {
  const t = await withRunningTurn();
  t.host.idleWaitMs = 1_000;
  t.clientAction(t.chat, {
    type: ActionType.ChatTurnCancelled,
    turnId: "t1",
    duration: 0,
  } as StateAction);

  // Before the agent saw the cancel.
  t.replay("draft", {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "And then" },
  });
  t.askPermission({
    sessionId: "draft",
    requestId: "perm-1",
    toolCall: { toolCallId: "e1", title: "Edit a.ts" },
    options: [{ kind: "allow_once", name: "Allow", optionId: "allow" }],
  });

  assert.equal(t.state().activeTurn, undefined);
  assert.equal(t.state().turns.length, 1);
  assert.deepEqual(
    t.calls.filter(c => c.method === "resolvePermission").map(c => c.args),
    [["perm-1", null]],
  );
  t.endPrompt("cancelled");
});

test("a subagent whose chat ran on after its turn was cut still ends", async () => {
  const t = await withSubagent();
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "completed",
  });
  t.endPrompt();
  await settle();

  // e.g. its own text after a truncation ended its chat's turn here.
  t.replay("draft", {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "One more thing." },
    _meta: { acpcode: { parentToolCallId: "a1" } },
  });
  const reopened = !!t.subagentState()!.activeTurn;
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "completed",
  });

  assert.equal(reopened, true);
  assert.equal(t.subagentState()!.activeTurn, undefined);
  assert.equal(t.catalogEntry()?.status, SessionStatus.Idle);
});

test("a chat Chat stopped showing stays loaded while its background subagent runs", async () => {
  const t = await withSubagent();
  t.endPrompt();
  await settle();

  t.hooks.unsubscribed?.(t.chat);
  await new Promise(resolve => setTimeout(resolve, 20));
  const closedWhileRunning = closed(t.calls).length;
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "completed",
  });
  await waitFor(() => closed(t.calls).length > 0);

  assert.equal(closedWhileRunning, 0);
});

test("a subagent still running when its turn fails ends with it", async () => {
  const t = await withSubagent();
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "completed",
  });
  t.endPrompt();
  await settle();
  // The next turn's subagent fails with it.
  t.clientAction(t.chat, {
    type: ActionType.ChatTurnStarted,
    turnId: "t2",
    startedAt: new Date().toISOString(),
    message: { text: "again" },
  } as StateAction);
  await settle();
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "a2",
    title: "Look again",
    kind: "think",
    status: "in_progress",
    _meta: { acpcode: { subagent: { prompt: "Look for Y" } } },
  });
  t.endPrompt("end_turn", undefined, "It broke");
  await settle();

  const chatOf = (id: string) => ({
    states: t.host.server
      .chatState(`${t.chat}/subagent/${id}`)!
      .turns.map(turn => turn.state),
    status: t.host.server
      .sessionState(t.draft)!
      .chats.find(c => c.resource === `${t.chat}/subagent/${id}`)?.status,
  });
  assert.deepEqual(chatOf("a1"), {
    states: [TurnState.Complete],
    status: SessionStatus.Idle,
  });
  assert.deepEqual(chatOf("a2"), {
    states: [TurnState.Cancelled],
    status: SessionStatus.Error,
  });
});

test("a subagent replayed before its session is opened is one of its chats", async () => {
  // The load replays before the session's state is made.
  const t = setup(
    {},
    {
      duringLoad: () => {
        t.replay("s1", {
          sessionUpdate: "tool_call",
          toolCallId: "c1",
          title: "Count files",
          kind: "think",
          status: "in_progress",
          _meta: { acpcode: { subagent: { prompt: "Count them" } } },
        });
        t.replay("s1", {
          sessionUpdate: "tool_call_update",
          toolCallId: "c1",
          status: "completed",
        });
      },
    },
  );
  t.listChanged({ sessions: [row("s1")] });

  await t.hooks.materialize(SESSION);

  assert.deepEqual(
    t.host.server.sessionState(SESSION)!.chats.map(c => [c.resource, c.status]),
    [
      [CHAT, SessionStatus.Idle],
      [`${CHAT}/subagent/c1`, SessionStatus.Idle],
    ],
  );
});

test("a replayed subagent's chat is named with its call's id encoded", async () => {
  const t = await withRunningTurn();
  const id = "s1:replay-subagent:toolu_1";

  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: id,
    title: "Count files",
    kind: "think",
    status: "in_progress",
    _meta: { acpcode: { subagent: { prompt: "Count them" } } },
  });

  const chat = `${t.chat}/subagent/${encodeURIComponent(id)}`;
  assert.equal(
    t.host.server.chatState(chat)?.activeTurn?.message.text,
    "Count them",
  );
});

test("a subagent's messages don't move where its turn forks", async () => {
  const t = await withSubagent();
  const say = (text: string, messageId: string, parentToolCallId?: string) =>
    t.replay("draft", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text },
      messageId,
      ...(parentToolCallId && { _meta: { acpcode: { parentToolCallId } } }),
    });
  say("Asking.", "m1");
  say("Looking.", "s1", "a1");
  t.endPrompt();
  await settle();

  await (t.hooks.handlers.createChat as (p: unknown) => Promise<null>)({
    channel: t.draft,
    chat: "ahp-chat:/fork",
    source: { kind: ChatSourceKind.Fork, chat: t.chat, turnId: "t1" },
  });

  assert.deepEqual(
    t.calls.filter(c => c.method === "forkSession").map(c => c.args[2]),
    [{ additionalDirectories: [], atMessageId: "m1" }],
  );
});

test("a subagent's permission request is asked and answered in its chat", async () => {
  const t = await withSubagent();

  // Claude reports the call, naming its parent, then asks without naming it.
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "e1",
    title: "Edit a.ts",
    kind: "edit",
    _meta: { acpcode: { parentToolCallId: "a1" } },
  });
  t.askPermission({
    sessionId: "draft",
    requestId: "perm-1",
    toolCall: { toolCallId: "e1", title: "Edit a.ts" },
    options: [{ kind: "allow_once", name: "Allow", optionId: "allow" }],
  });
  const subagentCall = () => t.toolCallsOf(t.subagentState()!.activeTurn!)[0];
  const asked = subagentCall()?.status;
  t.clientAction(t.subagentChat, {
    type: ActionType.ChatToolCallConfirmed,
    turnId: t.subagentState()!.activeTurn!.id,
    toolCallId: "e1",
    approved: true,
  } as StateAction);

  assert.equal(asked, ToolCallStatus.PendingConfirmation);
  assert.equal(subagentCall()?.status, ToolCallStatus.Running);
  assert.deepEqual(
    t.toolCallsOf(t.state().activeTurn!).map(c => c.toolCallId),
    ["a1"],
  );
  assert.deepEqual(
    t.calls.filter(c => c.method === "resolvePermission").map(c => c.args),
    [["perm-1", "allow"]],
  );
});

test("a subagent still running when its turn is cancelled ends with it", async () => {
  const t = await withSubagent();
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "r1",
    title: "Read a.ts",
    kind: "read",
    _meta: { acpcode: { parentToolCallId: "a1" } },
  });

  t.clientAction(t.chat, {
    type: ActionType.ChatTurnCancelled,
    turnId: "t1",
    duration: 0,
  } as StateAction);

  const [turn] = t.subagentState()!.turns;
  assert.equal(t.subagentState()!.activeTurn, undefined);
  assert.equal(turn.state, TurnState.Cancelled);
  assert.equal(t.toolCallsOf(turn)[0]?.status, ToolCallStatus.Cancelled);
  assert.equal(t.catalogEntry()?.status, SessionStatus.Idle);
});

test("a late report of a finished subagent's call leaves its chat finished", async () => {
  const t = await withSubagent();
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "r1",
    title: "Read a.ts",
    kind: "read",
    _meta: { acpcode: { parentToolCallId: "a1" } },
  });
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "r1",
    status: "completed",
  });
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "completed",
  });

  // e.g. Claude's PostToolUse hook, which can come after the result.
  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "r1",
    status: "completed",
  });

  assert.equal(t.subagentState()!.turns.length, 1);
  assert.equal(t.subagentState()!.activeTurn, undefined);
  assert.equal(t.catalogEntry()?.status, SessionStatus.Idle);
});

test("a failed subagent call still links its chat, which shows the failure", async () => {
  const t = await withSubagent();
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "r1",
    title: "Read a.ts",
    kind: "read",
    _meta: { acpcode: { parentToolCallId: "a1" } },
  });

  t.replay("draft", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "failed",
  });

  const [spawn] = t.toolCallsOf(t.state().activeTurn!);
  assert.deepEqual(
    spawn.status === ToolCallStatus.Completed
      ? [spawn.success, spawn.content?.map(c => c.type)]
      : undefined,
    [false, ["subagent"]],
  );
  assert.equal(t.catalogEntry()?.status, SessionStatus.Error);
});

test("a subagent's chat runs no message sent to it", async () => {
  const t = await withSubagent();
  t.replay("draft", {
    sessionUpdate: "tool_call",
    toolCallId: "r1",
    title: "Read a.ts",
    kind: "read",
    _meta: { acpcode: { parentToolCallId: "a1" } },
  });

  t.clientAction(t.subagentChat, {
    type: ActionType.ChatTurnStarted,
    turnId: "x1",
    startedAt: new Date().toISOString(),
    message: { text: "hi" },
  } as StateAction);
  await settle();

  assert.deepEqual(t.prompted(), ["first"]);
});

test("a subagent's chat goes with its chat's unload, and isn't looked up again", async () => {
  const t = setup();
  t.listChanged({ sessions: [row("s1")] });
  await t.hooks.materialize(CHAT);
  t.clientAction(CHAT, {
    type: ActionType.ChatTurnStarted,
    turnId: "t1",
    startedAt: new Date().toISOString(),
    message: { text: "go" },
  } as StateAction);
  await settle();
  t.replay("s1", {
    sessionUpdate: "tool_call",
    toolCallId: "a1",
    title: "Find the config",
    _meta: { acpcode: { subagent: {} } },
  });
  t.replay("s1", {
    sessionUpdate: "tool_call",
    toolCallId: "e1",
    title: "Edit a.ts",
    _meta: { acpcode: { parentToolCallId: "a1" } },
  });
  t.replay("s1", {
    sessionUpdate: "tool_call_update",
    toolCallId: "a1",
    status: "completed",
  });
  t.endPrompt();
  await settle();
  const subagentChat = `${CHAT}/subagent/a1`;
  const existed = t.host.server.has(subagentChat);

  t.hooks.unsubscribed?.(CHAT);
  await waitFor(() => closed(t.calls).length > 0);
  const callsBefore = t.calls.length;
  await t.hooks.materialize(subagentChat);

  assert.equal(existed, true);
  assert.equal(t.host.server.has(subagentChat), false);
  assert.equal(
    t.host.server
      .sessionState(SESSION)!
      .chats.some(c => c.resource === subagentChat),
    false,
  );
  assert.equal(t.calls.length, callsBefore);
});

test("a chat Chat resubscribes to before any listing is restored from the agent's", async () => {
  const { host, hooks, listed, calls } = setup();
  listed.push(row("s1", "Root"), forkRow("f1", "s1"));

  await Promise.all([
    hooks.materialize("ahp-chat:/acp-claude/f1"),
    hooks.materialize("ahp-session:/acp-claude/s1"),
  ]);
  await hooks.materialize("ahp-chat:/acp-nope/s1");
  await hooks.materialize("ahp-chat:/acp-claude/gone");
  await hooks.materialize("ahp-chat:/acp-claude/gone");

  assert.equal(host.server.has("ahp-chat:/acp-claude/f1"), true);
  // A fork's session is its parent's.
  assert.equal(host.server.has(SESSION), true);
  assert.deepEqual(
    calls.filter(c => c.method === "loadSession").map(c => c.args[0]),
    ["f1", "s1"],
  );
  assert.equal(host.server.has("ahp-chat:/acp-nope/s1"), false);
  assert.equal(host.server.has("ahp-chat:/acp-claude/gone"), false);
  // Once for both chats, and once for the one it doesn't list.
  assert.equal(calls.filter(c => c.method === "listSessions").length, 2);
});

test("a load the agent never answers ends its replayed turn and keeps the queue", async () => {
  const { host, hooks, clientAction, calls, listChanged } = setup(
    {},
    { afterReplay: () => new Promise<undefined>(() => {}) },
  );
  host.loadTimeoutMs = 20;
  listChanged({ sessions: [row("s1")] });

  const loading = hooks.materialize(CHAT);
  await waitFor(() => host.server.has(CHAT));
  await settle();
  clientAction(CHAT, {
    type: ActionType.ChatPendingMessageSet,
    kind: PendingMessageKind.Queued,
    id: "q1",
    message: { text: "after" },
  } as StateAction);

  await assert.rejects(loading, /didn't load the session/);
  const state = host.server.chatState(CHAT)!;
  assert.equal(state.activeTurn, undefined);
  assert.equal(state.turns.at(-1)?.message.text, "hello");
  assert.equal(state.queuedMessages?.length, 1);
  assert.deepEqual(
    calls.filter(c => c.method === "prompt"),
    [],
  );
});

test("cancelling a turn that isn't the running one leaves the running one be", async () => {
  const t = await withRunningTurn();

  t.clientAction(t.chat, {
    type: ActionType.ChatTurnCancelled,
    turnId: "a-previous-hosts",
  } as StateAction);
  await settle();

  assert.deepEqual(
    t.calls.filter(c => c.method === "cancelPrompt"),
    [],
  );
  assert.equal(t.state().activeTurn?.id, "t1");
});

test("a load's history settles once the agent says it has replayed, not when it answers", async () => {
  const t = setup(
    {},
    {
      afterReplay: () => {
        t.replay("s1", {
          sessionUpdate: "session_info_update",
          _meta: { jetbrains: { air: { loadReplayEnd: true } } },
        });
        return new Promise<undefined>(() => {});
      },
    },
  );
  t.host.loadTimeoutMs = 100;
  t.listChanged({ sessions: [row("s1")] });

  const loading = t.hooks.materialize(CHAT);
  await waitFor(() => t.host.server.chatState(CHAT)?.turns.length === 1);
  const state = t.host.server.chatState(CHAT)!;

  assert.equal(state.activeTurn, undefined);
  assert.equal(state.turns.at(-1)?.message.text, "hello");
  await assert.rejects(loading);
});

test("a load retried after one timed out replays the history once", async () => {
  let loads = 0;
  const { host, hooks, listChanged } = setup(
    {},
    {
      afterReplay: () =>
        loads++ === 0
          ? new Promise<undefined>(() => {})
          : Promise.resolve(undefined),
    },
  );
  host.loadTimeoutMs = 20;
  listChanged({ sessions: [row("s1")] });

  await assert.rejects(hooks.materialize(CHAT));
  await hooks.materialize(CHAT);

  assert.deepEqual(
    host.server.chatState(CHAT)!.turns.map(t => t.message.text),
    ["hello"],
  );
});

test("a chat whose session runs in a background job opens read-only with its history", async ctx => {
  const claude = fakeClaude(ctx);
  claude.running("s1");
  const { host, hooks, listChanged, clientAction, calls } = setup(
    {},
    { claudeEnv: claude.env },
  );
  listChanged({ sessions: [row("s1")] });

  await hooks.materialize(CHAT);
  const state = host.server.chatState(CHAT)!;
  const rejection = clientAction(CHAT, {
    type: ActionType.ChatTurnStarted,
    turnId: "t1",
    startedAt: new Date().toISOString(),
    message: { text: "hi" },
  } as StateAction);

  assert.equal(state.interactivity, ChatInteractivity.ReadOnly);
  assert.deepEqual(
    state.turns.map(t => t.message.text),
    ["hello"],
  );
  assert.match(rejection ?? "", /running in background job s1/);
  // Read, not loaded: a load would make a second writer of its transcript.
  assert.deepEqual(reads(calls), [["s1", undefined]]);
  assert.equal(loads(calls), 0);
});

const reads = (calls: { method: string; args: unknown[] }[]) =>
  calls.filter(c => c.method === "readSession").map(c => c.args);
const loads = (calls: { method: string; args: unknown[] }[]) =>
  calls.filter(c => c.method === "loadSession").length;
const turnTexts = (host: AcpAgentHost) =>
  host.server.chatState(CHAT)!.turns.map(t => t.message.text);

test("a watched chat follows its session, reading only what was added, and opens as Chat's own once its owner is gone", async ctx => {
  const claude = fakeClaude(ctx);
  const gone = claude.running("s1", "interactive");
  const t = setup({}, { claudeEnv: claude.env });
  t.host.server.isSubscribed = () => true;
  t.listChanged({ sessions: [row("s1")] });
  await t.hooks.materialize(CHAT);

  // A turn there ends, and the session's row says so.
  t.history.push(
    {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "next" },
    },
    {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "ok" },
      messageId: "m2",
    },
  );
  t.listChanged({ sessions: [{ ...row("s1"), updatedAt: "later" }] });
  await waitFor(() => reads(t.calls).length === 2);
  await settle();
  const followed = turnTexts(t.host);
  gone();
  t.hooks.unsubscribed?.(CHAT);
  await t.hooks.materialize(CHAT);

  assert.deepEqual(reads(t.calls), [
    ["s1", undefined],
    ["s1", "2"],
  ]);
  assert.deepEqual(followed, ["hello", "next"]);
  assert.equal(t.host.server.chatState(CHAT)!.interactivity, undefined);
  assert.equal(loads(t.calls), 1);
  assert.deepEqual(turnTexts(t.host), ["hello", "next"]);
});

test("a turn running in a watched chat's session stays open, followed until its row stops running", async ctx => {
  const claude = fakeClaude(ctx);
  claude.running("s1");
  const t = setup({}, { claudeEnv: claude.env });
  t.host.server.isSubscribed = () => true;
  t.host.followMs = 5;
  t.listChanged({ sessions: [indexedRow("s1", { state: "running" })] });
  await t.hooks.materialize(CHAT);
  const state = () => t.host.server.chatState(CHAT)!;
  const open = state().activeTurn?.message.text;

  t.history.push({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "and more" },
    messageId: "m2",
  });
  await waitFor(() => state().activeTurn?.responseParts.length === 2);
  t.listChanged({ sessions: [indexedRow("s1", { state: "idle" })] });
  await waitFor(() => !state().activeTurn);
  const readsWhenIdle = reads(t.calls).length;
  // Several follow periods: none reads again.
  await new Promise(resolve => setTimeout(resolve, 30));

  assert.equal(open, "hello");
  assert.deepEqual(
    state().turns.map(turn =>
      turn.responseParts.map(p =>
        p.kind === ResponsePartKind.Markdown ? p.content : p.kind,
      ),
    ),
    [["hi", "and more"]],
  );
  assert.equal(reads(t.calls).length, readsWhenIdle);
  assert.equal(loads(t.calls), 0);
});

test("a watched chat whose follow read fails reads again while its turn there runs", async ctx => {
  const claude = fakeClaude(ctx);
  claude.running("s1");
  let fail = false;
  const t = setup(
    {},
    {
      claudeEnv: claude.env,
      beforeRead: () =>
        fail
          ? ((fail = false), Promise.reject(new Error("read failed")))
          : Promise.resolve(),
    },
  );
  t.host.server.isSubscribed = () => true;
  t.host.followMs = 5;
  t.listChanged({ sessions: [indexedRow("s1", { state: "running" })] });
  await t.hooks.materialize(CHAT);
  const state = () => t.host.server.chatState(CHAT)!;

  fail = true;
  t.history.push({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "and more" },
    messageId: "m2",
  });
  await waitFor(() => state().activeTurn?.responseParts.length === 2);
  t.listChanged({ sessions: [indexedRow("s1", { state: "idle" })] });
  await waitFor(() => !state().activeTurn);

  assert.equal(fail, false);
  assert.deepEqual(turnTexts(t.host), ["hello"]);
});

test("a watched chat whose session was rewritten there reads it all again", async ctx => {
  const claude = fakeClaude(ctx);
  claude.running("s1");
  const t = setup({}, { claudeEnv: claude.env });
  t.host.server.isSubscribed = () => true;
  t.listChanged({ sessions: [row("s1")] });
  await t.hooks.materialize(CHAT);

  t.rewrite([
    {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "compacted" },
    },
  ]);
  t.listChanged({ sessions: [{ ...row("s1"), updatedAt: "later" }] });
  await waitFor(() => reads(t.calls).length === 3);
  await settle();

  assert.deepEqual(reads(t.calls), [
    ["s1", undefined],
    ["s1", "2"],
    ["s1", undefined],
  ]);
  assert.deepEqual(turnTexts(t.host), ["compacted"]);
});

test("a session the agent won't load, as another process runs it, opens watched and is read instead", async () => {
  const t = setup({}, { held: "load" });
  t.listChanged({ sessions: [row("s1")] });

  await t.hooks.materialize(CHAT);
  const rejection = t.clientAction(CHAT, {
    type: ActionType.ChatTurnStarted,
    turnId: "t1",
    startedAt: new Date().toISOString(),
    message: { text: "hi" },
  } as StateAction);

  assert.deepEqual(reads(t.calls), [["s1", undefined]]);
  assert.deepEqual(turnTexts(t.host), ["hello"]);
  assert.match(rejection ?? "", /running in another Claude Code process/);
  assert.equal(
    t.host.server.sessionState(SESSION)!.chats.find(c => c.resource === CHAT)
      ?.interactivity,
    ChatInteractivity.ReadOnly,
  );
});

test("a prompt the agent refuses, as another process runs its session, fails saying so, and the chat then only watches", async () => {
  const t = await withRunningTurn({ held: "prompt" });
  await settle();

  const failed = t.state().turns.at(-1);
  const rejection = t.clientAction(t.chat, {
    type: ActionType.ChatTurnStarted,
    turnId: "t2",
    startedAt: new Date().toISOString(),
    message: { text: "again" },
  } as StateAction);
  const interactivity = t.host.server
    .sessionState(t.draft)!
    .chats.find(c => c.resource === t.chat)?.interactivity;
  t.host.server.isSubscribed = () => true;
  t.listChanged({ sessions: [{ ...row("draft"), updatedAt: "later" }] });
  await waitFor(() => reads(t.calls).length === 1);
  await settle();
  const [, refused] = t.state().turns;

  assert.equal(failed?.state, TurnState.Error);
  assert.match(
    JSON.stringify(failed?.responseParts),
    /running in another Claude Code process/,
  );
  assert.match(rejection ?? "", /running in another Claude Code process/);
  assert.equal(interactivity, ChatInteractivity.ReadOnly);
  // Its session's next change is read, never loaded...
  assert.deepEqual(reads(t.calls), [["draft", undefined]]);
  assert.equal(loads(t.calls), 0);
  // ...and the refused prompt stays, after the history read again.
  assert.deepEqual(
    t.state().turns.map(turn => [turn.message.text, turn.state]),
    [
      ["hello", TurnState.Complete],
      ["first", TurnState.Error],
    ],
  );
  assert.match(
    JSON.stringify(refused?.responseParts),
    /running in another Claude Code process/,
  );
});

test("a chat whose session runs in a background job is loaded instead by an agent that can't read sessions, and keeps its history when the load fails", async ctx => {
  const claude = fakeClaude(ctx);
  claude.running("s1");
  const t = setup(
    {},
    {
      claudeEnv: claude.env,
      canRead: false,
      afterReplay: () => Promise.reject(new Error("in use")),
    },
  );
  t.listChanged({ sessions: [row("s1")] });

  await t.hooks.materialize(CHAT);

  assert.equal(loads(t.calls), 1);
  assert.equal(reads(t.calls).length, 0);
  assert.deepEqual(turnTexts(t.host), ["hello"]);
});

test("a session another process runs fails to open on an agent that can't read sessions", async () => {
  const t = setup({}, { held: "load", canRead: false });
  t.listChanged({ sessions: [row("s1")] });

  await assert.rejects(t.hooks.materialize(CHAT), /in use/);
  assert.equal(reads(t.calls).length, 0);
});

test("a watched chat subscribed to with its session at once keeps its history", async ctx => {
  const claude = fakeClaude(ctx);
  claude.running("s1");
  const { host, hooks, listChanged } = setup({}, { claudeEnv: claude.env });
  listChanged({ sessions: [row("s1")] });

  await Promise.all([hooks.materialize(SESSION), hooks.materialize(CHAT)]);

  assert.deepEqual(
    host.server.chatState(CHAT)!.turns.map(t => t.message.text),
    ["hello"],
  );
});

test("a watched chat's session changing while it's read is read once more after", async ctx => {
  const claude = fakeClaude(ctx);
  claude.running("s1");
  let finish: (() => void) | undefined;
  const t = setup(
    {},
    {
      claudeEnv: claude.env,
      beforeRead: () =>
        finish
          ? Promise.resolve()
          : new Promise<void>(resolve => (finish = resolve)),
    },
  );
  t.host.server.isSubscribed = () => true;
  t.listChanged({ sessions: [row("s1")] });
  const reading = t.hooks.materialize(CHAT);
  await waitFor(() => !!finish);

  t.listChanged({ sessions: [{ ...row("s1"), updatedAt: "later" }] });
  t.listChanged({ sessions: [{ ...row("s1"), updatedAt: "later still" }] });
  const whileReading = reads(t.calls).length;
  finish!();
  await reading;
  await waitFor(() => reads(t.calls).length === 2);
  await settle();

  assert.equal(whileReading, 1);
  assert.deepEqual(reads(t.calls), [
    ["s1", undefined],
    ["s1", "2"],
  ]);
  assert.deepEqual(turnTexts(t.host), ["hello"]);
});

test("a watched chat nobody shows any more is forgotten, not read again", async ctx => {
  const claude = fakeClaude(ctx);
  claude.running("s1");
  const t = setup({}, { claudeEnv: claude.env });
  t.listChanged({ sessions: [row("s1")] });
  await t.hooks.materialize(CHAT);

  t.listChanged({ sessions: [{ ...row("s1"), updatedAt: "later" }] });
  await settle();

  assert.equal(reads(t.calls).length, 1);
  assert.equal(loads(t.calls), 0);
  assert.equal(t.host.server.has(CHAT), false);
});

test("a deleted session's row arriving while the agent deletes it doesn't bring it back", async () => {
  const t = setup();
  t.listChanged({ sessions: [row("s1")] });
  await t.hooks.materialize(CHAT);

  (t.hooks.handlers.disposeSession as (p: unknown) => null)({
    channel: SESSION,
  });
  // A job stopping writes its transcript, so the index sends the row again.
  t.listChanged({ sessions: [row("s1")] });
  t.listed.push(row("s1"));
  const { items } = await (
    t.hooks.handlers.listSessions as () => Promise<{ items: unknown[] }>
  )();
  await waitFor(() => deleted(t.calls).length > 0);

  assert.deepEqual(items, []);
  assert.equal(t.host.server.has(SESSION), false);
  assert.equal(t.notified.at(-1)?.method, "root/sessionRemoved");
});

test("a session the agent couldn't delete is listed again", async () => {
  const t = setup({}, { deleteFails: true });
  t.listChanged({ sessions: [row("s1")] });
  await t.hooks.materialize(CHAT);

  (t.hooks.handlers.disposeSession as (p: unknown) => null)({
    channel: SESSION,
  });
  await waitFor(() => t.logged.some(line => line.startsWith("[delete]")));
  t.listChanged({ sessions: [row("s1")] });

  assert.equal(t.notified.at(-1)?.method, "root/sessionAdded");
});

test("a deleted session whose row comes back after its delete is deleted again", async () => {
  const t = setup();
  t.listChanged({ sessions: [row("s1")] });
  await t.hooks.materialize(CHAT);
  (t.hooks.handlers.disposeSession as (p: unknown) => null)({
    channel: SESSION,
  });
  await waitFor(() => deleted(t.calls).length > 0);
  await settle();

  // A stopped job's last write recreated the transcript.
  t.listChanged({ sessions: [row("s1")] });
  t.listChanged({ sessions: [row("s1")] });
  await settle();

  assert.deepEqual(deleted(t.calls), [["s1"], ["s1"]]);
  assert.equal(t.notified.at(-1)?.method, "root/sessionRemoved");
});

const closed = (calls: { method: string; args: unknown[] }[]) =>
  calls.filter(c => c.method === "closeSession").map(c => c.args);

test("a chat Chat stopped showing is closed on the agent, and loads again when opened", async () => {
  const { host, hooks, calls, listChanged } = setup();
  listChanged({ sessions: [row("s1")] });
  await hooks.materialize(CHAT);

  hooks.unsubscribed?.(CHAT);
  await waitFor(() => closed(calls).length > 0);
  await hooks.materialize(CHAT);

  assert.deepEqual(closed(calls), [["s1"]]);
  assert.equal(calls.filter(c => c.method === "loadSession").length, 2);
  assert.deepEqual(
    host.server.chatState(CHAT)!.turns.map(t => t.message.text),
    ["hello"],
  );
});

test("a chat Chat shows again before it's released stays loaded", async () => {
  const { host, hooks, calls, listChanged } = setup();
  listChanged({ sessions: [row("s1")] });
  await hooks.materialize(CHAT);

  hooks.unsubscribed?.(CHAT);
  host.server.isSubscribed = () => true;
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.deepEqual(closed(calls), []);
});

test("a chat running a turn when Chat stops showing it is closed once the turn ends", async () => {
  const { hooks, calls, listChanged, clientAction, endPrompt } = setup();
  listChanged({ sessions: [row("s1")] });
  await hooks.materialize(CHAT);
  clientAction(CHAT, {
    type: ActionType.ChatTurnStarted,
    turnId: "t1",
    startedAt: new Date().toISOString(),
    message: { text: "go" },
  } as StateAction);
  await settle();

  hooks.unsubscribed?.(CHAT);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(closed(calls), []);
  endPrompt();

  await waitFor(() => closed(calls).length > 0);
  assert.deepEqual(closed(calls), [["s1"]]);
});

test("a left chat opened again while the agent closes it loads once that's done", async () => {
  const { promise: closing, resolve: finishClose } =
    Promise.withResolvers<void>();
  const { hooks, calls, listChanged } = setup({}, { closing });
  listChanged({ sessions: [row("s1")] });
  await hooks.materialize(CHAT);
  const loads = () => calls.filter(c => c.method === "loadSession").length;

  hooks.unsubscribed?.(CHAT);
  await waitFor(() => closed(calls).length > 0);
  const opening = hooks.materialize(CHAT);
  await settle();
  assert.equal(loads(), 1);
  finishClose();
  await opening;

  assert.equal(loads(), 2);
});

test("a left chat stays loaded when the agent can't close sessions", async () => {
  const { host, hooks, calls, listChanged } = setup({}, { closable: false });
  listChanged({ sessions: [row("s1")] });
  await hooks.materialize(CHAT);

  hooks.unsubscribed?.(CHAT);
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.deepEqual(closed(calls), []);
  assert.ok(host.server.has(CHAT));
});

test("a title is the first prompt's while it's ours or the agent's cut of it", () => {
  const prompt = "I'm exploring  the option\nto ease skills installation";

  assert.ok(isPromptTitle("I'm exploring  the option", prompt));
  assert.ok(isPromptTitle("I'm exploring the option to ease…", prompt));
  assert.ok(!isPromptTitle("Easing skills installation", prompt));
});

test("a shell command drops a leading cd into the session's cwd only", () => {
  const cwd = "/repo";

  assert.equal(withoutCdInto("cd /repo && npm test", cwd), "npm test");
  assert.equal(withoutCdInto('cd "/repo/"; ls\nwc -l', cwd), "ls\nwc -l");
  assert.equal(withoutCdInto("cd '/my repo' && ls", "/my repo"), "ls");
  assert.equal(withoutCdInto("cd /repo/src && ls", cwd), "cd /repo/src && ls");
  assert.equal(withoutCdInto("cd /repo", cwd), "cd /repo");
  assert.equal(withoutCdInto("cd . && ls", cwd), "ls");
  assert.equal(withoutCdInto("cd repo && ls", cwd), "cd repo && ls");
  assert.equal(withoutCdInto("cd /repo &&  ", cwd), "cd /repo &&  ");
});

const sessionTitle = (t: { host: AcpAgentHost; draft: string }) =>
  t.host.server.sessionState(t.draft)!.title;

test("a new Codex session is titled by Codex after its first turn", async ctx => {
  const cli = fakeCodex(ctx, "echo 'First steps'");
  const t = await withRunningTurn({ agentKind: "codex", claudeEnv: cli.env });

  t.endPrompt();
  await waitFor(() => t.calls.some(c => c.method === "renameSession"));

  assert.equal(sessionTitle(t), "First steps");
  assert.deepEqual(
    t.calls.filter(c => c.method === "renameSession").map(c => c.args),
    [["draft", "First steps"]],
  );
});

test("a session renamed while its title is made keeps the new name", async ctx => {
  const cli = fakeCodex(ctx, "sleep 0.2", "echo 'First steps'");
  const t = await withRunningTurn({ agentKind: "codex", claudeEnv: cli.env });

  t.endPrompt();
  await settle();
  t.replay("draft", { sessionUpdate: "session_info_update", title: "Mine" });
  await waitFor(() => cli.calls().length > 0);
  await new Promise(resolve => setTimeout(resolve, 400));

  assert.equal(sessionTitle(t), "Mine");
  assert.equal(
    t.calls.some(c => c.method === "renameSession"),
    false,
  );
});

test("a title Codex can't make is only logged", async ctx => {
  const cli = fakeCodex(ctx, "exit 1");
  const t = await withRunningTurn({ agentKind: "codex", claudeEnv: cli.env });

  t.endPrompt();
  await waitFor(() => t.logged.some(line => line.startsWith("[title]")));

  assert.equal(sessionTitle(t), "first");
  assert.equal(t.state().activeTurn, undefined);
});
