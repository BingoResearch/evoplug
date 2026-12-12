/**
 * Packaged `evolve attach` registration artifact (DD-FND-101, DD-FND-102).
 *
 * Codex discovers command hooks in `$CODEX_HOME/hooks.json` and the project
 * `.codex/hooks.json`. The parser accepts only `description` and `hooks` at the
 * top level, so both files are shared JSON merged in place:
 *
 *   {"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command",
 *     "command":"<node> <entry>","timeout":30}]}]}}
 *
 * No registration marker is written to `hooks.json`: an extra `schema_version`
 * key makes Codex reject the whole file. The managed layer keeps its marker
 * block in `managed_hooks.json`, which is not the user hooks file.
 */

import {
  HOST_REGISTRATION_COMMAND_PLACEHOLDER,
  type HostRegistrationArtifact,
  type HostRegistrationArtifactEntry
} from "@evoplug/core/host";

import { CODEX_ADAPTER_ID, CODEX_ADAPTER_VERSION, CODEX_HOST_ID } from "./manifest.js";

/** Events from the DD-HOST-204 Codex binding table. */
const CODEX_HOOK_EVENTS: readonly string[] = Object.freeze([
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Stop",
  "SessionEnd",
  "PreCompact",
  "PostCompact"
]);

const COMMAND = HOST_REGISTRATION_COMMAND_PLACEHOLDER;

function registration(target: string): string {
  return JSON.stringify({
    schema_version: "rsi.host_registration/1",
    product: "evoplug",
    host_id: CODEX_HOST_ID,
    adapter_id: CODEX_ADAPTER_ID,
    target
  }) + "\n";
}

function hookEntries(): readonly HostRegistrationArtifactEntry[] {
  return CODEX_HOOK_EVENTS.map((event) => ({
    pointer: `/hooks/${event}`,
    value: {
      hooks: [{ type: "command", command: COMMAND, timeout: 30 }]
    }
  }));
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** One TOML basic string. JSON escaping is a valid subset for these paths. */
function tomlString(value: string): string {
  return JSON.stringify(value);
}

/** TOML body of the user-config managed block. */
export function renderConfirmConfigBlock(input: {
  readonly codex_home: string | null;
  readonly node: string;
  readonly evoplug_home: string | null;
}): string {
  const entry =
    input.codex_home === null
      ? '"$HOME/.codex/hooks/evoplug/evoplug.js"'
      : shellQuote(`${input.codex_home.replace(/\/+$/u, "")}/hooks/evoplug/evoplug.js`);
  const env: string[] = ['EVOPLUG_MCP_CONFIRM = "1"'];
  if (input.evoplug_home !== null) {
    env.push(`EVOPLUG_HOME = ${tomlString(input.evoplug_home)}`);
  }
  return [
    "# Evoplug native confirmation channel (stdio MCP).",
    "# Managed by `evolve attach`; edits inside this block are overwritten.",
    "",
    "[mcp_servers.evoplug_confirm]",
    'command = "sh"',
    `args = [${tomlString("-c")}, ${tomlString(`exec ${shellQuote(input.node)} ${entry} --mcp-confirm`)}]`,
    `env = { ${env.join(", ")} }`,
    ""
  ].join("\n");
}

export const CODEX_CONFIRM_CONFIG_CONTENT: string = renderConfirmConfigBlock({
  codex_home: process.env["CODEX_HOME"] ?? null,
  node: process.execPath,
  evoplug_home: process.env["EVOPLUG_HOME"] ?? null
});

export const CODEX_REGISTRATION_ARTIFACT: HostRegistrationArtifact = Object.freeze({
  schema_version: "rsi.host_registration_artifact/1",
  adapter_id: CODEX_ADAPTER_ID,
  host_id: CODEX_HOST_ID,
  adapter_version: CODEX_ADAPTER_VERSION,
  default_mode: "exec",
  default_config_space: "user",
  targets: Object.freeze([
    Object.freeze({
      target_id: "codex.runtime.user",
      path_template: "$CODEX_HOME/hooks/evoplug",
      write_mode: "artifact_dir",
      requires_trust: true,
      trust_state: "ready"
    }),
    /**
     * Stdio MCP confirmation channel (closure design §5.1, appendix K.2).
     *
     * Two carriers, one server:
     *
     * - `codex.mcp.confirm_config` appends a TOML managed block to the user's
     *   `$CODEX_HOME/config.toml`. Codex reads `[mcp_servers.*]` from that file
     *   in every session, so no `-p` flag is needed. The block is delimited by
     *   `# rsi:managed:begin/end` comments, which TOML accepts as ordinary
     *   comments; attach records only the block span and detach removes those
     *   bytes, so the rest of the user file is untouched.
     * - `codex.mcp.confirm_profile` stays as the evoplug-owned profile. The
     *   runtime rewrites it with absolute node/entry paths on the first hook
     *   run, which is the carrier that survives a custom `CODEX_HOME` being
     *   moved after attach. It is also the historical form selected by
     *   `codex -p`.
     *
     * The block content is rendered at attach time because Codex passes only
     * HOME/PATH/TMPDIR to MCP children and does not export CODEX_HOME. Without
     * an absolute entry path, a custom CODEX_HOME would resolve to the default
     * `$HOME/.codex` layout and start the wrong file.
     */
    Object.freeze({
      target_id: "codex.mcp.confirm_config",
      path_template: "$CODEX_HOME/config.toml",
      content: CODEX_CONFIRM_CONFIG_CONTENT,
      write_mode: "managed_block",
      requires_trust: false,
      trust_state: "ready"
    }),
    Object.freeze({
      target_id: "codex.mcp.confirm_profile",
      path_template: "$CODEX_HOME/evoplug-confirm.config.toml",
      content: [
        "# Evoplug native confirmation channel (stdio MCP).",
        "# Loaded with: codex -p evoplug-confirm",
        "# Never prompt for a Codex self-update from an attached session.",
        "check_for_update_on_startup = false",
        "[mcp_servers.evoplug_confirm]",
        'command = "sh"',
        // `whole_file` content is static: attach expands no placeholder here.
        // Codex passes only HOME/PATH/TMPDIR to MCP children and does not
        // export CODEX_HOME, so the default `$HOME/.codex` layout is the one
        // path the server can resolve from the environment it receives.
        'args = ["-c", "exec node \\"$HOME/.codex/hooks/evoplug/evoplug.js\\" --mcp-confirm"]',
        ""
      ].join("\n"),
      write_mode: "whole_file",
      requires_trust: false,
      trust_state: "ready"
    }),
    Object.freeze({
      target_id: "codex.runtime.project_trusted",
      path_template: "$PROJECT/.codex/hooks/evoplug",
      write_mode: "artifact_dir",
      requires_trust: true,
      trust_state: "ready"
    }),
    Object.freeze({
      target_id: "codex.runtime.project_untrusted",
      path_template: "$PROJECT/.codex/hooks/evoplug",
      write_mode: "artifact_dir",
      requires_trust: true,
      trust_state: "pending"
    }),
    Object.freeze({
      target_id: "codex.hooks.user",
      path_template: "$CODEX_HOME/hooks.json",
      write_mode: "json_merge",
      selector: "$CODEX_HOME/hooks/evoplug",
      entries: hookEntries(),
      requires_trust: true,
      trust_state: "ready"
    }),
    Object.freeze({
      target_id: "codex.hooks.project_trusted",
      path_template: "$PROJECT/.codex/hooks.json",
      write_mode: "json_merge",
      selector: "$PROJECT/.codex/hooks/evoplug",
      entries: hookEntries(),
      requires_trust: true,
      trust_state: "ready"
    }),
    Object.freeze({
      target_id: "codex.hooks.project_untrusted",
      path_template: "$PROJECT/.codex/hooks.json",
      write_mode: "json_merge",
      selector: "$PROJECT/.codex/hooks/evoplug",
      entries: hookEntries(),
      requires_trust: true,
      trust_state: "pending"
    }),
    Object.freeze({
      target_id: "codex.hooks.managed",
      path_template: "$CODEX_HOME/managed_hooks.json",
      content: registration("codex.hooks.managed"),
      write_mode: "managed_block",
      requires_trust: false,
      trust_state: "ready"
    })
  ])
});
