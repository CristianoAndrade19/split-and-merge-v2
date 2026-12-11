// @ts-check
(function () {
  'use strict';

  const modals = Array.from(document.querySelectorAll('.modal-backdrop'));
  const shell = document.querySelector('.app-shell');
  const focusSelector = 'button, a[href], input, select, textarea, [tabindex], [contenteditable="true"]';
  const returnFocus = new Map();
  let activeModal = null;
  let shellWasInert = false;
  let nextLabelId = 0;

  function visibleFocusable(root) {
    return Array.from(root.querySelectorAll(focusSelector)).filter((el) =>
      el instanceof HTMLElement && el.tabIndex >= 0 &&
      !el.matches(':disabled') && !el.closest('[inert], [hidden]') &&
      el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden'
    );
  }

  function focusFirst(modal) {
    const first = visibleFocusable(modal)[0];
    (first || modal).focus({ preventScroll: true });
  }

  function syncModals() {
    const opened = modals.filter((modal) => modal.classList.contains('open'));
    const next = opened[opened.length - 1] || null;
    const previous = activeModal;
    if (next === previous) return;
    if (next && !returnFocus.has(next)) {
      returnFocus.set(next, document.activeElement);
    }
    activeModal = next;

    if (shell instanceof HTMLElement) {
      if (next && !previous) shellWasInert = shell.inert;
      shell.inert = next ? true : shellWasInert;
    }
    for (const modal of modals) {
      const isActive = modal === next;
      modal.inert = !isActive;
      if (isActive) modal.removeAttribute('aria-hidden');
    }

    if (next) {
      focusFirst(next);
    } else if (previous) {
      const saved = returnFocus.get(previous);
      const target = saved instanceof HTMLElement && saved.isConnected
        ? saved
        : saved?.id ? document.getElementById(saved.id) : null;
      const fallback = document.querySelector('.view-tab.active');
      if (target instanceof HTMLElement && !target.closest('[inert], [hidden]')) {
        target.focus({ preventScroll: true });
      } else if (fallback instanceof HTMLElement) {
        fallback.focus({ preventScroll: true });
      }
    }
    for (const modal of modals) {
      if (modal !== next) modal.setAttribute('aria-hidden', 'true');
      if (!modal.classList.contains('open')) returnFocus.delete(modal);
    }
  }

  for (const modal of modals) {
    const title = modal.querySelector('.modal-title');
    if (title) {
      if (!title.id) title.id = `${modal.id}Title`;
      modal.setAttribute('aria-labelledby', title.id);
    }
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('tabindex', '-1');
    modal.setAttribute('aria-hidden', 'true');
    modal.inert = true;
    const close = modal.querySelector('.btn-close');
    if (close) close.setAttribute('aria-label', 'Fechar diálogo');
    new MutationObserver(syncModals).observe(modal, { attributes: true, attributeFilter: ['class'] });

    // Keep the application's canvas shortcuts outside the dialog interaction.
    modal.addEventListener('keydown', (event) => event.stopPropagation());
    modal.addEventListener('keyup', (event) => event.stopPropagation());
  }
  syncModals();

  document.addEventListener('keydown', (event) => {
    if (!activeModal) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      // Use the app's own close handler so detector jobs/caches are also cleaned up.
      const close = activeModal.querySelector('.btn-close');
      if (close instanceof HTMLElement) close.click();
      return;
    }
    if (event.key !== 'Tab') return;
    const items = visibleFocusable(activeModal);
    const first = items[0];
    const last = items[items.length - 1];
    const focused = document.activeElement;
    if (!first || !activeModal.contains(focused) ||
      (event.shiftKey && (focused === first || focused === activeModal)) ||
      (!event.shiftKey && focused === last)) {
      event.preventDefault();
      event.stopPropagation();
      (event.shiftKey ? last || activeModal : first || activeModal).focus();
    }
  }, true);

  document.addEventListener('focusin', (event) => {
    if (activeModal && !activeModal.contains(event.target)) focusFirst(activeModal);
  });

  const tablist = document.querySelector('.view-tabs');
  const panels = { btnViewStudio: 'workspaceStudio', btnViewHistory: 'viewHistory', btnViewSettings: 'viewSettings' };
  function syncTabs() {
    for (const [id, panelId] of Object.entries(panels)) {
      const tab = document.getElementById(id);
      const panel = document.getElementById(panelId);
      if (!tab || !panel) continue;
      const selected = tab.classList.contains('active');
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-controls', panelId);
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', id);
    }
  }
  if (tablist) {
    syncTabs();
    new MutationObserver(syncTabs).observe(tablist, { subtree: true, attributes: true, attributeFilter: ['class'] });
    tablist.addEventListener('keydown', (event) => {
      const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
      const current = tabs.indexOf(event.target);
      if (current < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 :
        (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      tabs[index].focus();
      tabs[index].click();
    });
  }

  function labelControls(root) {
    for (const input of root.querySelectorAll('input:not([type="hidden"]):not([type="file"]), select, textarea')) {
      if (input.getAttribute('aria-label') || input.getAttribute('aria-labelledby') || input.labels?.length) continue;
      const row = input.closest('.control-row, .setting-row');
      const label = row?.querySelector('.control-label, .setting-title');
      if (label) {
        // Link the descriptive part, excluding the changing numeric readout where possible.
        const text = label.querySelector('span:not(.control-val)') || label;
        if (!text.id) text.id = `controlLabel${++nextLabelId}`;
        input.setAttribute('aria-labelledby', text.id);
      } else if (input.title) {
        input.setAttribute('aria-label', input.title);
      }
    }
    for (const step of root.querySelectorAll('.step-btn')) {
      if (step.classList.contains('active')) step.setAttribute('aria-current', 'step');
      else step.removeAttribute('aria-current');
    }
  }
  labelControls(document);
  // Panels are replaced as a unit; observe only content changes, never pointer/frame updates.
  for (const id of ['sidebarContent', 'viewSettings', 'viewHistory', 'stepperNav']) {
    const panel = document.getElementById(id);
    if (panel) new MutationObserver((changes) => {
      // Slider readouts replace text nodes on every drag; only new elements need names.
      if (changes.some((change) => Array.from(change.addedNodes).some((node) => node.nodeType === 1))) {
        labelControls(panel);
      }
    }).observe(panel, { childList: true, subtree: true });
  }
})();
