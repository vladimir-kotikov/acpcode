import * as os from "node:os";
import * as vscode from "vscode";
import { AgentClient } from "./acp/agentClient.ts";
import type { AgentConfig } from "./acp/agents/config.ts";
import {
  bridgePackage,
  installBridge,
  installedBridge,
  resolveBridgeVersion,
} from "./acp/bridges.ts";
import { getAgents } from "./settings.ts";

type Kind = AgentConfig["kind"];

let log: vscode.OutputChannel | undefined;
const output = () =>
  (log ??= vscode.window.createOutputChannel("ACP Code: Bridges"));

/** The npm version spec to install: the user's pin from
 *  `acpcode.bridgeVersions`, else the latest release. */
const bridgeSpec = (kind: Kind): string =>
  vscode.workspace
    .getConfiguration("acpcode")
    .get<Partial<Record<Kind, string>>>("bridgeVersions", {})
    [kind]?.trim() || "latest";

/** Installs the bridges the configured agents need. With `update`, every one
 *  is re-resolved against the registry (a newer `latest`, or a newer match of
 *  a pinned range); without it, only a missing bridge or one installed for a
 *  different pin is, so a normal startup never touches the network. Resolves to
 *  whether any install changed. `only` limits it to those kinds. */
export async function installBridges(
  update: boolean,
  only?: Kind[],
): Promise<boolean> {
  const agents = getAgents();
  const kinds = [...new Set(agents.map(agent => agent.kind))].filter(
    kind => !only || only.includes(kind),
  );
  if (update && kinds.length === 0) {
    void vscode.window.showInformationMessage(
      "ACP Code: no agents configured, so no bridges to update.",
    );
  }
  const changed = await Promise.all(
    kinds.map(async kind => {
      const spec = bridgeSpec(kind);
      if (!update && installedBridge(kind)?.spec === spec) {
        return false;
      }
      // The probe spawns the bridge as this agent would, so a CLI path set
      // in its env (CLAUDE_CODE_EXECUTABLE / CODEX_PATH) is honored.
      const agent = agents.find(a => a.kind === kind)!;
      return installWithProgress(agent, spec);
    }),
  );
  return changed.some(Boolean);
}

const CHECKED_AT_KEY = "bridgeUpdates.checkedAt";
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Asks the registry whether a configured agent's bridge has a newer version
 *  for its spec, at most once a day across windows (`state` is global), and
 *  offers to install it. Never installs on its own; offline, it only logs. */
export function checkBridgeUpdates(
  state: vscode.Memento,
  install: (kinds: Kind[]) => Thenable<unknown>,
): Promise<void> {
  const checkedAt = state.get<number>(CHECKED_AT_KEY, 0);
  if (Date.now() - checkedAt < UPDATE_CHECK_INTERVAL_MS) {
    return Promise.resolve();
  }
  const kinds = [...new Set(getAgents().map(agent => agent.kind))];
  return Promise.resolve(state.update(CHECKED_AT_KEY, Date.now()))
    .then(() =>
      Promise.all(
        kinds.map(kind => {
          const installed = installedBridge(kind);
          // A missing install is `installBridges`' to make, not an update.
          return installed
            ? resolveBridgeVersion(kind, bridgeSpec(kind)).then(version =>
                version !== installed.version
                  ? { kind, from: installed.version, to: version }
                  : undefined,
              )
            : undefined;
        }),
      ),
    )
    .then(found => {
      const updates = found.filter(update => update !== undefined);
      if (!updates.length) {
        return;
      }
      const list = updates
        .map(u => `${bridgePackage(u.kind)} ${u.from} → ${u.to}`)
        .join(", ");
      output().appendLine(`Updates available: ${list}`);
      return vscode.window
        .showInformationMessage(
          `ACP Code: agent bridge update available: ${list}.`,
          "Update",
        )
        .then(choice =>
          choice ? install(updates.map(u => u.kind)) : undefined,
        );
    })
    .then(
      () => undefined,
      (err: unknown) =>
        output().appendLine(
          `Update check failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
    );
}

/** Resolves to whether the install changed; failures are shown, not thrown. */
async function installWithProgress(
  agent: AgentConfig,
  spec: string,
): Promise<boolean> {
  const pkg = bridgePackage(agent.kind);
  const cwd =
    vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
  try {
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "ACP Code",
      },
      progress =>
        installBridge(
          agent.kind,
          spec,
          entry => AgentClient.probe(agent, entry, cwd, output()),
          step => {
            output().appendLine(step);
            progress.report({ message: step });
          },
        ),
    );
    const message = result.changed
      ? `${pkg}@${result.version} installed and verified${result.previous ? ` (replacing ${result.previous})` : ""}.`
      : `${pkg} is up to date (${result.version}).`;
    output().appendLine(message);
    void vscode.window.showInformationMessage(`ACP Code: ${message}`);
    return result.changed;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    output().appendLine(message);
    // Not awaited: the toast stays up until dismissed.
    void vscode.window
      .showErrorMessage(
        `ACP Code: couldn't install ${pkg}@${spec}: ${message}`,
        "Show Log",
      )
      .then(choice => choice && output().show());
    return false;
  }
}
