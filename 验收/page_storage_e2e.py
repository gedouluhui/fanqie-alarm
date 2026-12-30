# -*- coding: utf-8 -*-
"""单 WebView2 宿主、双页面目标的数据可靠性 E2E。

两个目标共享同一 profile、IndexedDB、Web Locks 与 BroadcastChannel。
使用独立临时 profile，窗口放在屏幕外且不抢焦点。
"""
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time

import requests
import websocket

ROOT = Path(__file__).resolve().parents[1]
EXE = ROOT / "native" / "FqGlass.exe"
AXE_SOURCE = ROOT.joinpath("node_modules", "axe-core", "axe.min.js").read_text(encoding="utf-8")
PAGE_A = ROOT.joinpath("index.html").resolve().as_uri() + "?storage-e2e=a"
PAGE_B = ROOT.joinpath("index.html").resolve().as_uri() + "?storage-e2e=b"


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class PageSession:
    def __init__(self, port, marker):
        self.next_id = 0
        self.exceptions = []
        self.ws = None
        deadline = time.time() + 30
        last_error = None
        while time.time() < deadline:
            try:
                targets = requests.get("http://127.0.0.1:%d/json/list" % port, timeout=1).json()
                target = next(t for t in targets if t.get("type") == "page" and marker in t.get("url", ""))
                self.ws = websocket.create_connection(target["webSocketDebuggerUrl"], timeout=30)
                self.ws.send(json.dumps({"id": 0, "method": "Runtime.enable"}))
                self.ws.send(json.dumps({"id": -1, "method": "Page.enable"}))
                self.ev("'connected'")
                return
            except Exception as error:
                last_error = error
                time.sleep(0.2)
        raise RuntimeError("CDP timeout for %s: %r" % (marker, last_error))

    def ev(self, expression):
        self.next_id += 1
        mine = self.next_id
        self.ws.send(json.dumps({
            "id": mine,
            "method": "Runtime.evaluate",
            "params": {"expression": expression, "returnByValue": True, "awaitPromise": True}
        }))
        while True:
            message = json.loads(self.ws.recv())
            if message.get("method") == "Runtime.exceptionThrown":
                self.exceptions.append(message.get("params"))
                continue
            if message.get("id") != mine:
                continue
            if "error" in message:
                raise RuntimeError(str(message["error"]))
            result = message.get("result", {})
            if result.get("exceptionDetails"):
                raise RuntimeError(str(result["exceptionDetails"]))
            return result.get("result", {}).get("value")

    def emulate(self, width, height):
        self.next_id += 1
        mine = self.next_id
        self.ws.send(json.dumps({
            "id": mine,
            "method": "Emulation.setDeviceMetricsOverride",
            "params": {"width": width, "height": height, "deviceScaleFactor": 1, "mobile": False}
        }))
        while True:
            message = json.loads(self.ws.recv())
            if message.get("method") == "Runtime.exceptionThrown":
                self.exceptions.append(message.get("params"))
            elif message.get("id") == mine:
                if "error" in message:
                    raise RuntimeError(str(message["error"]))
                return

    def wait(self, expression, predicate=lambda value: bool(value), timeout=10):
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            last = self.ev(expression)
            if predicate(last):
                return last
            time.sleep(0.1)
        raise AssertionError("timeout waiting for %s; last=%r" % (expression, last))

    def reload(self):
        self.next_id += 1
        self.ws.send(json.dumps({"id": self.next_id, "method": "Page.reload", "params": {"ignoreCache": True}}))
        deadline = time.time() + 20
        while time.time() < deadline:
            message = json.loads(self.ws.recv())
            if message.get("method") == "Runtime.exceptionThrown":
                self.exceptions.append(message.get("params"))
            elif message.get("method") == "Page.loadEventFired":
                break
        else:
            raise AssertionError("reload load event timeout")
        self.wait("document.readyState==='complete'&&typeof T!=='undefined'&&dataReady===true", lambda value: value is True, 20)

    def close_page(self):
        if not self.ws:
            return
        try:
            self.ws.send(json.dumps({"id": self.next_id + 1, "method": "Page.close"}))
            self.next_id += 1
        except Exception:
            pass
        self.ws.close()
        self.ws = None


class Host:
    def __init__(self, udf):
        self.port = free_port()
        self.status = str(ROOT / "验收" / "FQSTORAGE.status.txt")
        startup = subprocess.STARTUPINFO()
        startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        startup.wShowWindow = 0
        self.process = subprocess.Popen([
            str(EXE), "--none", "--multi", "--no-taskbar", "--title", "FQSTORAGE",
            "--url", PAGE_A, "--udf", str(udf),
            "--rect", "-10000", "-10000", "520", "980",
            "--status", self.status, "--cdp", str(self.port)
        ], startupinfo=startup, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.a = PageSession(self.port, "storage-e2e=a")
        version = requests.get("http://127.0.0.1:%d/json/version" % self.port, timeout=5).json()
        browser = websocket.create_connection(version["webSocketDebuggerUrl"], timeout=30)
        browser.send(json.dumps({"id": 1, "method": "Target.createTarget", "params": {"url": PAGE_B}}))
        while True:
            message = json.loads(browser.recv())
            if message.get("id") == 1:
                if "error" in message:
                    raise RuntimeError(str(message["error"]))
                break
        browser.close()
        self.b = PageSession(self.port, "storage-e2e=b")

    def wait_target_closed(self, marker, timeout=10):
        deadline = time.time() + timeout
        while time.time() < deadline:
            targets = requests.get("http://127.0.0.1:%d/json/list" % self.port, timeout=2).json()
            if not any(t.get("type") == "page" and marker in t.get("url", "") for t in targets):
                return
            time.sleep(0.1)
        raise AssertionError("target did not close: " + marker)

    def status_text(self):
        try:
            return Path(self.status).read_text(encoding="utf-8", errors="replace")
        except OSError:
            return "(no status file)"

    def close(self):
        self.a.close_page()
        self.b.close_page()
        if self.process.poll() is None:
            self.process.terminate()
        try:
            self.process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            self.process.kill()
        try:
            os.remove(self.status)
        except OSError:
            pass


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def axe_scan(session):
    session.ev(AXE_SOURCE)
    return session.ev("""axe.run(document,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag22aa']}}).then(result=>result.violations.map(v=>({id:v.id,impact:v.impact,nodes:v.nodes.map(n=>({target:n.target,summary:n.failureSummary}))})))""")


def main():
    if not EXE.exists():
        print("E2E BLOCKED: missing", EXE)
        return 2
    udf = Path(tempfile.mkdtemp(prefix="fanqie-storage-e2e-"))
    host = None
    try:
        host = Host(udf)
        a, b = host.a, host.b
        a.wait("typeof dataReady!=='undefined'&&dataReady===true", lambda value: value is True, 20)
        b.wait("typeof dataReady!=='undefined'&&dataReady===true", lambda value: value is True, 20)
        print("PASS boot: both WebView2 targets use IndexedDB")
        resources = a.ev("performance.getEntriesByType('resource').map(entry=>entry.name)")
        require(not any(name.startswith(("http://", "https://")) for name in resources), "remote resource loaded: %r" % resources)
        print("PASS offline: no remote resources loaded")
        a.ev("location.href='https://example.com/'")
        time.sleep(0.5)
        require(a.ev("location.protocol==='file:'") is True, "host allowed remote navigation")
        print("PASS host boundary: remote navigation blocked")

        require(a.ev("commitChange(draft=>{draft.tasks.push({id:'task-a',title:'A',cid:'c1',est:1,createdAt:Date.now()})})") is True,
                "A task commit failed")
        b.wait("S.tasks.some(t=>t.id==='task-a')", lambda value: value is True)
        require(b.ev("commitChange(draft=>{draft.tasks.push({id:'task-b',title:'B',cid:'c1',est:1,createdAt:Date.now()})})") is True,
                "B task commit failed")
        a.wait("S.tasks.some(t=>t.id==='task-b')", lambda value: value is True)
        require(a.ev("S.tasks.length===2"), "concurrent commits lost a task")
        print("PASS concurrency: both targets merge committed revisions")

        require(a.ev("commitChange(draft=>{draft.settings.focus=1;draft.settings.sound='none';draft.settings.autoNext=false})") is True,
                "timer settings commit failed")
        require(a.ev("startDB('focus')") is True, "A could not start timer")
        require(b.ev("startDB('focus')") is False, "B started a second active timer")
        require(a.ev("(async()=>await dataDB.timerLockHeld())()") is True, "A does not hold timer lock")
        print("PASS timer lock: only one target can start")

        require(a.ev("T.acc=T.total;completeDB()") is True, "timer completion failed")
        a.wait("S.sessions.length===1", lambda value: value is True)
        b.wait("S.sessions.length===1", lambda value: value is True)
        require(a.ev("S.cycle===1"), "completion did not advance cycle")
        require(a.ev("S.sessions[0].status==='done'"), "completion status missing")
        print("PASS settlement: one session, one cycle increment, synced to both targets")

        require(b.ev("startDB('focus')") is True, "B could not take over released timer lock")
        require(b.ev("T.total=14700;saveRT()") is True, "extended runtime snapshot failed")
        b.close_page()
        host.wait_target_closed("storage-e2e=b")
        a.reload()
        restored = a.ev("(async()=>({status:T.status,total:T.total,runtime:await dataDB.getRuntime(),protected:loadWriteProtected,ready:dataReady}))()")
        print("RESTORED STATE:", restored)
        require(restored.get("status") == "pause", "closed-target runtime was not restored paused")
        require(restored.get("total") == 14700, "extended timer total was clamped")
        require(a.ev("(async()=>await dataDB.timerLockHeld())()") is True, "restored timer lock missing")
        require(a.ev("stopAllDB()") is True, "restored timer cleanup failed")
        print("PASS recovery: target close preserves 245-minute runtime and lock ownership")

        stats = a.ev("""(async()=>{
          const day=dayKey(new Date()), now=Date.now();
          await commitChange(()=>{},{session:{id:'focus-done',ts:now,startTs:now-60000,day,hour:10,type:'focus',minutes:1,status:'done'}});
          await commitChange(()=>{},{session:{id:'rest-abort',ts:now,startTs:now-30000,day,hour:11,type:'short',minutes:1,status:'abort',reason:'跳过'}});
          const s=buildStats(); return {pomos:s.pomos,aborts:s.aborts,reasons:s.reason.size};
        })()""")
        require(stats == {"pomos": 1, "aborts": 0, "reasons": 0}, "rest affected focus stats: %r" % stats)
        print("PASS statistics: rest abort does not affect focus success rate")

        backup = a.ev("dataDB.createBackup('e2e')")
        require(backup and backup.get("ok") is True, "backup creation failed")
        a.ev("go('me');renderRecoveryCenter()")
        a.wait("recoveryList.textContent.includes('e2e')", lambda value: value is True)
        require("revision" in a.ev("recoveryStatus.textContent"), "recovery status missing revision")
        print("PASS recovery center: backup and revision are visible")

        before = a.ev("S.tasks.length")
        rejected = a.ev("""(async()=>{
          const original=dataDB.replaceArchive;
          dataDB.replaceArchive=async()=>({ok:false,error:new Error('denied')});
          const result=await replaceAll({...S,tasks:[]});
          dataDB.replaceArchive=original;
          return result;
        })()""")
        require(rejected is False, "failed replace reported success")
        require(a.ev("S.tasks.length") == before, "failed replace changed memory")
        print("PASS rollback: rejected destructive commit leaves memory unchanged")

        a.ev("go('timer')")
        a.emulate(320, 520)
        time.sleep(0.2)
        compact = a.ev("""(()=>{const b=document.getElementById('btnMain').getBoundingClientRect();const m=document.getElementById('main').getBoundingClientRect();return {top:b.top,bottom:b.bottom,mainTop:m.top,mainBottom:m.bottom}})()""")
        require(compact["top"] >= compact["mainTop"] and compact["bottom"] <= compact["mainBottom"] + 1,
                "primary timer action is clipped at 320x520: %r" % compact)
        print("PASS responsive: primary timer action fits 320x520")
        a.emulate(900, 760)
        time.sleep(0.2)
        require(a.ev("getComputedStyle(document.querySelector('#p-timer.on .stage')).display==='grid'") is True,
                "wide timer layout did not switch to grid")
        print("PASS responsive: wide timer layout uses the available width")
        a.emulate(520, 980)

        serious = []
        for page in ("timer", "todo", "stat", "me"):
            a.ev("go('%s')" % page)
            time.sleep(0.4)
            violations = axe_scan(a)
            serious.extend(v for v in violations if v.get("impact") in ("critical", "serious"))
            print("AXE %s: %d violations" % (page, len(violations)))
        a.ev("commitChange(draft=>{draft.settings.dark=true;draft.settings.bg='dusk';}).then(()=>{applyTheme();go('timer')})")
        time.sleep(0.4)
        dark_violations = axe_scan(a)
        serious.extend(v for v in dark_violations if v.get("impact") in ("critical", "serious"))
        print("AXE dark-dusk timer: %d violations" % len(dark_violations))
        require(not serious, "serious accessibility violations: " + json.dumps(serious, ensure_ascii=False))
        print("PASS accessibility: no critical or serious axe violations")

        print("STORAGE-E2E ALL-OK")
        return 0
    except Exception as error:
        print("STORAGE-E2E FAIL:", repr(error))
        if host:
            print(host.status_text())
            print("A exceptions:", json.dumps(host.a.exceptions, ensure_ascii=False))
            print("B exceptions:", json.dumps(host.b.exceptions, ensure_ascii=False))
        return 5
    finally:
        if host:
            host.close()
        shutil.rmtree(udf, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
