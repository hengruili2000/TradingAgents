// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * File-backed persistence for EvidenceStore inside an Orca `--workspace <dir>`.
 *
 * Non-Tauric providers (Yahoo, Polymarket) omit `syncs: true`, so EvidenceStore marks them
 * `local_only: true`, passes their payload only to `keep(id, payload)`, and omits `payload` from
 * `sink` rows. This module persists kept payloads to `<dir>/payloads/<id>.json`, appends rows to
 * `<dir>/evidence.jsonl`, tracks a monotonic `step` counter in `<dir>/state.json`, and re-hydrates
 * kept payloads on reload so sequential CLI or MCP invocations resolve references seamlessly.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { Source } from "../contracts/index.js";
import { LogWriter, readLog, readPrivate, writePrivate } from "../store/index.js";
import {
  type EvidenceRecord,
  type EvidenceRow,
  type EvidenceScope,
  EvidenceStore,
  type RestoredEvidence,
  restoreEvidence,
} from "../tools/evidence-store.js";
import { ID } from "../tools/references.js";

const POSIX = process.platform !== "win32";
const ORCA_TURN = "t1";
const ORCA_RUN = "orca";

type WorkspaceState = {
  run: string;
  turn: string;
  step: number;
};

async function ensurePrivateDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (POSIX) {
    const stat = await fs.lstat(dir);
    if (stat.mode & 0o077) await fs.chmod(dir, 0o700);
  }
}

async function readRestoredWorkspace(dir: string): Promise<{ restored: RestoredEvidence; nextStep: number }> {
  const evidencePath = join(dir, "evidence.jsonl");
  const payloadsDir = join(dir, "payloads");
  const statePath = join(dir, "state.json");

  let rows: EvidenceRow[] = [];
  try {
    rows = (await readLog(evidencePath)) as EvidenceRow[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const turns = new Set<string>([ORCA_TURN]);
  for (const row of rows) {
    if (row.kind === "evidence") turns.add(row.turn);
  }
  const restored = restoreEvidence(rows, turns);

  for (const record of restored.records) {
    if (record.payload === undefined) {
      const payloadText = await readPrivate(join(payloadsDir, `${record.id}.json`));
      if (payloadText !== undefined) {
        record.payload = JSON.parse(payloadText);
      }
    }
  }

  let stateStep = 1;
  const stateText = await readPrivate(statePath);
  if (stateText !== undefined) {
    try {
      const parsed = JSON.parse(stateText) as Partial<WorkspaceState>;
      if (typeof parsed.step === "number" && Number.isInteger(parsed.step) && parsed.step >= 1) {
        stateStep = parsed.step;
      }
    } catch {
      // Ignore corrupt state.json and fall back to max(record.step) + 1.
    }
  }
  const maxRecordStep = restored.records.reduce((max, rec) => Math.max(max, rec.step), 0);
  const nextStep = Math.max(stateStep, maxRecordStep + 1);
  return { restored, nextStep };
}

export class WorkspaceEvidenceStore {
  readonly store: EvidenceStore;
  private step: number;
  private pending: Promise<void> = Promise.resolve();
  private dirtyState = false;

  private constructor(
    private readonly dir: string | undefined,
    private readonly log: LogWriter | undefined,
    restored: RestoredEvidence | undefined,
    nextStep: number,
  ) {
    this.step = nextStep;
    if (dir && log) {
      const payloadsDir = join(dir, "payloads");
      this.store = new EvidenceStore(
        (rows) => {
          this.enqueue(async () => {
            await log.append(...rows);
            await log.sync();
          });
        },
        restored,
        (id, payload) => {
          this.enqueue(async () => {
            await writePrivate(join(payloadsDir, `${id}.json`), JSON.stringify(payload));
          });
        },
      );
    } else {
      this.store = new EvidenceStore(undefined, restored);
    }
  }

  /** Open a file-backed workspace store at `dir`, or an in-memory store when `dir` is omitted. */
  static async open(dir?: string): Promise<WorkspaceEvidenceStore> {
    if (!dir) return new WorkspaceEvidenceStore(undefined, undefined, undefined, 1);
    await ensurePrivateDir(dir);
    await ensurePrivateDir(join(dir, "payloads"));
    const { restored, nextStep } = await readRestoredWorkspace(dir);
    const log = await LogWriter.open(join(dir, "evidence.jsonl"));
    return new WorkspaceEvidenceStore(dir, log, restored, nextStep);
  }

  /** Read all recorded evidence from `dir` without opening a writer (for read-only `sources`). */
  static async readRecords(dir?: string): Promise<EvidenceRecord[]> {
    if (!dir) return [];
    const { restored } = await readRestoredWorkspace(dir);
    return restored.records;
  }

  private enqueue(work: () => Promise<void>): void {
    this.pending = this.pending.then(work);
  }

  /** Allocate the next monotonic step scope so sequential calls can reference earlier results. */
  nextScope(signal: AbortSignal): EvidenceScope {
    const currentStep = this.step++;
    this.dirtyState = true;
    return this.store.scope(ORCA_TURN, ORCA_RUN, currentStep, signal);
  }

  get(id: string): EvidenceRecord | undefined {
    return this.store.get(id);
  }

  records(): EvidenceRecord[] {
    return this.store.of(ORCA_TURN);
  }

  /** Wait for all queued payload/log writes and persist `state.json`. */
  async flush(): Promise<void> {
    if (this.dir && this.dirtyState) {
      const state: WorkspaceState = { run: ORCA_RUN, turn: ORCA_TURN, step: this.step };
      const statePath = join(this.dir, "state.json");
      this.dirtyState = false;
      this.enqueue(() => writePrivate(statePath, `${JSON.stringify(state, null, 2)}\n`));
    }
    await this.pending;
  }

  async close(): Promise<void> {
    try {
      await this.flush();
    } finally {
      await this.log?.close();
    }
  }
}

/**
 * Convert `{"$ref": "e1", ...}` aliases into TradingAgents' native `{"ref": "e1", ...}` syntax
 * recursively so callers using either form resolve references seamlessly.
 */
export function normalizeToolRefs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeToolRefs);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.$ref === "string" && ID.test(record.$ref) && !Object.hasOwn(record, "ref")) {
      const out: Record<string, unknown> = { ref: record.$ref };
      for (const [key, item] of Object.entries(record)) {
        if (key === "$ref") continue;
        out[key] = normalizeToolRefs(item);
      }
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      out[key] = normalizeToolRefs(item);
    }
    return out;
  }
  return value;
}

/** Convert EvidenceRecords into numbered Source entries suitable for `sourceLine()`. */
export function sourcesFromRecords(records: readonly EvidenceRecord[]): Source[] {
  return records.map((record, index) => ({
    n: index + 1,
    id: record.id,
    tool: record.tool,
    label: record.label,
    ...(record.provenance.subject ? { subject: record.provenance.subject } : {}),
    source: record.provenance.source,
    ...(record.provenance.as_of ? { asOf: record.provenance.as_of } : {}),
  }));
}
