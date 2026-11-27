"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

function cut(from, to) {
  const start = html.indexOf(from);
  const end = html.indexOf(to, start + from.length);
  assert.notEqual(start, -1, "missing source anchor: " + from);
  assert.notEqual(end, -1, "missing source anchor: " + to);
  return html.slice(start, end);
}

function transactionWorld(overrides = {}) {
  const messages = [];
  const context = vm.createContext({
    S: { ver: 2, tasks: [{ id: "keep", title: "Keep" }], settings: {} },
    dataDB: {
      commit: async () => ({ ok: true, revision: 1, archive: { ver: 2, tasks: [{ id: "saved", title: "Saved" }], settings: {} } }),
      replaceArchive: async () => ({ ok: true, revision: 2, archive: { ver: 2, tasks: [], settings: {} } }),
      ...overrides.dataDB
    },
    dataReady: true,
    dataRevision: 0,
    loadWriteProtected: false,
    storageOK: true,
    toast: message => messages.push(message),
    statsDirty() {},
    renderStorageStatus() {},
    structuredClone
  });
  vm.runInContext(cut("async function commitChange", "async function saveRuntimeSnapshot"), context);
  return { context, messages, run: code => vm.runInContext(code, context) };
}

test("commitChange swaps memory only after a successful transaction", async () => {
  const w = transactionWorld();
  const result = await w.run('commitChange(draft => { draft.tasks.push({id:"new",title:"New"}); })');
  assert.equal(result, true);
  assert.equal(w.run("S.tasks[0].id"), "saved");
  assert.equal(w.run("dataRevision"), 1);
  assert.equal(w.run("storageOK"), true);
});

test("commitChange keeps old memory and reports a failed transaction", async () => {
  const w = transactionWorld({ dataDB: { commit: async () => ({ ok: false, error: new Error("denied") }) } });
  const result = await w.run('commitChange(draft => { draft.tasks = []; })');
  assert.equal(result, false);
  assert.equal(w.run("S.tasks[0].id"), "keep");
  assert.equal(w.run("storageOK"), false);
  assert.ok(w.messages.some(message => message.includes("保存失败")));
});

test("replaceAll refuses protected archives and commits valid replacements", async () => {
  const w = transactionWorld();
  assert.equal(await w.run("replaceAll({ver:2,tasks:[],settings:{}})"), true);
  assert.deepEqual(Array.from(w.run("S.tasks")), []);
  w.run("loadWriteProtected=true");
  assert.equal(await w.run("replaceAll({ver:2,tasks:[],settings:{}})"), false);
});

function initWorld({ mainRaw = null, runtimeRaw = null, migration = { ok: true, migrated: true }, state = { revision: 1, archive: { ver: 2, tasks: [], settings: {} } }, runtime = null, corrupt = null } = {}) {
  const messages = [];
  const restored = [];
  const context = vm.createContext({
    STORE_KEY: "fanqie-alarm.v1",
    RT_KEY: "fanqie-alarm.runtime.v1",
    WIN_ID: "window-test",
    document: { getElementById: () => null },
    localStorage: { getItem: key => key === "fanqie-alarm.v1" ? mainRaw : key === "fanqie-alarm.runtime.v1" ? runtimeRaw : null },
    dataDB: {
      open: async () => {},
      migrateLegacy: async () => migration,
      getState: async () => state,
      getRuntime: async () => runtime,
      getMeta: async () => corrupt,
      acquireTimerLock: async () => ({ ok: true }),
      releaseTimerLock: async () => {},
      subscribe: () => () => {}
    },
    dataReady: false,
    dataInitError: null,
    dataRevision: 0,
    loadCorrupt: false,
    loadWriteProtected: false,
    corruptRaw: null,
    dualReadOnly: false,
    storageOK: true,
    S: { ver: 2, tasks: [{ id: "legacy", title: "Legacy" }], settings: {} },
    restoreRT: value => { restored.push(value); return !!value; },
    renderAll() {},
    renderRecoveryCenter() {},
    applySettingsToUI() {},
    applyTheme() {},
    applyZoom() {},
    renderStorageStatus() {},
    toast: message => messages.push(message)
  });
  vm.runInContext(cut("async function initData", "/*__END_INIT_DATA__*/"), context);
  return { context, messages, restored, run: code => vm.runInContext(code, context) };
}

test("initData migrates once and replaces the legacy memory cache", async () => {
  const runtime = { sid: "s1", total: 14700 };
  const w = initWorld({ mainRaw: '{"ver":2,"tasks":[]}', runtimeRaw: "{}", runtime });
  await w.run("initData()");
  assert.equal(w.run("dataReady"), true, w.messages.join(" | "));
  assert.equal(w.run("dataRevision"), 1);
  assert.deepEqual(Array.from(w.run("S.tasks")), []);
  assert.equal(w.restored[0], runtime);
});

test("initData keeps corrupt legacy data write-protected", async () => {
  const raw = '{"ver":2,"tasks":[';
  const w = initWorld({ mainRaw: raw, migration: { ok: true, migrated: false, protectedRaw: raw } });
  await w.run("initData()");
  assert.equal(w.run("loadWriteProtected"), true);
  assert.equal(w.run("corruptRaw"), raw);
  assert.equal(w.run("dataReady"), true);
});

test("initData restores protection from a previous corrupt migration", async () => {
  const raw = '{"ver":2,"tasks":[';
  const w = initWorld({
    mainRaw: null,
    migration: { ok: true, migrated: false, status: "protected" },
    corrupt: { raw }
  });
  await w.run("initData()");
  assert.equal(w.run("loadWriteProtected"), true);
  assert.equal(w.run("corruptRaw"), raw);
});

test("destructive changes hold the timer lock through commit", async () => {
  const context = vm.createContext({
    WIN_ID: "window-test",
    workCalls: 0,
    releases: 0,
    dataDB: {
      timerLockHeld: async () => false,
      acquireTimerLock: async () => ({ ok: true }),
      releaseTimerLock: async () => { context.releases++; }
    },
    toast() {}
  });
  vm.runInContext(cut("async function withExclusiveTimerLock", "function renderStorageStatus"), context);
  const result = await vm.runInContext('withExclusiveTimerLock(async()=>{workCalls++;return "done"})', context);
  assert.equal(result, "done");
  assert.equal(context.workCalls, 1);
  assert.equal(context.releases, 1);
});

test("concurrent settlement of the same session commits once", async () => {
  let commits = 0;
  const context = vm.createContext({
    commitChange: async () => { commits++; return true; },
    uncommittedSessions: new Map([["s1", { id: "s1" }]]),
    preserveSession: () => false,
    holdUncommitted() {},
    toast() {}
  });
  vm.runInContext(cut("const settlementFlights", "function settleSession(rec)"), context);
  const results = await vm.runInContext(`Promise.all([
    settleSessionDB({id:"s1",type:"focus",status:"done",minutes:25}),
    settleSessionDB({id:"s1",type:"focus",status:"abort",minutes:25})
  ])`, context);
  assert.equal(commits, 1);
  assert.equal(results[0], results[1]);
});

test("restoreRT keeps a valid zero-second runtime snapshot", () => {
  let deleted = 0;
  const now = Date.now();
  const context = vm.createContext({
    T: { kind: "focus", total: 1500, acc: 0, status: "idle", task: null, sid: null, bk: [], posAt: 0, swAt: 0 },
    S: { settings: { timing: "count" }, tasks: [], activeTaskId: null, handoffReceipts: [] },
    loadWriteProtected: false,
    rtNeedsReview: false,
    dataReady: true,
    dataDB: { deleteRuntime: async () => { deleted++; return { ok: true }; } },
    localStorage: { removeItem() {} },
    handoffSnapshot: () => ({ readable: true, records: [] }),
    Date,
    dayKey: () => "2026-11-27",
    secsFor: () => 1500,
    activeTask: () => null,
    dlCleanBK: () => [],
    dlBook() {},
    toast() {}
  });
  vm.runInContext(cut("function restoreRT(input)", "function start(kind)"), context);
  const restored = vm.runInContext(`restoreRT({sid:'s1',kind:'focus',total:14700,acc:0,tm:'count',status:'run',ts:${now},sw:${now},bk:[],pos:${now},task:null})`, context);
  assert.equal(restored, true);
  assert.equal(context.T.total, 14700);
  assert.equal(context.T.status, "pause");
  assert.equal(deleted, 0);
});

test("runtime snapshot keeps an extended focus total", () => {
  const context = vm.createContext({
    T: { status: "run", sid: "s1", task: null, kind: "focus", total: 14700, tm: "count", swAt: 1000, bk: [], posAt: 1000 },
    S: { settings: { timing: "count" } },
    Date,
    usedSec: () => 100,
    dlSync() {},
    ensureTimerIdentity() {},
    refreshUncommitted() {},
    dayKey: () => "2026-11-27"
  });
  vm.runInContext(cut("function buildRuntimeSnapshot", "async function saveRTDB"), context);
  const snapshot = vm.runInContext("buildRuntimeSnapshot()", context);
  assert.equal(snapshot.total, 14700);
  assert.equal(snapshot.acc, 100);
  assert.equal(snapshot.status, "run");
});

test("focus success rate ignores aborted rest sessions", () => {
  const context = vm.createContext({
    S: {
      sessions: [
        { id: "f", type: "focus", status: "done", minutes: 25, day: "2026-11-27", hour: 10 },
        { id: "r", type: "short", status: "abort", minutes: 5, day: "2026-11-27", hour: 10, reason: "跳过" }
      ]
    },
    dayKey: () => "2026-11-27",
    dlCleanSplit: () => ""
  });
  vm.runInContext(cut("function buildStats(){", "function onStatPage(){"), context);
  const stats = vm.runInContext("buildStats()", context);
  assert.equal(stats.pomos, 1);
  assert.equal(stats.aborts, 0);
  assert.equal(stats.reason.size, 0);
});
