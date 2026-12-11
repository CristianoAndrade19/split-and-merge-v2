"""Run compute cache/quality checks in the real Chrome browser.

Requires the same local Chrome and websocket-client dependency as browser_regression.py.
"""
import json
from pathlib import Path

from browser_regression import Browser


if __name__ == '__main__':
    browser = Browser()
    success = False
    try:
        browser.call('Page.navigate', {'url': browser.url})
        browser.wait("Boolean(window.SplitMergeEngine?.getEngineStatus().workerReady && document.querySelector('.step-btn.active'))")
        browser.evaluate(Path(__file__).with_name('compute-browser.js').read_text(encoding='utf-8'))
        result = browser.evaluate('runComputeRegression()')
        print(json.dumps(result, ensure_ascii=False, indent=2), flush=True)
        success = True
    finally:
        browser.close(success)
