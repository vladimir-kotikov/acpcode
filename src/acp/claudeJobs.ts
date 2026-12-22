// The `claude agents` view lists background jobs, not transcripts: one
// `<config dir>/jobs/<short id>/state.json` per job, naming the session it
// runs. ACP's `session/delete` only removes the transcript, so a job outlives
// it unless removed here.
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { isMatching, P } from "ts-pattern";
import { sequentially } from "../shared/sequentially.ts";
import { asRecord, errorMessage } from "../shared/untyped.ts";

const run = promisify(execFile);

/** `claude` asks nothing here: one still running after this is stuck. */
const TIMEOUT_MS = 30_000;

/** A job's directory name. Nothing else reaches the CLI, where a name
 *  starting with `-` would read as an option. */
const JOB_ID = /^\w[\w-]*$/;

const isMissing = (err: unknown): boolean =>
  isMatching({ code: P.union("ENOENT", "ENOTDIR") }, err);

/** The short ids of the jobs running `sessionId`. */
const findJobs = async (
  configDir: string,
  sessionId: string,
): Promise<string[]> => {
  const jobs = path.join(configDir, "jobs");
  let ids: string[];
  try {
    ids = await fs.readdir(jobs);
  } catch (err) {
    if (isMissing(err)) {
      return [];
    }
    throw err;
  }
  const found = await Promise.all(
    ids
      .filter(id => JOB_ID.test(id))
      .map(id =>
        fs
          .readFile(path.join(jobs, id, "state.json"), "utf8")
          .then(text => asRecord(JSON.parse(text)))
          .then(
            state => (state.sessionId === sessionId ? id : undefined),
            (err: unknown) => {
              // Not a job (`pins.json`), or one being written.
              if (isMissing(err) || err instanceof SyntaxError) {
                return undefined;
              }
              throw err;
            },
          ),
      ),
  );
  return found.filter(id => id !== undefined);
};

/** Runs the CLI, answering what it printed; a failure carries that too
 *  (execFile's message has only stderr). */
const claude = async (
  env: NodeJS.ProcessEnv,
  args: string[],
): Promise<string> => {
  try {
    const { stdout, stderr } = await run(
      env.CLAUDE_CODE_EXECUTABLE ?? "claude",
      args,
      { env, timeout: TIMEOUT_MS },
    );
    return (stdout + stderr).trim();
  } catch (err) {
    const { stdout } = asRecord(err);
    throw new Error(`${errorMessage(err)}${String(stdout ?? "")}`.trim(), {
      cause: err,
    });
  }
};

/** What ctrl+x in `claude agents` does: stops the session's jobs and deletes
 *  them, with their worktrees when that's safe. The transcript is left
 *  alone. `env` is the agent's (`agentProcessEnv`): its config dir and CLI.
 *  Answers what `rm` printed. */
export const removeClaudeJob = async (
  env: NodeJS.ProcessEnv,
  sessionId: string,
): Promise<string> => {
  const configDir = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const printed = await sequentially(await findJobs(configDir, sessionId), id =>
    claude(env, ["stop", id])
      .catch((err: Error) => {
        // An exited job has nothing to stop: only a CLI that ran and said
        // no is fine.
        if (typeof asRecord(err.cause).code !== "number") {
          throw err;
        }
      })
      .then(() => claude(env, ["rm", id])),
  );
  return printed.filter(Boolean).join("\n");
};

const isAlive = (pid: unknown): boolean => {
  if (typeof pid !== "number") {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return isMatching({ code: "EPERM" }, err);
  }
};

/** What runs `sessionId` besides an SDK, so not a bridge's own `claude`: one
 *  in a terminal, or a background job. Every running `claude` registers in
 *  `<config dir>/sessions/<pid>.json`. `env` is the agent's.
 *  ponytail: a pid reused by an unrelated process reads as the owner; the
 *  entry's `procStart` would tell them apart. */
export const sessionOwner = async (
  env: NodeJS.ProcessEnv,
  sessionId: string,
): Promise<string | undefined> => {
  const configDir = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const registry = path.join(configDir, "sessions");
  let files: string[];
  try {
    files = await fs.readdir(registry);
  } catch (err) {
    if (isMissing(err)) {
      return undefined;
    }
    throw err;
  }
  const entries = await Promise.all(
    files
      .filter(f => f.endsWith(".json"))
      .map(
        file =>
          fs
            .readFile(path.join(registry, file), "utf8")
            .then(text => asRecord(JSON.parse(text)))
            .catch(() => undefined), // gone, or being rewritten
      ),
  );
  const entry = entries.find(
    entry =>
      entry?.sessionId === sessionId &&
      entry.entrypoint === "cli" &&
      isAlive(entry.pid),
  );
  if (!entry) {
    return undefined;
  }
  return entry.kind === "bg"
    ? `background job ${sessionId.slice(0, 8)}`
    : "a terminal";
};
