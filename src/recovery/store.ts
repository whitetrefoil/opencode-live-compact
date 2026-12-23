import { DatabaseSync } from "node:sqlite";
import { hashText, isRecoveryReference, recoveryReference, type RecoveryIdentity } from "./integrity.ts";
import { existingPrivateArchivePath, privateArchivePath } from "./private-directory.ts";
import { RecoveryPayloads } from "./payloads.ts";

export interface RecoveryStoreOptions {
  readonly directory: string;
  readonly maxBytes?: number;
  readonly maxRecordBytes?: number;
  readonly maxRecords?: number;
  readonly retentionMs?: number;
  readonly pendingLeaseMs?: number;
}

export interface PreserveInput {
  readonly identity: RecoveryIdentity;
  readonly reference: string;
  readonly sourceHash: string;
  readonly checkpoint: string;
  readonly original: string;
}

export interface RecoveryPlan extends Omit<PreserveInput, "original"> {
  readonly version: 1;
  readonly active: boolean;
}

export interface RecoveryRecord extends RecoveryPlan {
  readonly original: string;
}

export type RecallLookup =
  | { status: "ok"; record: RecoveryRecord }
  | { status: "unavailable"; reason: "missing" | "expired" | "unreadable" | "storage-unavailable" };

export interface SessionUsage {
  readonly records: number;
  readonly bytes: number;
  /** 未退役记录数，包含尚未提交的待提交记录。 */
  readonly active: number;
  /** 尚未正式提交且受租约保护的活跃记录数。 */
  readonly pending: number;
  readonly retired: number;
  readonly limits: {
    readonly maxBytes: number;
    readonly maxRecords: number;
    readonly maxRecordBytes: number;
    readonly retentionMs: number;
  };
}

export interface SessionScanOptions {
  readonly after?: number;
  readonly maxRecords: number;
  readonly maxBytes: number;
}

export interface SessionScanItem {
  readonly rowid: number;
  readonly bytes: number;
  readonly record?: RecoveryRecord;
}

export interface SessionScanSummary {
  readonly scannedRecords: number;
  readonly scannedBytes: number;
  readonly lastRowid: number | null;
  readonly more: boolean;
  readonly skipped: number;
}

const planColumns = "session_id, reference, identity, source_hash, checkpoint, checkpoint_hash, retired_at";
type Row = Record<string, unknown>;

function parse(value: unknown): unknown {
  if (typeof value !== "string") return undefined;
  try { return JSON.parse(value); } catch { return undefined; }
}

function decodePlan(row: Row): RecoveryPlan | undefined {
  const identity = parse(row.identity) as RecoveryIdentity | undefined;
  const checkpoint = parse(row.checkpoint);
  if (!identity || identity.sessionID !== row.session_id ||
      typeof identity.messageID !== "string" || typeof identity.partID !== "string" ||
      typeof identity.callID !== "string" || typeof identity.tool !== "string" ||
      typeof row.reference !== "string" || typeof row.source_hash !== "string" || typeof checkpoint !== "string" ||
      recoveryReference(identity, row.source_hash) !== row.reference || hashText(checkpoint) !== row.checkpoint_hash) {
    return undefined;
  }
  return {
    version: 1,
    identity,
    reference: row.reference,
    sourceHash: row.source_hash,
    checkpoint,
    active: row.retired_at === null,
  };
}

function decodeRecord(row: Row | undefined, payloads: RecoveryPayloads): RecoveryRecord | undefined {
  if (!row) return undefined;
  const plan = decodePlan(row);
  const original = parse(row.external === 1 && plan ? payloads.read(plan.identity.sessionID, plan.reference, Number(row.bytes)) : row.original);
  if (!plan || typeof original !== "string" || hashText(original) !== plan.sourceHash) return undefined;
  return { ...plan, original };
}

function boundedInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${label} must be a non-negative safe integer`);
  return value;
}

function transaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* Preserve the original error. */ }
    throw error;
  }
}

export class RecoveryStore {
  private connection: Promise<DatabaseSync> | undefined;
  private payloads: RecoveryPayloads | undefined;
  private needsSweep = false;
  private closed = false;
  private readonly directory: string;
  private readonly maxBytes: number;
  private readonly maxRecordBytes: number;
  private readonly maxRecords: number;
  private readonly retentionMs: number;
  private readonly pendingLeaseMs: number;

  constructor(options: RecoveryStoreOptions) {
    this.directory = options.directory;
    this.maxBytes = boundedInteger(options.maxBytes ?? 256 * 1024 * 1024, "maxBytes");
    this.maxRecordBytes = boundedInteger(options.maxRecordBytes ?? 512 * 1024, "maxRecordBytes");
    this.maxRecords = boundedInteger(options.maxRecords ?? 2_000, "maxRecords");
    this.retentionMs = boundedInteger(options.retentionMs ?? 7 * 24 * 60 * 60 * 1_000, "retentionMs");
    this.pendingLeaseMs = boundedInteger(options.pendingLeaseMs ?? 10 * 60 * 1_000, "pendingLeaseMs");
  }

  async preserve(input: PreserveInput): Promise<boolean> {
    return this.preserveBatch([input]);
  }

  /** Preserve the complete admitted batch in one durable transaction, or preserve none. */
  async preserveBatch(inputs: readonly PreserveInput[], planID?: string): Promise<boolean> {
    if (!inputs.length || (planID !== undefined && !planID)) return false;
    const unique = new Map<string, PreserveInput>();
    for (const input of inputs) {
      if (hashText(input.original) !== input.sourceHash ||
          recoveryReference(input.identity, input.sourceHash) !== input.reference ||
          !input.checkpoint.includes(input.reference)) return false;
      const previous = unique.get(input.reference);
      if (previous && (previous.original !== input.original || previous.checkpoint !== input.checkpoint)) return false;
      unique.set(input.reference, input);
    }
    const db = await this.database();
    if (this.needsSweep) {
      transaction(db, () => this.safeSweep(db));
      this.needsSweep = false;
    }
    try { return transaction(db, () => {
      const now = Date.now();
      const lookup = db.prepare(`SELECT ${planColumns}, original, external, bytes FROM recovery WHERE reference = ?`);
      const pendingLookup = db.prepare("SELECT 1 FROM recovery_pending WHERE reference = ? LIMIT 1");
      const additions: { input: PreserveInput; bytes: number }[] = [];
      const reactivate: string[] = [];
      // 新记录先挂到计划上；已提交记录保持独立，计划失败时不会误伤共享引用。
      const pendingOwned: string[] = [];
      const committed: string[] = [];
      let totalBytes = 0;
      for (const input of unique.values()) {
        const previous = lookup.get(input.reference);
        if (previous) {
          const valid = decodeRecord(previous, this.payloads!);
          if (!valid || valid.checkpoint !== input.checkpoint || valid.original !== input.original) return false;
          if (!valid.active) {
            reactivate.push(input.reference);
            if (planID) pendingOwned.push(input.reference);
          } else if (planID) {
            if (pendingLookup.get(input.reference)) pendingOwned.push(input.reference);
          } else {
            committed.push(input.reference);
          }
        } else {
          const bytes = Buffer.byteLength(JSON.stringify(input));
          if (bytes > this.maxRecordBytes) return false;
          additions.push({ input, bytes });
          if (planID) pendingOwned.push(input.reference);
          totalBytes += bytes;
        }
      }
      if (totalBytes > this.maxBytes || additions.length > this.maxRecords) return false;
      // Incoming references stay pinned even if this batch reactivates a retired
      // record. The same SQLite write lock coordinates all sessions and processes.
      const retained = new Set(unique.keys());
      if (!this.prune(db, now, retained, totalBytes, additions.length)) return false;
      const insert = db.prepare(`INSERT INTO recovery (session_id, reference, identity, source_hash, checkpoint, checkpoint_hash, original, bytes, external)
        VALUES (?, ?, ?, ?, ?, ?, 'null', ?, 1)`);
      for (const { input, bytes } of additions) {
        this.payloads!.write(input.identity.sessionID, input.reference, input.original);
        insert.run(input.identity.sessionID, input.reference,
          JSON.stringify(input.identity), input.sourceHash, JSON.stringify(input.checkpoint), hashText(input.checkpoint), bytes);
      }
      const activate = db.prepare("UPDATE recovery SET retired_at = NULL WHERE reference = ?");
      for (const reference of [...reactivate, ...pendingOwned, ...committed]) activate.run(reference);
      const clearPending = db.prepare("DELETE FROM recovery_pending WHERE reference = ?");
      for (const reference of [...reactivate, ...committed]) clearPending.run(reference);
      const attach = db.prepare(`INSERT INTO recovery_pending (plan_id, reference, created_at) VALUES (?, ?, ?)
        ON CONFLICT(plan_id, reference) DO UPDATE SET created_at = excluded.created_at`);
      for (const reference of pendingOwned) attach.run(planID!, reference, now);
      return true;
    }); } catch (error) {
      // A rolled-back batch may already have durable payloads. Reclaim only
      // uncommitted files under the same global lock, before another admission.
      this.needsSweep = true;
      try { transaction(db, () => this.safeSweep(db)); this.needsSweep = false; } catch { /* Retry before the next write. */ }
      throw error;
    }
  }

  async list(sessionID: string): Promise<readonly RecoveryPlan[]> {
    const db = await this.database();
    const plans: RecoveryPlan[] = [];
    for (const row of db.prepare(`SELECT ${planColumns} FROM recovery WHERE session_id = ? ORDER BY rowid`).all(sessionID)) {
      const plan = decodePlan(row);
      if (plan) plans.push(plan);
    }
    return plans;
  }

  async get(sessionID: string, reference: string): Promise<RecoveryRecord | undefined> {
    return (await this.getBatch(sessionID, [reference]))[0];
  }

  /** Scope every lookup to the caller; never disclose another session's records. */
  async recall(sessionID: string, reference: string): Promise<RecallLookup> {
    if (!isRecoveryReference(reference)) return { status: "unavailable", reason: "missing" };
    try {
      const db = await this.database();
      return transaction(db, () => {
        const row = db.prepare(`SELECT ${planColumns}, original, external, bytes FROM recovery WHERE session_id = ? AND reference = ?`).get(sessionID, reference);
        if (row) {
          const record = decodeRecord(row, this.payloads!);
          return record ? { status: "ok", record } : { status: "unavailable", reason: "unreadable" };
        }
        const expired = db.prepare("SELECT 1 FROM recovery_expired WHERE session_id = ? AND reference = ?").get(sessionID, reference);
        return { status: "unavailable", reason: expired ? "expired" : "missing" };
      });
    } catch {
      return { status: "unavailable", reason: "storage-unavailable" };
    }
  }

  /** Read a bounded replacement batch under one lock; validate every payload afresh. */
  async getBatch(sessionID: string, references: readonly string[]): Promise<(RecoveryRecord | undefined)[]> {
    const requested = references.map(reference => isRecoveryReference(reference) ? reference : undefined);
    if (!requested.some(reference => reference !== undefined)) return requested.map(() => undefined);
    const db = await this.database();
    return transaction(db, () => {
      const lookup = db.prepare(`SELECT ${planColumns}, original, external, bytes FROM recovery WHERE session_id = ? AND reference = ?`);
      return requested.map(reference => reference === undefined ? undefined :
        decodeRecord(lookup.get(sessionID, reference), this.payloads!));
    });
  }

  /** Validate the payload once before reusing a durable plan in a new runtime. */
  async verify(plan: RecoveryPlan): Promise<boolean> {
    const record = await this.get(plan.identity.sessionID, plan.reference);
    return record?.active === true && record.sourceHash === plan.sourceHash && record.checkpoint === plan.checkpoint;
  }

  /** 只读查询当前会话的归档用量与配置限额，不创建目录、不迁移、不清理，也不暴露其他会话。 */
  async sessionUsage(sessionID: string): Promise<SessionUsage> {
    if (this.closed) throw new Error("Recovery store is closed");
    const limits = { maxBytes: this.maxBytes, maxRecords: this.maxRecords,
      maxRecordBytes: this.maxRecordBytes, retentionMs: this.retentionMs };
    const empty: SessionUsage = { records: 0, bytes: 0, active: 0, pending: 0, retired: 0, limits };
    let db: DatabaseSync | undefined;
    let ownConnection = false;
    if (this.connection) {
      db = await this.connection;
    } else {
      const path = await existingPrivateArchivePath(this.directory);
      if (!path) return empty;
      db = new DatabaseSync(path, { readOnly: true });
      ownConnection = true;
    }
    try {
      const recovery = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'recovery'").get();
      if (!recovery) return empty;
      const totals = db.prepare(`SELECT COUNT(*) AS records, COALESCE(SUM(bytes), 0) AS bytes,
        COALESCE(SUM(CASE WHEN retired_at IS NULL THEN 1 ELSE 0 END), 0) AS active,
        COALESCE(SUM(CASE WHEN retired_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS retired
        FROM recovery WHERE session_id = ?`).get(sessionID) as Record<string, unknown>;
      const pendingTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'recovery_pending'").get();
      const cutoff = Date.now() - this.pendingLeaseMs;
      // 只读统计有效租约；不清理过期 pending 行，避免把仍有待提交记录的对象当成已提交。
      const pending = pendingTable ? db.prepare(`SELECT COUNT(*) AS count FROM recovery r
        WHERE r.session_id = ? AND r.retired_at IS NULL AND EXISTS (
          SELECT 1 FROM recovery_pending p WHERE p.reference = r.reference AND p.created_at > ?
        )`).get(sessionID, cutoff) as Record<string, unknown> : undefined;
      return {
        records: Number(totals.records ?? 0),
        bytes: Number(totals.bytes ?? 0),
        active: Number(totals.active ?? 0),
        pending: Number(pending?.count ?? 0),
        retired: Number(totals.retired ?? 0),
        limits,
      };
    } finally {
      if (ownConnection) db.close();
    }
  }

  /**
   * 仅扫描当前会话中已提交且活跃的归档，按 rowid 分页并限制读取条数与字节。
   * 单条记录仍通过 decodeRecord 校验完整性、权限及会话身份；坏记录跳过。
   * 未打开连接时走只读校验路径，避免 status/find 首次调用创建目录或触发隔离清扫。
   */
  async scanSession(
    sessionID: string,
    options: SessionScanOptions,
    visit: (item: SessionScanItem) => boolean,
  ): Promise<SessionScanSummary> {
    if (!Number.isSafeInteger(options.maxRecords) || options.maxRecords < 1 ||
        !Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0 ||
        (options.after !== undefined && (!Number.isSafeInteger(options.after) || options.after < 0))) {
      throw new RangeError("Invalid recovery scan bounds");
    }
    if (this.closed) throw new Error("Recovery store is closed");
    const empty: SessionScanSummary = { scannedRecords: 0, scannedBytes: 0, lastRowid: null, more: false, skipped: 0 };
    if (this.connection) {
      const db = await this.connection;
      return this.scanSessionWith(db, this.payloads!, sessionID, options, visit);
    }
    const path = await existingPrivateArchivePath(this.directory);
    if (!path) return empty;
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return this.scanSessionWith(db, new RecoveryPayloads(path), sessionID, options, visit);
    } finally {
      db.close();
    }
  }

  private scanSessionWith(
    db: DatabaseSync,
    payloads: RecoveryPayloads,
    sessionID: string,
    options: SessionScanOptions,
    visit: (item: SessionScanItem) => boolean,
  ): SessionScanSummary {
    const columns = db.prepare("PRAGMA table_info(recovery)").all();
    if (!columns.length) return { scannedRecords: 0, scannedBytes: 0, lastRowid: null, more: false, skipped: 0 };
    const names = new Set(columns.map(column => String(column.name)));
    const hasPending = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'recovery_pending'").get());
    const retired = names.has("retired_at") ? "r.retired_at" : "NULL";
    const external = names.has("external") ? "r.external" : "0";
    const active = names.has("retired_at") ? "r.retired_at IS NULL" : "1 = 1";
    const pending = hasPending ? "AND NOT EXISTS (SELECT 1 FROM recovery_pending p WHERE p.reference = r.reference)" : "";
    const rows = db.prepare(`SELECT r.rowid AS rowid, r.session_id, r.reference, r.identity, r.source_hash,
      r.checkpoint, r.checkpoint_hash, ${retired} AS retired_at, r.original, ${external} AS external, r.bytes
      FROM recovery r
      WHERE r.session_id = ? AND r.rowid > ? AND ${active} ${pending}
      ORDER BY r.rowid LIMIT ?`).all(sessionID, options.after ?? -1, options.maxRecords + 1);
    let scannedRecords = 0, scannedBytes = 0, skipped = 0;
    let lastRowid: number | null = null;
    for (const row of rows) {
      if (scannedRecords >= options.maxRecords) break;
      const rowid = Number(row.rowid);
      if (!Number.isSafeInteger(rowid) || rowid < 0) { skipped++; continue; }
      const rawBytes = Number(row.bytes);
      if (!Number.isSafeInteger(rawBytes) || rawBytes < 0 || rawBytes > options.maxBytes) {
        // 异常或超出单条预算的记录无法安全读取，按坏记录跳过并推进游标。
        scannedRecords++;
        lastRowid = rowid;
        skipped++;
        continue;
      }
      if (scannedRecords > 0 && scannedBytes + rawBytes > options.maxBytes) break;
      let record: RecoveryRecord | undefined;
      try { record = decodeRecord(row, payloads); } catch { record = undefined; }
      scannedRecords++;
      scannedBytes += rawBytes;
      lastRowid = rowid;
      if (!record) { skipped++; continue; }
      if (!visit({ rowid, bytes: rawBytes, record })) break;
    }
    return { scannedRecords, scannedBytes, lastRowid, more: rows.length > scannedRecords, skipped };
  }

  /**
   * 确认计划已应用：事务内校验全部期望引用都存在、活跃，且要么归属当前有效计划，
   * 要么已正式提交；任一不满足则不做修改并返回 false。
   */
  async commitPlan(planID: string, references: readonly string[]): Promise<boolean> {
    if (!planID || !references.length) return false;
    const expected = [...new Set(references)];
    const db = await this.database();
    const cutoff = Date.now() - this.pendingLeaseMs;
    return transaction(db, () => {
      const stored = db.prepare("SELECT retired_at FROM recovery WHERE reference = ?");
      const owners = db.prepare("SELECT plan_id, created_at FROM recovery_pending WHERE reference = ?");
      for (const reference of expected) {
        const row = stored.get(reference);
        if (!row || row.retired_at !== null) return false;
        const pending = owners.all(reference);
        if (!pending.length) continue;
        if (!pending.some(owner => owner.plan_id === planID && Number(owner.created_at) > cutoff)) return false;
      }
      const clear = db.prepare("DELETE FROM recovery_pending WHERE reference = ?");
      const activate = db.prepare("UPDATE recovery SET retired_at = NULL WHERE reference = ?");
      for (const reference of expected) {
        clear.run(reference);
        activate.run(reference);
      }
      return true;
    });
  }

  /** 确定计划未应用时释放其独占的待提交记录；共享或已提交记录不受影响。 */
  async releasePlan(planID: string): Promise<void> {
    if (!planID) return;
    const db = await this.database();
    const now = Date.now();
    transaction(db, () => {
      const references = db.prepare("SELECT DISTINCT reference FROM recovery_pending WHERE plan_id = ?").all(planID)
        .map(row => String(row.reference));
      if (!references.length) return;
      db.prepare("DELETE FROM recovery_pending WHERE plan_id = ?").run(planID);
      const stillPending = db.prepare("SELECT 1 FROM recovery_pending WHERE reference = ? LIMIT 1");
      const retire = db.prepare("UPDATE recovery SET retired_at = ? WHERE reference = ? AND retired_at IS NULL");
      for (const reference of references) {
        if (!stillPending.get(reference)) retire.run(now, reference);
      }
      this.prune(db, now);
    });
  }

  /** Pass complete history and only the plans observed when that history was captured. */
  async reconcile(sessionID: string, activeReferences: ReadonlySet<string>, observedReferences: ReadonlySet<string>): Promise<void> {
    const db = await this.database();
    const now = Date.now();
    transaction(db, () => {
      const reactivate = db.prepare("UPDATE recovery SET retired_at = NULL WHERE session_id = ? AND reference = ? AND retired_at IS NOT NULL");
      const retire = db.prepare("UPDATE recovery SET retired_at = ? WHERE session_id = ? AND reference = ? AND retired_at IS NULL");
      const clearPending = db.prepare(`DELETE FROM recovery_pending WHERE reference = ?
        AND reference IN (SELECT reference FROM recovery WHERE session_id = ?)`);
      for (const reference of activeReferences) {
        reactivate.run(sessionID, reference);
        // 历史中出现引用即视为已提交，避免后续计划释放时误退役；仅限当前会话。
        clearPending.run(reference, sessionID);
      }
      for (const reference of observedReferences) {
        if (!activeReferences.has(reference)) {
          retire.run(now, sessionID, reference);
          clearPending.run(reference, sessionID);
        }
      }
      this.prune(db, now);
    });
  }

  async deleteSession(sessionID: string): Promise<void> {
    const db = await this.database();
    transaction(db, () => {
      const clearPending = db.prepare("DELETE FROM recovery_pending WHERE reference = ?");
      for (const row of db.prepare("SELECT reference, external FROM recovery WHERE session_id = ?").all(sessionID)) {
        clearPending.run(String(row.reference));
        if (row.external === 1) this.payloads!.remove(sessionID, String(row.reference));
      }
      db.prepare("DELETE FROM recovery WHERE session_id = ?").run(sessionID);
      db.prepare("DELETE FROM recovery_expired WHERE session_id = ?").run(sessionID);
      this.safeSweep(db);
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const db = await this.connection?.catch(() => undefined);
    db?.close();
    this.connection = undefined;
  }

  private expirePending(db: DatabaseSync, now: number): void {
    const cutoff = now - this.pendingLeaseMs;
    // 只退役没有任何新鲜归属的过期待提交记录；被其他计划共享的记录继续受保护。
    const stale = db.prepare(`SELECT DISTINCT p.reference FROM recovery_pending p
      WHERE p.created_at <= ? AND NOT EXISTS (
        SELECT 1 FROM recovery_pending q WHERE q.reference = p.reference AND q.created_at > ?
      )`).all(cutoff, cutoff);
    db.prepare("DELETE FROM recovery_pending WHERE created_at <= ?").run(cutoff);
    const retire = db.prepare("UPDATE recovery SET retired_at = ? WHERE reference = ? AND retired_at IS NULL");
    for (const row of stale) retire.run(now, String(row.reference));
    db.prepare("DELETE FROM recovery_pending WHERE reference NOT IN (SELECT reference FROM recovery)").run();
  }

  private prune(db: DatabaseSync, now: number, retained: ReadonlySet<string> = new Set(), incomingBytes = 0, incomingCount = 0): boolean {
    this.expirePending(db, now);
    const usage = db.prepare("SELECT COALESCE(SUM(bytes), 0) AS bytes, COUNT(*) AS count FROM recovery").get() as
      { bytes: number; count: number };
    let bytes = usage.bytes + incomingBytes, count = usage.count + incomingCount;
    const pressure = bytes > this.maxBytes || count > this.maxRecords;
    const targetBytes = Math.floor(this.maxBytes * 0.8), targetCount = Math.floor(this.maxRecords * 0.8);
    const remove = db.prepare("DELETE FROM recovery WHERE reference = ?");
    const clearPending = db.prepare("DELETE FROM recovery_pending WHERE reference = ?");
    // rowid records insertion age, independent of reads and retirement order.
    for (const row of db.prepare("SELECT session_id, reference, bytes, external, retired_at FROM recovery WHERE retired_at IS NOT NULL ORDER BY rowid").all()) {
      if (retained.has(String(row.reference))) continue;
      const expired = Number(row.retired_at) <= now - this.retentionMs;
      const needed = pressure && (bytes > targetBytes || (count > this.maxRecords && count > targetCount));
      if (!expired && !needed) continue;
      if (row.external === 1) this.payloads!.remove(String(row.session_id), String(row.reference));
      db.prepare("INSERT OR REPLACE INTO recovery_expired (session_id, reference) VALUES (?, ?)").run(String(row.session_id), String(row.reference));
      clearPending.run(String(row.reference));
      remove.run(String(row.reference));
      bytes -= Number(row.bytes);
      count--;
    }
    // Bounded, content-free tombstones explain recent expiry across restarts.
    // Once an old tombstone is evicted, recall conservatively reports missing.
    db.prepare("DELETE FROM recovery_expired WHERE rowid NOT IN (SELECT rowid FROM recovery_expired ORDER BY rowid DESC LIMIT ?)").run(this.maxRecords);
    return bytes <= this.maxBytes && count <= this.maxRecords;
  }

  private sweep(db: DatabaseSync): void {
    const known = new Set(db.prepare("SELECT session_id, reference FROM recovery WHERE external = 1").all()
      .map(row => this.payloads!.key(String(row.session_id), String(row.reference))));
    this.payloads!.sweep(known);
  }

  /** 索引为空且已有原文时先隔离副本，禁止把索引丢失误当成可清理的孤儿文件。 */
  private safeSweep(db: DatabaseSync): void {
    const indexed = db.prepare("SELECT 1 FROM recovery LIMIT 1").get();
    if (!indexed) this.payloads!.quarantineExisting();
    this.sweep(db);
  }

  private database(): Promise<DatabaseSync> {
    if (this.closed) return Promise.reject(new Error("Recovery store is closed"));
    this.connection ??= this.openDatabase().catch((error: unknown) => {
      this.connection = undefined;
      throw error;
    });
    return this.connection;
  }

  private async openDatabase(): Promise<DatabaseSync> {
    const path = await privateArchivePath(this.directory);
    const db = new DatabaseSync(path);
    this.payloads = new RecoveryPayloads(path);
    try {
      db.exec(`
        PRAGMA busy_timeout = 25;
        PRAGMA auto_vacuum = FULL;
        PRAGMA secure_delete = ON;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS recovery (
          reference TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          identity TEXT NOT NULL,
          source_hash TEXT NOT NULL,
          checkpoint TEXT NOT NULL,
          checkpoint_hash TEXT NOT NULL,
          original TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          retired_at INTEGER,
          external INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE TABLE IF NOT EXISTS recovery_expired (
          session_id TEXT NOT NULL,
          reference TEXT NOT NULL,
          PRIMARY KEY (session_id, reference)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS recovery_pending (
          plan_id TEXT NOT NULL,
          reference TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (plan_id, reference)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS recovery_session ON recovery (session_id);
        CREATE INDEX IF NOT EXISTS recovery_expiry ON recovery (retired_at) WHERE retired_at IS NOT NULL;
        CREATE INDEX IF NOT EXISTS recovery_pending_reference ON recovery_pending (reference);
        CREATE INDEX IF NOT EXISTS recovery_pending_age ON recovery_pending (created_at);
      `);
      transaction(db, () => {
        const columns = db.prepare("PRAGMA table_info(recovery)").all();
        if (!columns.some(column => column.name === "external")) db.exec("ALTER TABLE recovery ADD COLUMN external INTEGER NOT NULL DEFAULT 0");
        // Inline rows remain authoritative after a crash during migration.
        // Remove any partial uncommitted files before trying those writes again.
        this.safeSweep(db);
        const migrated = db.prepare("UPDATE recovery SET original = 'null', external = 1 WHERE reference = ?");
        for (const row of db.prepare(`SELECT ${planColumns}, original, external, bytes FROM recovery WHERE external = 0 ORDER BY rowid`).all()) {
          const record = decodeRecord(row, this.payloads!);
          if (!record) continue;
          this.payloads!.write(record.identity.sessionID, record.reference, record.original);
          migrated.run(record.reference);
        }
        this.safeSweep(db);
        this.prune(db, Date.now());
      });
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }
}
