import type { Disposable, Output } from "../shared/events.ts";
import { AgentClient } from "./agentClient.ts";
import type { AgentConfig } from "./agents/config.ts";

/** Connect-on-demand, cache-by-name registry of live agent connections,
 *  shared by every session of the AHP host. Keeps exactly one subprocess
 *  per agent name. */
export class AgentConnectionPool implements Disposable {
  private readonly clients = new Map<string, AgentClient>();
  // Connects in flight, so concurrent callers for one agent share the attempt
  // instead of each spawning (and leaking) its own subprocess.
  private readonly connecting = new Map<string, Promise<AgentClient>>();
  // One log per agent, named after it (an output channel in the extension).
  private readonly createOutput: (agentName: string) => Output;
  private readonly clientOptions: ConstructorParameters<typeof AgentClient>[2];

  constructor(
    createOutput: (agentName: string) => Output,
    clientOptions: ConstructorParameters<typeof AgentClient>[2] = {},
  ) {
    this.createOutput = createOutput;
    this.clientOptions = clientOptions;
  }

  async connect(agent: AgentConfig, cwd: string): Promise<AgentClient> {
    const existing = this.clients.get(agent.name);
    if (existing) {
      return existing;
    }
    const inFlight = this.connecting.get(agent.name);
    if (inFlight) {
      return inFlight;
    }
    const promise = (async () => {
      const client = new AgentClient(
        cwd,
        this.createOutput(agent.name),
        this.clientOptions,
      );
      await client.connect(agent);
      this.clients.set(agent.name, client);
      return client;
    })();
    this.connecting.set(agent.name, promise);
    try {
      return await promise;
    } finally {
      this.connecting.delete(agent.name);
    }
  }

  get(agentName: string): AgentClient | undefined {
    return this.clients.get(agentName);
  }

  dispose(): void {
    for (const client of this.clients.values()) {
      client.dispose();
    }
    this.clients.clear();
  }
}
