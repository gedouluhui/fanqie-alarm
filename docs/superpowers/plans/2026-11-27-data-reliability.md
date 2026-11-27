# 数据可靠性 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用 IndexedDB 事务替换 localStorage 整档写入，消除多窗口覆盖、假成功和计时恢复不变量。

**Architecture:** 在单文件页面内加入纯存储适配器 `FanqieDB`，所有修改经过 revision 化事务；Web Locks 只占用活动计时器，BroadcastChannel 同步其他窗口。旧 localStorage 仅用于一次性迁移和回滚副本。

**Tech Stack:** 原生 JavaScript、IndexedDB、Web Locks、BroadcastChannel、Node.js 内置测试、fake-indexeddb（仅开发测试依赖）、现有 WebView2/CDP 验收脚本。

**Spec:** `docs/superpowers/specs/2026-11-27-data-reliability-design.md`

## Global Constraints

- 保持单文件离线 HTML，不增加运行时远程资源请求。
- 不引入云同步、账号、社交或移动端。
- 所有持久化修改必须经过 `FanqieDB.commit()` 或 `FanqieDB.replaceArchive()`。
- 提交失败不得切换页面内存状态，不得显示成功提示。
- 旧 localStorage 原文在迁移验收前不得删除。
- 新数据库测试必须使用独立名称，不接触真实 `%LOCALAPPDATA%` profile。
- 现有计时真值表、安全 hardened 测试、音频测试和变异证伪必须继续通过。
- 本阶段不升级 .NET 宿主，不生成安装包，不修改许可证。

---

### Task 1: 建立 IndexedDB 测试基座

**Files:**
- Create: `package.json`
- Create: `验收/test_indexeddb_store.js`
- Modify: `.gitignore`

**Interfaces:**
- Produces: `openTestDB()` 返回带 `indexedDB`、`BroadcastChannel`、`locks` 的隔离测试环境；`closeTestDB()` 删除测试数据库。

- [ ] **Step 1: 添加开发依赖与测试脚本**

创建 `package.json`：

```json
{
  "name": "fanqie-alarm",
  "version": "2.0.0-dev",
  "private": true,
  "scripts": {
    "test": "node --test 验收/test_indexeddb_store.js",
    "test:all": "node 验收/test_indexeddb_store.js && node 验收/test_storage_transactions.js && node 验收/test_hardening.js && node 验收/test_audio_guard.js && node 验收/timing_harness.js index.html after && node 验收/falsify_timing.js index.html"
  },
  "devDependencies": {
    "fake-indexeddb": "6.2.8"
  }
}
```

- [ ] **Step 2: 安装并锁定依赖**

运行 `npm install`。确认生成 `package-lock.json`，运行时不引用该依赖。

- [ ] **Step 3: 写第一个失败测试**

在 `验收/test_indexeddb_store.js` 中：

```js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { indexedDB, IDBKeyRange } = require("fake-indexeddb");

function loadFanqieDB() {
  const html = fs.readFileSync(require("node:path").join(__dirname, "..", "index.html"), "utf8");
  const start = html.indexOf("class FanqieDB {");
  const end = html.indexOf("/*__END_DATA_STORE__*/", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const context = vm.createContext({ structuredClone, indexedDB, IDBKeyRange, Date, console });
  vm.runInContext(html.slice(start, end) + "\nthis.FanqieDB = FanqieDB;", context);
  return context.FanqieDB;
}

async function openTestDB(name = "fanqie-test-" + Math.random().toString(36).slice(2)) {
  const FanqieDB = loadFanqieDB();
  const db = new FanqieDB({
    dbName: name,
    indexedDB,
    BroadcastChannel: class { postMessage() {} close() {} },
    normalize: draft => draft,
    defaultArchive: () => ({ ver: 2, settings: {}, tasks: [], sessions: [], cycle: 0 })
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
```

测试只能读取页面源码并提取 `class FanqieDB`，不得复制产品实现。

- [ ] **Step 4: 运行测试确认失败**

运行 `npm test`。预期因 `FanqieDB` 尚不存在而失败。

- [ ] **Step 5: 提交检查点**

确认只有测试基座与锁文件变更，创建提交 `test: add indexeddb reliability harness`。

---

### Task 2: 实现 IndexedDB schema 与 revision 事务

**Files:**
- Modify: `index.html`，在旧存储函数之后增加 `class FanqieDB` 与结束锚点。
- Modify: `验收/test_indexeddb_store.js`

**Interfaces:**
- Produces:
  - `new FanqieDB({dbName, indexedDB, BroadcastChannel, locks, normalize, defaultArchive})`
  - `open(): Promise<void>`
  - `close(): void`
  - `getState(): Promise<{revision, archive, updatedAt}>`
  - `commit(recipe, options?): Promise<{ok, revision, archive?, error?}>`
  - `replaceArchive(archive, options?): Promise<{ok, revision, archive?, error?}>`

- [ ] **Step 1: 写 revision 与回滚失败测试**

```js
test("commit increments revision and persists atomically", async () => {
  const db = await openTestDB();
  const first = await db.commit(draft => { draft.tasks.push({ id: "a", title: "A" }); });
  const second = await db.commit(draft => { draft.tasks.push({ id: "b", title: "B" }); });
  assert.equal(first.ok, true);
  assert.equal(second.revision, first.revision + 1);
  assert.deepEqual((await db.getState()).archive.tasks.map(t => t.id), ["a", "b"]);
});

test("failed recipe leaves persisted state unchanged", async () => {
  const db = await openTestDB();
  await db.commit(draft => { draft.tasks.push({ id: "keep", title: "Keep" }); });
  const before = await db.getState();
  const result = await db.commit(() => { throw new Error("abort"); });
  assert.equal(result.ok, false);
  assert.deepEqual(await db.getState(), before);
});
```

- [ ] **Step 2: 运行测试确认失败**

运行 `npm test`。预期 `commit` 不存在。

- [ ] **Step 3: 实现 schema 与事务**

在 `index.html` 加入：

```js
class FanqieDB {
  constructor(options) {
    this.dbName = options.dbName || "fanqie-alarm";
    this.idb = options.indexedDB || indexedDB;
    this.Channel = options.BroadcastChannel || BroadcastChannel;
    this.locks = options.locks || navigator.locks;
    this.normalize = options.normalize;
    this.defaultArchive = options.defaultArchive;
    this.db = null;
    this.channel = null;
  }

  async open() {
    this.db = await new Promise((resolve, reject) => {
      const req = this.idb.open(this.dbName, 1);
      req.onupgradeneeded = () => {
        const store = req.result.createObjectStore("records", { keyPath: "key" });
        store.createIndex("sessions-by-day", "day");
        store.createIndex("sessions-by-task", "taskId");
        store.createIndex("sessions-by-start", "startTs");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (this.Channel) this.channel = new this.Channel("fanqie-alarm");
  }

  close() {
    if (this.channel) this.channel.close();
    if (this.db) this.db.close();
  }

  request(store, method, ...args) {
    return new Promise((resolve, reject) => {
      const req = store[method](...args);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async getState() {
    const tx = this.db.transaction("records", "readonly");
    const record = await this.request(tx.objectStore("records"), "get", "state");
    return record || { revision: 0, archive: this.defaultArchive(), updatedAt: 0 };
  }

  writeTransaction(work) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction("records", "readwrite");
      let result;
      let settled = false;
      tx.oncomplete = () => {
        if (settled) return;
        settled = true;
        if (this.channel && result?.revision) {
          this.channel.postMessage({ type: "state-committed", revision: result.revision });
        }
        resolve(result);
      };
      tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction failed"));
      tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
      Promise.resolve().then(() => work(tx)).then(value => { result = value; }).catch(error => {
        try { tx.abort(); } catch (_) {}
        reject(error);
      });
    });
  }

  async commit(recipe, options = {}) {
    try {
      return await this.writeTransaction(async tx => {
        const store = tx.objectStore("records");
        const prior = await this.request(store, "get", "state");
        const draft = structuredClone(prior ? prior.archive : this.defaultArchive());
        await recipe(draft, store);
        const archive = this.normalize(draft);
        const revision = (prior?.revision || 0) + 1;
        await this.applySessionOptions(store, archive, options);
        const record = { key: "state", revision, archive, updatedAt: Date.now() };
        store.put(record);
        return { ok: true, revision, archive };
      });
    } catch (error) {
      return { ok: false, error };
    }
  }
}
```

`writeTransaction` 必须等待 `tx.oncomplete` 后才广播和返回成功；`tx.onerror/onabort` 必须拒绝。`applySessionOptions` 在 Task 3 实现，Task 2 先接受空 options。

- [ ] **Step 4: 运行测试确认通过**

运行 `npm test`。

- [ ] **Step 5: 提交检查点**

创建提交 `feat: add revisioned indexeddb transaction store`。

---

### Task 3: 会话事件、receipt 与统计不变量

**Files:**
- Modify: `index.html`
- Modify: `验收/test_indexeddb_store.js`

**Interfaces:**
- `commit(recipe, {session, removeSessionId, restoreSessionId, recomputeTasks})`
- `replaceArchive(archive, {backupCurrent})`
- `exportAll(): Promise<{archive, sessions, receipts, runtime}>`

- [ ] **Step 1: 写已复现缺陷测试**

```js
test("rest abort does not affect focus success rate", async () => {
  const db = await openTestDB();
  await db.replaceArchive(baseArchive());
  await db.commit(() => {}, { session: focusDone("f1", 25) });
  await db.commit(() => {}, { session: restAbort("r1", 5) });
  const { sessions } = await db.exportAll();
  const completed = sessions.filter(x => x.type === "focus" && x.status === "done").length;
  const aborted = sessions.filter(x => x.type === "focus" && x.status === "abort").length;
  assert.equal(completed, 1);
  assert.equal(aborted, 0);
});

test("completed handoff advances cycle exactly once", async () => {
  const db = await openTestDB();
  await db.replaceArchive(baseArchive());
  await db.commit(() => {}, { session: focusDone("f1", 25) });
  await db.commit(() => {}, { session: focusDone("f1", 25) });
  assert.equal((await db.getState()).archive.cycle, 1);
});

test("long break resets cycle in the same transaction", async () => {
  const db = await openTestDB();
  for (let i = 0; i < 4; i++) await db.commit(() => {}, { session: focusDone("f" + i, 25) });
  await db.commit(() => {}, { session: breakDone("l1", "long", 15) });
  assert.equal((await db.getState()).archive.cycle, 0);
});

test("undo deletion recomputes task totals from events", async () => {
  const db = await openTestDB();
  await db.replaceArchive(baseArchive());
  await db.commit(() => {}, { session: focusDone("a", 25, "task-1") });
  await db.commit(() => {}, { removeSessionId: "a" });
  await db.commit(() => {}, { session: focusDone("b", 25, "task-1") });
  await db.commit(() => {}, { restoreSessionId: "a" });
  const state = await db.getState();
  assert.equal(state.archive.tasks[0].focusMin, 50);
  assert.equal(state.archive.tasks[0].donePomo, 2);
});
```

- [ ] **Step 2: 运行测试确认失败**

运行 `npm test`。

- [ ] **Step 3: 实现事件写入与重算**

`applySessionOptions` 在同一事务内：

1. 处理 `session`：写入 `session:<id>` 与 `receipt:<id>`。
2. 处理 `removeSessionId`：删除会话与 receipt。
3. 处理 `restoreSessionId`：从 `deleted-session:<id>` 恢复。
4. 收集受影响任务 ID。
5. 通过 `sessions-by-task` 索引读取事件并重算 `focusMin/donePomo`。
6. 读取全部会话并按 `startTs` 排序，重算最近一次长休息后的完成专注数。
7. 更新 `archive.sessions` 显示窗口与 `archive.handoffReceipts`。

会话事件使用 `cleanSession` 校验；同一 ID 的归属冲突必须使事务失败。

- [ ] **Step 4: 运行测试确认通过**

运行 `npm test`。

- [ ] **Step 5: 提交检查点**

创建提交 `fix: derive timer statistics from transactional session events`。

---

### Task 4: 迁移、运行快照与备份

**Files:**
- Modify: `index.html`
- Modify: `验收/test_indexeddb_store.js`

**Interfaces:**
- `migrateLegacy({mainRaw, runtimeRaw, corruptRaw}): Promise<{ok, migrated, protectedRaw?}>`
- `getRuntime(): Promise<object|null>`
- `putRuntime(snapshot): Promise<{ok, error?}>`
- `deleteRuntime(): Promise<{ok, error?}>`
- `createBackup(reason): Promise<{ok, key?, error?}>`

- [ ] **Step 1: 写迁移失败测试**

```js
test("migration preserves corrupt raw bytes and blocks empty overwrite", async () => {
  const db = await openTestDB();
  const raw = '{"ver":2,"tasks":[';
  const result = await db.migrateLegacy({ mainRaw: raw, runtimeRaw: null, corruptRaw: raw });
  assert.equal(result.ok, true);
  assert.equal(result.protectedRaw, raw);
  assert.equal((await db.getState()).revision, 0);
  assert.equal(await db.request(db.db.transaction("records").objectStore("records"), "get", "meta:corrupt").then(x => x.raw), raw);
});

test("valid legacy archive migrates once without duplicate sessions", async () => {
  const db = await openTestDB();
  const mainRaw = JSON.stringify(baseArchive());
  assert.equal((await db.migrateLegacy({ mainRaw, runtimeRaw: null })).migrated, true);
  assert.equal((await db.migrateLegacy({ mainRaw, runtimeRaw: null })).migrated, false);
  assert.equal((await db.exportAll()).sessions.length, baseArchive().sessions.length);
});
```

- [ ] **Step 2: 运行测试确认失败**

运行 `npm test`。

- [ ] **Step 3: 实现迁移与快照**

- `migrateLegacy` 使用注入的 `normalize` 净化旧档。
- 坏档写入 `meta:corrupt`，不创建默认 `state`。
- 有效旧档在一个事务中写 `state`、所有 `session:*`、`receipt:*`、`runtime` 和 `meta:migration`。
- `putRuntime` 使用独立 `readwrite` 事务；删除运行快照同样必须成功后才清除页面运行态。
- 自动备份写入 `backup:<timestamp>:<source>`，保留最近 7 份。

- [ ] **Step 4: 运行测试确认通过**

运行 `npm test`。

- [ ] **Step 5: 提交检查点**

创建提交 `feat: migrate legacy data and persist runtime snapshots safely`。

---

### Task 5: 计时锁与多窗口同步

**Files:**
- Modify: `index.html`
- Modify: `验收/test_indexeddb_store.js`

**Interfaces:**
- `acquireTimerLock(sourceWindowId): Promise<{ok, heldBy?: string}>`
- `releaseTimerLock(): Promise<void>`
- `timerLockHeld(): Promise<boolean>`
- `subscribe(listener): () => void`

- [ ] **Step 1: 写计时锁测试**

```js
test("only one window can acquire the active timer lock", async () => {
  const a = await openTestDB("fanqie-lock-a");
  const b = await openTestDB("fanqie-lock-b");
  assert.equal((await a.acquireTimerLock("window-a")).ok, true);
  assert.equal((await b.acquireTimerLock("window-b")).ok, false);
  await a.releaseTimerLock();
  assert.equal((await b.acquireTimerLock("window-b")).ok, true);
});

test("state commit broadcasts the new revision", async () => {
  const db = await openTestDB();
  const seen = [];
  db.subscribe(message => seen.push(message));
  await db.commit(draft => { draft.settings.goal = 180; });
  assert.equal(seen.at(-1).type, "state-committed");
  assert.equal(seen.at(-1).revision, 1);
});
```

- [ ] **Step 2: 运行测试确认失败**

运行 `npm test`。

- [ ] **Step 3: 实现 Web Lock 与广播**

```js
async acquireTimerLock(sourceWindowId) {
  try {
    const handle = await this.locks.request("fanqie-alarm-active-timer", { ifAvailable: true }, async lock => {
      if (!lock) return null;
      await new Promise(resolve => { this._releaseTimerLock = resolve; });
      return "held";
    });
    return handle ? { ok: true } : { ok: false };
  } catch (error) {
    return { ok: false, error };
  }
}
```

`releaseTimerLock` 调用保存的 resolver。`subscribe` 监听 BroadcastChannel 并返回清理函数。广播只在事务 `oncomplete` 后发送。

- [ ] **Step 4: 运行测试确认通过**

运行 `npm test`。

- [ ] **Step 5: 提交检查点**

创建提交 `feat: coordinate active timer and window updates`。

---

### Task 6: 将页面业务切换到事务提交

**Files:**
- Modify: `index.html`
- Modify: `验收/test_storage_transactions.js`
- Modify: `验收/timing_harness.js`
- Modify: `验收/falsify_timing.js`

**Interfaces:**
- `await commitChange(recipe, options?)`：成功时更新 `S`，失败时 toast 且不改变 `S`。
- `await replaceAll(archive)`：原子替换并更新 `S`。
- `await saveRuntimeSnapshot()`：保存当前运行态。

- [ ] **Step 1: 写页面级假成功回归测试**

扩展现有存储事务世界，使其注入 `FanqieDB`：

```js
test("wipe rejection keeps old memory and disk and does not claim success", async () => {
  const w = world({ commitFails: true });
  const pending = w.node("btnWipe").onclick();
  w.questions.at(-1).resolve(true);
  await pending;
  assert.equal(w.run("S.tasks.length"), 1);
  assert.equal(JSON.parse(w.storage.peek(STORE)).tasks.length, 1);
  assert.ok(!w.messages.some(x => x.includes("已恢复初始状态")));
});
```

- [ ] **Step 2: 运行测试确认失败**

运行 `node 验收/test_storage_transactions.js`。

- [ ] **Step 3: 实现统一提交包装**

在页面启动顺序中：

```js
const dataDB = new FanqieDB({
  normalize: mergeSave,
  defaultArchive: () => clone(DEF)
});

async function commitChange(recipe, options) {
  const result = await dataDB.commit(recipe, options);
  if (!result.ok) {
    storageOK = false;
    toast("保存失败：" + result.error.message + "；当前数据未改变");
    renderStorageStatus();
    return false;
  }
  storageOK = true;
  S = result.archive;
  statsDirty();
  return true;
}
```

将所有业务修改从“直接改 `S` 后 `save()`”改为：

```js
if (!await commitChange(draft => { draft.settings.goal = n; })) return;
refreshStats();
renderStats();
toast("每日目标已改为 " + n);
```

必须覆盖：任务增删改、待办集、设置、主题、导入、清空、记录删除、目标达成和计时结算。

- [ ] **Step 4: 改造计时启动与结算**

- `start()` 在写入运行快照和取得计时锁后才进入 `run`。
- `complete()` 使用 `completing` 标志防止并发重复结算。
- 结算事务传入 `session`，由 Task 3 重算轮次和任务累计。
- `stopAll()` 只有运行快照删除成功后才清空内存运行态。
- 任何未结算段在接管前调用 `preserveSession()`，不再有 60 秒丢弃门槛。

- [ ] **Step 5: 运行全部现有测试**

运行 `npm run test:all`。更新切片锚点，但不复制产品逻辑。

- [ ] **Step 6: 提交检查点**

创建提交 `refactor: route all mutations through atomic commits`。

---

### Task 7: 恢复中心与页面状态修正

**Files:**
- Modify: `index.html`
- Create: `验收/test_recovery_ui.js`

**Interfaces:**
- `renderRecoveryCenter()` 读取 IndexedDB 状态并渲染恢复卡片。
- `exportRecoveryRaw()` 导出坏档原文。
- `restoreDeletedSession(id)` 通过事务恢复事件。
- `applyExternalState()` 广播后刷新本地缓存。

- [ ] **Step 1: 写恢复中心测试**

```js
test("recovery center exposes corrupt raw without overwriting current state", async () => {
  const w = recoveryWorld({ corruptRaw: '{"ver":2,"tasks":[' });
  w.run("renderRecoveryCenter()");
  assert.ok(w.node("recoveryList").children.some(x => x.text.includes("坏档原文")));
  assert.equal(w.run("loadWriteProtected"), true);
});
```

- [ ] **Step 2: 运行测试确认失败**

运行 `node 验收/test_recovery_ui.js`。

- [ ] **Step 3: 实现恢复中心**

在“我的 → 数据”下增加恢复卡片，显示：

- IndexedDB/localStorage 状态；
- revision 与最近提交时间；
- 坏档原文导出；
- 待交接记录；
- 已删除记录恢复；
- 运行快照状态；
- 自动备份与手动备份。

- [ ] **Step 4: 修正任务显示与恢复规则**

- 盘面显示 `T.task`，下一段选择显示 `S.activeTaskId`。
- 运行快照保留加时后的 `total`，不夹到默认 240 分钟。
- 完成交接事件重算轮次。
- 删除待办集后重置无效筛选条件。

- [ ] **Step 5: 运行测试确认通过**

运行 `node 验收/test_recovery_ui.js && npm test`。

- [ ] **Step 6: 提交检查点**

创建提交 `feat: add recovery center and honest restore states`。

---

### Task 8: 真实浏览器与 WebView2 E2E

**Files:**
- Create: `验收/page_storage_e2e.py`
- Modify: `.github/workflows/ci.yml`
- Modify: `README.md`
- Modify: `README.en.md`

**Interfaces:**
- E2E 使用临时 WebView2 profile，通过 CDP 打开两个页面并执行事务与计时锁测试。

- [ ] **Step 1: 写双窗口 E2E**

`验收/page_storage_e2e.py` 必须覆盖：

1. 两窗口各提交一个任务，最终两者均存在且 revision 连续。
2. 两窗口同时开始计时，只有一方成功。
3. 活动窗口关闭后另一窗口可开始。
4. 30 秒运行段在交接前被保全。
5. 清空写入失败时页面与 IndexedDB 均保留旧数据。
6. 245 分钟快照恢复后仍为 245 分钟。
7. 休息中断不改变专注成功率。
8. 坏档迁移后原文可导出。

- [ ] **Step 2: 运行 E2E 确认当前失败**

运行 `PYTHONIOENCODING=utf-8 python 验收/page_storage_e2e.py`。记录失败步骤。

- [ ] **Step 3: 修复实现直到 E2E 通过**

不得通过跳过断言、放宽阈值或屏蔽错误使测试变绿。

- [ ] **Step 4: 更新 CI**

CI 增加：

```yaml
- uses: actions/setup-node@v4
  with:
    node-version: "22"
- run: npm ci
- run: npm run test:all
```

保留现有 Ubuntu 逻辑门禁；Windows WebView2 E2E 在本地和后续 Windows CI 子项目执行。

- [ ] **Step 5: 更新文档**

README 增加：

- IndexedDB 数据位置；
- 旧 localStorage 迁移与回滚副本；
- 恢复中心入口；
- 新增测试命令；
- 多窗口计时规则。

- [ ] **Step 6: 提交检查点**

创建提交 `test: verify real multi-window storage and recovery`。

---

### Task 9: 最终回归与交付检查

**Files:**
- Modify: `index.html`
- Modify: `验收/*`
- Modify: `README.md`
- Modify: `README.en.md`

- [ ] **Step 1: 运行完整门禁**

```bash
npm run test:all
PYTHONIOENCODING=utf-8 python 验收/page_storage_e2e.py
git diff --check
```

- [ ] **Step 2: 检查单文件离线约束**

确认 `index.html` 不含新增远程 `src/href`、`fetch`、`XHR`、`WebSocket` 或运行时 npm 引用。

- [ ] **Step 3: 检查迁移回滚副本**

确认旧 localStorage 主档和运行快照仍存在，且新版本不再写入旧主档。

- [ ] **Step 4: 更新便携包**

仅在源码门禁与 WebView2 E2E 全部通过后，重新生成 `native/dist` 和桌面便携版；保留旧版本备份。

- [ ] **Step 5: 最终提交**

创建提交 `feat: complete data reliability upgrade`，记录测试结果和已知边界。
