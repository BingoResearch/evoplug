/**
 * Generation-child guard.
 *
 * The kernel starts a host CLI for review generation. That child inherits the
 * host's environment and may discover the same evoplug extension/plugin the
 * interactive session loaded, which would start another runtime and recurse.
 * Generation specs set `EVOPLUG_GENERATION_CHILD=1`; every runtime entry checks
 * it before claiming a load, opening a socket or registering a command.
 */
export const GENERATION_CHILD_ENV = "EVOPLUG_GENERATION_CHILD";

export function isGenerationChild(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[GENERATION_CHILD_ENV] === "1";
}
