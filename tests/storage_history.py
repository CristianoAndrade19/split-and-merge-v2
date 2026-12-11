"""Real IndexedDB/archive regressions in an isolated Chrome/Edge profile."""
from pathlib import Path
import json
from browser_regression import Browser

if __name__ == '__main__':
    browser = Browser()
    success = False
    try:
        browser.call('Page.navigate', {'url': browser.url + 'tests/storage_harness.html'})
        browser.wait("Boolean(window.SplitMergeStorage && window.SplitMergeProjectArchive)")
        browser.evaluate(Path(__file__).with_name('storage-history-browser.js').read_text(encoding='utf-8'))
        result = browser.evaluate('runStorageHistoryRegression()')
        print(json.dumps(result, ensure_ascii=True, indent=2))
        exceptions = [e for e in browser.events if e.get('method') == 'Runtime.exceptionThrown']
        assert not exceptions, exceptions
        success = True
    finally:
        browser.close(success)
