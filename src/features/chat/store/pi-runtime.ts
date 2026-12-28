import { useSyncExternalStore } from "react";
import type { EngineEventPayload } from "@/lib/events";
import { ipc, type Message } from "@/lib/ipc";
import { isWeb } from "@/lib/transport";

export interface PiJob {
  kind: "subagent" | "background";
  id: string;
  state: "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled" | "unknown";
  label?: string;
  model?: string;
  startedAt?: number;
  endedAt?: number;
  exitCode?: number;
  summary?: string;
}

export interface PiGoal {
  objective: string;
  status?: string;
  doneWhen?: string[];
}

export interface PiTodo {
  id?: string;
  step: string;
  status: "pending" | "in_progress" | "completed" | "blocked";
  dependsOn?: string[];
}

export interface PiRuntime {
  jobs: PiJob[];
  context?: { model: string; window: number; autoCompactionEnabled?: boolean };
  goal?: PiGoal | null;
  todos?: PiTodo[] | null;
  status?: string | null;
  parkedRunId?: string;
}

export interface PiRuntimeDelta extends Omit<PiRuntime, "parkedRunId" | "jobs"> {
  jobs?: PiJob[];
  closed?: boolean;
  continuedFrom?: string;
}

const CACHE_KEY = "ccgui-next.piRuntime:v1";
const MAX_SESSIONS = 48;
const MAX_JOBS = 64;
const MAX_CACHE_CHARS = 384 * 1024;
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function id(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function clip(value: unknown, limit: number) {
  if (typeof value !== "string") return undefined;
  const end = value.length > limit && /[\uD800-\uDBFF]/.test(value[limit - 1]) ? limit - 1 : limit;
  return value.slice(0, end);
}

function strings(value: unknown, limit: number): string[] | undefined {
  if (!Array.isArray(value)) return;
  return value.slice(0, 16).flatMap(item => clip(item, limit) || []);
}

function todo(value: unknown): PiTodo[] {
  if (!object(value)) return [];
  const step = clip(value.step, 512);
  const status = value.status;
  if (!step || (status !== "pending" && status !== "in_progress" && status !== "completed" && status !== "blocked")) return [];
  const dependsOn = strings(value.dependsOn, 128);
  return [{ step, status, ...(id(value.id) && { id: value.id }), ...(dependsOn && { dependsOn }) }];
}

function unfinished(job: PiJob) {
  return job.state === "running" || job.state === "queued" || job.state === "waiting";
}

// A transcript may outlive the RPC and its bounded cache. Management calls
// are not agents. Only explicit job outcomes are evidence after a restart.
export function piHistoryAgents(messages: Message[]): PiJob[] {
  const jobs = new Map<string, PiJob>();
  for (const message of messages) {
    if (message.role !== "tool" || !/^subagent_(spawn|wait|inspect|cancel)(?:\s|·|$)/.test(message.text)) continue;
    const result = message.result;
    if (!object(result) || result.isError || !object(result.details) || result.details.ok === false) continue;
    const details = result.details;
    const rows = Array.isArray(details.jobs) ? details.jobs : [details];
    for (const row of rows) {
      if (!object(row) || !id(row.jobId) || typeof row.state !== "string") continue;
      const prior = jobs.get(row.jobId);
      if (prior && prior.state !== "unknown") continue;
      const state = row.state;
      const outcome = state === "completed" || state === "failed" || state === "cancelled"
        ? state : "unknown";
      jobs.set(row.jobId, { kind: "subagent", id: row.jobId, state: outcome });
      if (jobs.size > MAX_JOBS) jobs.delete(jobs.keys().next().value!);
    }
  }
  return [...jobs.values()];
}

function inactive(value: PiRuntime): PiRuntime {
  return {
    ...value,
    // setStatus belongs to one live RPC. Keep the Harness plan, not stale authority.
    status: null,
    parkedRunId: undefined,
    jobs: value.jobs.map(job => unfinished(job) ? { ...job, state: "unknown" } : job),
  };
}

// Project both the untrusted event and the disk cache onto a small allowlist.
// Optional null/missing fields in updates never erase a previous measurement.
function merge(value: PiRuntime, data: Record<string, unknown>): PiRuntime {
  const next = { ...value };
  if (Array.isArray(data.jobs)) {
    const jobs = new Map(value.jobs.map(job => [job.kind + ":" + job.id, job]));
    for (const patch of data.jobs.slice(-256)) {
      if (!object(patch) || !id(patch.id) || (patch.kind !== "subagent" && patch.kind !== "background")) continue;
      const { kind, id: jobId, state } = patch;
      const key = kind + ":" + jobId;
      const existing = jobs.get(key);
      const terminal = existing && (existing.state === "completed" || existing.state === "failed" || existing.state === "cancelled");
      // List/inspect can replay a stale running row in a later RPC turn.
      // A job identity with a known outcome cannot become live again.
      if (terminal && state && state !== existing.state) continue;
      const job: PiJob = { kind, id: jobId, state: "unknown", ...existing };
      if (state === "queued" || state === "running" || state === "waiting" || state === "completed" ||
          state === "failed" || state === "cancelled" || state === "unknown") job.state = state;
      for (const field of ["label", "model", "summary"] as const) {
        const text = clip(patch[field], field === "summary" ? 1024 : 256);
        if (text) job[field] = text;
      }
      for (const field of ["startedAt", "endedAt", "exitCode"] as const) {
        const n = patch[field];
        if (typeof n === "number" && Number.isSafeInteger(n)) job[field] = n;
      }
      jobs.set(key, job);
    }
    // Prefer live work over old terminal rows without reordering the list.
    const all = [...jobs.values()];
    let drop = all.length - MAX_JOBS;
    next.jobs = all.filter(job => unfinished(job) || drop-- <= 0).slice(-MAX_JOBS);
  }
  const ctx = data.context;
  if (object(ctx) && id(ctx.model) && typeof ctx.window === "number" && Number.isSafeInteger(ctx.window) && ctx.window > 0) {
    next.context = { model: ctx.model, window: ctx.window,
      ...(typeof ctx.autoCompactionEnabled === "boolean" && { autoCompactionEnabled: ctx.autoCompactionEnabled }) };
  }
  if (data.goal === null) next.goal = null;
  else if (object(data.goal)) {
    const objective = clip(data.goal.objective, 2048);
    const status = clip(data.goal.status, 128);
    const doneWhen = strings(data.goal.doneWhen, 512);
    if (objective) next.goal = { objective, ...(status && { status }), ...(doneWhen && { doneWhen }) };
  }
  if (data.todos === null) next.todos = null;
  else if (Array.isArray(data.todos)) next.todos = data.todos.slice(0, 64).flatMap(todo);
  if (data.status === null || typeof data.status === "string") next.status = clip(data.status, 512) ?? null;
  return next;
}

interface Entry {
  runId: string;
  seq: number;
  retired: string[];
  closed: boolean;
  value: PiRuntime;
  updated: number;
}

function storage() {
  // Do not leave a conversation cache on a remote browser after its tab closes.
  return isWeb ? sessionStorage : localStorage;
}

function readCache(): Map<string, Entry> {
  const entries = new Map<string, Entry>();
  try {
    const raw = storage().getItem(CACHE_KEY);
    if (!raw || raw.length > MAX_CACHE_CHARS) return entries;
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows)) return entries;
    for (const row of rows.slice(-MAX_SESSIONS)) {
      if (!object(row) || !id(row.sessionId) || !id(row.runId) || !object(row.value) ||
          typeof row.updated !== "number" || Math.abs(Date.now() - row.updated) > MAX_AGE) continue;
      entries.set(row.sessionId, {
        runId: row.runId,
        updated: row.updated,
        seq: typeof row.seq === "number" && Number.isSafeInteger(row.seq) ? row.seq : -1,
        retired: Array.isArray(row.retired) ? row.retired.slice(-32).filter(id) : [],
        closed: row.closed === true,
        value: merge({ jobs: [] }, row.value),
      });
    }
  } catch { /* unavailable storage or corrupt cache: start from live events */ }
  return entries;
}

/** Runtime updates are orthogonal to the streaming flag and transcript eviction.
 * Only authoritative engine events (not an optimistic send) can take ownership. */
export class PiRuntimeStore {
  private readonly entries = new Map<string, Entry>();
  // A new chat can receive extension events before get_state names the session.
  // Key by run, never workspace/active tab; never persist this prefix.
  private readonly pending = new Map<string, Entry>();
  // During revalidation, hide unconfirmed activity from the UI but keep the
  // snapshot available to a real progress event arriving ahead of the query.
  private readonly unverified = new WeakMap<Entry, PiRuntime>();
  private readonly listeners = new Set<() => void>();
  private saving = false;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  get(sessionId: string | null | undefined) {
    const entry = sessionId && this.entries.get(sessionId);
    return entry ? this.unverified.get(entry) ?? entry.value : undefined;
  }

  private changed() {
    for (const listener of this.listeners) listener();
    if (this.saving) return;
    this.saving = true;
    queueMicrotask(() => {
      this.saving = false;
      // Coalesce a batch into one bounded write. Summaries can contain tool
      // output. The parked control is live authority, not persisted UI state.
      const rows: string[] = [];
      let left = MAX_CACHE_CHARS - 2;
      for (const [sessionId, entry] of [...this.entries].reverse()) {
        const row = JSON.stringify({ sessionId, ...entry }, (key, v) =>
          key === "summary" || key === "parkedRunId" ? undefined : v);
        if (row.length + 1 > left) continue;
        left -= row.length + 1;
        rows.push(row);
      }
      try {
        storage().setItem(CACHE_KEY, "[" + rows.reverse().join(",") + "]");
      } catch { /* private mode/quota: the in-memory projection remains usable */ }
    });
  }

  private put(sessionId: string | null, entry: Entry) {
    const map = sessionId ? this.entries : this.pending;
    const key = sessionId || entry.runId;
    map.delete(key);
    map.set(key, entry);
    if (map.size > MAX_SESSIONS) {
      const oldest = [...map].find(([, e]) => !e.value.parkedRunId && !e.value.jobs.some(unfinished));
      map.delete(oldest?.[0] ?? map.keys().next().value!);
    }
    if (sessionId) this.changed();
  }

  forget(sessionId: string) {
    if (this.entries.delete(sessionId)) this.changed();
  }

  retired(sessionId: string | null, runId: string) {
    return !!sessionId && !!this.entries.get(sessionId)?.retired.includes(runId);
  }

  sessionFor(runId: string) {
    for (const [key, entry] of this.entries) if (entry.runId === runId) return key;
    return null;
  }

  bind(runId: string, sessionId: string) {
    const prefix = this.pending.get(runId);
    if (!prefix || !id(sessionId)) return;
    this.pending.delete(runId);
    const current = this.entries.get(sessionId);
    if (current?.retired.includes(runId) || (current?.runId === runId && current.seq >= prefix.seq)) return;
    if (!current) this.put(sessionId, prefix);
    else {
      const retired = current.runId === runId ? current.retired : [...current.retired, current.runId].slice(-32);
      const value = merge(inactive(current.value), { ...prefix.value });
      this.put(sessionId, { ...prefix, retired, value: { ...value, parkedRunId: prefix.value.parkedRunId } });
    }
  }

  close(runId: string) {
    const sessionId = this.sessionFor(runId);
    this.pending.delete(runId);
    if (!sessionId) return;
    const entry = this.entries.get(sessionId)!;
    if (!entry.closed) this.put(sessionId, { ...entry, closed: true, value: inactive(entry.value) });
  }

  /** False rejects a stale resume/turn before it can reopen the chat, too. */
  accept(sessionId: string | null, event: EngineEventPayload, settled = false): boolean {
    const { kind, runId, seq } = event;
    if (!id(runId) || (sessionId !== null && !id(sessionId))) return kind !== "pi_runtime";
    if (sessionId) this.bind(runId, sessionId);
    const prev = sessionId ? this.entries.get(sessionId) : this.pending.get(runId);
    const same = prev?.runId === runId;
    const data = object(event.data) ? event.data : {};
    if (prev?.retired.includes(runId)) return false;
    if (kind === "pi_runtime" && ((same && prev.closed) || (!same && prev && (settled || data.closed === true)))) return false;
    if (kind === "turn_resumed" && prev && (!same || prev.closed)) return false;
    const park = (kind === "done" && data.awaitingFollowup === true && !data.cancelled) ||
      (kind === "error" && event.awaitingFollowup === true);
    const runtime = kind === "pi_runtime";
    const resume = kind === "turn_resumed";
    const terminal = kind === "done" || kind === "error";
    if (!runtime && !resume && !park && !prev) return true;
    if (!runtime && !resume && !terminal &&
        (same || !["session", "launch", "message", "delta", "thinking"].includes(kind))) return true;
    if (same && seq <= prev.seq) return !runtime && !resume && !terminal;
    const retired = prev && !same ? [...prev.retired, prev.runId].slice(-32) : prev?.retired ?? [];
    let value = prev?.value ?? { jobs: [] };
    if (!same && prev) {
      // launch/session may precede the explicit continuedFrom handoff. A
      // parked process keeps its jobs until closed or handed to the new run.
      value = value.parkedRunId || (runtime && data.continuedFrom === prev.runId)
        ? { ...value, parkedRunId: undefined } : inactive(value);
    }
    if (runtime) value = merge(value, data);
    const closed = (same && prev.closed) || (runtime && data.closed === true) ||
      (kind === "error" && !park) || (terminal && data.cancelled === true);
    if (closed) value = inactive(value);
    else if (terminal || resume) value = { ...value, parkedRunId: park ? runId : undefined };
    this.put(sessionId, { runId, seq, retired, closed, value, updated: Date.now() });
    return true;
  }

  async restore() {
    const saved = readCache();
    for (const [key, entry] of saved) {
      if (this.entries.has(key)) continue;
      this.unverified.set(entry, inactive(entry.value));
      this.put(key, entry);
    }
    const before = new Map(this.entries);
    const ids = [...saved.values()].filter(e => !e.closed).map(e => e.runId);
    const [parked, live] = await Promise.all([
      ipc.piParkedRuns?.()?.catch(() => null),
      ids.length ? ipc.liveRuns?.(ids)?.catch((): string[] => []) : ([] as string[]),
    ]);
    // A lookup is only a snapshot at startup. Never roll back a live update,
    // a newer send, a close or a deletion while either request was in flight.
    for (const key of new Set([...saved.keys(), ...Object.keys(parked ?? {})])) {
      const entry = before.get(key);
      if (!id(key) || this.entries.get(key) !== entry || (entry && !this.unverified.has(entry))) continue;
      const waiting = parked?.[key];
      if (id(waiting) && !entry?.retired.includes(waiting)) {
        const same = entry?.runId === waiting;
        this.put(key, {
          runId: waiting, seq: same ? entry.seq : -1, updated: Date.now(), closed: false,
          retired: entry && !same ? [...entry.retired, entry.runId].slice(-32) : entry?.retired ?? [],
          value: { ...(same ? entry.value : this.get(key) ?? { jobs: [] }), parkedRunId: waiting },
        });
      } else if (entry) {
        const confirmed = !entry.closed && live?.includes(entry.runId);
        this.put(key, { ...entry, value: confirmed ? entry.value : inactive(entry.value) });
      }
    }
  }
}

export const piRuntime = new PiRuntimeStore();

export function usePiRuntime(sessionId: string | null | undefined): PiRuntime | undefined {
  return useSyncExternalStore(piRuntime.subscribe, () => piRuntime.get(sessionId));
}
