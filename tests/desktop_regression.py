"""Run the full editor/browser regression against an isolated copy of the executable."""
import argparse
from pathlib import Path
from browser_regression import Browser, run
from test_local_servers import LocalServerTests


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--exe', type=Path, default=Path(__file__).resolve().parents[1] / 'SplitAndMergeStudio.exe')
    args = parser.parse_args()
    LocalServerTests.exe = args.exe.resolve()
    LocalServerTests.setUpClass()
    browser = Browser(f'http://127.0.0.1:{LocalServerTests.port}/')
    success = False
    try:
        run(browser)
        success = True
    except Exception:
        print('Desktop browser state:', browser.evaluate("""({
          step:document.querySelector('.step-btn.active')?.dataset.step,
          focus:document.activeElement?.id,
          modal:document.querySelector('.modal-backdrop.open')?.id,
          toasts:document.getElementById('toastContainer')?.innerText
        })"""), flush=True)
        raise
    finally:
        browser.close(success)
        LocalServerTests.tearDownClass()
