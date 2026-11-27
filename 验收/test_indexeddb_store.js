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

function createLockManager() {
  const held = new Set();
  return {
    request(name, options, callback) {
      if (held.has(name)) return Promise.resolve(options?.ifAvailable ? callback(null) : undefined);
      held.add(name);
      let release;
      const released = new Promise(resolve => { release = resolve; });
      const lock = {
        name,
        release: () => {
          if (!held.delete(name)) return;
          release();
        }
      };
      return Promise.resolve(callback(lock)).finally(() => {
        if (held.has(name)) {
          held.delete(name);
          release();
        }
      });
    },
    query: async () => [{ held: [...held].map(name => ({ name })), pending: [] }]
  };
}

function createChannels() {
  const instances = [];
  return class FakeChannel {
    constructor(name) {
      this.name = name;
      this.onmessage = null;
      instances.push(this);
    }
    postMessage(data) {
      for (const channel of instances) {
        if (channel !== this && channel.name === this.name) channel.onmessage?.({ data });
      }
    }
    close() {
      const index = instances.indexOf(this);
      if (index >= 0) instances.splice(index, 1);
    }
  };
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

test("replaceArchive can preserve more than the 4000 session display window", async () => {
  const db = await openTestDB(undefined, {
    normalize: (draft, options) => options?.preserveAllSessions ? draft : { ...draft, sessions: draft.sessions.slice(-4000) }
  });
  const archive = baseArchive();
  archive.sessions = Array.from({ length: 4001 }, (_, i) => ({ ...focusDone("s" + i, 1), ts: i }));
  const result = await db.replaceArchive(archive, { preserveAllSessions: true });
  assert.equal(result.ok, true);
  assert.equal((await db.exportAll()).sessions.length, 4001);
  assert.equal((await db.getState()).archive.sessions.length, 4000);
});

test("replaceArchive can clear runtime in the same transaction", async () => {
  const db = await openTestDB();
  await db.putRuntime({ sid: "active", total: 1500, status: "run" });
  const result = await db.replaceArchive(baseArchive(), { clearRuntime: true });
  assert.equal(result.ok, true);
  assert.equal(await db.getRuntime(), null);
});

test("session commits export the event and its receipt", async () => {
  const db = await openTestDB();
  const result = await db.commit(() => {}, { session: focusDone("f1", 25) });
  assert.equal(result.ok, true);
  const exported = await db.exportAll();
  assert.equal((await db.getState()).archive.sessions.length, 1);
  assert.equal((await db.getState()).archive.sessions[0].key, undefined);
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

test("daily backup is created only once per day", async () => {
  const db = await openTestDB();
  assert.equal((await db.ensureDailyBackup()).ok, true);
  assert.equal((await db.ensureDailyBackup()).ok, true);
  assert.equal((await db.listBackups()).length, 1);
});

test("deleted sessions remain discoverable for recovery", async () => {
  const db = await openTestDB();
  await db.commit(() => {}, { session: focusDone("deleted", 25) });
  await db.commit(() => {}, { removeSessionId: "deleted" });
  const deleted = await db.listDeletedSessions();
  assert.equal(deleted.length, 1);
  assert.equal(deleted[0].id, "deleted");
});

test("a named backup can be read for restore", async () => {
  const db = await openTestDB();
  await db.commit(draft => { draft.settings.goal = 180; });
  const created = await db.createBackup("manual");
  const backup = await db.getBackup(created.key);
  assert.equal(backup.archive.settings.goal, 180);
  assert.equal(backup.reason, "manual");
});

test("only one window can hold the active timer lock", async () => {
  const locks = createLockManager();
  const a = await openTestDB("fanqie-lock-a", { locks });
  const b = await openTestDB("fanqie-lock-b", { locks });
  assert.equal((await a.acquireTimerLock("window-a")).ok, true);
  assert.equal((await b.acquireTimerLock("window-b")).ok, false);
  assert.equal((await a.acquireTimerLock("window-a")).ok, true);
  await a.releaseTimerLock();
  await a.releaseTimerLock();
  assert.equal((await b.acquireTimerLock("window-b")).ok, true);
  await b.releaseTimerLock();
});

test("another window can detect a busy active timer", async () => {
  const locks = createLockManager();
  const a = await openTestDB("fanqie-busy-a", { locks });
  const b = await openTestDB("fanqie-busy-b", { locks });
  await a.acquireTimerLock("window-a");
  assert.equal(await b.timerLockBusy(), true);
  await a.releaseTimerLock();
  assert.equal(await b.timerLockBusy(), false);
});

test("lock request rejection returns a failure instead of hanging", { timeout: 1000 }, async () => {
  const db = await openTestDB(undefined, {
    locks: { request: () => Promise.reject(new Error("lock denied")) }
  });
  const result = await db.acquireTimerLock("window-a");
  assert.equal(result.ok, false);
  assert.equal(result.error.message, "lock denied");
});

test("committed revisions are delivered to another window", async () => {
  const Channel = createChannels();
  const a = await openTestDB("fanqie-channel-a", { BroadcastChannel: Channel });
  const b = await openTestDB("fanqie-channel-b", { BroadcastChannel: Channel });
  const seen = [];
  const unsubscribe = b.subscribe(message => seen.push(message));
  const result = await a.commit(draft => { draft.settings.goal = 180; });
  assert.equal(result.ok, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].type, "state-committed");
  assert.equal(seen[0].revision, 1);
  unsubscribe();
  await a.commit(draft => { draft.settings.goal = 200; });
  assert.equal(seen.length, 1);
});
