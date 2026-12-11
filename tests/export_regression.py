"""Original-resolution export and portable project controls in an isolated browser profile."""
import argparse
import json
from pathlib import Path
from browser_regression import Browser


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--base-url')
    args = parser.parse_args()
    browser = Browser(args.base_url)
    success = False
    try:
        browser.call('Page.navigate', {'url': browser.url + '?demo=1&step=6'})
        browser.wait("document.querySelector('.step-btn.active')?.dataset.step === '6' && !SplitMergeEngine.getEngineStatus().pendingJobs")
        browser.wait("Boolean(localStorage.getItem('sm_active_project_id'))")
        browser.capture_viewport()
        browser.step(1)
        browser.evaluate("""document.getElementById('btnSbBrushAdd1').click();
            reviewViewport.callbacks.onBrushStart({x:280,y:650});
            reviewViewport.callbacks.onBrushMove({x:280,y:650},{x:288,y:650});
            reviewViewport.callbacks.onBrushEnd()""")
        browser.step(5.5)
        browser.evaluate("""document.getElementById('btnDetBrushRestore').click();
            reviewViewport.callbacks.onBrushStart({x:360,y:240});
            reviewViewport.callbacks.onBrushMove({x:360,y:240},{x:368,y:240});
            reviewViewport.callbacks.onBrushEnd()""")
        browser.step(6)
        browser.evaluate(Path(__file__).with_name('export-browser.js').read_text(encoding='utf-8'))
        report = browser.evaluate('runExportRegression()')
        print(json.dumps(report, ensure_ascii=True, indent=2))
        exceptions = [event for event in browser.events if event.get('method') == 'Runtime.exceptionThrown']
        assert not exceptions, exceptions
        success = True
    finally:
        browser.close(success)
