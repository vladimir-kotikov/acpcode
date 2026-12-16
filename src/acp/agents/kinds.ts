import type {
  AvailableCommand,
  SessionUpdate,
} from "@agentclientprotocol/sdk/unstable";
import type { Form, FormRequest } from "../forms.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import type { AgentConfig } from "./config.ts";

/** One finished model call: its tokens, and how long its output took to
 *  stream (from the agent's report of the call starting, by this process's
 *  clock). */
export interface ModelCall {
  id: string;
  model: string;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  durationMs: number;
}
/** A model call of a session's main agent: as it starts, with no `call`, and
 *  as it finishes. */
export type ModelCallEvent = { sessionId: string; call?: ModelCall };

/** What sets one kind of agent apart. Everything about an agent that isn't
 *  ACP lives in its kind, so code serving every agent never asks which one it
 *  serves. Hooks a kind leaves out mean plain ACP. */
export interface AgentKind {
  label: string;
  /** Shown in the "Add Agent" picker. */
  description: string;
  /** The ACP bridge's npm package and which key in its `bin` map to spawn,
   *  plus the agent CLI the bridge drives: found on the user's machine and
   *  handed over in `cliEnv`, which the bridge checks before falling back to
   *  its bundled copy. `cliDirs` are searched besides PATH. */
  bridge: {
    packageName: string;
    binName: string;
    cli: string;
    cliEnv: string;
    cliDirs: string[];
  };
  /** The key VS Code's native harness for this agent gives its permission
   *  modes, which VS Code renders in a dedicated picker. */
  permissionsKey: string;
  /** An update as it arrives, in terms every agent shares. */
  mapUpdate?: (update: SessionUpdate) => SessionUpdate;
  /** What mentions `command` anywhere in a prompt, if it's a skill: a
   *  command only runs as the prompt's first word, a skill mentioned anywhere
   *  is one the model is asked to use. ACP doesn't tell them apart. */
  skillText?: (command: AvailableCommand) => string | undefined;
  /** ACP's request for a form, in terms every agent shares; one question per
   *  property without it. */
  formOf?: (request: FormRequest) => Form;
  /** What else runs the session, e.g. the agent's CLI in a terminal: while
   *  it does, the session is only shown. `env` is the agent's. */
  sessionOwner?: (
    env: NodeJS.ProcessEnv,
    sessionId: string,
  ) => Promise<string | undefined>;
  /** Removes what the agent keeps running for a deleted or archived session;
   *  answers what to log. */
  removeJob?: (env: NodeJS.ProcessEnv, sessionId: string) => Promise<string>;
  /** The main agent's model calls as they start and finish, for live token
   *  stats and to tell what a steering message is answered by.
   *  `sessionMeta` goes into every session request's `_meta` to ask the
   *  bridge for the notifications `method` names; `tracker()` makes one
   *  connection's reader of them. */
  modelCalls?: {
    sessionMeta: Record<string, unknown>;
    method: string;
    tracker: () => (params: unknown) => ModelCallEvent | undefined;
  };
  /** A short title for a new session, from its first prompt, for an agent
   *  that leaves the prompt as the title. `models` are the session's model
   *  option's values. */
  titleOf?: (
    env: NodeJS.ProcessEnv,
    prompt: string,
    models: string[],
  ) => Promise<string>;
}

export const KINDS: Readonly<Record<AgentConfig["kind"], AgentKind>> = {
  claude,
  codex,
};
