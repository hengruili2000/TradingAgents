// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Zero-dependency stdio JSON-RPC 2.0 MCP server (`tradingagents mcp [--workspace <dir>]`).
 * Writes strictly newline-delimited JSON-RPC messages to stdout; all diagnostics go to stderr.
 */
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { Paths } from "../config/index.js";
import { errorText, type JsonValue, sourceLine, VERSION } from "../contracts/index.js";
import { inputSchema } from "../tools/tool.js";
import { formatSanitizeSummary, normalizePortfolioObject, sanitizeContent } from "./sanitize.js";
import { buildOrcaToolbox, type OrcaToolbox } from "./tool-cli.js";
import { normalizeToolRefs, sourcesFromRecords, WorkspaceEvidenceStore } from "./workspace-store.js";

const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

type JsonRpcId = string | number | null;

type JsonRpcRequest = {
  jsonrpc?: unknown;
  id?: JsonRpcId;
  method?: unknown;
  params?: unknown;
};

type McpToolDescriptor = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

const ORCA_LIST_SOURCES_TOOL: McpToolDescriptor = {
  name: "orca_list_sources",
  description:
    "List all recorded evidence items (e1, e2, ...) in the current MCP session or workspace with formatted citation lines.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
};

const ORCA_SANITIZE_PORTFOLIO_TOOL: McpToolDescriptor = {
  name: "orca_sanitize_portfolio",
  description:
    "Fail-closed validator and normalizer for anonymized portfolio inputs or plain text. Rejects IBKR account IDs, sensitive account/ledger/secret fields, raw currency amounts, and secret tokens without echoing sensitive values.",
  inputSchema: {
    type: "object",
    properties: {
      portfolio: {
        type: "object",
        description:
          "Anonymized portfolio JSON object ({ benchmark?, asOf?, holdings: [{ symbol, weight, note? }], notes? }).",
      },
      content: {
        type: "string",
        description: "Raw JSON or plain-text/Markdown content to validate.",
      },
    },
    additionalProperties: false,
  },
};

function writeMessage(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function writeResult(id: JsonRpcId, result: Record<string, unknown>): void {
  writeMessage({ jsonrpc: "2.0", id, result });
}

function writeError(id: JsonRpcId, code: number, message: string, data?: unknown): void {
  writeMessage({
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  });
}

function listMcpTools(toolbox: OrcaToolbox): McpToolDescriptor[] {
  const exposed = toolbox.entries
    .filter((entry) => entry.available)
    .map(
      (entry): McpToolDescriptor => ({
        name: entry.name,
        description: entry.description,
        inputSchema: inputSchema(entry.tool),
      }),
    );
  return [...exposed, ORCA_LIST_SOURCES_TOOL, ORCA_SANITIZE_PORTFOLIO_TOOL];
}

async function handleToolCall(
  toolbox: OrcaToolbox,
  workspace: WorkspaceEvidenceStore,
  signal: AbortSignal,
  params: unknown,
): Promise<{ result?: Record<string, unknown>; rpcError?: { code: number; message: string } }> {
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    return { rpcError: { code: -32602, message: "Invalid params: expected an object." } };
  }
  const { name, arguments: rawArgs } = params as { name?: unknown; arguments?: unknown };
  if (typeof name !== "string" || !name.trim()) {
    return { rpcError: { code: -32602, message: "Invalid params: tool name must be a non-empty string." } };
  }
  if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
    return { rpcError: { code: -32602, message: "Invalid params: arguments must be a JSON object." } };
  }
  const args = (rawArgs ?? {}) as Record<string, unknown>;

  if (name === ORCA_LIST_SOURCES_TOOL.name) {
    const sources = sourcesFromRecords(workspace.records()).map((source) => ({
      ...source,
      citation: sourceLine(source),
    }));
    const text =
      sources.length === 0 ? "No recorded sources." : sources.map((source) => source.citation).join("\n");
    return {
      result: {
        content: [{ type: "text", text }],
        structuredContent: { sources },
      },
    };
  }

  if (name === ORCA_SANITIZE_PORTFOLIO_TOOL.name) {
    const hasPortfolio = args.portfolio !== undefined;
    const hasContent = typeof args.content === "string";
    if (!hasPortfolio && !hasContent) {
      return {
        result: {
          content: [
            {
              type: "text",
              text: "Provide either `portfolio` (object) or `content` (string) to sanitize.",
            },
          ],
          isError: true,
        },
      };
    }
    const sanitized = hasPortfolio
      ? normalizePortfolioObject(args.portfolio)
      : sanitizeContent(args.content as string);
    if (!sanitized.ok) {
      return {
        result: {
          content: [{ type: "text", text: sanitized.reason }],
          structuredContent: sanitized,
          isError: true,
        },
      };
    }
    return {
      result: {
        content: [{ type: "text", text: formatSanitizeSummary(sanitized) }],
        structuredContent: sanitized,
      },
    };
  }

  if (!toolbox.byName.has(name)) {
    return {
      result: {
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
        isError: true,
      },
    };
  }

  const normalizedArgs = normalizeToolRefs(args) as JsonValue;
  const scope = workspace.nextScope(signal);
  const outcome = await toolbox.registry.execute(
    {
      callId: randomUUID(),
      name,
      args: normalizedArgs,
    },
    toolbox.allowedAll,
    {
      signal,
      clock: toolbox.clock,
      evidence: scope,
    },
  );
  await workspace.flush();

  if (outcome.failure !== undefined) {
    return {
      result: {
        content: [{ type: "text", text: outcome.output }],
        structuredContent: {
          ok: false,
          failure: outcome.failure,
          ...(outcome.code ? { code: outcome.code } : {}),
          summary: outcome.summary,
          ...(outcome.source ? { source: outcome.source } : {}),
        },
        isError: true,
      },
    };
  }

  const record = outcome.evidence ? workspace.get(outcome.evidence) : undefined;
  return {
    result: {
      content: [{ type: "text", text: outcome.output }],
      structuredContent: {
        ok: true,
        ...(outcome.evidence ? { evidenceId: outcome.evidence } : {}),
        summary: outcome.summary,
        ...(outcome.source ? { source: outcome.source } : {}),
        ...(outcome.asOf ? { asOf: outcome.asOf } : {}),
        ...(record ? { payload: record.payload } : {}),
      },
    },
  };
}

export async function runMcpServer({
  workspace: workspaceDir,
  paths,
}: {
  workspace?: string | undefined;
  paths: Paths;
}): Promise<number> {
  const toolbox = await buildOrcaToolbox(paths);
  const workspace = await WorkspaceEvidenceStore.open(workspaceDir);
  const controller = new AbortController();

  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Number.POSITIVE_INFINITY,
  });

  const onSignal = () => {
    controller.abort();
    rl.close();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  let queue: Promise<void> = Promise.resolve();

  const processLine = async (rawLine: string): Promise<void> => {
    const line = rawLine.trim();
    if (!line) return;

    let msg: JsonRpcRequest;
    try {
      msg = JSON.parse(line) as JsonRpcRequest;
    } catch (error) {
      writeError(null, -32700, `Parse error: ${errorText(error)}`);
      return;
    }

    if (msg === null || typeof msg !== "object" || Array.isArray(msg)) {
      writeError(null, -32600, "Invalid Request: expected a JSON object.");
      return;
    }

    const id = msg.id;
    const isNotification = id === undefined;
    const method = msg.method;

    if (typeof method !== "string" || !method) {
      if (!isNotification) writeError(id ?? null, -32600, "Invalid Request: missing method.");
      return;
    }

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return;
    }

    if (method === "initialize") {
      if (isNotification) return;
      const requestedVersion =
        msg.params &&
        typeof msg.params === "object" &&
        !Array.isArray(msg.params) &&
        typeof (msg.params as { protocolVersion?: unknown }).protocolVersion === "string"
          ? (msg.params as { protocolVersion: string }).protocolVersion
          : DEFAULT_PROTOCOL_VERSION;
      writeResult(id, {
        protocolVersion: requestedVersion,
        serverInfo: { name: "tradingagents", version: VERSION },
        capabilities: { tools: {} },
      });
      return;
    }

    if (method === "ping") {
      if (!isNotification) writeResult(id, {});
      return;
    }

    if (method === "tools/list") {
      if (!isNotification) {
        writeResult(id, { tools: listMcpTools(toolbox) });
      }
      return;
    }

    if (method === "tools/call") {
      if (isNotification) return;
      try {
        const response = await handleToolCall(toolbox, workspace, controller.signal, msg.params);
        if (response.rpcError) {
          writeError(id, response.rpcError.code, response.rpcError.message);
        } else if (response.result) {
          writeResult(id, response.result);
        }
      } catch (error) {
        process.stderr.write(`mcp tools/call error: ${errorText(error)}\n`);
        writeError(id, -32603, `Internal error: ${errorText(error)}`);
      }
      return;
    }

    if (!isNotification) {
      writeError(id, -32601, `Method not found: ${method}`);
    }
  };

  rl.on("line", (line) => {
    queue = queue
      .then(() => processLine(line))
      .catch((error) => {
        process.stderr.write(`mcp loop error: ${errorText(error)}\n`);
      });
  });

  await new Promise<void>((resolve) => {
    rl.once("close", resolve);
  });

  try {
    await queue;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await workspace.close();
  }

  return 0;
}
