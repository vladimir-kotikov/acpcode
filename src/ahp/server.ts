import {
  AhpErrorCodes,
  chatReducer,
  IS_CLIENT_DISPATCHABLE,
  JsonRpcErrorCodes,
  PathStyle,
  ReconnectResultType,
  rootReducer,
  sessionReducer,
  type ActionEnvelope,
  type ActionOrigin,
  type ChatAction,
  type ChatState,
  type InitializeParams,
  type InitializeResult,
  type ReconnectParams,
  type ReconnectResult,
  type RootAction,
  type RootState,
  type SessionAction,
  type SessionState,
  type Snapshot,
  type StateAction,
} from "@microsoft/agent-host-protocol";
import { WebSocketServer, type WebSocket } from "ws";
import type { Disposable, Output } from "../shared/events.ts";
import { sequentially } from "../shared/sequentially.ts";
import { asRecord, errorMessage } from "../shared/untyped.ts";

export const ROOT_CHANNEL = "ahp-root://";
const PROTOCOL_VERSION = "1.0.0";

/** The offered version to answer with — it must be one of them: ours, or
 *  else the lowest 1.x, the closest to ours (minor versions only add). */
export const negotiate = (offered: readonly string[]): string | undefined => {
  if (offered.includes(PROTOCOL_VERSION)) {
    return PROTOCOL_VERSION;
  }
  const parts = (version: string) => version.split(".").map(Number);
  return offered
    .filter(version => /^1\.\d+\.\d+$/.test(version))
    .sort((a, b) => {
      const [x, y] = [parts(a), parts(b)];
      return x[1] - y[1] || x[2] - y[2];
    })[0];
};

// How many recent action envelopes `reconnect` can replay before falling back
// to fresh snapshots.
const REPLAY_BUFFER_SIZE = 2000;

/** Thrown from a request handler to send a specific JSON-RPC error code. */
export class AhpRequestError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export interface AhpConnection {
  readonly ws: WebSocket;
  clientId?: string;
}

export type AhpRequestHandler = (params: never) => unknown;

export interface AhpServerHooks {
  /** Requests other than the ones the server answers itself
   *  (initialize/ping/reconnect/subscribe/unsubscribe/dispatchAction). */
  readonly handlers: Record<string, AhpRequestHandler>;
  /** Called before a subscribe snapshot is taken, so the owner can create the
   *  channel's state on first use (e.g. load an agent session's history).
   *  A channel that still has no state afterwards answers NotFound. */
  readonly materialize: (channel: string) => Promise<void>;
  /** Called after a client-dispatched action has been applied. */
  readonly onClientAction: (channel: string, action: StateAction) => void;
  /** Called before a client-dispatched action is applied; a returned reason
   *  rejects it (broadcast with `rejectionReason`, state untouched). */
  readonly rejectClientAction?: (
    channel: string,
    action: StateAction,
  ) => string | undefined;
  /** Called when a channel's last subscriber unsubscribes from it. */
  readonly unsubscribed?: (channel: string) => void;
  /** Characters that make the client ask for `completions` while typing. */
  readonly completionTriggerCharacters?: string[];
}

/** Which reducer a channel's state goes through. Not derivable from the URI:
 *  sessions created by the client live under its own `<provider>:/…` URI. */
type Channel =
  | { kind: "root"; state: RootState }
  | { kind: "session"; state: SessionState }
  | { kind: "chat"; state: ChatState };
export type ChannelKind = Channel["kind"];

// The action is the channel's own: hooks only dispatch the matching kind, and
// each reducer ignores (and logs) what isn't its.
/* eslint-disable @typescript-eslint/no-unsafe-type-assertion */
const reduce = (
  channel: Channel,
  action: StateAction,
  log: (msg: string) => void,
): Channel => {
  switch (channel.kind) {
    case "root":
      return {
        ...channel,
        state: rootReducer(channel.state, action as RootAction, log),
      };
    case "session":
      return {
        ...channel,
        state: sessionReducer(channel.state, action as SessionAction, log),
      };
    case "chat":
      return {
        ...channel,
        state: chatReducer(channel.state, action as ChatAction, log),
      };
  }
};
/* eslint-enable @typescript-eslint/no-unsafe-type-assertion */

/** A minimal Agent Host Protocol server: one authoritative state tree per
 *  channel, mutated only through the protocol package's own reducers (the
 *  same ones every client runs, so host and client can't disagree on what an
 *  action means), sequenced and broadcast to subscribers. Knows nothing about
 *  agents — `AhpServerHooks` supplies everything channel-specific. */
export class AhpServer implements Disposable {
  private readonly channels = new Map<string, Channel>();
  private readonly subscribers = new Map<string, Set<AhpConnection>>();
  private readonly connections = new Set<AhpConnection>();
  private readonly replayBuffer: ActionEnvelope[] = [];
  private readonly servedClients = new Set<string>();
  private serverSeq = 0;
  private wss?: WebSocketServer;
  private readonly hooks: AhpServerHooks;
  private readonly output: Output;
  private readonly defaultDirectory: () => string | undefined;

  constructor(
    hooks: AhpServerHooks,
    output: Output,
    defaultDirectory: () => string | undefined,
  ) {
    this.hooks = hooks;
    this.output = output;
    this.defaultDirectory = defaultDirectory;
  }

  /** Resolves once listening; rejects on e.g. EADDRINUSE. */
  listen(port: number, token: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({
        host: "127.0.0.1",
        port,
        verifyClient: ({ req }: { req: { url?: string } }) =>
          new URL(req.url ?? "", "http://localhost").searchParams.get("tkn") ===
          token,
      });
      wss.once("listening", () => {
        this.wss = wss;
        resolve();
      });
      wss.once("error", reject);
      wss.on("connection", ws => this.accept(ws));
    });
  }

  get connectionCount(): number {
    return this.connections.size;
  }

  isSubscribed(channel: string): boolean {
    return !!this.subscribers.get(channel)?.size;
  }

  sessionState(channel: string): SessionState | undefined {
    const found = this.channels.get(channel);
    return found?.kind === "session" ? found.state : undefined;
  }

  chatState(channel: string): ChatState | undefined {
    const found = this.channels.get(channel);
    return found?.kind === "chat" ? found.state : undefined;
  }

  has(channel: string): boolean {
    return this.channels.has(channel);
  }

  /** Seeds a channel's initial state. No action is broadcast — nobody can be
   *  subscribed to a channel that didn't exist yet. */
  create(channel: string, created: Channel): void {
    this.channels.set(channel, created);
  }

  delete(channel: string): void {
    this.channels.delete(channel);
    this.subscribers.delete(channel);
  }

  /** Applies a server-originated action and broadcasts it. */
  dispatch(channel: string, action: StateAction): void {
    this.apply(channel, action, undefined);
  }

  /** Broadcasts a protocol notification (e.g. `root/sessionAdded`) to every
   *  connection, subscribed or not. */
  notify(method: string, params: object): void {
    this.connections.forEach(connection =>
      this.send(connection, { jsonrpc: "2.0", method, params }),
    );
  }

  private apply(
    channel: string,
    action: StateAction,
    origin: ActionOrigin | undefined,
    rejectionReason?: string,
  ): void {
    const found = this.channels.get(channel);
    if (found && !rejectionReason) {
      this.channels.set(
        channel,
        reduce(found, action, msg =>
          this.output.appendLine(`[reducer] ${channel}: ${msg}`),
        ),
      );
    }
    const envelope: ActionEnvelope = {
      channel,
      action,
      serverSeq: ++this.serverSeq,
      origin,
      ...(rejectionReason ? { rejectionReason } : {}),
    };
    this.replayBuffer.push(envelope);
    if (this.replayBuffer.length > REPLAY_BUFFER_SIZE) {
      this.replayBuffer.shift();
    }
    this.subscribers.get(channel)?.forEach(connection =>
      this.send(connection, {
        jsonrpc: "2.0",
        method: "action",
        params: envelope,
      }),
    );
  }

  private snapshot(channel: string): Snapshot {
    return {
      resource: channel,
      state: this.channels.get(channel)!.state,
      fromSeq: this.serverSeq,
    } as Snapshot;
  }

  private async subscribe(
    channel: string,
    connection: AhpConnection,
  ): Promise<Snapshot | undefined> {
    if (!this.channels.has(channel)) {
      await this.hooks.materialize(channel);
    }
    if (!this.channels.has(channel)) {
      return undefined;
    }
    let set = this.subscribers.get(channel);
    if (!set) {
      set = new Set();
      this.subscribers.set(channel, set);
    }
    set.add(connection);
    return this.snapshot(channel);
  }

  private async initialize(
    params: InitializeParams,
    connection: AhpConnection,
  ): Promise<InitializeResult> {
    connection.clientId = params.clientId;
    this.servedClients.add(params.clientId);
    const protocolVersion = negotiate(params.protocolVersions);
    if (!protocolVersion) {
      throw Object.assign(
        new AhpRequestError(
          AhpErrorCodes.UnsupportedProtocolVersion,
          `Unsupported protocol versions: ${params.protocolVersions.join(", ")}`,
        ),
        { data: { supportedVersions: [PROTOCOL_VERSION] } },
      );
    }
    const snapshots = (
      await sequentially(params.initialSubscriptions ?? [], channel =>
        this.subscribe(channel, connection),
      )
    ).filter(snapshot => snapshot !== undefined);
    return {
      protocolVersion,
      serverSeq: this.serverSeq,
      serverInfo: { name: "acpcode", title: "ACP Code" },
      snapshots,
      defaultDirectory: this.defaultDirectory(),
      completionTriggerCharacters: this.hooks.completionTriggerCharacters,
      // The agents run here, so their paths are this machine's.
      environment: {
        pathStyle:
          process.platform === "win32" ? PathStyle.Windows : PathStyle.Posix,
      },
    };
  }

  private async reconnect(
    params: ReconnectParams,
    connection: AhpConnection,
  ): Promise<ReconnectResult> {
    // A client this host instance never initialized (its initialize hit a
    // previous instance, e.g. one replaced after an update) holds that
    // instance's capabilities, such as completion trigger characters. VS Code
    // answers NotFound here with a fresh initialize, which picks up ours.
    if (!this.servedClients.has(params.clientId)) {
      throw new AhpRequestError(
        AhpErrorCodes.NotFound,
        `Unknown client ${params.clientId}; initialize again`,
      );
    }
    connection.clientId = params.clientId;
    const oldest = this.replayBuffer[0]?.serverSeq ?? this.serverSeq + 1;
    // A gap older than the replay buffer gets fresh snapshots instead.
    const canReplay =
      params.lastSeenServerSeq >= oldest - 1 &&
      params.lastSeenServerSeq <= this.serverSeq;
    const subscribed = await sequentially(params.subscriptions, channel =>
      this.subscribe(channel, connection).then(snapshot => ({
        channel,
        snapshot,
      })),
    );
    const snapshots = subscribed.flatMap(({ snapshot }) => snapshot ?? []);
    const missing = subscribed.flatMap(({ channel, snapshot }) =>
      snapshot ? [] : [channel],
    );
    if (!canReplay) {
      return { type: ReconnectResultType.Snapshot, snapshots };
    }
    const wanted = new Set(params.subscriptions);
    return {
      type: ReconnectResultType.Replay,
      actions: this.replayBuffer.filter(
        envelope =>
          envelope.serverSeq > params.lastSeenServerSeq &&
          wanted.has(envelope.channel),
      ),
      missing,
    };
  }

  private dispatchFromClient(
    params: { channel: string; clientSeq: number; action: StateAction },
    connection: AhpConnection,
  ): void {
    const origin: ActionOrigin = {
      clientId: connection.clientId ?? "",
      clientSeq: params.clientSeq,
    };
    if (!this.channels.has(params.channel)) {
      return; // spec: actions on unknown channels are silently ignored
    }
    if (!IS_CLIENT_DISPATCHABLE[params.action.type]) {
      this.apply(
        params.channel,
        params.action,
        origin,
        `${params.action.type} is not client-dispatchable`,
      );
      return;
    }
    const rejection = this.hooks.rejectClientAction?.(
      params.channel,
      params.action,
    );
    if (rejection) {
      this.apply(params.channel, params.action, origin, rejection);
      return;
    }
    this.apply(params.channel, params.action, origin);
    this.hooks.onClientAction(params.channel, params.action);
  }

  private async handle(
    method: string,
    params: never,
    connection: AhpConnection,
  ): Promise<unknown> {
    switch (method) {
      case "initialize":
        return this.initialize(params, connection);
      case "reconnect":
        return this.reconnect(params, connection);
      case "ping":
        return null;
      case "subscribe": {
        const { channel } = params as { channel: string };
        const snapshot = await this.subscribe(channel, connection);
        if (!snapshot) {
          throw new AhpRequestError(
            AhpErrorCodes.NotFound,
            `Unknown channel ${channel}`,
          );
        }
        return { snapshot };
      }
      case "unsubscribe":
        this.leave((params as { channel: string }).channel, connection);
        return null;
      case "dispatchAction":
        this.dispatchFromClient(params, connection);
        return null;
    }
    const handler = this.hooks.handlers[method];
    if (!handler) {
      // VS Code also sends its own non-AHP extension requests
      // (getNetworkDiagnosticsInfo, setClientManagedSettingsPermissions…);
      // MethodNotFound is what it expects from a host that lacks them.
      throw new AhpRequestError(
        JsonRpcErrorCodes.MethodNotFound,
        `${method} is not supported`,
      );
    }
    return handler(params);
  }

  private leave(channel: string, connection: AhpConnection): void {
    const set = this.subscribers.get(channel);
    if (set?.delete(connection) && !set.size) {
      this.hooks.unsubscribed?.(channel);
    }
  }

  private accept(ws: WebSocket): void {
    const connection: AhpConnection = { ws };
    this.connections.add(connection);
    ws.on("close", () => {
      this.connections.delete(connection);
      // Not leaving them: the client reconnects to them, with the state
      // it had.
      this.subscribers.forEach(set => set.delete(connection));
    });
    ws.on("message", raw => void this.onMessage(String(raw), connection));
  }

  private async onMessage(
    raw: string,
    connection: AhpConnection,
  ): Promise<void> {
    let message: { id?: number; method?: string; params?: unknown };
    try {
      message = JSON.parse(raw);
    } catch {
      this.send(connection, {
        jsonrpc: "2.0",
        id: null,
        error: { code: JsonRpcErrorCodes.ParseError, message: "Parse error" },
      });
      return;
    }
    if (!message.method) {
      return; // a response to a server->client request; we never send any
    }
    try {
      const result = await this.handle(
        message.method,
        // Each method's params as the protocol defines them; the SDK has no
        // validators to check that with.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
        (message.params ?? {}) as never,
        connection,
      );
      if (message.id !== undefined) {
        this.send(connection, {
          jsonrpc: "2.0",
          id: message.id,
          result: result ?? null,
        });
      }
    } catch (err) {
      const code =
        err instanceof AhpRequestError
          ? err.code
          : JsonRpcErrorCodes.InternalError;
      if (code !== JsonRpcErrorCodes.MethodNotFound) {
        this.output.appendLine(`[error] ${message.method}: ${String(err)}`);
      }
      if (message.id !== undefined) {
        this.send(connection, {
          jsonrpc: "2.0",
          id: message.id,
          error: {
            code,
            message: errorMessage(err),
            ...(asRecord(err).data ? { data: asRecord(err).data } : {}),
          },
        });
      }
    }
  }

  private send = (connection: AhpConnection, message: object): void => {
    if (connection.ws.readyState === connection.ws.OPEN) {
      connection.ws.send(JSON.stringify(message));
    }
  };

  dispose(): void {
    this.connections.forEach(connection => connection.ws.close());
    this.wss?.close();
  }
}
