// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Zero-LLM-key CLI for TradingAgents tools (`tradingagents tool list|schema|call|sources`).
 * Reads only optional `tauricKey` from settings; never triggers interactive setup, update checks,
 * or SessionSync.
 */
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { toErr, toOut } from "../cli/output.js";
import { loadSettings, type Paths } from "../config/index.js";
import { APP_NAME, type Clock, errorText, type JsonValue, sourceLine } from "../contracts/index.js";
import type { Capability } from "../data/capabilities.js";
import { type KeyFix, route } from "../data/router.js";
import { ROUTES } from "../data/routes.js";
import { dataProviders } from "../engine/factory.js";
import { computeTools, dataTools } from "../tools/catalog.js";
import { evidenceTool } from "../tools/evidence.js";
import { ToolRegistry } from "../tools/registry.js";
import { inputSchema, type Tool } from "../tools/tool.js";
import { normalizeToolRefs, sourcesFromRecords, WorkspaceEvidenceStore } from "./workspace-store.js";

export type OrcaToolEntry = {
  name: string;
  kind: Tool["kind"];
  available: boolean;
  capability?: Capability;
  description: string;
  tool: Tool;
};

export type OrcaToolbox = {
  registry: ToolRegistry;
  entries: OrcaToolEntry[];
  byName: Map<string, OrcaToolEntry>;
  allowedAll: Set<string>;
  allowedAvailable: Set<string>;
  clock: Clock;
};

/** Build the deterministic + data + evidence toolbox without requiring any LLM model or key. */
export async function buildOrcaToolbox(paths: Paths): Promise<OrcaToolbox> {
  const settings = await loadSettings(process.env, { paths });
  const clock: Clock = () => new Date();
  const keyFix: KeyFix | undefined = settings.tauricKey
    ? undefined
    : {
        app: APP_NAME,
        capabilities: new Set(
          (Object.keys(ROUTES) as Capability[]).filter(
            (capability) => ROUTES[capability].length === 1 && ROUTES[capability][0] === "tauric",
          ),
        ),
      };
  const { capabilities: data, available: served } = route(
    dataProviders(settings.tauricKey ? { tauricKey: settings.tauricKey } : {}, clock),
    keyFix ? { keyFix } : {},
  );
  const offeredData = dataTools(data, clock);
  const dataInstances = offeredData.map(([, tool]) => tool);
  const compute = computeTools();
  const evidence = evidenceTool([...dataInstances, ...compute]);
  const registry = new ToolRegistry([...dataInstances, ...compute, evidence]);

  const entries: OrcaToolEntry[] = [
    ...offeredData.map(
      ([capability, tool]): OrcaToolEntry => ({
        name: tool.name,
        kind: tool.kind,
        available: served.has(capability),
        capability,
        description: tool.description,
        tool,
      }),
    ),
    ...compute.map(
      (tool): OrcaToolEntry => ({
        name: tool.name,
        kind: tool.kind,
        available: true,
        description: tool.description,
        tool,
      }),
    ),
    {
      name: evidence.name,
      kind: evidence.kind,
      available: true,
      description: evidence.description,
      tool: evidence,
    },
  ];

  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const allowedAll = new Set(entries.map((entry) => entry.name));
  const allowedAvailable = new Set(entries.filter((entry) => entry.available).map((entry) => entry.name));

  return { registry, entries, byName, allowedAll, allowedAvailable, clock };
}

export type ToolCommandOptions = {
  json: boolean;
  args?: string | undefined;
  argsFile?: string | undefined;
  workspace?: string | undefined;
  paths: Paths;
};

function firstSentence(text: string): string {
  const idx = text.indexOf(". ");
  const line = idx > 0 ? text.slice(0, idx + 1) : text;
  return line.length > 90 ? `${line.slice(0, 89)}…` : line;
}

async function parseCallArgs(
  argsFlag: string | undefined,
  argsFileFlag: string | undefined,
): Promise<{ ok: true; value: JsonValue } | { ok: false; error: string }> {
  if (argsFlag !== undefined && argsFileFlag !== undefined) {
    return { ok: false, error: "Give --args or --args-file, not both." };
  }
  let raw: string | undefined = argsFlag;
  if (argsFileFlag !== undefined) {
    try {
      raw = await fs.readFile(argsFileFlag, "utf8");
    } catch (error) {
      return { ok: false, error: `Cannot read --args-file: ${errorText(error)}` };
    }
  }
  if (raw === undefined) return { ok: true, value: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, error: `Invalid JSON arguments: ${errorText(error)}` };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Tool arguments must be a JSON object." };
  }
  return { ok: true, value: normalizeToolRefs(parsed) as JsonValue };
}

/** CLI handler for `tradingagents tool <list|schema|call|sources> ...`. */
export async function runToolCommand(rest: string[], options: ToolCommandOptions): Promise<number> {
  const [subcommand, target] = rest;
  const toolbox = await buildOrcaToolbox(options.paths);

  if (subcommand === "list") {
    if (options.json) {
      const payload = {
        tools: toolbox.entries.map((entry) => ({
          name: entry.name,
          kind: entry.kind,
          available: entry.available,
          ...(entry.capability ? { capability: entry.capability } : {}),
          description: entry.description,
        })),
      };
      toOut(`${JSON.stringify(payload, null, 2)}\n`);
      return 0;
    }
    const nameWidth = Math.max(...toolbox.entries.map((e) => e.name.length)) + 2;
    const kindWidth = 9;
    const statusWidth = 13;
    const lines = toolbox.entries.map((entry) => {
      const status = entry.available ? "available" : "unavailable";
      return `${entry.name.padEnd(nameWidth)}${entry.kind.padEnd(kindWidth)}${status.padEnd(statusWidth)}${firstSentence(entry.description)}`;
    });
    toOut(`${lines.join("\n")}\n`);
    return 0;
  }

  if (subcommand === "schema") {
    if (!target) {
      toErr("Usage: tradingagents tool schema <tool-name> [--json]\n");
      return 2;
    }
    const entry = toolbox.byName.get(target);
    if (!entry) {
      toErr(`Unknown tool: ${target}\n`);
      return 2;
    }
    const schema = inputSchema(entry.tool);
    if (options.json) {
      toOut(
        `${JSON.stringify(
          {
            name: entry.name,
            kind: entry.kind,
            available: entry.available,
            ...(entry.capability ? { capability: entry.capability } : {}),
            description: entry.description,
            inputSchema: schema,
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }
    toOut(
      `${[
        `Tool: ${entry.name}`,
        `Kind: ${entry.kind}`,
        `Available: ${entry.available ? "yes" : "no"}`,
        ...(entry.capability ? [`Capability: ${entry.capability}`] : []),
        `Description: ${entry.description}`,
        "Input Schema:",
        JSON.stringify(schema, null, 2),
      ].join("\n")}\n`,
    );
    return 0;
  }

  if (subcommand === "call") {
    if (!target) {
      toErr(
        "Usage: tradingagents tool call <tool-name> [--args <json> | --args-file <path>] [--workspace <dir>] [--json]\n",
      );
      return 2;
    }
    const entry = toolbox.byName.get(target);
    if (!entry) {
      toErr(`Unknown tool: ${target}\n`);
      return 2;
    }
    const parsedArgs = await parseCallArgs(options.args, options.argsFile);
    if (!parsedArgs.ok) {
      toErr(`${parsedArgs.error}\n`);
      return 2;
    }

    const workspace = await WorkspaceEvidenceStore.open(options.workspace);
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    try {
      const scope = workspace.nextScope(controller.signal);
      const outcome = await toolbox.registry.execute(
        {
          callId: randomUUID(),
          name: target,
          args: parsedArgs.value,
        },
        toolbox.allowedAll,
        {
          signal: controller.signal,
          clock: toolbox.clock,
          evidence: scope,
        },
      );
      await workspace.flush();

      if (outcome.failure !== undefined) {
        if (options.json) {
          toOut(
            `${JSON.stringify(
              {
                ok: false,
                failure: outcome.failure,
                ...(outcome.code ? { code: outcome.code } : {}),
                summary: outcome.summary,
                ...(outcome.source ? { source: outcome.source } : {}),
                output: outcome.output,
              },
              null,
              2,
            )}\n`,
          );
        } else {
          toErr(`${outcome.output}\n`);
        }
        return 1;
      }

      const record = outcome.evidence ? workspace.get(outcome.evidence) : undefined;
      if (options.json) {
        toOut(
          `${JSON.stringify(
            {
              ok: true,
              ...(outcome.evidence ? { evidenceId: outcome.evidence } : {}),
              summary: outcome.summary,
              ...(outcome.source ? { source: outcome.source } : {}),
              ...(outcome.asOf ? { asOf: outcome.asOf } : {}),
              output: outcome.output,
              ...(record ? { payload: record.payload } : {}),
            },
            null,
            2,
          )}\n`,
        );
      } else {
        toOut(`${outcome.output}\n`);
        if (record) {
          const [citation] = sourcesFromRecords([record]);
          if (citation) toOut(`\nEvidence: ${record.id}\nSource: ${sourceLine(citation)}\n`);
        }
      }
      return 0;
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      await workspace.close();
    }
  }

  if (subcommand === "sources") {
    const records = await WorkspaceEvidenceStore.readRecords(options.workspace);
    const sources = sourcesFromRecords(records);
    if (options.json) {
      toOut(
        `${JSON.stringify(
          {
            sources: sources.map((source) => ({
              ...source,
              citation: sourceLine(source),
            })),
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }
    if (sources.length === 0) {
      toOut("No recorded sources.\n");
      return 0;
    }
    toOut(`${sources.map(sourceLine).join("\n")}\n`);
    return 0;
  }

  toErr("Usage: tradingagents tool <list|schema|call|sources> ...\n");
  return 2;
}
