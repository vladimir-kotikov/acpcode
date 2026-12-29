// node --test src/acp/agentClient.test.ts
import type { ToolCallUpdate } from "@agentclientprotocol/sdk/unstable";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  AgentClient,
  type Attachment,
  type ElicitationRequestEvent,
  heldBy,
  isInvalidCursor,
  rewindCursorOf,
  normalizeToolCallOutput,
  type SteeringResponse,
} from "./agentClient.ts";
import { fakeAgent } from "./fakeAgent.test-util.ts";
import { waitFor } from "./fakeClaude.test-util.ts";
import { toolMetaOf } from "./toolMeta.ts";
import { sequentially } from "../shared/sequentially.ts";

const clientForSteering = (response: SteeringResponse) => {
  const client = new AgentClient("/workspace", {
    append: () => undefined,
    appendLine: () => undefined,
    dispose: () => undefined,
  });
  const requests: { method: string; params: unknown }[] = [];
  // Install the narrow request surface used by steer() without spawning a
  // bridge process. The rest of AgentClient remains real.
  (
    client as unknown as {
      agent: {
        request: (method: string, params: unknown) => Promise<unknown>;
      };
    }
  ).agent = {
    request: async (method, params) => {
      requests.push({ method, params });
      return response;
    },
  };
  return { client, requests };
};

test("steering opts into a host-owned prompt fallback", async () => {
  const { client, requests } = clientForSteering({
    outcome: "injected",
  });

  const response = await client.steer("s1", "keep going");

  assert.deepEqual(response, { outcome: "injected" });
  assert.deepEqual(requests, [
    {
      method: "_session/steering",
      params: {
        sessionId: "s1",
        prompt: [{ type: "text", text: "keep going" }],
        _meta: { steering: { idleBehavior: "promptRequired" } },
      },
    },
  ]);
});

test("idle steering leaves the message for the caller's normal prompt", async () => {
  const { client } = clientForSteering({
    outcome: "promptRequired",
    reason: "noRunningTurn",
  });

  const response = await client.steer("s1", "send after the turn");

  assert.deepEqual(response, {
    outcome: "promptRequired",
    reason: "noRunningTurn",
  });
});

test("each subagent's session folds into its root's, its launch the call that runs it", async t => {
  // claude-agent-acp 0.101.1, AIR's `nativeSubagentSessions`.
  const entryPoint = fakeAgent(t, (message, send) => {
    const update = (sessionId: string, update: object) =>
      send({ method: "session/update", params: { sessionId, update } });
    const spawn = (
      sessionId: string,
      subagentSessionId: string,
      task: object,
    ) =>
      update(sessionId, {
        sessionUpdate: "subagent_spawned",
        subagentSessionId,
        name: `Run ${subagentSessionId}`,
        task: "Look",
        capabilities: {},
        ...task,
      });
    if (message.method === "initialize") {
      // It says whether it was asked to.
      update("s0", {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: String(
            message.params.clientCapabilities._meta.jetbrains.air.capabilities.includes(
              "nativeSubagentSessions",
            ),
          ),
        },
      });
    } else if (message.method === "session/prompt") {
      spawn("s1", "c1", { prompt: "Look for X" });
      update("c1", {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "Look for X" },
      });
      update("c1", {
        sessionUpdate: "config_option_update",
        configOptions: [],
      });
      update("c1", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Looking." },
      });
      // A replayed one has only its task.
      spawn("c1", "c2", {});
      update("c2", {
        sessionUpdate: "tool_call",
        toolCallId: "r1",
        title: "Read",
      });
      // A session nobody spawned is its own.
      update("x1", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Elsewhere." },
      });
      send({
        method: "_session/list/changes",
        params: { sessions: [], removed: [] },
      });
      send({
        id: `perm-${message.id}`,
        method: "session/request_permission",
        params: {
          sessionId: "c2",
          toolCall: { toolCallId: "r1" },
          options: [{ kind: "allow_once", name: "Allow", optionId: "allow" }],
        },
      });
    } else if (String(message.id).startsWith("perm-")) {
      send({
        id: `form-${String(message.id).slice("perm-".length)}`,
        method: "elicitation/create",
        params: {
          sessionId: "c2",
          mode: "form",
          message: "Name?",
          requestedSchema: { type: "object", properties: {} },
        },
      });
    } else if (String(message.id).startsWith("form-")) {
      update("c1", {
        sessionUpdate: "subagent_state_update",
        subagentSessionId: "c2",
        state: "completed",
      });
      update("s1", {
        sessionUpdate: "subagent_state_update",
        subagentSessionId: "c1",
        state: "cancelled",
      });
      send({
        id: Number(String(message.id).slice("form-".length)),
        result: { stopReason: "end_turn" },
      });
    }
  });
  const client = new AgentClient(
    "/",
    {
      append: () => undefined,
      appendLine: () => undefined,
      dispose: () => undefined,
    },
    { elicitation: true },
  );
  t.after(() => client.dispose());
  const seen: object[] = [];
  const offered: string[] = [];
  client.onSessionUpdate(({ sessionId, update }) => {
    const text =
      "content" in update &&
      !Array.isArray(update.content) &&
      update.content?.type === "text"
        ? update.content.text
        : undefined;
    if (sessionId === "s0") {
      offered.push(text ?? "");
      return;
    }
    const { parentToolCallId, subagent, unfinished } = toolMetaOf(update);
    seen.push({
      sessionId,
      kind: update.sessionUpdate,
      ...("toolCallId" in update && { id: update.toolCallId }),
      ...(parentToolCallId && { parent: parentToolCallId }),
      ...(update.sessionUpdate === "tool_call_update" && {
        status: update.status,
      }),
      ...(subagent && { task: subagent.prompt }),
      ...(unfinished && { unfinished }),
      ...(text && { text }),
    });
  });
  const lists: unknown[] = [];
  client.onSessionListChanges(changes => lists.push(changes));
  const asked: object[] = [];
  client.onPermissionRequest(({ requestId, sessionId, toolCall }) => {
    asked.push({ sessionId, parent: toolMetaOf(toolCall).parentToolCallId });
    client.resolvePermission(requestId, "allow");
  });
  client.onElicitationRequest(({ requestId, sessionId }) => {
    asked.push({ sessionId, form: true });
    client.resolveElicitation(requestId, { action: "decline" });
  });

  await client.connect(
    {
      name: "fake",
      kind: "claude",
      env: { CLAUDE_CODE_EXECUTABLE: "/bin/false" },
    },
    entryPoint,
  );
  await client.prompt("s1", "hi");

  assert.deepEqual(offered, ["true"]);
  // The subagents' tasks and settings aren't their roots'.
  assert.deepEqual(seen, [
    { sessionId: "s1", kind: "tool_call", id: "c1", task: "Look for X" },
    {
      sessionId: "s1",
      kind: "agent_message_chunk",
      parent: "c1",
      text: "Looking.",
    },
    {
      sessionId: "s1",
      kind: "tool_call",
      id: "c2",
      parent: "c1",
      task: "Look",
    },
    { sessionId: "s1", kind: "tool_call", id: "r1", parent: "c2" },
    { sessionId: "x1", kind: "agent_message_chunk", text: "Elsewhere." },
    {
      sessionId: "s1",
      kind: "tool_call_update",
      id: "c2",
      parent: "c1",
      status: "completed",
    },
    {
      sessionId: "s1",
      kind: "tool_call_update",
      id: "c1",
      status: "failed",
      unfinished: "cancelled",
    },
  ]);
  assert.deepEqual(lists, [{ sessions: [], removed: [] }]);
  assert.deepEqual(asked, [
    { sessionId: "s1", parent: "c2" },
    { sessionId: "s1", form: true },
  ]);
});

test("a subagent Claude resumes in a session of a new generation is still the call that ran it", async t => {
  // claude-agent-acp 0.113.0 resumes a finished subagent as `<id>:generation:<n>`.
  const entryPoint = fakeAgent(t, (message, send) => {
    const update = (sessionId: string, update: object) =>
      send({ method: "session/update", params: { sessionId, update } });
    if (message.method === "session/prompt") {
      update("s1", {
        sessionUpdate: "subagent_spawned",
        subagentSessionId: "c1",
        name: "Run c1",
        prompt: "Look for X",
      });
      update("s1", {
        sessionUpdate: "subagent_state_update",
        subagentSessionId: "c1",
        state: "completed",
      });
      update("s1", {
        sessionUpdate: "subagent_spawned",
        subagentSessionId: "c1:generation:2",
        name: "Run c1",
        prompt: "It finished",
      });
      update("c1:generation:2", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Found X." },
      });
      update("s1", {
        sessionUpdate: "subagent_state_update",
        subagentSessionId: "c1:generation:2",
        state: "completed",
      });
      send({ id: message.id, result: { stopReason: "end_turn" } });
    }
  });
  const client = new AgentClient("/", {
    append: () => undefined,
    appendLine: () => undefined,
    dispose: () => undefined,
  });
  t.after(() => client.dispose());
  const seen: object[] = [];
  client.onSessionUpdate(({ sessionId, update }) => {
    const { parentToolCallId, subagent } = toolMetaOf(update);
    seen.push({
      sessionId,
      kind: update.sessionUpdate,
      ...("toolCallId" in update && { id: update.toolCallId }),
      ...(parentToolCallId && { parent: parentToolCallId }),
      ...(subagent && { task: subagent.prompt }),
    });
  });

  await client.connect(
    {
      name: "fake",
      kind: "claude",
      env: { CLAUDE_CODE_EXECUTABLE: "/bin/false" },
    },
    entryPoint,
  );
  await client.prompt("s1", "hi");

  assert.deepEqual(seen, [
    { sessionId: "s1", kind: "tool_call", id: "c1", task: "Look for X" },
    { sessionId: "s1", kind: "tool_call_update", id: "c1" },
    { sessionId: "s1", kind: "tool_call", id: "c1", task: "It finished" },
    { sessionId: "s1", kind: "agent_message_chunk", parent: "c1" },
    { sessionId: "s1", kind: "tool_call_update", id: "c1" },
  ]);
});

test("cancelling a prompt answers its session's pending permission request as cancelled", async t => {
  // Asks permission on every prompt, then reports the answer it got as a
  // message chunk and ends the turn.
  const entryPoint = fakeAgent(t, (message, send) => {
    if (message.method === "session/prompt") {
      send({
        id: `permission-${message.id}`,
        method: "session/request_permission",
        params: {
          sessionId: message.params.sessionId,
          toolCall: {
            toolCallId: "t1",
            rawInput: { command: "npm test", description: "Run the tests" },
          },
          options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }],
        },
      });
    } else if (String(message.id).startsWith("permission-")) {
      send({
        method: "session/update",
        params: {
          sessionId: "s1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: JSON.stringify(message.result.outcome),
            },
          },
        },
      });
      send({
        id: Number(String(message.id).slice("permission-".length)),
        result: { stopReason: "cancelled" },
      });
    }
  });
  const client = new AgentClient("/", {
    append: () => undefined,
    appendLine: () => undefined,
    dispose: () => undefined,
  });
  t.after(() => client.dispose());
  await client.connect(
    {
      name: "fake",
      kind: "claude",
      env: { CLAUDE_CODE_EXECUTABLE: "/bin/false" },
    },
    entryPoint,
  );
  const answers: string[] = [];
  client.onSessionUpdate(({ update }) => {
    if (
      update.sessionUpdate === "agent_message_chunk" &&
      update.content.type === "text"
    ) {
      answers.push(update.content.text);
    }
  });
  const asked = new Promise<{ requestId: string; toolCall: ToolCallUpdate }>(
    resolve => client.onPermissionRequest(resolve),
  );

  const turn = client.prompt("s1", "hi");
  const { toolCall } = await asked;
  client.cancelPrompt("s1");

  // The agent's kind puts the call in shared terms, as it does its updates.
  assert.equal(toolMetaOf(toolCall).intention, "Run the tests");
  assert.equal("sessionUpdate" in toolCall, false);
  assert.equal((await turn).stopReason, "cancelled");
  assert.deepEqual(answers, [JSON.stringify({ outcome: "cancelled" })]);
});

test("an agent's form reaches the frontend and its answer goes back; other kinds are declined", async t => {
  // Asks a form and a URL on every prompt, reports each answer it got as a
  // message chunk, and ends the turn after both.
  const entryPoint = fakeAgent(t, (message, send) => {
    const answers = globalThis as { answered?: number };
    if (message.method === "session/prompt") {
      const scope = { sessionId: message.params.sessionId };
      send({
        id: `form-${message.id}`,
        method: "elicitation/create",
        params: {
          ...scope,
          mode: "form",
          message: "Name?",
          requestedSchema: { type: "object", properties: {} },
        },
      });
      send({
        id: `url-${message.id}`,
        method: "elicitation/create",
        params: {
          ...scope,
          mode: "url",
          elicitationId: "e1",
          url: "https://x",
          message: "Sign in",
        },
      });
    } else if (/^(form|url)-/.test(String(message.id))) {
      send({
        method: "session/update",
        params: {
          sessionId: "s1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `${message.id} ${JSON.stringify(message.result)}`,
            },
          },
        },
      });
      answers.answered = (answers.answered ?? 0) + 1;
      if (answers.answered === 2) {
        send({
          id: Number(String(message.id).split("-")[1]),
          result: { stopReason: "end_turn" },
        });
      }
    }
  });
  const client = new AgentClient(
    "/",
    {
      append: () => undefined,
      appendLine: () => undefined,
      dispose: () => undefined,
    },
    { elicitation: true },
  );
  t.after(() => client.dispose());
  await client.connect(
    {
      name: "fake",
      kind: "claude",
      env: { CLAUDE_CODE_EXECUTABLE: "/bin/false" },
    },
    entryPoint,
  );
  const answers: string[] = [];
  client.onSessionUpdate(({ update }) => {
    if (
      update.sessionUpdate === "agent_message_chunk" &&
      update.content.type === "text"
    ) {
      answers.push(update.content.text);
    }
  });
  const asked: ElicitationRequestEvent[] = [];
  client.onElicitationRequest(request => {
    asked.push(request);
    client.resolveElicitation(request.requestId, {
      action: "accept",
      content: { name: "Ada" },
    });
  });

  await client.prompt("s1", "hi");
  // Updates may trail the prompt's answer.
  await waitFor(() => answers.length === 2);

  assert.deepEqual(
    asked.map(({ sessionId, form }) => [sessionId, form.message]),
    [["s1", "Name?"]],
  );
  // Without the prompt's request id.
  assert.deepEqual(answers.map(a => a.replace(/-\d+ /, " ")).sort(), [
    `form ${JSON.stringify({ action: "accept", content: { name: "Ada" } })}`,
    `url ${JSON.stringify({ action: "decline" })}`,
  ]);
});

/** A client of an agent that asks a form on every prompt when the client
 *  takes forms, reports the answer as a message chunk and ends the turn;
 *  without forms it reports `no forms`. `texts` collects the chunks. */
const formAsker = async (t: TestContext, elicitation: boolean) => {
  const entryPoint = fakeAgent(t, (message, send) => {
    const state = globalThis as { forms?: boolean };
    const say = (text: string) =>
      send({
        method: "session/update",
        params: {
          sessionId: "s1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          },
        },
      });
    if (message.method === "initialize") {
      state.forms = !!message.params.clientCapabilities.elicitation?.form;
    } else if (message.method === "session/prompt" && !state.forms) {
      say("no forms");
      send({ id: message.id, result: { stopReason: "end_turn" } });
    } else if (message.method === "session/prompt") {
      send({
        id: `form-${message.id}`,
        method: "elicitation/create",
        params: {
          sessionId: message.params.sessionId,
          mode: "form",
          message: "Name?",
          requestedSchema: { type: "object", properties: {} },
        },
      });
    } else if (String(message.id).startsWith("form-")) {
      say(JSON.stringify(message.result));
      send({
        id: Number(String(message.id).slice("form-".length)),
        result: { stopReason: "end_turn" },
      });
    }
  });
  const client = new AgentClient(
    "/",
    {
      append: () => undefined,
      appendLine: () => undefined,
      dispose: () => undefined,
    },
    { elicitation },
  );
  t.after(() => client.dispose());
  await client.connect(
    {
      name: "fake",
      kind: "claude",
      env: { CLAUDE_CODE_EXECUTABLE: "/bin/false" },
    },
    entryPoint,
  );
  const texts: string[] = [];
  client.onSessionUpdate(({ update }) => {
    if (
      update.sessionUpdate === "agent_message_chunk" &&
      update.content.type === "text"
    ) {
      texts.push(update.content.text);
    }
  });
  return { client, texts };
};

test("forms are offered to the agent only by a frontend that answers them", async t => {
  const { client, texts } = await formAsker(t, false);

  await client.prompt("s1", "hi");
  await waitFor(() => texts.length === 1);

  assert.deepEqual(texts, ["no forms"]);
});

test("cancelling a prompt answers its session's open form as cancelled", async t => {
  const { client, texts } = await formAsker(t, true);
  const asked = new Promise(resolve => client.onElicitationRequest(resolve));

  const turn = client.prompt("s1", "hi");
  await asked;
  client.cancelPrompt("s2");
  client.cancelPrompt("s1");
  await turn;
  await waitFor(() => texts.length === 1);

  assert.deepEqual(texts, [JSON.stringify({ action: "cancel" })]);
});

/** A client of an agent advertising `agentCapabilities`, which answers
 *  session/new with the directories it got, and session/load. */
const clientOf = async (t: TestContext, agentCapabilities: object) => {
  const entryPoint = fakeAgent(
    t,
    (message, send) => {
      if (message.method === "session/new") {
        send({
          id: message.id,
          result: {
            sessionId: JSON.stringify(
              message.params.additionalDirectories ?? null,
            ),
          },
        });
      } else if (message.method === "session/load") {
        send({ id: message.id, result: {} });
      }
    },
    agentCapabilities,
  );
  const client = new AgentClient("/", {
    append: () => undefined,
    appendLine: () => undefined,
    dispose: () => undefined,
  });
  t.after(() => client.dispose());
  await client.connect(
    {
      name: "fake",
      kind: "claude",
      env: { CLAUDE_CODE_EXECUTABLE: "/bin/false" },
    },
    entryPoint,
  );
  return client;
};

test("optional session methods go only to an agent that advertises them", async t => {
  const bare = await clientOf(t, {});
  const capable = await clientOf(t, {
    loadSession: true,
    sessionCapabilities: { additionalDirectories: {} },
  });

  await assert.rejects(bare.loadSession("s1"), /doesn't support session\/load/);
  await capable.loadSession("s1");
  assert.equal((await bare.newSession("/w", ["/x"])).sessionId, "null");
  assert.equal(
    (await capable.newSession("/w", ["/x"])).sessionId,
    JSON.stringify(["/x"]),
  );
});

test("renaming and archiving use ACP's standard methods where the agent advertises them", async t => {
  /** A client of an agent advertising `agentCapabilities` that answers
   *  requests with `handle`: ones it doesn't know fail. */
  const clientOf = async (
    handle: Parameters<typeof fakeAgent>[1],
    agentCapabilities: object,
  ) => {
    const client = new AgentClient("/", {
      append: () => undefined,
      appendLine: () => undefined,
      dispose: () => undefined,
    });
    t.after(() => client.dispose());
    await client.connect(
      {
        name: "fake",
        kind: "claude",
        env: { CLAUDE_CODE_EXECUTABLE: "/bin/false" },
      },
      fakeAgent(t, handle, agentCapabilities),
    );
    return client;
  };
  const standard = await clientOf(
    (message, send) => {
      if (message.id !== undefined && message.method !== "initialize") {
        send(
          message.method!.startsWith("session/")
            ? { id: message.id, result: {} }
            : ({ id: message.id, error: { code: -32601 } } as never),
        );
      }
    },
    { sessionCapabilities: { list: {}, title: {}, archive: {} } },
  );
  const legacy = await clientOf((message, send) => {
    if (message.id !== undefined && message.method !== "initialize") {
      send(
        message.method!.startsWith("_session/")
          ? { id: message.id, result: {} }
          : ({ id: message.id, error: { code: -32601 } } as never),
      );
    }
  }, {});

  await sequentially([standard, legacy], async client => {
    await client.renameSession("s1", "New title");
    await client.archiveSession("s1", true);
    await client.archiveSession("s1", false);
  });
});

/** What an agent advertising `promptCapabilities` gets for `attachments`. */
const promptedWith = async (
  t: TestContext,
  promptCapabilities: object,
  attachments: Attachment[],
) => {
  // Answers a prompt with the blocks it got, as a message chunk.
  const entryPoint = fakeAgent(
    t,
    (message, send) => {
      if (message.method === "session/prompt") {
        send({
          method: "session/update",
          params: {
            sessionId: "s1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: JSON.stringify(message.params.prompt),
              },
            },
          },
        });
        send({ id: message.id, result: { stopReason: "end_turn" } });
      }
    },
    { promptCapabilities },
  );
  const client = new AgentClient("/", {
    append: () => undefined,
    appendLine: () => undefined,
    dispose: () => undefined,
  });
  t.after(() => client.dispose());
  await client.connect(
    {
      name: "fake",
      kind: "claude",
      env: { CLAUDE_CODE_EXECUTABLE: "/bin/false" },
    },
    entryPoint,
  );
  let got: unknown;
  client.onSessionUpdate(({ update }) => {
    if (
      update.sessionUpdate === "agent_message_chunk" &&
      update.content.type === "text"
    ) {
      got = JSON.parse(update.content.text);
    }
  });
  await client.prompt("s1", "", attachments);
  return got;
};

const base64 = (text: string) => Buffer.from(text).toString("base64");
const notes: Attachment = {
  name: "notes.md",
  mimeType: "text/markdown",
  data: base64("# Notes"),
};

test("inline text attachments reach the agent embedded, or as text", async t => {
  assert.deepEqual(await promptedWith(t, { embeddedContext: true }, [notes]), [
    {
      type: "resource",
      resource: {
        uri: "attachment:notes.md",
        mimeType: "text/markdown",
        text: "# Notes",
      },
    },
  ]);
  assert.deepEqual(await promptedWith(t, {}, [notes]), [
    { type: "text", text: "notes.md:\n# Notes" },
  ]);
});

test("a file attachment's line span rides on its link as a fragment", async t => {
  const file = { name: "a.ts", uri: "file:///w/a.ts" };

  assert.deepEqual(
    await promptedWith(t, {}, [
      file,
      { ...file, line: 10 },
      { ...file, line: 10, endLine: 12 },
    ]),
    ["", "#L10", "#L10-12"].map(fragment => ({
      type: "resource_link",
      uri: `file:///w/a.ts${fragment}`,
      name: "a.ts",
    })),
  );
});

test("an inline image an agent can't take fails the prompt instead of vanishing", async t => {
  const image = {
    name: "shot.png",
    mimeType: "image/png",
    data: base64("png"),
  };

  await assert.rejects(promptedWith(t, {}, [image]), /can't take shot\.png/);
  await assert.rejects(
    promptedWith(t, { embeddedContext: true }, [image]),
    /can't take shot\.png/,
  );
});

test("compaction updates reach frontends as the Compact conversation tool call", async t => {
  // A live compaction streaming its summary, then one replayed terminal-first.
  const entryPoint = fakeAgent(t, (message, send) => {
    if (message.method !== "session/prompt") {
      return;
    }
    const updates = [
      {
        sessionUpdate: "compaction_update",
        compactionId: "c1",
        status: "in_progress",
      },
      {
        sessionUpdate: "compaction_summary_chunk",
        compactionId: "c1",
        content: { type: "text", text: "Sum" },
      },
      {
        sessionUpdate: "compaction_summary_chunk",
        compactionId: "c1",
        content: { type: "text", text: "mary" },
      },
      {
        sessionUpdate: "compaction_update",
        compactionId: "c1",
        status: "completed",
      },
      {
        sessionUpdate: "compaction_update",
        compactionId: "c2",
        status: "completed",
        summary: [{ type: "text", text: "Old" }],
      },
      {
        sessionUpdate: "compaction_update",
        compactionId: "c3",
        status: "in_progress",
      },
      {
        sessionUpdate: "compaction_update",
        compactionId: "c3",
        status: "failed",
        error: "too long",
      },
      // A duplicate terminal update: the error stays.
      {
        sessionUpdate: "compaction_update",
        compactionId: "c3",
        status: "failed",
      },
      // Cancelled halfway through its summary.
      {
        sessionUpdate: "compaction_update",
        compactionId: "c4",
        status: "in_progress",
      },
      {
        sessionUpdate: "compaction_summary_chunk",
        compactionId: "c4",
        content: { type: "text", text: "Half" },
      },
      {
        sessionUpdate: "compaction_update",
        compactionId: "c4",
        status: "cancelled",
      },
    ];
    updates.forEach(update =>
      send({ method: "session/update", params: { sessionId: "s1", update } }),
    );
    send({ id: message.id, result: { stopReason: "end_turn" } });
  });
  const client = new AgentClient("/", {
    append: () => undefined,
    appendLine: () => undefined,
    dispose: () => undefined,
  });
  t.after(() => client.dispose());
  await client.connect(
    {
      name: "fake",
      kind: "claude",
      env: { CLAUDE_CODE_EXECUTABLE: "/bin/false" },
    },
    entryPoint,
  );
  const got: unknown[] = [];
  client.onSessionUpdate(({ update }) => {
    if (
      update.sessionUpdate === "tool_call" ||
      update.sessionUpdate === "tool_call_update"
    ) {
      const [part] = update.content ?? [];
      const text =
        part?.type === "content" && part.content.type === "text"
          ? part.content.text
          : undefined;
      got.push([update.sessionUpdate, update.toolCallId, update.status, text]);
      if (update.title) {
        assert.equal(update.title, "Compact conversation");
        assert.equal(update.kind, "think");
        // Without input, VS Code Chat doesn't show the summary.
        assert.deepEqual(
          update.rawInput,
          update.sessionUpdate === "tool_call" ? {} : undefined,
        );
      }
    }
  });
  await client.prompt("s1", "hi");

  assert.deepEqual(got, [
    ["tool_call", "c1", "in_progress", undefined],
    // Chunks carry nothing: the summary so far comes with the next update.
    ["tool_call_update", "c1", undefined, undefined],
    ["tool_call_update", "c1", undefined, undefined],
    ["tool_call_update", "c1", "completed", "Summary"],
    ["tool_call", "c2", "completed", "Old"],
    ["tool_call", "c3", "in_progress", undefined],
    ["tool_call_update", "c3", "failed", "Compaction failed: too long"],
    ["tool_call_update", "c3", "failed", "Compaction failed: too long"],
    ["tool_call", "c4", "in_progress", undefined],
    ["tool_call_update", "c4", undefined, undefined],
    ["tool_call_update", "c4", "failed", "Compaction cancelled"],
  ]);
});

test("a replayed compaction summary shows as the Compact conversation tool call", async t => {
  const summary =
    "This session is being continued from a previous conversation that ran out of context.\n\nSummary: ...";
  const entryPoint = fakeAgent(t, (message, send) => {
    if (message.method !== "session/prompt") {
      return;
    }
    const pasted =
      "This session is being continued from a previous conversation, see notes.";
    [pasted, message.params.prompt[0].text].forEach(text =>
      send({
        method: "session/update",
        params: {
          sessionId: "s1",
          update: {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text },
          },
        },
      }),
    );
    send({ id: message.id, result: { stopReason: "end_turn" } });
  });
  const client = new AgentClient("/", {
    append: () => undefined,
    appendLine: () => undefined,
    dispose: () => undefined,
  });
  t.after(() => client.dispose());
  await client.connect(
    {
      name: "fake",
      kind: "claude",
      env: { CLAUDE_CODE_EXECUTABLE: "/bin/false" },
    },
    entryPoint,
  );
  const got: unknown[] = [];
  client.onSessionUpdate(({ update }) => {
    got.push(
      update.sessionUpdate === "tool_call"
        ? [update.title, update.status, update.content]
        : update.sessionUpdate,
    );
  });
  await client.prompt("s1", summary);

  assert.deepEqual(got, [
    "user_message_chunk", // a prompt without the summary's framing
    [
      "Compact conversation",
      "completed",
      [{ type: "content", content: { type: "text", text: summary } }],
    ],
  ]);
});

test("terminal output deltas accumulate as standard tool text", () => {
  const output = new Map<string, string>();
  const first: ToolCallUpdate = {
    toolCallId: "call-1",
    _meta: { terminal_output_delta: { terminal_id: "term-1", data: "hello " } },
  };
  const second: ToolCallUpdate = {
    toolCallId: "call-1",
    _meta: { terminal_output_delta: { terminal_id: "term-1", data: "world" } },
  };
  const completion: ToolCallUpdate = {
    toolCallId: "call-1",
    status: "completed",
  };

  const firstResult = normalizeToolCallOutput("session-1", first, output);
  const secondResult = normalizeToolCallOutput("session-1", second, output);
  const completionResult = normalizeToolCallOutput(
    "session-1",
    completion,
    output,
  );

  assert.deepEqual(firstResult.content, [
    { type: "content", content: { type: "text", text: "hello " } },
  ]);
  assert.deepEqual(secondResult.content, [
    { type: "content", content: { type: "text", text: "hello world" } },
  ]);
  assert.deepEqual(completionResult.content, [
    { type: "content", content: { type: "text", text: "hello world" } },
  ]);
  assert.equal(output.size, 0);
});

test("codex's command output shows when no terminal deltas were sent", () => {
  const update: ToolCallUpdate = {
    toolCallId: "call-1",
    status: "completed",
    rawOutput: { formatted_output: "command result", exit_code: 0 },
  };

  const normalized = normalizeToolCallOutput("session-1", update, new Map());

  assert.deepEqual(normalized.content, [
    { type: "content", content: { type: "text", text: "command result" } },
  ]);
});

test("an MCP tool's result text shows as its output", () => {
  const update: ToolCallUpdate = {
    toolCallId: "call-1",
    status: "completed",
    rawOutput: {
      result: { content: [{ type: "text", text: "found 3 issues" }] },
      error: null,
    },
  };

  const normalized = normalizeToolCallOutput("session-1", update, new Map());

  assert.deepEqual(normalized.content, [
    { type: "content", content: { type: "text", text: "found 3 issues" } },
  ]);
});

test("a command without output keeps its content as is", () => {
  const update: ToolCallUpdate = {
    toolCallId: "call-1",
    status: "completed",
    content: [{ type: "terminal", terminalId: "call-1" }],
    rawOutput: { formatted_output: "", exit_code: 0 },
  };

  const normalized = normalizeToolCallOutput("session-1", update, new Map());

  assert.equal(normalized, update);
});

test("claude's raw tool result doesn't replace what its call shows", () => {
  // Claude's Edit ends without content; its diff came with the call.
  const update: ToolCallUpdate = {
    toolCallId: "call-1",
    status: "completed",
    rawOutput: "The file /a.ts has been updated successfully.",
  };

  const normalized = normalizeToolCallOutput("session-1", update, new Map());

  assert.equal(normalized, update);
});

test("same tool call ID in different sessions keeps output separate", () => {
  const output = new Map<string, string>();
  const sessionOneUpdate: ToolCallUpdate = {
    toolCallId: "call-1",
    _meta: { terminal_output_delta: { data: "one" } },
  };
  const sessionTwoUpdate: ToolCallUpdate = {
    toolCallId: "call-1",
    _meta: { terminal_output_delta: { data: "two" } },
  };

  const sessionOne = normalizeToolCallOutput(
    "session-1",
    sessionOneUpdate,
    output,
  );
  const sessionTwo = normalizeToolCallOutput(
    "session-2",
    sessionTwoUpdate,
    output,
  );

  assert.deepEqual(sessionOne.content, [
    { type: "content", content: { type: "text", text: "one" } },
  ]);
  assert.deepEqual(sessionTwo.content, [
    { type: "content", content: { type: "text", text: "two" } },
  ]);
});

test("terminal output replaces the call's terminal placeholder", () => {
  const update: ToolCallUpdate = {
    toolCallId: "call-1",
    content: [{ type: "terminal", terminalId: "call-1" }],
    _meta: { terminal_output_delta: { data: "building" } },
  };

  const normalized = normalizeToolCallOutput("session-1", update, new Map());

  assert.deepEqual(normalized.content, [
    { type: "content", content: { type: "text", text: "building" } },
  ]);
});

test("a failed call's output ends with it", () => {
  const output = new Map<string, string>();
  const chunk = (data: string): ToolCallUpdate => ({
    toolCallId: "call-1",
    _meta: { terminal_output_delta: { data } },
  });
  normalizeToolCallOutput("session-1", chunk("old"), output);

  normalizeToolCallOutput(
    "session-1",
    { toolCallId: "call-1", status: "failed" },
    output,
  );
  const rerun = normalizeToolCallOutput("session-1", chunk("new"), output);

  assert.deepEqual(rerun.content, [
    { type: "content", content: { type: "text", text: "new" } },
  ]);
});

test("the agent's streamed command output reaches session subscribers", async t => {
  const entryPoint = fakeAgent(t, (message, send) => {
    if (message.method !== "session/prompt") {
      return;
    }
    const update = (update: unknown) =>
      send({ method: "session/update", params: { sessionId: "s1", update } });
    update({
      sessionUpdate: "tool_call",
      toolCallId: "c1",
      kind: "execute",
      title: "make",
      status: "in_progress",
      content: [{ type: "terminal", terminalId: "c1" }],
    });
    ["a", "b"].forEach(data =>
      update({
        sessionUpdate: "tool_call_update",
        toolCallId: "c1",
        _meta: { terminal_output_delta: { terminal_id: "c1", data } },
      }),
    );
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "c1",
      status: "completed",
    });
    send({ id: message.id, result: { stopReason: "end_turn" } });
  });
  const client = new AgentClient("/", {
    append: () => undefined,
    appendLine: () => undefined,
    dispose: () => undefined,
  });
  t.after(() => client.dispose());
  await client.connect(
    { name: "fake", kind: "codex", env: { CODEX_PATH: "/bin/false" } },
    entryPoint,
  );
  const got: unknown[] = [];
  client.onSessionUpdate(({ update }) => {
    if (
      update.sessionUpdate === "tool_call" ||
      update.sessionUpdate === "tool_call_update"
    ) {
      got.push(update.content);
    }
  });

  await client.prompt("s1", "build");

  const text = (text: string) => [
    { type: "content", content: { type: "text", text } },
  ];
  assert.deepEqual(got, [
    [{ type: "terminal", terminalId: "c1" }],
    text("a"),
    text("ab"),
    text("ab"),
  ]);
});

test("an MCP tool's progress shows while it runs, its result once done", () => {
  const output = new Map<string, string>();
  const progress = (data: string): ToolCallUpdate => ({
    toolCallId: "call-1",
    _meta: { mcp_output_delta: { data } },
  });

  const first = normalizeToolCallOutput(
    "session-1",
    progress("fetching"),
    output,
  );
  const second = normalizeToolCallOutput(
    "session-1",
    progress("parsing"),
    output,
  );
  const result: ToolCallUpdate = {
    toolCallId: "call-1",
    status: "completed",
    rawOutput: { result: { content: [{ type: "text", text: "3 rows" }] } },
  };
  const done = normalizeToolCallOutput("session-1", result, output);

  const text = (text: string) => [
    { type: "content", content: { type: "text", text } },
  ];
  assert.deepEqual(first.content, text("fetching"));
  assert.deepEqual(second.content, text("fetching\nparsing"));
  assert.deepEqual(done.content, text("3 rows"));
  assert.equal(output.size, 0);
});

test("a failed MCP tool shows its error", () => {
  const update: ToolCallUpdate = {
    toolCallId: "call-1",
    status: "failed",
    rawOutput: { result: null, error: { message: "server unreachable" } },
  };

  const normalized = normalizeToolCallOutput("session-1", update, new Map());

  assert.deepEqual(normalized.content, [
    { type: "content", content: { type: "text", text: "server unreachable" } },
  ]);
});

test("a kind's model calls ride on its session requests' _meta and come out as events", async t => {
  // Claude's raw stream events for one model call of the main agent.
  const entryPoint = fakeAgent(t, (message, send) => {
    if (message.method === "session/new") {
      // Echoes what it was asked for, for the test to see.
      send({
        id: message.id,
        result: { sessionId: "s1", _meta: { asked: message.params._meta } },
      });
    }
    if (message.method !== "session/prompt") {
      return;
    }
    const raw = (event: object) =>
      send({
        method: "_claude/sdkMessage",
        params: {
          sessionId: "s1",
          message: { type: "stream_event", parent_tool_use_id: null, event },
        },
      });
    raw({
      type: "message_start",
      message: {
        id: "msg_1",
        model: "claude-opus",
        usage: {
          input_tokens: 2,
          cache_read_input_tokens: 9268,
          cache_creation_input_tokens: 18664,
          output_tokens: 16,
        },
      },
    });
    raw({ type: "message_delta", usage: { output_tokens: 74 } });
    send({ id: message.id, result: { stopReason: "end_turn" } });
  });
  const client = new AgentClient("/", {
    append: () => undefined,
    appendLine: () => undefined,
    dispose: () => undefined,
  });
  t.after(() => client.dispose());
  await client.connect(
    {
      name: "fake",
      kind: "claude",
      env: { CLAUDE_CODE_EXECUTABLE: "/bin/false" },
    },
    entryPoint,
  );
  const calls: unknown[] = [];
  client.onModelCall(({ sessionId, call }) =>
    calls.push(
      call
        ? { sessionId, ...call, durationMs: typeof call.durationMs }
        : { sessionId },
    ),
  );

  const created = await client.newSession();
  await client.prompt("s1", "hi");

  assert.deepEqual(created._meta?.asked, {
    claudeCode: { emitRawSDKMessages: [{ type: "stream_event" }] },
  });
  assert.deepEqual(calls, [
    { sessionId: "s1" },
    {
      sessionId: "s1",
      id: "msg_1",
      model: "claude-opus",
      inputTokens: 27934,
      cachedTokens: 9268,
      outputTokens: 74,
      durationMs: "number",
    },
  ]);
});

/** A client of `kind` whose fake agent answers each session request with
 *  the `_meta` it got. */
const echoingSessionMeta = async (t: TestContext, kind: "claude" | "codex") => {
  const entryPoint = fakeAgent(
    t,
    (message, send) => {
      if (message.method?.startsWith("session/")) {
        send({
          id: message.id,
          result: { sessionId: "s1", _meta: { asked: message.params._meta } },
        });
      }
    },
    {
      loadSession: true,
      sessionCapabilities: { resume: {}, fork: {} },
    },
  );
  const client = new AgentClient("/", {
    append: () => undefined,
    appendLine: () => undefined,
    dispose: () => undefined,
  });
  t.after(() => client.dispose());
  await client.connect(
    {
      name: "fake",
      kind,
      env:
        kind === "claude"
          ? { CLAUDE_CODE_EXECUTABLE: "/bin/false" }
          : { CODEX_PATH: "/bin/false" },
    },
    entryPoint,
  );
  return client;
};

test("new, loaded and forked Claude sessions ask for its model calls, a fork's with its fork point", async t => {
  const client = await echoingSessionMeta(t, "claude");
  const asked = (response: unknown) =>
    (response as { _meta?: { asked?: unknown } })._meta?.asked;
  const modelCalls = {
    claudeCode: { emitRawSDKMessages: [{ type: "stream_event" }] },
  };

  const responses = await Promise.all([
    client.newSession(),
    client.loadSession("s1"),
    client.forkSession("s1"),
    client.forkSession("s1", undefined, { atMessageId: "m1" }),
  ]);

  assert.deepEqual(responses.map(asked), [
    modelCalls,
    modelCalls,
    modelCalls,
    {
      ...modelCalls,
      jetbrains: { air: { fork: { version: 1, messageId: "m1" } } },
    },
  ]);
});

test("Codex's session requests carry no _meta: it reports no model calls", async t => {
  const client = await echoingSessionMeta(t, "codex");

  const created = await client.newSession();

  assert.equal(created._meta?.asked, undefined);
});
test("sign-in runs a terminal method as the bridge rerun with its args, and others as `authenticate`", async t => {
  const entryPoint = fakeAgent(
    t,
    (message, send) => {
      if (message.method === "authenticate") {
        send(
          message.params.methodId === "browser"
            ? { id: message.id, result: {} }
            : ({
                id: message.id,
                error: { code: -32000, message: "wrong method" },
              } as never),
        );
      }
    },
    {},
    {
      authMethods: [
        { id: "cli", name: "CLI", type: "terminal", args: ["--cli", "login"] },
        {
          id: "broken",
          name: "Broken",
          type: "terminal",
          args: ["--cli"],
          env: { FAKE_EXIT: "3" },
        },
        { id: "browser", name: "Browser", description: "In the browser" },
        { id: "key", name: "Key", _meta: { "api-key": { provider: "x" } } },
        { id: "gw", name: "Gateway", _meta: { gateway: {} } },
      ],
    },
  );
  const logged: string[] = [];
  const client = new AgentClient("/", {
    append: (text: string) => logged.push(text),
    appendLine: () => undefined,
    dispose: () => undefined,
  });
  t.after(() => client.dispose());
  await client.connect({ name: "A", kind: "claude", env: {} }, entryPoint);

  // Ones that need a key or gateway settings typed in aren't offered.
  assert.deepEqual(
    client.signInMethods().map(m => m.id),
    ["cli", "broken", "browser"],
  );
  const signal = new AbortController().signal;
  await client.signIn("cli", signal);
  assert.deepEqual(logged, ['["--cli","login"]\n']);
  await client.signIn("browser", signal);
  await assert.rejects(client.signIn("broken", signal), {
    message: 'Broken sign-in failed: ["--cli"]',
  });
  await assert.rejects(client.signIn("key", signal), /no sign-in method key/);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(client.signIn("cli", aborted.signal), {
    name: "AbortError",
  });
});

test("a session is read from where the last read left off, without its cursor announcements", async t => {
  const entryPoint = fakeAgent(
    t,
    (message, send) => {
      if (message.method !== "_session/read") {
        return;
      }
      const { sessionId, replayFrom } = message.params as {
        sessionId: string;
        replayFrom: { cursorId?: string };
      };
      const refuse = (reason: string) =>
        send({
          id: message.id,
          error: { code: -32600, message: reason, data: { reason } },
        });
      if (sessionId === "held") {
        return refuse("thread_active_writer");
      }
      if (replayFrom.cursorId === "stale") {
        return refuse("invalid_cursor");
      }
      const update = (update: object) =>
        send({ method: "session/update", params: { sessionId: "s1", update } });
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "since" },
      });
      update({ sessionUpdate: "cursor_update", cursorId: "read:v1:2" });
      // Echoes what it was asked for, for the test to see.
      send({
        id: message.id,
        result: { cursorId: "read:v1:2", asked: message.params },
      });
    },
    {},
    { _meta: { sessionRead: { supported: true } } },
  );
  const client = new AgentClient("/", {
    append: () => undefined,
    appendLine: () => undefined,
    dispose: () => undefined,
  });
  t.after(() => client.dispose());
  await client.connect(
    {
      name: "fake",
      kind: "claude",
      env: { CLAUDE_CODE_EXECUTABLE: "/bin/false" },
    },
    entryPoint,
  );
  const seen: string[] = [];
  client.onSessionUpdate(({ update }) => seen.push(update.sessionUpdate));

  const read = await client.readSession("s1", "/w", "read:v1:1");
  const fromStart = await client.readSession("s1", "/w");
  const stale = await client.readSession("s1", "/w", "stale").catch(e => e);
  const held = await client.readSession("held", "/w").catch(e => e);

  assert.equal(client.canReadSessions(), true);
  assert.deepEqual((fromStart as { asked?: unknown }).asked, {
    sessionId: "s1",
    cwd: "/w",
    replayFrom: { type: "start" },
  });
  assert.equal(isInvalidCursor(stale), true);
  assert.equal(heldBy(stale), undefined);
  assert.equal(heldBy(held), "another Claude Code process");
  assert.equal(isInvalidCursor(held), false);
  assert.deepEqual(read, {
    cursorId: "read:v1:2",
    asked: {
      sessionId: "s1",
      cwd: "/w",
      replayFrom: { type: "cursor", cursorId: "read:v1:1" },
    },
  });
  assert.deepEqual(seen, ["agent_message_chunk", "agent_message_chunk"]);
});

test("an agent that doesn't offer session reads says so", async t => {
  const client = new AgentClient("/", {
    append: () => undefined,
    appendLine: () => undefined,
    dispose: () => undefined,
  });
  t.after(() => client.dispose());
  await client.connect(
    {
      name: "fake",
      kind: "claude",
      env: { CLAUDE_CODE_EXECUTABLE: "/bin/false" },
    },
    fakeAgent(t, () => undefined),
  );

  assert.equal(client.canReadSessions(), false);
});

test("only the cursors a rewind can go back to reach the host, and a rewind answers why the agent refused", async t => {
  const entryPoint = fakeAgent(
    t,
    (message, send) => {
      const update = (sessionId: string, update: object) =>
        send({ method: "session/update", params: { sessionId, update } });
      if (message.method === "session/prompt") {
        update("s1", {
          sessionUpdate: "cursor_update",
          cursorId: "end",
          capabilities: { fork: {} },
        });
        update("s1", {
          sessionUpdate: "subagent_spawned",
          subagentSessionId: "c1",
          name: "Run c1",
          prompt: "Look for X",
        });
        update("c1", {
          sessionUpdate: "cursor_update",
          cursorId: "in-subagent",
          capabilities: { fork: {}, rewind: {} },
        });
        update("s1", {
          sessionUpdate: "cursor_update",
          cursorId: "before-prompt",
          capabilities: { fork: {}, rewind: {} },
        });
        send({ id: message.id, result: { stopReason: "end_turn" } });
      } else if (message.method === "_session/rewind") {
        send({
          id: message.id,
          result:
            message.params.cursorId === "before-prompt"
              ? { rewound: true }
              : { rewound: false, reason: "busy" },
        });
      }
    },
    {},
    { _meta: { jetbrains: { air: { capabilities: ["sessionRewind"] } } } },
  );
  const client = new AgentClient("/", {
    append: () => undefined,
    appendLine: () => undefined,
    dispose: () => undefined,
  });
  t.after(() => client.dispose());
  const cursors: string[] = [];
  client.onSessionUpdate(({ update }) => {
    const cursorId = rewindCursorOf(update);
    if (cursorId) {
      cursors.push(cursorId);
    }
  });
  await client.connect(
    {
      name: "fake",
      kind: "claude",
      env: { CLAUDE_CODE_EXECUTABLE: "/bin/false" },
    },
    entryPoint,
  );

  await client.prompt("s1", "hi");
  const rewound = await client.rewindSession("s1", "before-prompt");
  const refused = await client.rewindSession("s1", "end");

  assert.deepEqual(cursors, ["before-prompt"]);
  assert.equal(rewound, undefined);
  assert.equal(refused, "busy");
});

test("an agent without AIR's session rewind is never asked to rewind", async t => {
  const client = new AgentClient("/", {
    append: () => undefined,
    appendLine: () => undefined,
    dispose: () => undefined,
  });
  t.after(() => client.dispose());
  await client.connect(
    {
      name: "fake",
      kind: "claude",
      env: { CLAUDE_CODE_EXECUTABLE: "/bin/false" },
    },
    fakeAgent(t, (message, send) => {
      if (message.method === "_session/rewind") {
        send({ id: message.id, result: { rewound: true } });
      }
    }),
  );

  assert.equal(await client.rewindSession("s1", "c"), "unsupported");
});
