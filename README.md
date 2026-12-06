# acpcode

Yet another ACP-based agentic chat for VS Code. Serves ACP agents (Claude, Codex) to VS Code's native Chat through a local Agent Host Protocol server: enable `acpcode.agentHost.enabled`, then run **ACP Code: Connect VS Code Chat to ACP Agents**.

## Requirements

- The agent's own CLI, installed and logged in: [Claude Code](https://code.claude.com) (`claude`) and/or [Codex](https://github.com/openai/codex) (`codex`). Set `CLAUDE_CODE_EXECUTABLE` / `CODEX_PATH` in an agent's `env` if it isn't on PATH.
- `npm` (comes with Node.js): each agent's ACP bridge is installed into the extension's global storage when an agent of that kind is configured. Update with **ACP Code: Update Agent Bridges**, or pin a version with `acpcode.bridgeVersions`.

## Extension Settings

- `acpcode.agents`: configured agents served to Chat.
- `acpcode.bridgeVersions`: npm version (or range) of an agent's ACP bridge to install instead of the latest, e.g. `{ "claude": "0.93.0" }`.
- `acpcode.agentHost.*`: enable the host, its port, workspace filtering, and how long idle sessions stay loaded.

## Release Notes

See CHANGELOG.md.
