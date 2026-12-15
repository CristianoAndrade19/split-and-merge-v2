"""Real local MediaPipe inference, cache reuse and verified offline shell checks.

Run after prepare_assets.ps1. Requires the same Chrome/websocket-client as browser_regression.py.
All network/storage state belongs to an isolated temporary browser profile.
"""
import json
import argparse
from pathlib import Path
import functools
import http.server
import shutil
import subprocess
import tempfile
import threading
from browser_regression import Browser, QuietHandler


def run(browser):
    browser.call('Network.enable')
    browser.call('Network.setBlockedURLs', {'urls': ['https://*']})
    browser.call('Page.navigate', {'url': browser.url + '?demo=1&step=1'})
    browser.wait("typeof SplitMergeFaceSeg !== 'undefined' && typeof SplitMergeOffline !== 'undefined'")
    result = browser.evaluate("""(async()=>{
      const O=SplitMergeImageOps,F=SplitMergeFaceSeg,demo=await O.generateDemoAssets();
      const image=O.sourceToCanvas(demo.img1.img),t=performance.now();
      let ticks=0;const timer=setInterval(()=>ticks++,20);
      const first=await F.segmentImageCategories(image),firstMs=performance.now()-t;
      clearInterval(timer);
      const before=F.getDiagnostics();const t2=performance.now();
      const second=await F.segmentImageCategories(image),cachedMs=performance.now()-t2;
      const same=first.categories.every((v,i)=>v===second.categories[i]);
      first.categories.fill(99);
      const third=await F.segmentImageCategories(image);
      image.getContext('2d').fillRect(0,0,64,64);
      await F.segmentImageCategories(image);
      const mutated=F.getDiagnostics();
      const landmarks=await F.detectFaceLandmarks3D(image);
      await F.detectFaceLandmarks3D(image);
      const after=F.getDiagnostics();
      F.releaseResources();
      const pending=F.segmentImageCategories(image).then(()=> 'unexpected-success',error=>error.name);
      F.releaseResources();
      const cancelled=await pending;
      O.releaseCanvas(image);
      return {same,independent:!third.categories.includes(99),pixels:second.categories.length,
        firstMs:Math.round(firstMs),cachedMs:Math.round(cachedMs),ticks,cancelled,before,mutated,after,
        hasFace:landmarks.hasFace,released:F.getDiagnostics()};
    })()""")
    assert result['pixels'] > 0
    assert result['same'] and result['independent']
    assert result['before']['modelLoads'] == 1
    assert result['before']['backend'] == 'worker'
    assert result['ticks'] > 5, 'First inference blocked the UI timer'
    assert result['mutated']['modelLoads'] == 1
    assert result['mutated']['inferences'] == 2
    assert result['after']['modelLoads'] == 2
    assert result['after']['cacheHits'] >= 3
    assert result['after']['cachedResults'] <= 2
    assert result['released']['activeModel'] is None
    assert result['released']['cachedInputBytes'] == 0
    assert result['cancelled'] == 'AbortError'
    print('PASS: real local inference, exact-input cache, mutation invalidation and bounded model release', flush=True)
    print(json.dumps(result, ensure_ascii=False), flush=True)

    browser.wait('Boolean(navigator.serviceWorker.controller)')
    cancelled = browser.evaluate('''(async()=>{const unsubscribe=SplitMergeOffline.subscribe(status=>{
      if(status.completed>=2 && status.state==='preparing')SplitMergeOffline.cancel();
    });try{return await SplitMergeOffline.prepare()}finally{unsubscribe()}})()''')
    assert not cancelled['ready'] and cancelled['state'] == 'cancelled', cancelled
    ready = browser.evaluate('SplitMergeOffline.prepare()')
    assert ready['ready'], ready
    assert ready['completed'] == ready['total'] and ready['total'] > 30
    print('PASS: every shell/model asset verified and cached', ready['total'], flush=True)
    # Prove corrupt cached resources invalidate ready, then a new preparation repairs them.
    corrupted = browser.evaluate("""(async()=>{const c=await caches.open('sm-studio-verified-4.1.1');
      await c.put(new URL('./js/geometry.js',document.baseURI),new Response('broken'));
      return SplitMergeOffline.verify()})()""")
    assert not corrupted['ready'] and corrupted['state'] == 'error'
    repaired = browser.evaluate('SplitMergeOffline.prepare()')
    assert repaired['ready'], repaired
    print('PASS: corrupted cache detected and repaired', flush=True)
    browser.call('Network.emulateNetworkConditions', {
        'offline': True, 'latency': 0, 'downloadThroughput': 0, 'uploadThroughput': 0})
    browser.call('Page.navigate', {'url': browser.url})
    browser.wait("typeof SplitMergeOffline !== 'undefined' && document.readyState==='complete'")
    verified = browser.evaluate('SplitMergeOffline.verify()')
    assert verified['ready'], verified
    browser.evaluate("""(async()=>{const d=await SplitMergeImageOps.generateDemoAssets();
      const r=await SplitMergeFaceSeg.segmentImageCategories(d.img1.img);
      if(!r.categories.length)throw new Error('No offline categories');
      SplitMergeFaceSeg.releaseResources()})()""")
    print('PASS: reload and real inference with browser network disabled', flush=True)
    errors = [event for event in browser.events if event.get('method') == 'Runtime.exceptionThrown']
    assert not errors, errors


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--exe', type=Path, help='Validate the packaged desktop assets in an isolated folder')
    args = parser.parse_args()
    if args.exe:
        from test_local_servers import LocalServerTests
        LocalServerTests.exe = args.exe.resolve()
        LocalServerTests.setUpClass()
        browser = Browser(f'http://127.0.0.1:{LocalServerTests.port}/')
        success = False
        try:
            run(browser)
            success = True
        finally:
            browser.close(success)
            LocalServerTests.tearDownClass()
        raise SystemExit(0)
    # Freeze sources before hashing so another development edit cannot change an asset mid-check.
    root = Path(__file__).resolve().parents[1]
    with tempfile.TemporaryDirectory(prefix='splitmerge-offline-assets-') as directory:
        snapshot = Path(directory).resolve()
        assert snapshot.parent == Path(tempfile.gettempdir()).resolve()
        for name in ['index.html', 'sw.js', 'manifest.webmanifest', 'prompt_original_hair.txt', 'prompt_reference_hair.txt', 'prepare_assets.ps1']:
            shutil.copy2(root / name, snapshot / name)
        for name in ['js', 'css', 'assets']:
            shutil.copytree(root / name, snapshot / name)
        subprocess.run(['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', str(snapshot / 'prepare_assets.ps1')], check=True)
        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(QuietHandler, directory=str(snapshot)))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        browser = Browser(f'http://127.0.0.1:{server.server_port}/')
        success = False
        try:
            run(browser)
            success = True
        finally:
            browser.close(success)
            server.shutdown()
