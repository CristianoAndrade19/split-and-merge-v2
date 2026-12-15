"""Check the actual cropped PNG from stage 3 and both clipboard paths in Chrome."""
import argparse
import base64
from pathlib import Path
import time
from browser_regression import Browser
from test_local_servers import LocalServerTests


def run(b, output_dir):
    b.call("Browser.setDownloadBehavior", {"behavior": "allow", "downloadPath": str(b.temp)})
    b.call("Page.navigate", {"url": b.url})
    b.wait("document.querySelector('.step-btn.active')?.dataset.step === '1'")
    b.capture_viewport()
    b.evaluate("""window.upload = async (id, color) => {
      const c=SplitMergeImageOps.createCanvas(320,280), ctx=c.getContext('2d');
      ctx.fillStyle=color; ctx.fillRect(0,0,320,280);
      const dt=new DataTransfer(), blob=await new Promise(resolve=>c.toBlob(resolve));
      dt.items.add(new File([blob], 'test.png', {type:blob.type}));
      const input=document.getElementById(id);
      input.files=dt.files; input.dispatchEvent(new Event('change'));
    }; upload('fileInputImg1','#663D30')""")
    b.wait("window.reviewViewport?.renderState.primaryCanvas?.width===320")
    b.evaluate("""window.polygon=[{x:0,y:0},{x:320,y:0},{x:320,y:130},{x:220,y:168},
        {x:100,y:168},{x:0,y:130}];
      reviewViewport.callbacks.onSelectionComplete({type:'lasso',polygon,cutPath:polygon})""")
    b.step(2)
    b.evaluate("""if (document.querySelector('#chkMatchImg2Density').checked)
      document.querySelector('#chkMatchImg2Density').click();
      upload('fileInputImg2','#E0AC88')""")
    b.wait("!!document.querySelector('#thumbFace2 canvas')")
    b.step(3)
    b.evaluate("""if (!document.querySelector('#chkExportCrop').checked)
      document.querySelector('#chkExportCrop').click();
      window.selectMode=mode=>{
        const el=document.querySelector('#selSkinTransition');
        el.value=mode; el.dispatchEvent(new Event('change'));
      };
      document.querySelector('#pillPreviewCut3').click()""")
    assert b.evaluate("""document.querySelector('#selSkinTransition').value==='auto' &&
      !reviewViewport.renderState.guideCutPath && !reviewViewport.renderState.maskOverlayCanvas &&
      !reviewViewport.renderState.targetSubBox && reviewViewport.mode === 'pan'""")
    b.evaluate("""window.preview=()=>reviewViewport.renderState.primaryCanvas;
      window.at=(x,y)=>[...preview().getContext('2d').getImageData(x,y,1,1).data];
      window.expected=preview().toDataURL()""")
    assert b.evaluate("at(160,30)") == [224, 172, 136, 255]
    assert b.evaluate("at(160,168)") == [102, 61, 48, 255]
    assert b.evaluate("at(160,167)") == [102, 61, 48, 255]
    b.evaluate("selectMode('off')")
    assert b.evaluate("at(160,167)") == [224, 172, 136, 255]
    b.evaluate("selectMode('auto')")
    assert b.evaluate("preview().toDataURL()===expected")
    # Intercept only the last OS call. Exercise ClipboardItem + PNG encoding
    # without replacing anything in the user's real clipboard.
    b.evaluate("""navigator.clipboard.write=async items=>{
        window.copied=await items[0].getType('image/png');
      };
      document.querySelector('#copyFaceImp').click();
      document.querySelector('#dlFaceImp').click()""")
    b.wait("!!window.copied")
    # Desktop creates a numbered subfolder for the current export destination.
    filename = "face_mais_bordas_imprecisas.png"
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        file = next(output_dir.rglob(filename), None)
        if file and file.stat().st_size:
            break
        time.sleep(.1)
    else:
        raise AssertionError(b.evaluate("document.querySelector('#toastContainer').innerText"))
    print("Verified export path:", file.relative_to(output_dir))
    data = base64.b64encode(file.read_bytes()).decode()
    b.evaluate(f"window.downloaded=()=>fetch('data:image/png;base64,{data}').then(r=>r.blob());void 0")
    b.evaluate("""window.verifyPng=async blob=>{
      const bitmap=await createImageBitmap(blob), {width:w,height:h}=bitmap;
      const out=SplitMergeImageOps.createCanvas(w,h), ctx=out.getContext('2d');
      ctx.drawImage(bitmap,0,0); bitmap.close();
      const png=ctx.getImageData(0,0,w,h).data;
      const original=preview().getContext('2d').getImageData(0,0,w,h).data;
      return w===320 && h===204 && png[(h-1)*w*4+3]===0 &&
        png[((h-1)*w+160)*4+3]===255 && png.every((v,i)=>v===original[i]);
    };void 0""")
    assert b.evaluate("downloaded().then(verifyPng)")
    assert b.evaluate("verifyPng(copied)")
    b.evaluate("""window.savedPreview=SplitMergeImageOps.sourceToCanvas(preview());
      window.preview=()=>savedPreview;window.copied=null""")
    b.step(4)
    b.evaluate("document.querySelector('#sbQuickCopyImp').click()")
    b.wait("!!window.copied")
    assert b.evaluate("verifyPng(copied)")
    b.step(3)
    b.evaluate("selectMode('wide')")
    count = b.evaluate("SplitMergeDiagnostics.report().operations['step3.compose'].count")
    b.evaluate("""const expandControl=document.querySelector('#rngExpandPx');
      expandControl.value=30; expandControl.dispatchEvent(new Event('input'));
      expandControl.dispatchEvent(new Event('change'))""")
    assert b.evaluate("SplitMergeDiagnostics.report().operations['step3.compose'].count") == count
    b.wait("""(async()=>{const id=localStorage.getItem('sm_active_project_id');
      if(!id) return false;
      const rec=await SplitMergeStorage.loadProject(id);
      return rec?.metaRecord.activeStep===3 && rec.metaRecord.meta.skinTransition==='wide' &&
        rec.metaRecord.meta.exportCroppedMode})()""")
    b.reload(3)
    assert b.evaluate("""document.querySelector('#selSkinTransition').value==='wide' &&
      document.querySelector('#chkExportCrop').checked""")
    b.evaluate("""document.querySelector('#segModeCustom').click();
      const polygon=[{x:0,y:0},{x:320,y:0},{x:320,y:200},{x:0,y:200}];
      reviewViewport.callbacks.onSelectionComplete({type:'lasso',polygon,cutPath:polygon});
      document.querySelector('#pillPreviewCut3').click()""")
    assert b.evaluate("""reviewViewport.mode === 'pan' && !reviewViewport.renderState.guideCutPath &&
      reviewViewport.renderState.primaryCanvas.getContext('2d').getImageData(160,167,1,1).data[0]===102""")
    assert not [e for e in b.events if e.get('method') == 'Runtime.exceptionThrown']
    print("PASS: curved mask, auto/off, cropped PNG, both clipboard PNGs, autosave, reload, custom cut")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path)
    parser.add_argument("--mobile", action="store_true", help="Emulate a narrow viewport and reduced-memory mode")
    args = parser.parse_args()
    if args.exe:
        LocalServerTests.exe = args.exe.resolve()
        LocalServerTests.setUpClass()
    browser = None
    success = False
    try:
        browser = Browser(f"http://127.0.0.1:{LocalServerTests.port}/" if args.exe else None)
        if args.mobile:
            browser.call("Emulation.setDeviceMetricsOverride", {
                "width": 390, "height": 820, "deviceScaleFactor": 2, "mobile": True})
        run(browser, LocalServerTests.root / "data" if args.exe else browser.temp)
        success = True
    finally:
        if browser:
            browser.close(success)
        if args.exe:
            LocalServerTests.tearDownClass()
