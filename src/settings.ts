import * as vscode from "vscode";
import type { AgentConfig } from "./acp/agents/config.ts";

export const getAgents = (): AgentConfig[] =>
  vscode.workspace.getConfiguration("acpcode").get<AgentConfig[]>("agents", []);

export const saveAgents = async (agents: AgentConfig[]): Promise<void> => {
  const config = vscode.workspace.getConfiguration("acpcode");
  await config.update("agents", agents, vscode.ConfigurationTarget.Global);
};
