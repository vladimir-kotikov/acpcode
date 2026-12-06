import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as vscode from "vscode";
import { AgentConnectionPool } from "./acp/agentPool.ts";
import type { AgentConfig } from "./acp/agents/config.ts";
import { setBridgesDir } from "./acp/bridges.ts";
import {
  checkBridgeUpdates,
  installBridges,
  UPDATE_CHECK_INTERVAL_MS,
} from "./bridgeInstaller.ts";
import {
  addAgentCommand,
  editAgentsConfigCommand,
} from "./acp/agents/commands.ts";
import {
  hostFiles,
  isAlive,
  readJson,
  type HostConfig,
  type HostInfo,
  type WindowInfo,
} from "./ahp/hostFiles.ts";
import {
  SessionViewProvider,
  type SessionTarget,
} from "./sessionViewProvider.ts";
import { getAgents, toggleGroupSessionsByCwd } from "./settings.ts";
import { SessionsTreeProvider } from "./treeProvider.ts";

export function activate(context: vscode.ExtensionContext) {
  setBridgesDir(bridgesDir(context));
  const agentPool = new AgentConnectionPool(name =>
    vscode.window.createOutputChannel(name),
  );
  const sessionViewProvider = new SessionViewProvider(
    context.extensionUri,
    agentPool,
  );
  const treeProvider = new SessionsTreeProvider(agentPool, sessionViewProvider);
  // The tree's session lists fetched while a bridge was missing show an error
  // until refreshed. (The agent host notices installs itself.)
  const installAndRefresh = (update: boolean, only?: AgentConfig["kind"][]) =>
    installBridges(update, only).then(
      changed => changed && treeProvider.refresh(),
    );
  const checkUpdates = () =>
    checkBridgeUpdates(context.globalState, kinds =>
      installAndRefresh(true, kinds),
    );
  const updateTimer = setInterval(
    () => void checkUpdates(),
    UPDATE_CHECK_INTERVAL_MS,
  );

  context.subscriptions.push(
    { dispose: () => clearInterval(updateTimer) },
    agentPool,
    treeProvider,
    sessionViewProvider,
    vscode.window.registerTreeDataProvider("acpcode.sessions", treeProvider),
    vscode.window.registerWebviewViewProvider(
      "acpcode.sessionView",
      sessionViewProvider,
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
    vscode.window.registerWebviewPanelSerializer(
      "acpcode.sessionViewEditor",
      sessionViewProvider,
    ),
    vscode.commands.registerCommand("acpcode.addAgent", addAgentCommand),
    vscode.commands.registerCommand(
      "acpcode.editAgentsConfig",
      editAgentsConfigCommand,
    ),
    vscode.commands.registerCommand(
      "acpcode.refreshSessions",
      treeProvider.refresh,
    ),
    vscode.commands.registerCommand(
      "acpcode.toggleGroupSessionsByCwd",
      toggleGroupSessionsByCwd,
    ),
    vscode.commands.registerCommand(
      "acpcode.openSession",
      (target: SessionTarget) => sessionViewProvider.openSession(target),
    ),
    vscode.commands.registerCommand(
      "acpcode.openSessionInEditor",
      sessionViewProvider.openInEditor,
    ),
    // Invoked from a session tree item's context menu / inline button, which
    // VS Code calls with the raw tree node (not a vscode.TreeItem) as the arg.
    vscode.commands.registerCommand(
      "acpcode.openTreeSessionInEditor",
      (node: {
        agent: { name: string };
        session: { sessionId: string; cwd: string; title?: string | null };
      }) =>
        sessionViewProvider.openInEditor({
          agentName: node.agent.name,
          sessionId: node.session.sessionId,
          cwd: node.session.cwd,
          title: node.session.title,
        }),
    ),
    vscode.commands.registerCommand(
      "acpcode.deleteSession",
      treeProvider.deleteSession,
    ),
    vscode.commands.registerCommand(
      "acpcode.newSession",
      treeProvider.newSession,
    ),
    // Explorer/tab context-menu command — VS Code calls a resource-scoped
    // command with (clickedResource, allSelectedResources), the latter only
    // populated on a multi-select.
    vscode.commands.registerCommand(
      "acpcode.attachFileToChat",
      (clicked?: vscode.Uri, selected?: vscode.Uri[]) => {
        const targets = selected?.length ? selected : clicked ? [clicked] : [];
        void sessionViewProvider.attachFilesToChat(targets);
      },
    ),
    vscode.commands.registerCommand("acpcode.connectChatToAgentHost", () =>
      connectChatToAgentHost(context),
    ),
    vscode.commands.registerCommand("acpcode.restartAgentHost", () =>
      restartAgentHost(context).then(() =>
        vscode.window.showInformationMessage("ACP Code agent host restarted."),
      ),
    ),
    vscode.commands.registerCommand("acpcode.updateBridges", () =>
      installAndRefresh(true),
    ),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (
        event.affectsConfiguration("acpcode.agents") ||
        event.affectsConfiguration("acpcode.bridgeVersions")
      ) {
        void installAndRefresh(false);
      }
    }),
    vscode.commands.registerCommand("acpcode.showAgentHostLog", () =>
      vscode.window.showTextDocument(
        vscode.Uri.file(hostFiles(agentHostDir(context)).log),
      ),
    ),
  );

  // After the startup install, so a missing bridge isn't offered as an update.
  void installAndRefresh(false).then(checkUpdates);
  startAgentHost(context);
}

const AGENT_HOST_NAME = "ACP Code";

/** Stable across restarts so the setting written by `connectChatToAgentHost`
 *  keeps working. Kept in global storage, which all profiles share, not
 *  globalState, which they don't: the Agents window runs in its own "Agents"
 *  profile and would otherwise mint a token of its own. */
function agentHostToken(context: vscode.ExtensionContext): string {
  const file = path.join(agentHostDir(context), "token");
  try {
    return fs.readFileSync(file, "utf8");
  } catch {}
  // Seeded from globalState, where earlier versions kept it, so the token
  // already in the user's settings stays valid.
  const token =
    context.globalState.get<string>("agentHost.connectionToken") ??
    randomBytes(24).toString("base64url");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, token, { flag: "wx", mode: 0o600 });
    return token;
  } catch {
    // Another window got there first.
    return fs.readFileSync(file, "utf8");
  }
}

/** State shared with the detached host (`ahp/hostMain.ts`). Global storage,
 *  so every window talks to the same host. */
const agentHostDir = (context: vscode.ExtensionContext): string =>
  path.join(context.globalStorageUri.fsPath, "agentHost");

/** Shared with the detached host, which spawns bridges too (but never installs them). */
const bridgesDir = (context: vscode.ExtensionContext): string =>
  path.join(context.globalStorageUri.fsPath, "bridges");

/** Stable and Insiders keep separate host state (and tokens), so each needs
 *  its own default port or the second one to start finds the first's taken. */
const agentHostPort = (): number =>
  // An unset number setting with no schema default reads as 0, not undefined.
  vscode.workspace.getConfiguration("acpcode.agentHost").get<number>("port") ||
  (vscode.env.appName.includes("Insiders") ? 8766 : 8765);

/** Changes with every install, so a reinstall or update restarts the host:
 *  the version alone doesn't change on dev reinstalls. Running from source,
 *  it also changes with every edit of the host's code. */
function agentHostBuild(context: vscode.ExtensionContext): string {
  const installed = fs.statSync(
    path.join(context.extensionPath, "package.json"),
  ).mtimeMs;
  const build = `${context.extension.packageJSON.version}+${installed}`;
  return context.extensionMode === vscode.ExtensionMode.Development
    ? `${build}+${newestSourceEdit(context.extensionPath)}`
    : build;
}

/** When the code the host runs was last edited. */
// ponytail: `webview/diffText.ts`, which the host also imports, isn't watched.
function newestSourceEdit(extensionPath: string): number {
  return Math.max(
    0,
    ...["acp", "ahp", "shared"].flatMap(dir => {
      const root = path.join(extensionPath, "src", dir);
      try {
        return fs
          .readdirSync(root, { recursive: true, encoding: "utf8" })
          .filter(file => file.endsWith(".ts") && !file.includes(".test"))
          .map(file => fs.statSync(path.join(root, file)).mtimeMs);
      } catch {
        return []; // not a source checkout: the install's mtime still counts
      }
    }),
  );
}

/** Tells the host about this window, and starts it unless one from this
 *  build is already running (e.g. it outlived a window reload). */
function startAgentHost(context: vscode.ExtensionContext): void {
  if (
    !vscode.workspace
      .getConfiguration("acpcode.agentHost")
      .get<boolean>("enabled", false)
  ) {
    return;
  }
  const files = hostFiles(agentHostDir(context));
  fs.mkdirSync(files.windows, { recursive: true });
  const writeConfig = () => {
    const config: HostConfig = {
      agents: getAgents(),
      filterSessionsByWorkspace: vscode.workspace
        .getConfiguration("acpcode.agentHost")
        .get<boolean>("filterSessionsByWorkspace", false),
      releaseSessionsAfter: vscode.workspace
        .getConfiguration("acpcode.agentHost")
        .get<number>("releaseSessionsAfter", 30),
    };
    fs.writeFileSync(files.config, JSON.stringify(config));
  };
  const windowFile = path.join(files.windows, `${process.pid}.json`);
  let focusedAt = vscode.window.state.focused ? Date.now() : 0;
  const writeWindow = () => {
    const info: WindowInfo = {
      folders: vscode.workspace.workspaceFolders?.map(f => f.uri.fsPath) ?? [],
      focusedAt,
    };
    // Atomic, as it's rewritten on every focus change and a half-written file
    // would drop this window from the host's folders. The temp file sits
    // outside windows/, where the host would read (or prune) it as a window.
    const tmp = path.join(agentHostDir(context), `window.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(info));
    fs.renameSync(tmp, windowFile);
  };
  writeConfig();
  writeWindow();
  warnIfChatPointsElsewhere(context);
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(e => {
      if (
        e.affectsConfiguration("acpcode.agents") ||
        e.affectsConfiguration("acpcode.agentHost.filterSessionsByWorkspace") ||
        e.affectsConfiguration("acpcode.agentHost.releaseSessionsAfter")
      ) {
        writeConfig();
      }
      if (e.affectsConfiguration("chat.workspaceRemoteAgentHosts")) {
        warnIfChatPointsElsewhere(context);
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(writeWindow),
    vscode.window.onDidChangeWindowState(state => {
      if (state.focused) {
        focusedAt = Date.now();
        writeWindow();
      }
    }),
    { dispose: () => fs.rmSync(windowFile, { force: true }) },
  );

  const running = readJson<HostInfo>(files.host);
  if (!running || !isAlive(running.pid) || running.port !== agentHostPort()) {
    void restartAgentHost(context);
  } else if (running.build !== agentHostBuild(context)) {
    // Restarting would end the turns running in it, maybe in other windows,
    // so that's the user's call.
    void vscode.window
      .showInformationMessage(
        "The ACP Code agent host still runs the previous version of the extension.",
        "Restart Agent Host",
      )
      .then(choice => {
        if (choice) {
          void vscode.commands.executeCommand("acpcode.restartAgentHost");
        }
      });
  }
}

/** Chat's failed connections never reach the extension, so a stale entry
 *  (old port, another profile's token, a workspace-level override) would
 *  otherwise just make the agents silently vanish from the picker. */
function warnIfChatPointsElsewhere(context: vscode.ExtensionContext): void {
  const entry = vscode.workspace
    .getConfiguration("chat")
    .get<{ name: string; address: string; connectionToken?: string }[]>(
      "workspaceRemoteAgentHosts",
      [],
    )
    .find(h => h.name === AGENT_HOST_NAME);
  if (
    !entry ||
    (entry.address === `127.0.0.1:${agentHostPort()}` &&
      entry.connectionToken === agentHostToken(context))
  ) {
    return;
  }
  void vscode.window.showWarningMessage(
    `Chat's "${AGENT_HOST_NAME}" agent host entry (chat.workspaceRemoteAgentHosts) doesn't match the running host (127.0.0.1:${agentHostPort()}), so Chat can't connect to it. Check workspace settings for an override, or run "ACP Code: Connect VS Code Chat to ACP Agents".`,
  );
}

function restartAgentHost(context: vscode.ExtensionContext): Promise<void> {
  const files = hostFiles(agentHostDir(context));
  return stopProcess(readJson<HostInfo>(files.host)?.pid).then(() =>
    spawnAgentHost(context, files),
  );
}

/** SIGTERM, then SIGKILL if it's still around after 5 s. */
function stopProcess(pid: number | undefined): Promise<void> {
  if (!pid || !isAlive(pid)) {
    return Promise.resolve();
  }
  process.kill(pid, "SIGTERM");
  const started = Date.now();
  return new Promise(resolve => {
    const timer = setInterval(() => {
      if (isAlive(pid) && Date.now() - started < 5000) {
        return;
      }
      clearInterval(timer);
      if (isAlive(pid)) {
        process.kill(pid, "SIGKILL");
      }
      resolve();
    }, 100);
  });
}

function spawnAgentHost(
  context: vscode.ExtensionContext,
  files: ReturnType<typeof hostFiles>,
): void {
  // Appended to rather than truncated: windows starting together each spawn
  // a host, and the losers' "port in use" line lands next to the winner's log.
  if (fs.existsSync(files.log) && fs.statSync(files.log).size > 1_000_000) {
    fs.renameSync(files.log, `${files.log}.old`);
  }
  const log = fs.openSync(files.log, "a");
  // Next to this module either way: src/ in development, dist/ when bundled
  // (see esbuild.cjs), with this module's own extension.
  const ext = path.extname(fileURLToPath(import.meta.url));
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL(`./ahp/hostMain${ext}`, import.meta.url))],
    {
      cwd: agentHostDir(context),
      detached: true,
      stdio: ["ignore", log, log],
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        ACPCODE_HOST_DIR: agentHostDir(context),
        ACPCODE_HOST_PORT: String(agentHostPort()),
        ACPCODE_HOST_TOKEN: agentHostToken(context),
        ACPCODE_HOST_BUILD: agentHostBuild(context),
        ACPCODE_BRIDGES_DIR: bridgesDir(context),
      },
    },
  );
  fs.closeSync(log);
  child.unref();
  child.once("exit", code => {
    // Losing the startup race to another window's host is fine.
    const running = readJson<HostInfo>(files.host);
    if (code && !(running && isAlive(running.pid))) {
      void vscode.window
        .showWarningMessage(
          `ACP Code agent host exited (code ${code}).`,
          "Show Log",
        )
        .then(choice => {
          if (choice) {
            void vscode.commands.executeCommand("acpcode.showAgentHostLog");
          }
        });
    }
  });
}

async function connectChatToAgentHost(
  context: vscode.ExtensionContext,
): Promise<void> {
  const entry = {
    name: AGENT_HOST_NAME,
    address: `127.0.0.1:${agentHostPort()}`,
    connectionToken: agentHostToken(context),
  };
  const chat = vscode.workspace.getConfiguration("chat");
  // Despite its name this setting is resource-scoped, so a user-level value
  // reaches every editor window (`chat.remoteAgentHosts` is only read by the
  // Agents window).
  const hosts =
    chat.inspect<{ name: string }[]>("workspaceRemoteAgentHosts")
      ?.globalValue ?? [];
  try {
    await chat.update(
      "workspaceRemoteAgentHosts",
      [...hosts.filter(h => h.name !== AGENT_HOST_NAME), entry],
      vscode.ConfigurationTarget.Global,
    );
    await chat.update(
      "remoteAgentHostsEnabled",
      true,
      vscode.ConfigurationTarget.Global,
    );
  } catch (err) {
    void vscode.window.showErrorMessage(
      `Couldn't update Chat settings (needs VS Code 1.145+): ${String(err)}`,
    );
    return;
  }
  const hostConfig = vscode.workspace.getConfiguration("acpcode.agentHost");
  if (!hostConfig.get<boolean>("enabled", false)) {
    await hostConfig.update("enabled", true, vscode.ConfigurationTarget.Global);
    const reload = await vscode.window.showInformationMessage(
      "ACP Code agent host enabled. Reload the window to start it.",
      "Reload Window",
    );
    if (reload) {
      void vscode.commands.executeCommand("workbench.action.reloadWindow");
    }
  }
}

export function deactivate() {}
