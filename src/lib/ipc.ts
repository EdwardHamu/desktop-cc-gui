// Desktop-only commands (including Pi and Antigravity) stay in the typed
// domain modules; this façade preserves the shared public import path.
export * from "./ipc/conversation";
export * from "./ipc/configuration";
export * from "./ipc/workspace";
export * from "./ipc/agents";
export * from "./ipc/extensions";
export * from "./ipc/services";

import { configurationCommands } from "./ipc/configuration-commands";
import { conversationCommands } from "./ipc/conversation-commands";
import { workspaceCommands } from "./ipc/workspace-commands";
import { agentsCommands } from "./ipc/agents-commands";
import { accessCommands } from "./ipc/access-commands";
import { repositoryCommands } from "./ipc/repository-commands";
import { extensionsCommands } from "./ipc/extensions-commands";
import { metricsCommands, servicesCommands } from "./ipc/services-commands";

export const ipc = {
  ...configurationCommands,
  ...conversationCommands,
  ...workspaceCommands,
  ...agentsCommands,
  ...accessCommands,
  ...repositoryCommands,
  ...metricsCommands,
  ...extensionsCommands,
  ...servicesCommands,
};
