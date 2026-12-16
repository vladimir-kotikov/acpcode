// node --test src/acp/agents/claude.test.ts
import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";
import assert from "node:assert/strict";
import { test } from "node:test";
import { toolMetaOf } from "../toolMeta.ts";
import { claude } from "./claude.ts";

test("AskUserQuestion's select and its Other box are one question", () => {
  // What claude-agent-acp 0.101.1 sends: each select followed by its box.
  const form = claude.formOf!({
    message: "Questions",
    requestedSchema: {
      type: "object",
      required: ["question_0"],
      properties: {
        question_0: {
          type: "string",
          oneOf: [{ const: "Postgres", title: "Postgres" }],
        },
        question_0_custom: { type: "string", title: "Other" },
        question_1: {
          type: "array",
          items: { anyOf: [{ const: "Auth", title: "Auth" }] },
        },
        question_1_custom: { type: "string", title: "Other" },
        notes_custom: { type: "string" },
      },
    },
  });

  assert.deepEqual(
    form.questions.map(q => [q.key, q.required, q.freeText]),
    [
      ["question_0", true, "question_0_custom"],
      ["question_1", false, "question_1_custom"],
      // A box without its select is asked alone.
      ["notes_custom", false, undefined],
    ],
  );
});

// What claude-agent-acp 0.101.1 sends for a question: a select titled with
// its header, followed by its Other box.
const select = {
  type: "string",
  title: "Database",
  oneOf: [{ const: "Postgres", title: "Postgres" }],
} as const;
const other = { type: "string", title: "Other" } as const;

test("a lone question keeps the form's message as its text", () => {
  // For one question, its text is the form's message.
  const form = claude.formOf!({
    message: "Which database should we use?",
    requestedSchema: {
      type: "object",
      properties: { question_0: select, question_0_custom: other },
    },
  });

  assert.deepEqual(form.questions, [
    {
      key: "question_0",
      property: { ...select, description: "Which database should we use?" },
      required: false,
      freeText: "question_0_custom",
    },
  ]);
});

test("a lone question with a text of its own keeps it", () => {
  const form = claude.formOf!({
    message: "Questions",
    requestedSchema: {
      type: "object",
      properties: { question_0: { ...select, description: "Pick one" } },
    },
  });

  assert.equal(form.questions[0].property.description, "Pick one");
});

test("questions asked together keep their own texts", () => {
  // For several questions, each carries its text.
  const form = claude.formOf!({
    message: "Please answer the following questions.",
    requestedSchema: {
      type: "object",
      properties: {
        question_0: { ...select, description: "Which database?" },
        question_0_custom: other,
        question_1: { ...select, title: "Cache" },
        question_1_custom: other,
      },
    },
  });

  assert.deepEqual(
    form.questions.map(q => q.property.description),
    ["Which database?", undefined],
  );
});

const metaOf = (update: SessionUpdate) =>
  update.sessionUpdate === "tool_call" ||
  update.sessionUpdate === "tool_call_update"
    ? toolMetaOf(update)
    : undefined;

test("a shell call keeps Claude's tool name, and its description is its intention", () => {
  const call = claude.mapUpdate!({
    sessionUpdate: "tool_call",
    toolCallId: "b1",
    title: "npm test",
    kind: "execute",
    rawInput: { command: "npm test", description: "Run the tests" },
    _meta: { claudeCode: { toolName: "Bash" } },
  });
  // CLI 2.1.295 takes `command_description` too.
  const renamed = claude.mapUpdate!({
    sessionUpdate: "tool_call_update",
    toolCallId: "b2",
    rawInput: { command: "git status", command_description: "Show changes" },
  });

  assert.equal(metaOf(call)?.toolName, "Bash");
  assert.equal(metaOf(call)?.intention, "Run the tests");
  assert.equal(metaOf(renamed)?.toolName, undefined);
  assert.equal(metaOf(renamed)?.intention, "Show changes");
});

test("a subagent's hand-back carries its report", () => {
  const handback = claude.mapUpdate!({
    sessionUpdate: "tool_call",
    toolCallId: "h1",
    title: "SubagentHandback",
    rawInput: { message: "Found it in a.ts" },
    _meta: { claudeCode: { toolName: "SubagentHandback" } },
  });
  // Its result comes unnamed.
  const done = claude.mapUpdate!({
    sessionUpdate: "tool_call_update",
    toolCallId: "h1",
    status: "completed",
  });

  assert.deepEqual(metaOf(handback)?.handback, { report: "Found it in a.ts" });
  assert.deepEqual(metaOf(done)?.handback, { report: undefined });
});

test("a call's name is forgotten once it's done", () => {
  claude.mapUpdate!({
    sessionUpdate: "tool_call",
    toolCallId: "x1",
    title: "Read a.ts",
    _meta: { claudeCode: { toolName: "Read" } },
  });
  const failed = claude.mapUpdate!({
    sessionUpdate: "tool_call_update",
    toolCallId: "x1",
    status: "failed",
  });
  const after = claude.mapUpdate!({
    sessionUpdate: "tool_call_update",
    toolCallId: "x1",
  });

  assert.equal(metaOf(failed)?.toolName, "Read");
  assert.equal(metaOf(after)?.toolName, undefined);
});

test("a command's output loses its Markdown fence", () => {
  const output = claude.mapUpdate!({
    sessionUpdate: "tool_call_update",
    toolCallId: "o1",
    content: [
      {
        type: "content",
        content: { type: "text", text: "```console\n M a.ts\n```" },
      },
    ],
  });

  assert.deepEqual(
    output.sessionUpdate === "tool_call_update" ? output.content : undefined,
    [{ type: "content", content: { type: "text", text: " M a.ts" } }],
  );
});

test("an update that isn't a tool call passes as is", () => {
  const message: SessionUpdate = {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "hi" },
  };

  assert.equal(claude.mapUpdate!(message), message);
});

/** Claude's raw stream event, as `_claude/sdkMessage` params. */
const rawEvent = (
  sessionId: string,
  event: object,
  parent: string | null = null,
) => ({
  sessionId,
  message: { type: "stream_event", parent_tool_use_id: parent, event },
});
const messageStart = (id: string) => ({
  type: "message_start",
  message: {
    id,
    model: "claude-opus",
    usage: { input_tokens: 2, cache_read_input_tokens: 100, output_tokens: 1 },
  },
});
const messageDelta = (output_tokens: number) => ({
  type: "message_delta",
  usage: { output_tokens },
});

test("a model call starts at its message_start and ends at its message_delta, with the final output count", t => {
  t.mock.timers.enable({ apis: ["Date"] });
  const track = claude.modelCalls!.tracker();

  const started = track(rawEvent("s1", messageStart("msg_1")));
  t.mock.timers.tick(1500);
  const ended = track(rawEvent("s1", messageDelta(74)));

  assert.deepEqual(started, { sessionId: "s1" });
  assert.deepEqual(ended, {
    sessionId: "s1",
    call: {
      id: "msg_1",
      model: "claude-opus",
      inputTokens: 102,
      cachedTokens: 100,
      outputTokens: 74,
      durationMs: 1500,
    },
  });
});

test("model calls are tracked per session, and a subagent's are left out", () => {
  const track = claude.modelCalls!.tracker();

  track(rawEvent("s1", messageStart("msg_1")));
  track(rawEvent("s2", messageStart("msg_2")));
  const subagentStarted = track(
    rawEvent("s1", messageStart("msg_sub"), "toolu_1"),
  );
  const subagent = track(rawEvent("s1", messageDelta(5), "toolu_1"));
  const s2 = track(rawEvent("s2", messageDelta(20)));
  const s1 = track(rawEvent("s1", messageDelta(10)));
  const unstarted = track(rawEvent("s1", messageDelta(30)));

  assert.equal(subagentStarted, undefined);
  assert.equal(subagent, undefined);
  assert.deepEqual(
    [
      s1?.call?.id,
      s1?.call?.outputTokens,
      s2?.call?.id,
      s2?.call?.outputTokens,
    ],
    ["msg_1", 10, "msg_2", 20],
  );
  assert.equal(unstarted, undefined);
});
test("skills are mentioned as /name; Claude Code's own commands and MCP prompts aren't skills", () => {
  const skillText = (name: string) =>
    claude.skillText!({ name, description: "" });

  assert.equal(skillText("simplify"), "/simplify");
  assert.equal(
    skillText("ponytail:ponytail-review"),
    "/ponytail:ponytail-review",
  );
  assert.equal(skillText("compact"), undefined);
  assert.equal(skillText("mcp:server:prompt"), undefined);
  assert.equal(skillText("__remote-workflow"), undefined);
});
