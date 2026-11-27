"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { indexedDB, IDBKeyRange } = require("fake-indexeddb");

function loadFanqieDB() {
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  const start = html.indexOf("class FanqieDB {");
  const end = html.indexOf("/*__END_DATA_STORE__*/", start);
  assert.notEqual(start, -1, "FanqieDB source anchor is missing");
  assert.notEqual(end, -1, "FanqieDB end anchor is missing");
  const context = vm.createContext({ structuredClone, indexedDB, IDBKeyRange, Date, console });
  vm.runInContext(html.slice(start, end) + "\nthis.FanqieDB = FanqieDB;", context);
  return context.FanqieDB;
}

async function openTestDB(name = "fanqie-test-" + Math.random().toString(36).slice(2), overrides = {}) {
  const FanqieDB = loadFanqieDB();
  const db = new FanqieDB({
    dbName: name,
    indexedDB,
    BroadcastChannel: class {
      postMessage() {}
      close() {}
    },
    normalize: draft => draft,
    defaultArchive: () => ({
      ver: 2,
      settings: {},
      tasks: [],
      sessions: [],
      handoffReceipts: [],
      cycle: 0
    }),
    ...overrides
  });
  await db.open();
  return db;
}

function focusDone(id, minutes, taskId = null) {
  const startTs = Date.now() - minutes * 60000;
  return {
    id,
    ts: Date.now(),
    startTs,
    day: "2026-11-27",
    hour: 10,
    type: "focus",
    minutes,
    status: "done",
    taskId,
    taskTitle: taskId || null
  };
}

function restAbort(id, minutes) {
  return {
    id,
    ts: Date.now(),
    startTs: Date.now() - minutes * 60000,
    day: "2026-11-27",
    hour: 10,
    type: "short",
    minutes,
    status: "abort",
    reason: "跳过"
  };
}

function breakDone(id, type, minutes) {
  return {
    id,
    ts: Date.now(),
    startTs: Date.now() - minutes * 60000,
    day: "2026-11-27",
    hour: 10,
    type,
    minutes,
    status: "done"
  };
}

function baseArchive() {
  return {
    ver: 2,
    settings: { focus: 25, short: 5, long: 15, every: 4, goal: 120 },
    collections: [{ id: "c1", name: "默认" }],
    tasks: [],
    activeTaskId: null,
    sessions: [],
    handoffReceipts: [],
    cycle: 0,
    lastGoalDay: ""
  };
}

test("FanqieDB opens the version 1 records store", async () => {
  const db = await openTestDB();
  assert.equal(db.db.version, 1);
  assert.ok(db.db.objectStoreNames.contains("records"));
  db.close();
});

test("commit increments revision and persists each change", async () => {
  const db = await openTestDB();
  const first = await db.commit(draft => { draft.tasks.push({ id: "a", title: "A" }); });
  const second = await db.commit(draft => { draft.tasks.push({ id: "b", title: "B" }); });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(second.revision, first.revision + 1);
  assert.deepEqual((await db.getState()).archive.tasks.map(task => task.id), ["a", "b"]);
  db.close();
});

test("failed recipe leaves persisted state unchanged", async () => {
  const db = await openTestDB();
  await db.commit(draft => { draft.tasks.push({ id: "keep", title: "Keep" }); });
  const before = await db.getState();
  const result = await db.commit(() => { throw new Error("abort"); });
  assert.equal(result.ok, false);
  assert.deepEqual(await db.getState(), before);
  db.close();
});

test("concurrent commits serialize instead of overwriting each other", async () => {
  const db = await openTestDB();
  const results = await Promise.all([
    db.commit(draft => { draft.tasks.push({ id: "a", title: "A" }); }),
    db.commit(draft => { draft.tasks.push({ id: "b", title: "B" }); })
  ]);
  assert.ok(results.every(result => result.ok));
  const state = await db.getState();
  assert.deepEqual(state.archive.tasks.map(task => task.id).sort(), ["a", "b"]);
  assert.equal(state.revision, 2);
  db.close();
});

test("replaceArchive swaps the complete archive in one transaction", async () => {
  const db = await openTestDB();
  await db.commit(draft => { draft.tasks.push({ id: "old", title: "Old" }); });
  const replacement = baseArchive();
  replacement.tasks.push({ id: "new", title: "New" });
  const result = await db.replaceArchive(replacement);
  assert.equal(result.ok, true);
  assert.deepEqual((await db.getState()).archive.tasks.map(task => task.id), ["new"]);
  db.close();
});

test("session commits export the event and its receipt", async () => {
  const db = await openTestDB();
  const result = await db.commit(() => {}, { session: focusDone("f1", 25) });
  assert.equal(result.ok, true);
  const exported = await db.exportAll();
  assert.deepEqual(exported.sessions.map(session => session.id), ["f1"]);
  assert.deepEqual(exported.receipts.map(receipt => receipt.id), ["f1"]);
  db.close();
});

test("rest abort does not affect focus success rate", async () => {
  const db = await openTestDB();
  await db.commit(() => {}, { session: focusDone("f1", 25) });
  await db.commit(() => {}, { session: restAbort("r1", 5) });
  const { sessions } = await db.exportAll();
  const completed = sessions.filter(session => session.type === "focus" && session.status === "done").length;
  const aborted = sessions.filter(session => session.type === "focus" && session.status === "abort").length;
  assert.equal(completed, 1);
  assert.equal(aborted, 0);
  db.close();
});

test("duplicate completion advances cycle exactly once", async () => {
  const db = await openTestDB();
  await db.commit(() => {}, { session: focusDone("f1", 25) });
  await db.commit(() => {}, { session: focusDone("f1", 25) });
  assert.equal((await db.getState()).archive.cycle, 1);
  assert.equal((await db.exportAll()).sessions.length, 1);
  db.close();
});

test("long break resets cycle in the same transaction", async () => {
  const db = await openTestDB();
  for (let i = 0; i < 4; i++) await db.commit(() => {}, { session: focusDone("f" + i, 25) });
  assert.equal((await db.getState()).archive.cycle, 4);
  await db.commit(() => {}, { session: breakDone("l1", "long", 15) });
  assert.equal((await db.getState()).archive.cycle, 0);
  db.close();
});

test("task totals are recomputed after delete and restore", async () => {
  const db = await openTestDB();
  const archive = baseArchive();
  archive.tasks.push({ id: "task-1", title: "Task", cid: "c1", focusMin: 0, donePomo: 0 });
  await db.replaceArchive(archive);
  await db.commit(() => {}, { session: focusDone("a", 25, "task-1") });
  await db.commit(() => {}, { removeSessionId: "a" });
  await db.commit(() => {}, { session: focusDone("b", 25, "task-1") });
  await db.commit(() => {}, { restoreSessionId: "a" });
  const state = await db.getState();
  assert.equal(state.archive.tasks[0].focusMin, 50);
  assert.equal(state.archive.tasks[0].donePomo, 2);
  db.close();
});

test("conflicting reuse of a session id aborts the transaction", async () => {
  const db = await openTestDB();
  await db.commit(() => {}, { session: focusDone("same", 25, "task-a") });
  const before = await db.getState();
  const conflict = focusDone("same", 25, "task-b");
  conflict.startTs += 1000;
  const result = await db.commit(() => {}, { session: conflict });
  assert.equal(result.ok, false);
  assert.deepEqual(await db.getState(), before);
  db.close();
});

test("valid legacy archive migrates once with its sessions", async () => {
  const db = await openTestDB();
  const archive = baseArchive();
  archive.sessions.push(focusDone("legacy", 25));
  const mainRaw = JSON.stringify(archive);
  assert.equal((await db.migrateLegacy({ mainRaw, runtimeRaw: null })).migrated, true);
  assert.equal((await db.migrateLegacy({ mainRaw, runtimeRaw: null })).migrated, false);
  assert.deepEqual((await db.exportAll()).sessions.map(session => session.id), ["legacy"]);
  db.close();
});

test("missing legacy archive initializes a default state", async () => {
  const db = await openTestDB();
  const result = await db.migrateLegacy({ mainRaw: null, runtimeRaw: null });
  assert.equal(result.ok, true);
  assert.equal((await db.getState()).revision, 1);
  assert.deepEqual((await db.getState()).archive.tasks, []);
  db.close();
});

test("corrupt legacy bytes are preserved and do not create an empty state", async () => {
  const db = await openTestDB();
  const raw = '{"ver":2,"tasks":[';
  const result = await db.migrateLegacy({ mainRaw: raw, runtimeRaw: null, corruptRaw: raw });
  assert.equal(result.ok, true);
  assert.equal(result.protectedRaw, raw);
  assert.equal((await db.getState()).revision, 0);
  const corrupt = await db.getMeta("corrupt");
  assert.equal(corrupt.raw, raw);
  db.close();
});

test("future archive version is protected instead of normalized silently", async () => {
  const db = await openTestDB(undefined, {
    normalize: draft => {
      if (Number(draft.ver) > 2) throw new Error("future version");
      return draft;
    }
  });
  const raw = JSON.stringify({ ver: 3, tasks: [] });
  const result = await db.migrateLegacy({ mainRaw: raw, runtimeRaw: null });
  assert.equal(result.protectedRaw, raw);
  assert.equal((await db.getState()).revision, 0);
  db.close();
});

test("runtime snapshot preserves extended focus duration", async () => {
  const db = await openTestDB();
  const snapshot = { sid: "s1", kind: "focus", total: 14700, acc: 100, status: "pause", tm: "count" };
  assert.equal((await db.putRuntime(snapshot)).ok, true);
  assert.equal((await db.getRuntime()).total, 14700);
  assert.equal((await db.deleteRuntime()).ok, true);
  assert.equal(await db.getRuntime(), null);
  db.close();
});

test("automatic backups retain only the newest seven", async () => {
  const db = await openTestDB();
  for (let i = 0; i < 8; i++) {
    await db.commit(draft => { draft.settings.goal = 120 + i; });
    assert.equal((await db.createBackup("daily")).ok, true);
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  const backups = await db.listBackups();
  assert.equal(backups.length, 7);
  assert.equal(backups[0].archive.settings.goal, 121);
  assert.equal(backups.at(-1).archive.settings.goal, 127);
  db.close();
});
