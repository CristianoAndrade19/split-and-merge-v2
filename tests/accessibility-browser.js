// Run in the application's browser page (for example with CDP Runtime.evaluate).
// Exercises actual dialog handlers and dynamically rendered controls.
async function runAccessibilityRegression() {
  const passed = [];
  function check(condition, name) {
    if (!condition) throw new Error(`${name}; active=${document.activeElement?.id}; open=${[...document.querySelectorAll('.modal-backdrop.open')].map(e=>e.id).join(',')}; controls=${[...document.querySelectorAll('#modalAutoSelect button')].map(e=>`${e.id}:${e.disabled}:${getComputedStyle(e).visibility}:${e.closest('[inert]')?.id || ''}`).join(',')}`);
    passed.push(name);
  }
  const tick = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const previousStep = document.querySelector('.step-btn.active')?.dataset.step || '1';
  document.getElementById('btnViewStudio').click();
  document.querySelector('[data-step="1"]').click();
  await tick();
  const modal = document.getElementById('modalAutoSelect');
  const trigger = document.getElementById('btnAutoSelectFace');
  check(!!trigger, 'selection dialog trigger exists');
  trigger.focus();
  const space = new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true });
  trigger.dispatchEvent(space);
  check(!space.defaultPrevented, 'Space preserves native button activation');
  trigger.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', bubbles: true }));
  trigger.click();
  await tick();
  check(modal.classList.contains('open'), 'dialog opens through app handler');
  check(modal.contains(document.activeElement), 'opening moves focus inside dialog');
  check(modal.getAttribute('role') === 'dialog' && modal.getAttribute('aria-modal') === 'true', 'dialog has semantics');
  check(document.querySelector('.app-shell').inert, 'background is inert while dialog is open');

  const first = document.getElementById('btnCloseAutoModal');
  const last = document.getElementById('btnAutoCancel');
  last.focus();
  last.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
  check(document.activeElement === first, 'Tab wraps from last enabled control');
  first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
  check(document.activeElement === last, 'Shift+Tab wraps to last enabled control');
  last.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await tick();
  check(!modal.classList.contains('open') && modal.inert, 'Escape closes and makes dialog inert');
  check(document.activeElement === trigger, 'closing returns focus to opener');
  first.focus();
  check(document.activeElement === trigger, 'closed dialog cannot receive programmatic focus');
  check(!document.querySelector('.app-shell').inert, 'background interaction is restored');

  const studio = document.getElementById('btnViewStudio');
  studio.focus();
  studio.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  await tick();
  const history = document.getElementById('btnViewHistory');
  check(document.activeElement === history && history.getAttribute('aria-selected') === 'true', 'arrow key selects and focuses next tab');
  check(studio.tabIndex === -1 && history.tabIndex === 0, 'tablist has one tab stop');
  studio.click();
  document.querySelector(`[data-step="${previousStep}"]`).click();
  await tick();
  check(document.querySelector('.step-btn.active').getAttribute('aria-current') === 'step', 'active processing step is announced');
  const ranges = Array.from(document.querySelectorAll('#sidebarContent input[type="range"]'));
  check(ranges.every((input) => input.getAttribute('aria-label') ||
    input.labels.length || document.getElementById(input.getAttribute('aria-labelledby'))), 'dynamic sliders have accessible names');
  return { passed: passed.length, checks: passed };
}
