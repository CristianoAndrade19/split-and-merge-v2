"""Browser regressions using Chrome/Edge and websocket-client; no app test hooks.

Run: python tests/browser_regression.py [--base-url http://127.0.0.1:8765/]
All browser storage belongs to a new temporary profile. Existing projects are untouched.
"""
import argparse
import functools
import http.server
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.request

import websocket


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


class Browser:
    def __init__(self, url=None):
        self.temp = Path(tempfile.mkdtemp(prefix="split-merge-regression-")).resolve()
        self.server = None
        self.events = []
        self.sequence = 0
        self.ws = None
        candidates = [os.environ.get("CHROME_PATH", ""),
                      r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                      r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"]
        browser = next((p for p in candidates if p and Path(p).is_file()), None)
        if not browser:
            raise RuntimeError("Set CHROME_PATH to Chrome or Edge.")
        if url is None:
            root = Path(__file__).resolve().parents[1]
            self.server = http.server.ThreadingHTTPServer(
                ("127.0.0.1", 0), functools.partial(QuietHandler, directory=str(root)))
            threading.Thread(target=self.server.serve_forever, daemon=True).start()
            url = f"http://127.0.0.1:{self.server.server_port}/"
        self.url = url.rstrip("/") + "/"
        self.process = subprocess.Popen([
            browser, "--headless=new", "--no-first-run", "--no-default-browser-check",
            "--disable-background-networking", "--remote-debugging-port=0",
            "--remote-allow-origins=http://localhost", f"--user-data-dir={self.temp / 'profile'}",
            "about:blank"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        active_port = self.temp / "profile" / "DevToolsActivePort"
        deadline = time.monotonic() + 20
        while not active_port.exists():
            if time.monotonic() > deadline:
                raise RuntimeError("Browser did not start.")
            time.sleep(.1)
        port = active_port.read_text().splitlines()[0]
        targets = json.load(urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list"))
        target = next(t for t in targets if t["type"] == "page")
        self.ws = websocket.create_connection(target["webSocketDebuggerUrl"], origin="http://localhost", timeout=45)
        self.call("Page.enable")
        self.call("Runtime.enable")
        self.call("Emulation.setDeviceMetricsOverride", {
            "width": 1440, "height": 1000, "deviceScaleFactor": 1, "mobile": False})

    def call(self, method, params=None):
        self.sequence += 1
        seq = self.sequence
        self.ws.send(json.dumps({"id": seq, "method": method, "params": params or {}}))
        while True:
            response = json.loads(self.ws.recv())
            if response.get("id") == seq:
                if "error" in response:
                    raise RuntimeError(response["error"])
                return response.get("result", {})
            self.events.append(response)

    def evaluate(self, expression):
        result = self.call("Runtime.evaluate", {
            "expression": expression, "awaitPromise": True, "returnByValue": True})
        if "exceptionDetails" in result:
            raise AssertionError(result["exceptionDetails"])
        return result.get("result", {}).get("value")

    def wait(self, expression, timeout=20):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            value = self.evaluate(expression)
            if value:
                return value
            time.sleep(.08)
        raise AssertionError("Timed out: " + expression)

    def capture_viewport(self):
        self.evaluate("""(()=>{const p=SplitMergeViewport.prototype, old=p.requestRender;
          p.requestRender=function(...args){window.reviewViewport=this;return old.apply(this,args)};
          document.querySelector('.step-btn.active').click()})()""")

    def step(self, number):
        self.evaluate(f"document.querySelector('[data-step=\"{number}\"]').click()")
        self.wait(f"document.getElementById('sidebarContent').dataset.step === '{number}' && !SplitMergeEngine.getEngineStatus().pendingJobs")

    def reload(self, step):
        # Let the intentional crash-loop guard finish before another deliberate reload.
        self.wait("!localStorage.getItem('sm_resume_guard')")
        self.call("Page.navigate", {"url": self.url})
        self.wait(f"document.querySelector('.step-btn.active')?.dataset.step === '{step}' && "
                  "document.getElementById('toastContainer')?.innerText.includes('restaurado')")
        self.capture_viewport()

    def close(self, success):
        if self.ws:
            try:
                self.call("Browser.close")
            except Exception:
                pass
            self.ws.close()
        try:
            self.process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            self.process.terminate()
            self.process.wait(timeout=5)
        if self.server:
            self.server.shutdown()
        if success:
            # Only the unique directory created by this test may be removed.
            assert self.temp.parent == Path(tempfile.gettempdir()).resolve()
            assert self.temp.name.startswith("split-merge-regression-")
            shutil.rmtree(self.temp, ignore_errors=True)
        else:
            print("Failure profile retained:", self.temp)


def run(b):
    def check(name, condition):
        assert condition, name
        print("PASS:", name, flush=True)

    b.call("Page.navigate", {"url": b.url + "?demo=1&step=6"})
    b.wait("document.querySelector('.step-btn.active')?.dataset.step === '6'")
    b.wait("Boolean(localStorage.getItem('sm_active_project_id'))")
    b.capture_viewport()
    for step in (1, 2, 3, 4, 5, 5.5, 6):
        b.step(step)
        check(f"stage {step}", b.evaluate("reviewViewport.renderState.primaryCanvas?.width > 0"))

    # Exercise the app's real brush callbacks; viewport coordinates do not affect these checks.
    b.step(1)
    b.evaluate("document.getElementById('btnSbBrushAdd1').click()")
    brush = "reviewViewport.callbacks.onBrushStart({x:X,y:Y});reviewViewport.callbacks.onBrushMove({x:X,y:Y},{x:X+8,y:Y});reviewViewport.callbacks.onBrushEnd()"
    b.evaluate(brush.replace("X", "280").replace("Y", "650"))
    b.wait("(async()=>{const r=await SplitMergeStorage.loadProject(localStorage.getItem('sm_active_project_id'));return !!r?.blobsRecord.mask1Data})()")
    b.reload(1)
    check("stage 1 brush survives reload", b.evaluate("reviewViewport.renderState.maskOverlayCanvas.getContext('2d').getImageData(280,650,1,1).data[2] > 200"))

    b.step(3)
    b.evaluate("document.getElementById('segModeCustom').click();document.getElementById('btnSbBrushAdd3').click()")
    pixel = "[...reviewViewport.renderState.maskOverlayCanvas.getContext('2d').getImageData(360,600,1,1).data]"
    before = b.evaluate(pixel)
    b.evaluate(brush.replace("X", "360").replace("Y", "600"))
    painted = b.evaluate(pixel)
    check("custom brush changes region", painted != before)
    b.wait("(async()=>{const r=await SplitMergeStorage.loadProject(localStorage.getItem('sm_active_project_id'));return !!r?.blobsRecord.customMask2Data && r.metaRecord.activeStep===3})()")
    b.reload(3)
    check("stage 3 brush survives reload", b.evaluate(pixel) == painted)

    b.step(5.5)
    b.evaluate("document.getElementById('btnDetBrushRestore').click()")
    b.evaluate(brush.replace("X", "360").replace("Y", "240"))
    b.evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))")
    hash_image = """(()=>{const c=reviewViewport.renderState.primaryCanvas;
      const a=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let hash=2166136261;
      for(const value of a)hash=Math.imul(hash^value,16777619);return hash>>>0})()"""
    painted_hash = b.evaluate(hash_image)
    b.wait("(async()=>{const r=await SplitMergeStorage.loadProject(localStorage.getItem('sm_active_project_id'));return !!r?.blobsRecord.restoreMaskData && r.metaRecord.activeStep===5.5})()")
    check("soft restoration weights persisted", b.evaluate("""(async()=>{const r=await SplitMergeStorage.loadProject(localStorage.getItem('sm_active_project_id'));
      return new Set(SplitMergeStorage.decodeMask(r.blobsRecord.restoreMaskData,r.metaRecord.width,r.metaRecord.height)).size>2})()"""))
    b.reload(5.5)
    check("restored output identical after reload", b.evaluate(hash_image) == painted_hash)
    check("restoration remains editable", b.evaluate("!document.getElementById('btnDetClearBrush').disabled"))
    b.evaluate("document.getElementById('btnDetClearBrush').click()")
    b.wait("(async()=>{const r=await SplitMergeStorage.loadProject(localStorage.getItem('sm_active_project_id'));return r.blobsRecord.restoreMaskData===null})()")
    check("clearing restoration autosaves", True)
    b.evaluate("document.getElementById('btnDetUndoBrush').click()")
    b.wait("(async()=>{const r=await SplitMergeStorage.loadProject(localStorage.getItem('sm_active_project_id'));return !!r.blobsRecord.restoreMaskData})()")
    b.reload(5.5)
    check("undoing clear autosaves exact restoration", b.evaluate(hash_image) == painted_hash)

    # Force a current Worker failure at each commit and observe a full-resolution CPU result.
    cases = [(5, "runStep5MergeAsync", "SplitMergeSeam", "mergeFinalAdvanced", "facePreciseCanvas", "rngFinalRadius", 37),
             (5.5, "runStep55DetailsAsync", "SplitMergeDetailPolish", "applyDetailPolish", "inputFinalCanvas", "rngDetGrain", 30),
             (6, "runStep6SkinAsync", "SplitMergeSkinPost", "applySkinPostProcess", "inputFinalCanvas", "rngSkinStrength", 73)]
    for step, method, namespace, cpu_method, source, slider, value in cases:
        b.step(step)
        b.evaluate(f"""window.reviewCpuCalls=0;window.reviewOriginalJob=SplitMergeEngine.{method};
          window.reviewOriginalCpu={namespace}.{cpu_method};
          SplitMergeEngine.{method}=async()=>({{failed:true,stage:{step},seq:SplitMergeEngine.bumpStageSeq({step}),reason:'injected regression failure'}});
          {namespace}.{cpu_method}=function(p){{if(p.{source}.width===720)reviewCpuCalls++;return reviewOriginalCpu(p)}};
          document.getElementById('{slider}').value={value};document.getElementById('{slider}').dispatchEvent(new Event('input',{{bubbles:true}}))""")
        b.wait("reviewCpuCalls>0 && reviewViewport.renderState.primaryCanvas?.width===720")
        check(f"CPU fallback after Worker failure at {step}", True)
        b.evaluate(f"SplitMergeEngine.{method}=reviewOriginalJob;{namespace}.{cpu_method}=reviewOriginalCpu")

    b.step(5.5)
    b.evaluate("document.getElementById('rngDetGrain').value=35;document.getElementById('rngDetGrain').dispatchEvent(new Event('input',{bubbles:true}))")
    b.wait("SplitMergeEngine.getEngineStatus().lastBackend==='worker' && reviewViewport.renderState.primaryCanvas?.width===720")
    check("real Worker still commits after fallback", True)

    check("closed dialog cannot receive focus", b.evaluate("document.getElementById('btnAutoCancel').focus();document.activeElement.id!=='btnAutoCancel'"))
    b.step(1)
    opener = "btnAutoSelectFace"
    assert opener, "auto-select dialog opener"
    b.evaluate(f"document.getElementById('{opener}').focus();document.getElementById('{opener}').click()")
    b.wait("document.querySelector('.modal-backdrop.open')?.contains(document.activeElement)")
    check("dialog takes focus and isolates background", b.evaluate("document.querySelector('.app-shell').inert"))
    b.call("Input.dispatchKeyEvent", {"type": "keyDown", "key": "Escape", "code": "Escape", "windowsVirtualKeyCode": 27})
    b.wait("!document.querySelector('.modal-backdrop.open')")
    check("Escape returns focus", b.evaluate(f"document.activeElement.id==='{opener}' && !document.querySelector('.app-shell').inert"))
    accessibility = Path(__file__).with_name('accessibility-browser.js').read_text(encoding='utf-8')
    b.evaluate(accessibility)
    for cycle in range(3):
        check(f"16 keyboard and accessibility regressions, rapid reopen {cycle + 1}", b.evaluate("runAccessibilityRegression()")['passed'] == 16)

    # Migrate one copy back to the legacy binary-PNG record, preserving the original test project.
    b.evaluate("""(async()=>{const s=SplitMergeStorage,r=await s.loadProject(localStorage.getItem('sm_active_project_id'));
      const w=r.metaRecord.width,h=r.metaRecord.height,mask=s.decodeMask(r.blobsRecord.mask1Data,w,h);
      const c=SplitMergeImageOps.createCanvas(w,h),ctx=c.getContext('2d'),im=ctx.createImageData(w,h);
      for(let i=0;i<mask.length;i++){im.data[i*4]=im.data[i*4+1]=im.data[i*4+2]=mask[i]?255:0;im.data[i*4+3]=255}
      ctx.putImageData(im,0,0);r.blobsRecord.mask1Bytes=await s.canvasToStoredBytes(c,'image/png');
      SplitMergeImageOps.releaseCanvas(c);delete r.blobsRecord.mask1Data;delete r.blobsRecord.customMask2Data;delete r.blobsRecord.restoreMaskData;
      r.metaRecord.id+='_legacy';r.blobsRecord.id=r.metaRecord.id;r.metaRecord.meta.version=2;r.metaRecord.activeStep=1;
      await s.saveProject(r.metaRecord,r.blobsRecord);localStorage.setItem('sm_active_project_id',r.metaRecord.id)})()""")
    b.reload(1)
    check("legacy PNG masks reopen", b.evaluate("reviewViewport.renderState.maskOverlayCanvas.getContext('2d').getImageData(280,650,1,1).data[2] > 200"))
    b.call("Emulation.setDeviceMetricsOverride", {"width": 390, "height": 844, "deviceScaleFactor": 1, "mobile": True})
    b.evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))")
    check("390px layout has no horizontal overflow", b.evaluate("document.documentElement.scrollWidth<=innerWidth"))
    exceptions = [e for e in b.events if e.get("method") == "Runtime.exceptionThrown"]
    check("no unhandled JavaScript exceptions", not exceptions)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--base-url")
    args = parser.parse_args()
    browser = Browser(args.base_url)
    success = False
    try:
        run(browser)
        success = True
    except Exception:
        print("Browser state:", browser.evaluate("({step:document.querySelector('.step-btn.active')?.dataset.step,toasts:document.getElementById('toastContainer')?.innerText})"))
        raise
    finally:
        browser.close(success)
