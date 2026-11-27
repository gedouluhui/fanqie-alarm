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

async function openTestDB(name = "fanqie-test-" + Math.random().toString(36).slice(2)) {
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
    })
  });
  await db.open();
  return db;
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
