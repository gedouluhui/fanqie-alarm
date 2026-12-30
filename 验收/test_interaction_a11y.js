"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");

const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

function cut(from, to) {
  const start = html.indexOf(from);
  const end = html.indexOf(to, start + from.length);
  assert.notEqual(start, -1, "missing anchor: " + from);
  assert.notEqual(end, -1, "missing anchor: " + to);
  return html.slice(start, end);
}

function toastWorld() {
  let timer = null;
  const focus = [];
  const toast = {
    textContent: "",
    style: {},
    inert: false,
    children: [],
    classList: {
      values: new Set(),
      add(value) { this.values.add(value); },
      remove(value) { this.values.delete(value); },
      toggle(value, on) { if (on) this.values.add(value); else this.values.delete(value); }
    },
    appendChild(child) { this.children.push(child); }
  };
  const context = vm.createContext({
    toastTimer: null,
    $: id => id === "toast" ? toast : null,
    document: {
      getElementById: id => id === "toast" ? toast : null,
      createElement: () => ({
        type: "",
        className: "",
        textContent: "",
        onclick: null,
        focus() { focus.push(this); }
      })
    },
    setTimeout: fn => { timer = fn; return 1; },
    clearTimeout: () => { timer = null; }
  });
  vm.runInContext(cut("function toast(msg,ms,act)", "/* ---------------- 番茄钟页渲染"), context);
  return { context, toast, focus, hide: () => timer && timer() };
}

test("CSP hashes cover every inline script", () => {
  const meta = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/);
  assert.ok(meta, "CSP meta is missing");
  const policy = meta[1];
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
  for (const script of scripts) {
    const hash = crypto.createHash("sha256").update(script, "utf8").digest("base64");
    assert.ok(policy.includes("sha256-" + hash), "inline script hash is missing");
  }
  assert.ok(policy.includes("connect-src 'none'"));
  assert.ok(policy.includes("object-src 'none'"));
  assert.ok(policy.includes("frame-src 'none'"));
});

test("toast action is clickable and hidden toast is removed from focus order", () => {
  const w = toastWorld();
  vm.runInContext('toast("deleted", 6000, {label:"撤销",fn:()=>{}})', w.context);
  assert.equal(w.toast.style.pointerEvents, "auto");
  assert.equal(w.toast.inert, false);
  w.hide();
  assert.equal(w.toast.style.pointerEvents, "none");
  assert.equal(w.toast.inert, true);
});

test("zen mode always switches to the timer page", () => {
  const navigated = [];
  const button = { setAttribute() {} };
  const context = vm.createContext({
    document: { body: { dataset: {} }, getElementById: id => id === "btnZen" ? button : null },
    $: id => id === "btnZen" ? button : null,
    setOpts() {},
    go: page => navigated.push(page)
  });
  vm.runInContext(cut("function setZen(on)", "function toggleZen()"), context);
  vm.runInContext("setZen(true)", context);
  assert.deepEqual(navigated, ["timer"]);
});

test("give-up reason dialog moves focus to an actionable control", () => {
  const active = { id: "" };
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, {
      value: "",
      innerHTML: "",
      classList: { add() {}, remove() {} },
      querySelectorAll: () => [],
      focus() { active.id = id; }
    });
    return nodes.get(id);
  };
  const context = vm.createContext({
    $: node,
    REASONS: ["临时有事"],
    pickedReason: null,
    reasonSessionId: null,
    ensureTimerIdentity: () => "s1",
    esc: value => String(value),
    setTimeout: fn => fn()
  });
  vm.runInContext(cut("let pickedReason=null;", '$("reasonCancel").onclick'), context);
  vm.runInContext("openReason()", context);
  assert.equal(active.id, "reasonCustom");
});

test("task menu moves focus to its first action", () => {
  const active = { id: "" };
  const firstAction = { dataset: { act: "pick" }, onclick: null, focus() { active.id = "task-action"; } };
  const menu = {
    innerHTML: "",
    querySelectorAll: () => [firstAction],
    querySelector: () => firstAction
  };
  const nodes = {
    maskTask: { classList: { add() {} } },
    taskMenuTitle: { textContent: "" },
    taskMenuSub: { textContent: "" },
    taskMenuList: menu,
    taskMenuClose: { onclick: null }
  };
  const context = vm.createContext({
    $: id => nodes[id],
    S: { tasks: [{ id: "t1", title: "Task", cid: "c1", est: 1, donePomo: 0 }], collections: [{ id: "c1", name: "默认" }], activeTaskId: null },
    esc: value => String(value),
    setTimeout: fn => fn()
  });
  vm.runInContext(cut("function openTaskMenu(id)", "/* 事件委托"), context);
  vm.runInContext("openTaskMenu('t1')", context);
  assert.equal(active.id, "task-action");
});

test("completion dialog moves focus to the next action", () => {
  const active = { id: "" };
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, {
      textContent: "",
      hidden: false,
      onclick: null,
      classList: { add() {}, remove() {} },
      focus() { active.id = id; }
    });
    return nodes.get(id);
  };
  const context = vm.createContext({ $: node, labelOf: kind => kind === "focus" ? "专注" : "休息", setTimeout: fn => fn() });
  vm.runInContext(cut("function showEnd(kind", "function labelOf(k)"), context);
  vm.runInContext("showEnd('focus',25,'short',0,'')", context);
  assert.equal(active.id, "endNext");
});

test("single-letter hotkeys only run on the timer page and ignore IME composition", () => {
  let handler = null;
  let zenToggles = 0;
  const page = { on: false, classList: { contains: name => name === "on" && page.on } };
  const context = vm.createContext({
    document: {
      body: { dataset: {} },
      querySelector: () => null,
      addEventListener: (name, fn) => { if (name === "keydown") handler = fn; },
      getElementById: id => id === "p-timer" ? page : null
    },
    $: id => id === "optPanel" ? { hidden: true } : id === "p-timer" ? page : null,
    toggleZen: () => { zenToggles++; },
    openKeys() {},
    newTaskNow() {},
    go() {},
    T: { status: "idle" }
  });
  vm.runInContext(cut('document.addEventListener("keydown",e=>{', 'window.addEventListener("beforeunload"'), context);
  const event = key => ({
    key,
    repeat: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: false,
    target: { matches: () => false, closest: () => null },
    preventDefault() {}
  });
  handler(event("z"));
  assert.equal(zenToggles, 0);
  page.on = true;
  handler(event("z"));
  assert.equal(zenToggles, 1);
  handler({ ...event("z"), isComposing: true });
  assert.equal(zenToggles, 1);
});
