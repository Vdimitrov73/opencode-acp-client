/**
 * CLI entry point (package.json bin -> dist/cli/main.js).
 *
 * Foundation placeholder owned by task T16 (plan 20261123-opencode-acp-client),
 * which implements argv parsing, the --check diagnostic and TUI composition
 * per docs/architecture.md 7.11. Until then the entry fails loudly instead of
 * pretending a diagnostic or TUI run succeeded.
 */

process.stderr.write(
  "opencode-acp-client: CLI not implemented yet (foundation build; see plan task T16)\n",
);
process.exitCode = 3;
