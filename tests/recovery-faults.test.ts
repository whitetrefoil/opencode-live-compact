import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { hashText, recoveryReference } from "../src/recovery/integrity.ts";
import { RecoveryStore, type PreserveInput, type RecoveryStoreOptions } from "../src/recovery/store.ts";

const payloadPath = (directory: string, item: PreserveInput) => join(directory, "recovery-v1", "sessions",
  `session-${hashText(item.identity.sessionID)}`, `${item.reference}.json`);

function plan(id: string, original = "Original result", sessionID = "session-a"): PreserveInput {
  const identity = { sessionID, messageID: id, partID: `${id}-part`, callID: `${id}-call`, tool: "read" };
  const sourceHash = hashText(original);
  const reference = recoveryReference(identity, sourceHash);
  return { identity, sourceHash, reference, original, checkpoint: `File read. Restore with ${reference}.` };
}

async function archive(t: TestContext, options: Partial<RecoveryStoreOptions> = {}) {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, "live-compact-faults-"));
  const stores: RecoveryStore[] = [];
  t.after(async () => {
    for (const store of stores) await store.close();
    assert.equal(dirname(await realpath(directory)), temp);
    await rm(directory, { recursive: true, force: true });
  });
  const create = () => {
    const store = new RecoveryStore({ directory, maxBytes: 100_000, ...options });
    stores.push(store);
    return store;
  };
  return { create, directory, databasePath: join(directory, "recovery-v1", "archive.sqlite") };
}

async function quarantineFile(directory: string, item: PreserveInput) {
  const root = join(directory, "recovery-v1", "quarantine");
  const incidents = await readdir(root);
  assert.equal(incidents.length, 1, "原文应整体进入一次隔离事故目录");
  const file = join(root, incidents[0]!, `session-${hashText(item.identity.sessionID)}`, `${item.reference}.json`);
  assert.equal(JSON.parse(await readFile(file, "utf8")), item.original);
  return file;
}

test("索引文件丢失时隔离已有原文而不是破坏性清扫", async t => {
  const { create, directory, databasePath } = await archive(t);
  const item = plan("lost-index");
  const store = create();
  assert.equal(await store.preserve(item), true);
  await store.close();
  await rm(databasePath);

  const restarted = create();
  assert.deepEqual(await restarted.list("session-a"), []);
  const preserved = await quarantineFile(directory, item);
  assert.ok(preserved.startsWith(join(directory, "recovery-v1", "quarantine")));
  await assert.rejects(readFile(payloadPath(directory, item)), { code: "ENOENT" });

  const fresh = plan("fresh-index");
  assert.equal(await restarted.preserve(fresh), true);
  await restarted.close();
  const third = create();
  assert.equal((await third.get("session-a", fresh.reference))?.original, fresh.original);
});

test("索引表为空而原文存在时隔离原文并禁止清扫", async t => {
  const { create, directory, databasePath } = await archive(t);
  const item = plan("empty-index");
  const store = create();
  assert.equal(await store.preserve(item), true);
  await store.close();
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare("DELETE FROM recovery").run();
  } finally {
    db.close();
  }

  const restarted = create();
  assert.deepEqual(await restarted.list("session-a"), []);
  await quarantineFile(directory, item);
  await assert.rejects(readFile(payloadPath(directory, item)), { code: "ENOENT" });
  // 隔离目录经过权限与结构校验后，后续打开仍可正常工作。
  await restarted.close();
  const reopened = create();
  assert.equal((await reopened.recall("session-a", item.reference)).status, "unavailable");
});

test("索引非空时仍清扫正常残留的未登记原文", async t => {
  const { create, directory } = await archive(t);
  const active = plan("active-index"), orphan = plan("orphan-index");
  const store = create();
  assert.equal(await store.preserve(active), true);
  await store.close();
  await writeFile(payloadPath(directory, orphan), JSON.stringify(orphan.original), { mode: 0o600 });
  const restarted = create();
  assert.equal((await restarted.get("session-a", active.reference))?.original, active.original);
  await assert.rejects(readFile(payloadPath(directory, orphan)), { code: "ENOENT" });
});

test("释放待提交计划只退役独占记录并保护已提交与共享记录", async t => {
  const { create, databasePath } = await archive(t);
  const store = create();
  const committed = plan("committed"), shared = plan("shared"), owned = plan("owned");
  assert.equal(await store.preserve(committed), true);
  assert.equal(await store.preserveBatch([shared, owned], "plan-a"), true);
  assert.equal(await store.preserveBatch([shared], "plan-b"), true);

  await store.releasePlan("plan-a");
  assert.equal((await store.get("session-a", committed.reference))?.active, true, "已提交记录不受释放影响");
  assert.equal((await store.get("session-a", shared.reference))?.active, true, "仍被其他计划共享的待提交记录保持活跃");
  assert.equal((await store.get("session-a", owned.reference))?.active, false, "独占待提交记录应被退役");

  assert.equal(await store.commitPlan("plan-b", [shared.reference]), true);
  const db = new DatabaseSync(databasePath);
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM recovery_pending WHERE reference = ?").get(shared.reference)!.count, 0);
  } finally {
    db.close();
  }
  await store.releasePlan("plan-a");
  await store.releasePlan("plan-b");
  assert.equal((await store.get("session-a", shared.reference))?.active, true, "提交后的共享记录保持受保护");
});

test("释放的待提交记录在容量压力下可回收而不永久占用容量", async t => {
  const failed = plan("aaaa", "x".repeat(2_048));
  const fresh1 = plan("bbbb", "x".repeat(2_048));
  const fresh2 = plan("cccc", "x".repeat(2_048));
  const size = Buffer.byteLength(JSON.stringify(failed));
  assert.equal(Buffer.byteLength(JSON.stringify(fresh1)), size);
  assert.equal(Buffer.byteLength(JSON.stringify(fresh2)), size);
  const { create, directory } = await archive(t, { maxBytes: 2 * size, maxRecords: 4 });
  const store = create();
  assert.equal(await store.preserveBatch([failed], "plan-failed"), true);
  await store.releasePlan("plan-failed");
  assert.equal((await store.get("session-a", failed.reference))?.active, false);
  assert.equal(await store.preserveBatch([fresh1, fresh2], "plan-fresh"), true);
  assert.equal(await store.get("session-a", failed.reference), undefined);
  await assert.rejects(readFile(payloadPath(directory, failed)), { code: "ENOENT" });
  assert.equal((await store.get("session-a", fresh1.reference))?.original, fresh1.original);
  assert.equal((await store.get("session-a", fresh2.reference))?.original, fresh2.original);
});

test("重启保留新鲜待提交记录，过期后只退役并仍可恢复原文", async t => {
  const { create, databasePath } = await archive(t);
  const item = plan("restart-pending");
  const store = create();
  assert.equal(await store.preserveBatch([item], "plan-restart"), true);
  await store.close();
  const reopened = create();
  assert.equal((await reopened.get("session-a", item.reference))?.active, true, "重启不应误清理仍在租约内的待提交记录");
  await reopened.close();
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare("UPDATE recovery_pending SET created_at = 0 WHERE plan_id = 'plan-restart'").run();
  } finally {
    db.close();
  }
  const expired = create();
  const lookup = await expired.recall("session-a", item.reference);
  assert.equal(lookup.status, "ok");
  const record = await expired.get("session-a", item.reference);
  assert.equal(record?.active, false, "超过租约的待提交记录应退役以释放容量");
  assert.equal(record?.original, item.original, "退役后原文仍可恢复而不是被删除");
});

test("过期待提交记录自动退役而新鲜共享归属与重试刷新仍受保护", async t => {
  const { create, databasePath } = await archive(t);
  const store = create();
  const shared = plan("shared-stale"), stale = plan("stale-only"), retried = plan("retried-plan");
  assert.equal(await store.preserveBatch([shared, stale], "plan-old"), true);
  assert.equal(await store.preserveBatch([shared], "plan-new"), true);
  assert.equal(await store.preserveBatch([retried], "plan-retry"), true);
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare("UPDATE recovery_pending SET created_at = 0 WHERE plan_id = 'plan-old' OR plan_id = 'plan-retry'").run();
  } finally {
    db.close();
  }
  assert.equal(await store.preserveBatch([retried], "plan-retry"), true, "重试应刷新待提交租约");
  await store.reconcile("session-a", new Set(), new Set());
  assert.equal((await store.get("session-a", shared.reference))?.active, true, "新鲜共享归属应继续保护记录");
  assert.equal((await store.get("session-a", retried.reference))?.active, true, "重试后的记录不应被过期清理退役");
  assert.equal((await store.get("session-a", stale.reference))?.active, false, "仅有过期归属的记录应退役");
  await store.releasePlan("plan-new");
  assert.equal((await store.get("session-a", shared.reference))?.active, false);
  const check = new DatabaseSync(databasePath);
  try {
    assert.equal(check.prepare("SELECT COUNT(*) AS count FROM recovery_pending WHERE plan_id = 'plan-old'").get()!.count, 0);
  } finally {
    check.close();
  }
});

test("容量不足且过期待提交与新增混合重试失败后，旧记录仍被退役可回收", async t => {
  const stale = plan("aaaa", "x".repeat(2_048));
  const fresh = plan("bbbb", "x".repeat(2_048));
  const size = Buffer.byteLength(JSON.stringify(stale));
  assert.equal(Buffer.byteLength(JSON.stringify(fresh)), size);
  const { create, databasePath } = await archive(t, { maxBytes: size, maxRecords: 4 });
  const store = create();
  assert.equal(await store.preserveBatch([stale], "plan-old"), true);
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare("UPDATE recovery_pending SET created_at = 0 WHERE plan_id = 'plan-old'").run();
  } finally {
    db.close();
  }
  assert.equal(await store.preserveBatch([stale, fresh], "plan-new"), false, "容量不足时整批应被拒绝");
  assert.equal((await store.get("session-a", stale.reference))?.active, false, "失败提交后过期记录不能永久活跃");
  const check = new DatabaseSync(databasePath);
  try {
    assert.equal(check.prepare("SELECT COUNT(*) AS count FROM recovery_pending WHERE reference = ?").get(stale.reference)!.count, 0);
  } finally {
    check.close();
  }
  assert.equal(await store.preserveBatch([fresh], "plan-fresh"), true, "退役后的旧记录可在后续容量压力下回收");
  assert.equal(await store.get("session-a", stale.reference), undefined);
  assert.equal((await store.get("session-a", fresh.reference))?.active, true);
});

test("提交计划校验全部期望引用的归属，拒绝过期或他计划占用且不产生部分提交", async t => {
  const { create, databasePath } = await archive(t);
  const store = create();
  const reused = plan("reused"), expired = plan("expired"), partial = plan("partial");
  const committed = plan("committed"), missing = plan("missing"), submitted = plan("submitted");
  assert.equal(await store.preserveBatch([reused], "plan-a"), true);
  await store.releasePlan("plan-a");
  assert.equal(await store.preserveBatch([reused], "plan-b"), true);
  assert.equal(await store.commitPlan("plan-a", [reused.reference]), false, "A 已释放，不能提交由 B 占用的引用");
  assert.equal((await store.get("session-a", reused.reference))?.active, true);
  await store.releasePlan("plan-b");
  assert.equal((await store.get("session-a", reused.reference))?.active, false);

  assert.equal(await store.preserveBatch([expired], "plan-expired"), true);
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare("UPDATE recovery_pending SET created_at = 0 WHERE plan_id = 'plan-expired'").run();
  } finally {
    db.close();
  }
  assert.equal(await store.commitPlan("plan-expired", [expired.reference]), false, "过期待提交归属不可用于提交");

  assert.equal(await store.preserve(committed), true);
  assert.equal(await store.preserveBatch([partial], "plan-partial"), true);
  assert.equal(await store.commitPlan("plan-partial", [partial.reference, missing.reference]), false, "任一期望引用缺失都应整体失败");
  assert.equal((await store.get("session-a", partial.reference))?.active, true);
  await store.releasePlan("plan-partial");
  assert.equal((await store.get("session-a", partial.reference))?.active, false, "失败提交不应改变原待提交归属");
  assert.equal(await store.preserveBatch([submitted], "plan-submit"), true);
  assert.equal(await store.commitPlan("plan-submit", [submitted.reference, committed.reference]), true, "当前计划归属与已提交引用可共同提交");
  await store.releasePlan("plan-submit");
  assert.equal((await store.get("session-a", submitted.reference))?.active, true, "提交后的引用不再被计划释放退役");
  assert.equal((await store.get("session-a", committed.reference))?.active, true, "已提交引用保持受保护");
});

test("reconcile 清理待提交归属限定当前会话，外部引用不影响其他会话", async t => {
  const { create } = await archive(t);
  const store = create();
  const own = plan("own", "Own original", "session-a");
  const foreign = plan("foreign", "Foreign original", "session-b");
  assert.equal(await store.preserveBatch([own], "plan-a"), true);
  assert.equal(await store.preserveBatch([foreign], "plan-b"), true);
  await store.reconcile("session-b", new Set([own.reference]), new Set());
  assert.equal((await store.get("session-b", foreign.reference))?.active, true);
  await store.releasePlan("plan-a");
  assert.equal((await store.get("session-a", own.reference))?.active, false, "外部引用不能清除其他会话的待提交归属");
  await store.releasePlan("plan-b");
  assert.equal((await store.get("session-b", foreign.reference))?.active, false);
});
