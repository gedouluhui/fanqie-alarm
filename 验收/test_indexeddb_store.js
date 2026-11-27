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

test("FanqieDB opens the version 1 records store", async () => {
  const db = await openTestDB();
  assert.equal(db.db.version, 1);
  assert.ok(db.db.objectStoreNames.contains("records"));
  db.close();
});
