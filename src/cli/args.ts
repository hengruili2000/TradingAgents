// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The command line's words: its flags, the commands and the arguments each takes, the usage text, and
 * what is wrong with a command line before anything runs.
 */
import { parseArgs } from "node:util";
import { APP_NAME, message } from "../contracts/index.js";

export const USAGE = message("cli.usage", { app: APP_NAME });

/** Exit codes besides the headless run's own: wrong usage, missing settings. */
export const EXIT_USAGE = 2;

/** The command line read into its flags and positionals. */
export type Args = ReturnType<typeof parse>;

export function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      prompt: { type: "string", short: "p" },
      limit: { type: "string", multiple: true },
      json: { type: "boolean" },
      yes: { type: "boolean" },
      continue: { type: "boolean", short: "c" },
      resume: { type: "string" },
      model: { type: "string" },
      reasoning: { type: "string" },
      args: { type: "string" },
      "args-file": { type: "string" },
      workspace: { type: "string" },
      skill: { type: "string" },
      agents: { type: "string" },
      "context-file": { type: "string" },
      "out-md": { type: "string" },
      "meta-json": { type: "string" },
      "lead-model": { type: "string" },
      "fast-model": { type: "string" },
      "agy-bin": { type: "string" },
      timeout: { type: "string" },
      lang: { type: "string" },
      "bin-dir": { type: "string" },
      bots: { type: "string" },
      "bots-root": { type: "string" },
      "targets-file": { type: "string" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
}

/** The arguments each command takes after its name; a question takes none. */
const ARGUMENTS: Record<string, number> = {
  key: 1,
  sessions: 2,
  sync: 1,
  login: 2,
  logout: 1,
  update: 0,
};
/** Flags only a question (a session or -p) reads. */
const RUN_FLAGS = ["prompt", "limit", "json", "continue", "resume", "model", "reasoning"] as const;
/** Flags only Orca tool / MCP / research / install commands read. */
const ORCA_FLAGS = [
  "args",
  "args-file",
  "workspace",
  "skill",
  "agents",
  "context-file",
  "out-md",
  "meta-json",
  "lead-model",
  "fast-model",
  "agy-bin",
  "timeout",
  "lang",
  "bin-dir",
  "bots",
  "bots-root",
  "targets-file",
  "dry-run",
] as const;
/** Every command-specific flag checked when validating Orca subcommands. */
const ALL_COMMAND_FLAGS = [...RUN_FLAGS, "yes", ...ORCA_FLAGS] as const;

function firstDisallowedFlag(
  values: Args["values"],
  allowed: readonly (typeof ALL_COMMAND_FLAGS)[number][],
): (typeof ALL_COMMAND_FLAGS)[number] | undefined {
  const allowSet = new Set<string>(allowed);
  return ALL_COMMAND_FLAGS.find((name) => !allowSet.has(name) && values[name] !== undefined);
}

/**
 * What is wrong with `command`, its arguments `rest` and the flags given, if anything: a flag or an
 * argument that does not apply, a command that does not exist, or an empty question.
 */
export function misuseOf(
  command: string | undefined,
  rest: string[],
  values: Args["values"],
): string | undefined {
  if (command !== undefined && Object.hasOwn(ARGUMENTS, command)) {
    const flag = [...RUN_FLAGS, ...ORCA_FLAGS].find((name) => values[name] !== undefined);
    if (flag) return message("cli.flagNotFor", { flag, command });
    const extra = rest[ARGUMENTS[command] ?? 0];
    if (extra !== undefined) return message("cli.unexpectedArgument", { argument: extra });
    if ((command === "login" || command === "logout") && rest[0] !== "chatgpt")
      return message("cli.sayChatgpt", { app: APP_NAME, command });
    return undefined;
  }
  if (command === "tool") {
    const subcommand = rest[0];
    if (subcommand === "list") {
      const flag = firstDisallowedFlag(values, ["json"]);
      if (flag) return message("cli.flagNotFor", { flag, command: "tool list" });
      if (rest[1] !== undefined) return message("cli.unexpectedArgument", { argument: rest[1] });
      return undefined;
    }
    if (subcommand === "schema") {
      const flag = firstDisallowedFlag(values, ["json"]);
      if (flag) return message("cli.flagNotFor", { flag, command: "tool schema" });
      if (!rest[1]) return `Usage: ${APP_NAME} tool schema <tool-name> [--json]`;
      if (rest[2] !== undefined) return message("cli.unexpectedArgument", { argument: rest[2] });
      return undefined;
    }
    if (subcommand === "call") {
      const flag = firstDisallowedFlag(values, ["json", "args", "args-file", "workspace"]);
      if (flag) return message("cli.flagNotFor", { flag, command: "tool call" });
      if (!rest[1])
        return `Usage: ${APP_NAME} tool call <tool-name> [--args <json> | --args-file <path>] [--workspace <dir>] [--json]`;
      if (rest[2] !== undefined) return message("cli.unexpectedArgument", { argument: rest[2] });
      if (values.args !== undefined && values["args-file"] !== undefined)
        return "Give --args or --args-file, not both.";
      return undefined;
    }
    if (subcommand === "sources") {
      const flag = firstDisallowedFlag(values, ["json", "workspace"]);
      if (flag) return message("cli.flagNotFor", { flag, command: "tool sources" });
      if (rest[1] !== undefined) return message("cli.unexpectedArgument", { argument: rest[1] });
      return undefined;
    }
    return `Usage: ${APP_NAME} tool <list|schema|call|sources> ...`;
  }
  if (command === "mcp") {
    const flag = firstDisallowedFlag(values, ["workspace"]);
    if (flag) return message("cli.flagNotFor", { flag, command });
    if (rest[0] !== undefined) return message("cli.unexpectedArgument", { argument: rest[0] });
    return undefined;
  }
  if (command === "sanitize") {
    const flag = firstDisallowedFlag(values, ["json"]);
    if (flag) return message("cli.flagNotFor", { flag, command });
    if (!rest[0]) return `Usage: ${APP_NAME} sanitize <file> [--json]`;
    if (rest[1] !== undefined) return message("cli.unexpectedArgument", { argument: rest[1] });
    return undefined;
  }
  if (command === "research") {
    const flag = firstDisallowedFlag(values, [
      "prompt",
      "json",
      "workspace",
      "skill",
      "agents",
      "context-file",
      "out-md",
      "meta-json",
      "lead-model",
      "fast-model",
      "agy-bin",
      "timeout",
      "lang",
    ]);
    if (flag) return message("cli.flagNotFor", { flag, command });
    if (rest[1] !== undefined) return message("cli.unexpectedArgument", { argument: rest[1] });
    if (rest[0] !== undefined && values.prompt !== undefined)
      return "Give the research question as a positional argument or -p, not both.";
    const question = rest[0] ?? values.prompt;
    if (question === undefined) return `Usage: ${APP_NAME} research "<question>" [flags]`;
    if (!question.trim()) return message("cli.emptyQuestion");
    return undefined;
  }
  if (command === "orca-install") {
    const flag = firstDisallowedFlag(values, [
      "json",
      "bin-dir",
      "bots",
      "bots-root",
      "targets-file",
      "dry-run",
    ]);
    if (flag) return message("cli.flagNotFor", { flag, command });
    if (rest[0] !== undefined) return message("cli.unexpectedArgument", { argument: rest[0] });
    return undefined;
  }
  const orcaFlag = ORCA_FLAGS.find((name) => values[name] !== undefined);
  if (orcaFlag) return message("cli.flagNotFor", { flag: orcaFlag, command: command ?? "a question" });
  if (values.yes && command !== "sessions")
    return message("cli.flagNotFor", { flag: "yes", command: command ?? "a question" });
  if (values.json && values.prompt === undefined) return message("cli.jsonNeedsPrompt");
  if (values.resume !== undefined && values.continue) return message("cli.resumeOrContinue");
  if (command !== undefined) return message("cli.unknownCommand", { command });
  if (values.prompt !== undefined && !values.prompt.trim()) return message("cli.emptyQuestion");
  return undefined;
}
