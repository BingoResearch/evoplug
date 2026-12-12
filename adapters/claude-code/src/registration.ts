/**
 * Packaged `evolve attach` registration artifact (DD-FND-101, DD-FND-102).
 *
 * Claude Code loads command hooks from settings files (user/project/local) and
 * from a plugin directory (`hooks/hooks.json` plus `.claude-plugin/plugin.json`).
 * Both forms use the same host-native shape:
 *
 *   {"hooks":{"UserPromptSubmit":[{"matcher":"","hooks":[{"type":"command",
 *     "command":"<node> <entry>","timeout":30}]}]}}
 *
 * The dynamic command is carried as `HOST_REGISTRATION_COMMAND_PLACEHOLDER`
 * and expanded by attach once the artifact root is known. Settings files are
 * shared with the user and are merged in place; unrelated keys and entries are
 * never replaced. The managed settings file stays a marker block: JSON cannot
 * carry the managed-block markers and Claude's managed schema is not a place
 * for a runtime command.
 *
 * Load rules (verified against 2.1.304 and 2.1.325-2.1.330): Claude Code
 * auto-loads a plugin directory under `<config>/skills/<name>/` when it has
 * `.claude-plugin/plugin.json`. That origin is reported as `<name>@skills-dir`
 * and supplies hooks, commands and MCP servers without `--plugin-dir`, an
 * install record or a marketplace declaration. A directory below
 * `<config>/plugins` is not scanned, so the plugin target lives under
 * `skills/evoplug`. The settings json_merge targets are a fallback carrier and
 * are filtered out whenever the plugin target is selected, so hooks are
 * uploaded once (appendix L.3).
 */

import {
  HOST_REGISTRATION_COMMAND_PLACEHOLDER,
  type HostRegistrationArtifact,
  type HostRegistrationArtifactEntry,
  type HostRegistrationArtifactFile
} from "@evoplug/core/host";

import { CLAUDE_ADAPTER_ID, CLAUDE_ADAPTER_VERSION, CLAUDE_HOST_ID } from "./manifest.js";

/** Events from the DD-HOST-204 Claude binding table. */
const CLAUDE_HOOK_EVENTS: readonly string[] = Object.freeze([
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolBatch",
  "Stop",
  "SessionEnd",
  "PreCompact",
  "PostCompact",
  "SessionStart"
]);

const COMMAND = HOST_REGISTRATION_COMMAND_PLACEHOLDER;

function registration(target: string): string {
  return JSON.stringify({
    schema_version: "rsi.host_registration/1",
    product: "evoplug",
    host_id: CLAUDE_HOST_ID,
    adapter_id: CLAUDE_ADAPTER_ID,
    target
  }) + "\n";
}

function hookValue(): HostRegistrationArtifactEntry["value"] {
  return {
    matcher: "",
    hooks: [{ type: "command", command: COMMAND, timeout: 30 }]
  };
}

function hookEntries(): readonly HostRegistrationArtifactEntry[] {
  return CLAUDE_HOOK_EVENTS.map((event) => ({
    pointer: `/hooks/${event}`,
    value: hookValue()
  }));
}

function hooksDocument(): string {
  const hooks: Record<string, unknown> = {};
  for (const event of CLAUDE_HOOK_EVENTS) {
    hooks[event] = [hookValue()];
  }
  return `${JSON.stringify({ description: "Evoplug runtime hooks", hooks }, null, 2)}\n`;
}

/**
 * Native plugin layout. `plugin.json` requires only a name; `hooks/hooks.json`
 * is the same host-native hooks object as a settings file, wrapped with an
 * optional description. `engines` declares the compatibility range from the
 * adapter manifest; Claude Code 2.1.304 is the minimum this project verified.
 *
 * `.mcp.json` registers the stdio confirmation server (closure design §5.1,
 * appendix K.2). Claude Code 2.1.326 loads a plugin's MCP servers with the
 * plugin and renders their `elicitation/create` form in its own TUI, so the
 * confirmation is a host-native form the model cannot see or answer. The
 * server shares the runtime bundle and selects its mode with `--mcp-confirm`.
 * `${CLAUDE_PLUGIN_ROOT}` is the host's own plugin-root variable, so the file
 * stays valid when the plugin is loaded from any origin.
 */
function commandDocument(input: {
  readonly description: string;
  readonly hint?: string;
  readonly args: string;
}): string {
  const frontmatter = [
    "---",
    `description: ${input.description}`,
    ...(input.hint === undefined ? [] : [`argument-hint: ${input.hint}`]),
    // The command body becomes model-visible text. `status`, `pending` and
    // `jev` only read; `ask` records one next-session ask, so the model must
    // not invoke the command on its own.
    "disable-model-invocation: true",
    "allowed-tools: Bash(node *)",
    "---"
  ].join("\n");
  return `${frontmatter}\n\n!\`node "\${CLAUDE_PLUGIN_ROOT}/evoplug.js" --command "${input.args}"\`\n`;
}

/**
 * Claude Code plugin commands. Claude namespaces them under the plugin, so
 * `/evoplug:evoplug` is the entry command and the sibling files cover the
 * subcommands. The status commands are read-only; `ask` writes the next-session
 * ask. Jev key entry stays in a terminal.
 */
function commandFiles(): readonly HostRegistrationArtifactFile[] {
  const files: Array<{ name: string; description: string; hint?: string; args: string }> = [
    {
      name: "evoplug",
      description: "EvoPlug 状态：待确认候选、Jev 配置与下一步",
      hint: "[status|pending|ask <id>|jev]",
      args: "$ARGUMENTS"
    },
    {
      name: "pending",
      description: "列出 EvoPlug 待确认的候选",
      args: "pending"
    },
    {
      name: "ask",
      description: "安排一个 EvoPlug 候选在下一次会话开始时询问",
      hint: "<id>",
      args: "ask $ARGUMENTS"
    },
    {
      name: "jev",
      description: "显示在终端配置 Jev 的命令",
      args: "jev"
    }
  ];
  return files.map((file) => Object.freeze({
    relative_path: `commands/${file.name}.md`,
    content: commandDocument(file),
    mode: 420 as const
  }));
}

function pluginFiles(): readonly HostRegistrationArtifactFile[] {
  return Object.freeze([
    Object.freeze({
      relative_path: ".claude-plugin/plugin.json",
      content: `${JSON.stringify({ name: "evoplug", engines: { "claude-code": ">=2.1.304 <2.2.0" } }, null, 2)}\n`,
      mode: 420 as const
    }),
    Object.freeze({
      relative_path: "hooks/hooks.json",
      content: hooksDocument(),
      mode: 420 as const
    }),
    Object.freeze({
      relative_path: ".mcp.json",
      content: `${JSON.stringify({
        mcpServers: {
          evoplug_confirm: {
            command: "node",
            args: ["${CLAUDE_PLUGIN_ROOT}/evoplug.js", "--mcp-confirm"]
          }
        }
      }, null, 2)}\n`,
      mode: 420 as const
    }),
    ...commandFiles()
  ]);
}

export const CLAUDE_REGISTRATION_ARTIFACT: HostRegistrationArtifact = Object.freeze({
  schema_version: "rsi.host_registration_artifact/1",
  adapter_id: CLAUDE_ADAPTER_ID,
  host_id: CLAUDE_HOST_ID,
  adapter_version: CLAUDE_ADAPTER_VERSION,
  default_mode: "print",
  default_config_space: "user",
  targets: Object.freeze([
    Object.freeze({
      target_id: "claude.hooks.user",
      path_template: "$CLAUDE_CONFIG_DIR/settings.json",
      write_mode: "json_merge",
      selector: "$CLAUDE_CONFIG_DIR/skills/evoplug",
      entries: hookEntries(),
      requires_trust: false,
      trust_state: "ready"
    }),
    Object.freeze({
      target_id: "claude.hooks.project",
      path_template: "$PROJECT/.claude/settings.json",
      write_mode: "json_merge",
      selector: "$PROJECT/.claude/skills/evoplug",
      entries: hookEntries(),
      requires_trust: true,
      trust_state: "ready"
    }),
    Object.freeze({
      target_id: "claude.hooks.local",
      path_template: "$PROJECT/.claude/settings.local.json",
      write_mode: "json_merge",
      selector: "$PROJECT/.claude/skills/evoplug",
      entries: hookEntries(),
      requires_trust: true,
      trust_state: "ready"
    }),
    Object.freeze({
      target_id: "claude.hooks.managed",
      path_template: "$HOME/.claude/managed-settings.json",
      content: registration("claude.hooks.managed"),
      write_mode: "managed_block",
      requires_trust: false,
      trust_state: "ready"
    }),
    Object.freeze({
      target_id: "claude.plugin.user",
      path_template: "$CLAUDE_CONFIG_DIR/skills/evoplug",
      write_mode: "artifact_dir",
      files: pluginFiles(),
      requires_trust: false,
      trust_state: "ready"
    }),
    Object.freeze({
      target_id: "claude.plugin.local_marketplace",
      path_template: "$PROJECT/.claude/skills/evoplug",
      write_mode: "artifact_dir",
      files: pluginFiles(),
      requires_trust: true,
      trust_state: "ready"
    }),
    Object.freeze({
      target_id: "claude.sdk_package",
      path_template: "$HOME/.claude/sdk/rsi-registration.json",
      content: registration("claude.sdk_package"),
      write_mode: "whole_file",
      requires_trust: false,
      trust_state: "ready"
    })
  ])
});
