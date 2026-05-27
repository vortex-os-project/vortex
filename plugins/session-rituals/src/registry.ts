import { CommandRegistry } from "@vortex-os/slash-commands";
import { decisionCommand } from "./commands/decision.js";
import { reindexCommand } from "./commands/reindex.js";
import { sessionStartCommand } from "./commands/session-start.js";
import { logCommand } from "./commands/log.js";
import { vortexCommand } from "./commands/vortex.js";

/**
 * Build a {@link CommandRegistry} with all ritual commands registered.
 *
 * Hosts that want a subset can register the individual exports instead.
 * This factory exists for the common case — "give me everything."
 */
export function createRitualRegistry(): CommandRegistry {
  const registry = new CommandRegistry();
  registry.register(sessionStartCommand);
  registry.register(reindexCommand);
  registry.register(decisionCommand);
  registry.register(logCommand);
  registry.register(vortexCommand);
  return registry;
}
