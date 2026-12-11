"""Real editor undo/redo, incremental rendering and new UI controls in an isolated profile."""
from browser_regression import Browser
from pathlib import Path
import base64


def run(b):
    def check(name, value):
        assert value, name
        print('PASS:', name, flush=True)

    b.call('Page.navigate', {'url': b.url + '?demo=1&step=1'})
    b.wait("document.getElementById('sidebarContent').dataset.step==='1'")
    b.capture_viewport()
    mask_hash = """(()=>{const c=reviewViewport.renderState.maskOverlayCanvas;if(!c)return null;
      const data=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let h=2166136261;
      for(const n of data)h=Math.imul(h^n,16777619);return h>>>0})()"""
    stroke = """reviewViewport.callbacks.onBrushStart();reviewViewport.callbacks.onBrushMove({x:X,y:650},{x:X+12,y:650});reviewViewport.callbacks.onBrushEnd()"""
    original = b.evaluate(mask_hash)
    b.evaluate("document.getElementById('btnSbBrushAdd1').click()")
    b.evaluate(stroke.replace('X', '200'))
    painted1 = b.evaluate(mask_hash)
    b.evaluate(stroke.replace('X', '420'))
    painted2 = b.evaluate(mask_hash)
    check('independent strokes change the mask', len({original, painted1, painted2}) == 3)
    b.evaluate("document.getElementById('btnUndoEdit').click()")
    check('first undo restores exact previous stroke', b.evaluate(mask_hash) == painted1)
    b.evaluate("document.getElementById('btnUndoEdit').click()")
    check('second undo restores original polygon and mask', b.evaluate(mask_hash) == original)
    b.evaluate("document.getElementById('btnRedoEdit').click()")
    check('redo restores first stroke', b.evaluate(mask_hash) == painted1)
    b.evaluate("document.getElementById('btnRedoEdit').click()")
    check('redo restores second stroke', b.evaluate(mask_hash) == painted2)
    for control in ['sbSmoothCut1', 'sbFlipRole1', 'sbClearCut1']:
        b.evaluate(f"document.getElementById('{control}').click()")
        changed = b.evaluate(mask_hash)
        check(control + ' changes selection', changed != painted2)
        b.evaluate("document.getElementById('btnUndoEdit').click()")
        check(control + ' undo restores pixels', b.evaluate(mask_hash) == painted2)
        b.evaluate("document.getElementById('btnRedoEdit').click()")
        check(control + ' redo restores pixels', b.evaluate(mask_hash) == changed)
        b.evaluate("document.getElementById('btnUndoEdit').click()")
    b.evaluate(stroke.replace('X', '560'))
    check('new edit discards redo', b.evaluate("document.getElementById('btnRedoEdit').disabled"))
    painted3 = b.evaluate(mask_hash)
    b.call('Input.dispatchKeyEvent', {'type': 'keyDown', 'key': 'z', 'code': 'KeyZ', 'modifiers': 2, 'windowsVirtualKeyCode': 90})
    check('Ctrl+Z invokes undo', b.evaluate(mask_hash) == painted2)
    b.call('Input.dispatchKeyEvent', {'type': 'keyDown', 'key': 'Z', 'code': 'KeyZ', 'modifiers': 10, 'windowsVirtualKeyCode': 90})
    check('Ctrl+Shift+Z invokes redo', b.evaluate(mask_hash) == painted3)
    b.evaluate("document.getElementById('btnAutoSelectFace').click()")
    b.call('Input.dispatchKeyEvent', {'type': 'keyDown', 'key': 'z', 'code': 'KeyZ', 'modifiers': 2, 'windowsVirtualKeyCode': 90})
    check('modal prevents editor undo shortcuts', b.evaluate(mask_hash) == painted3)
    b.call('Input.dispatchKeyEvent', {'type': 'keyDown', 'key': 'Escape', 'code': 'Escape', 'windowsVirtualKeyCode': 27})
    b.evaluate("window.firstStepNode=document.querySelector('[data-step=\"1\"]')")
    b.step(2); b.step(1)
    check('stepper retains its controls and focus targets', b.evaluate("firstStepNode===document.querySelector('[data-step=\"1\"]')"))
    b.evaluate("document.getElementById('btnViewSettings').click()")
    b.wait("Boolean(document.getElementById('advancedProjectTools'))")
    check('memory and proxy defaults are exposed', b.evaluate("document.getElementById('desktopEditEdge').value==='2048' && document.getElementById('computeMemory').value==='192'"))
    b.evaluate("document.getElementById('computeMemory').value='64';document.getElementById('computeMemory').dispatchEvent(new Event('change'))")
    check('memory setting updates the engine budget', b.evaluate("SplitMergeEngine.getEngineStatus().cacheBudgetBytes===64*1048576"))
    check('diagnostics include UI and viewport timing', b.evaluate("Boolean(SplitMergeDiagnostics.report().operations['viewport.draw']) && Boolean(SplitMergeDiagnostics.report().operations['ui.render'])"))
    b.call('Emulation.setDeviceMetricsOverride', {'width': 390, 'height': 844, 'deviceScaleFactor': 1, 'mobile': True})
    b.evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))")
    check('settings fit a 390px mobile viewport', b.evaluate("document.documentElement.scrollWidth<=innerWidth"))
    check('all mobile header actions remain reachable', b.evaluate("['btnResetAll','btnLoadDemo','selDataFolder'].every(id=>{const r=document.getElementById(id).getBoundingClientRect();return r.left>=0&&r.right<=innerWidth})"))
    b.evaluate("document.getElementById('btnViewStudio').click();document.querySelector('.project-menu').open=true")
    check('project actions fit mobile viewport', b.evaluate("(()=>{const r=document.querySelector('.project-menu-panel').getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.bottom<=innerHeight})()"))
    report = Path(__file__).resolve().parent / 'reports'
    report.mkdir(exist_ok=True)
    shot = b.call('Page.captureScreenshot', {'format': 'png'})['data']
    (report / 'editor-mobile.png').write_bytes(base64.b64decode(shot))
    check('no unhandled JavaScript exceptions', not [e for e in b.events if e.get('method') == 'Runtime.exceptionThrown'])


if __name__ == '__main__':
    browser, success = Browser(), False
    try:
        run(browser)
        success = True
    finally:
        browser.close(success)
