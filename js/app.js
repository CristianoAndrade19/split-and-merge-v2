// @ts-check
/// <reference path="./types.js" />

(function () {
  'use strict';

  const Geo = window.SplitMergeGeometry;
  const Ops = window.SplitMergeImageOps;
  const Seam = window.SplitMergeSeam;
  const SkinPost = window.SplitMergeSkinPost;
  const SkinTransition = window.SplitMergeSkinTransition;
  const DetailPolish = window.SplitMergeDetailPolish;
  const Prompts = window.SplitMergePrompts;
  const Storage = window.SplitMergeStorage;
  const FaceSeg = window.SplitMergeFaceSeg;
  const Engine = window.SplitMergeEngine;
  const StudioPro = window.SplitMergeStudioPro;
  const ViewportClass = window.SplitMergeViewport;
  const Diagnostics = window.SplitMergeDiagnostics;

  /**
   * 7 Obsidian (Black + Accent) curated themes.
   */
  const THEMES = [
    { id: 'obsidian-cyan', name: 'Preto + Ciano', sub: 'Neon Clássico', accent: '#22d3ee', accent2: '#10b981', themeColor: '#000000' },
    { id: 'obsidian-emerald', name: 'Preto + Esmeralda', sub: 'Precisão Verde', accent: '#34d399', accent2: '#22d3ee', themeColor: '#000000' },
    { id: 'obsidian-violet', name: 'Preto + Violeta', sub: 'Estúdio Púrpura', accent: '#a78bfa', accent2: '#ec4899', themeColor: '#000000' },
    { id: 'obsidian-crimson', name: 'Preto + Carmesim', sub: 'Rubi Intenso', accent: '#fb7185', accent2: '#f59e0b', themeColor: '#000000' },
    { id: 'obsidian-amber', name: 'Preto + Âmbar', sub: 'Ouro Quente', accent: '#fbbf24', accent2: '#fb923c', themeColor: '#000000' },
    { id: 'obsidian-sunset', name: 'Preto + Magenta', sub: 'Coral Elétrico', accent: '#f472b6', accent2: '#fb923c', themeColor: '#000000' },
    { id: 'obsidian-mono', name: 'Preto + Prata', sub: 'Minimalista Puro', accent: '#f4f4f5', accent2: '#a1a1aa', themeColor: '#000000' },
  ];

  const APP_VERSION = 'v4.1.1';
  const ACTIVE_PROJECT_KEY = 'sm_active_project_id';
  const RESUME_GUARD_KEY = 'sm_resume_guard';

  /** @type {AppSettings & { settingsVersion?: number }} */
  const DEFAULT_SETTINGS = {
    theme: 'obsidian-cyan',
    precisionDefaultMobile: true,
    precisionSensitivity: 0.52,
    loupeZoom: 3.0,
    loupeSize: 132,
    autoSaveHistory: true,
    mobileMaxEdge: 1440,
    desktopMaxEdge: 2048,
    computeBudgetMB: 192,
    settingsVersion: 4,
  };

  function generateProjectId() {
    return `proj_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  }

  // ===========================================================================
  // Application State
  // ===========================================================================
  const state = window.SplitMergeProjectState.createState(DEFAULT_SETTINGS);
  state.maskVersion1 = 0;
  state.customMaskVersion2 = 0;
  const editHistory = window.SplitMergeEditHistory.createHistory({ maxBytes: 24 * 1024 * 1024, maxEntries: 60 });

  function maskEditMeta(key) {
    if (key === 'rawMask1') return { exists: !!state.rawMask1, selection: state.selection1, faceIsOne: state.faceIsOne1, step: 1 };
    if (key === 'customRawMask2') return { exists: !!state.customRawMask2, selection: state.customSelection2, faceIsOne: state.customFaceIsOne2, expandPx: state.customExtraExpandPx, step: 3 };
    return { exists: !!state.restoreOrigMask, step: 5.5 };
  }

  function syncEditHistoryButtons() {
    const status = editHistory.status();
    for (const [id, count, label] of [['btnUndoEdit', status.undo, status.undoLabel], ['btnRedoEdit', status.redo, status.redoLabel]]) {
      const button = document.getElementById(id);
      if (button) { button.disabled = !count; button.setAttribute('aria-label', `${id === 'btnUndoEdit' ? 'Desfazer' : 'Refazer'} ${label}`); }
    }
    for (const id of ['btnDetUndoBrush', 'btnSbUndo1']) {
      const undo = document.getElementById(id);
      if (undo && status.undo) undo.disabled = false;
    }
  }

  function applyEditHistory(direction) {
    if (!state.img1Canvas) return false;
    const entry = editHistory[direction](item => {
      if (item.width !== state.img1Canvas.width || item.height !== state.img1Canvas.height) return null;
      if (!state[item.key]) state[item.key] = new Uint8Array(item.width * item.height);
      return state[item.key];
    });
    if (!entry) return false;
    if (!entry.meta.exists) state[entry.key] = null;
    state.activeStep = entry.meta.step;
    if (entry.key === 'rawMask1') {
      state.selection1 = entry.meta.selection;
      state.faceIsOne1 = entry.meta.faceIsOne;
      state.maskVersion1++;
      recomputeStep1Outputs(true);
    } else if (entry.key === 'customRawMask2') {
      state.customSelection2 = entry.meta.selection;
      state.customFaceIsOne2 = entry.meta.faceIsOne;
      state.customExtraExpandPx = entry.meta.expandPx ?? state.customExtraExpandPx;
      state.mergeRegionMode = 'custom';
      state.customMaskVersion2++;
      state.edtCustomOutSq = state.edtCustomInSq = null;
      recomputeStep3Outputs(false);
    } else {
      state._restoreMaskVersion++;
      recomputeStep55Outputs(true, false);
    }
    syncAllUI();
    scheduleAutoSaveProject();
    return true;
  }

  /** Cached ~460px Stage 5 interactive proxy inputs for 60fps mobile slider drags */
  let _step5PreviewCache = null;
  let _step5DraggingPreview = false;
  let _step5CommitTimer = 0;

  /** Cached ~640px Stage 5.5 interactive proxy/WebGL2 inputs */
  let _step55PreviewCache = null;
  let _step55DraggingPreview = false;
  let _step55CommitTimer = 0;

  /** Cached ~420px Stage 6 interactive preview inputs for 60fps mobile slider drags */
  let _step6PreviewCache = null;
  let _step6DraggingPreview = false;
  let _step6CommitTimer = 0;

  function invalidateInspectOverlay() {
    state._inspectOverlayKey = '';
    setStateCanvas('_inspectOverlayCanvas', null);
  }

  function releaseStep5PreviewCache() {
    _step5DraggingPreview = false;
    setStateCanvas('_step5PreviewCanvas', null);
    if (_step5PreviewCache) {
      Ops.releaseCanvas(_step5PreviewCache.faceSmall);
      Ops.releaseCanvas(_step5PreviewCache.bodySmall);
      Ops.releaseCanvas(_step5PreviewCache.origSmall);
      _step5PreviewCache = null;
    }
  }

  function releaseStep55PreviewCache() {
    _step55DraggingPreview = false;
    setStateCanvas('_step55PreviewCanvas', null);
    if (_step55PreviewCache) {
      Ops.releaseCanvas(_step55PreviewCache.finalSmall);
      Ops.releaseCanvas(_step55PreviewCache.origSmall);
      _step55PreviewCache = null;
    }
  }

  function releaseStep6PreviewCache() {
    _step6DraggingPreview = false;
    setStateCanvas('_step6PreviewCanvas', null);
    setStateCanvas('_step6PreviewMaskCanvas', null);
    if (_step6PreviewCache) {
      Ops.releaseCanvas(_step6PreviewCache.finalSmall);
      Ops.releaseCanvas(_step6PreviewCache.img1Small);
      _step6PreviewCache = null;
    }
  }

  /** Lazy recomputation dirty flags — avoids cascading expensive steps during live drags */
  const pipeline = window.SplitMergeProjectState.createPipeline(Engine);
  const dirtySteps = pipeline.dirty;

  function markDirtyFrom(startStep, rebuildMergeBase = true) {
    pipeline.invalidate(startStep, rebuildMergeBase);
  }

  /**
   * Replaces a canvas property on state while freeing GPU/backing memory of the replaced canvas.
   * @param {keyof typeof state} key
   * @param {HTMLCanvasElement | null} nextCanvas
   */
  function setStateCanvas(key, nextCanvas) {
    const prev = /** @type {HTMLCanvasElement | null} */ (state[key]);
    if (prev && prev !== nextCanvas && prev !== state.img1Canvas && prev !== state.imgFinalUnblendedCanvas) {
      try {
        if (viewport && viewport.renderState) {
          const rs = viewport.renderState;
          if (rs.primaryCanvas === prev) rs.primaryCanvas = null;
          if (rs.onionCanvas === prev) rs.onionCanvas = null;
          if (rs.maskOverlayCanvas === prev) rs.maskOverlayCanvas = null;
          if (rs.compareBeforeCanvas === prev) rs.compareBeforeCanvas = null;
        }
      } catch (_) {}
      Ops.releaseCanvas(prev);
    }
    // @ts-ignore - controlled canvas state keys
    state[key] = nextCanvas;
  }

  // ===========================================================================
  // DOM References & Viewport Initialization
  // ===========================================================================
  const mainCanvas = /** @type {HTMLCanvasElement} */ (document.getElementById('mainCanvas'));
  const canvasDropWrap = /** @type {HTMLElement} */ (document.getElementById('canvasDropWrap'));
  const stepperNav = /** @type {HTMLElement} */ (document.getElementById('stepperNav'));
  const stageModeToolbar = /** @type {HTMLElement} */ (document.getElementById('stageModeToolbar'));
  const sidebarContent = /** @type {HTMLElement} */ (document.getElementById('sidebarContent'));
  const stageHintText = /** @type {HTMLElement} */ (document.getElementById('stageHintText'));
  const zoomReadout = /** @type {HTMLElement} */ (document.getElementById('zoomReadout'));
  const btnToggleOverlay = /** @type {HTMLButtonElement} */ (document.getElementById('btnToggleOverlay'));
  const btnZoomIn = /** @type {HTMLButtonElement} */ (document.getElementById('btnZoomIn'));
  const btnZoomOut = /** @type {HTMLButtonElement} */ (document.getElementById('btnZoomOut'));
  const btnZoomFit = /** @type {HTMLButtonElement} */ (document.getElementById('btnZoomFit'));
  const btnLoadDemo = /** @type {HTMLButtonElement} */ (document.getElementById('btnLoadDemo'));
  const btnResetAll = /** @type {HTMLButtonElement} */ (document.getElementById('btnResetAll'));

  const fileInputImg1 = /** @type {HTMLInputElement} */ (document.getElementById('fileInputImg1'));
  const fileInputImg2 = /** @type {HTMLInputElement} */ (document.getElementById('fileInputImg2'));
  const fileInputRefined = /** @type {HTMLInputElement} */ (document.getElementById('fileInputRefined'));
  const fileInputAutoPair = /** @type {HTMLInputElement} */ (document.getElementById('fileInputAutoPair'));
  const fileInputAutoImg1 = /** @type {HTMLInputElement} */ (document.getElementById('fileInputAutoImg1'));
  const fileInputAutoFace = /** @type {HTMLInputElement} */ (document.getElementById('fileInputAutoFace'));
  const workspaceStudio = /** @type {HTMLElement | null} */ (document.getElementById('workspaceStudio'));
  const viewHistory = /** @type {HTMLElement | null} */ (document.getElementById('viewHistory'));
  const viewSettings = /** @type {HTMLElement | null} */ (document.getElementById('viewSettings'));
  const btnViewStudio = /** @type {HTMLButtonElement | null} */ (document.getElementById('btnViewStudio'));
  const btnViewHistory = /** @type {HTMLButtonElement | null} */ (document.getElementById('btnViewHistory'));
  const btnViewSettings = /** @type {HTMLButtonElement | null} */ (document.getElementById('btnViewSettings'));
  const metaThemeColor = /** @type {HTMLMetaElement | null} */ (document.getElementById('metaThemeColor'));
  const modalAutoSelect = /** @type {HTMLElement} */ (document.getElementById('modalAutoSelect'));

  // Prevent iOS Safari / Mobile browsers from initiating text/element selection during touch-hold or pinch
  document.addEventListener('selectstart', (e) => {
    const t = e.target;
    if (
      t instanceof HTMLInputElement ||
      t instanceof HTMLTextAreaElement ||
      (t instanceof HTMLElement && t.isContentEditable)
    ) {
      return;
    }
    e.preventDefault();
  });
  const toastContainer = /** @type {HTMLElement} */ (document.getElementById('toastContainer'));
  const sidebarPanel = /** @type {HTMLElement | null} */ (document.getElementById('sidebarPanel'));
  const sheetHandleBar = /** @type {HTMLElement | null} */ (document.getElementById('sheetHandleBar'));
  const sheetStepLabel = /** @type {HTMLElement | null} */ (document.getElementById('sheetStepLabel'));
  const btnSheetPeek = /** @type {HTMLButtonElement | null} */ (document.getElementById('btnSheetPeek'));
  const btnSheetHalf = /** @type {HTMLButtonElement | null} */ (document.getElementById('btnSheetHalf'));
  const btnSheetExpand = /** @type {HTMLButtonElement | null} */ (document.getElementById('btnSheetExpand'));

  function isMobileLayout() {
    return window.matchMedia && window.matchMedia('(max-width: 960px)').matches;
  }

  function isLowMemMobile() {
    return isMobileLayout() || !!(Ops.isIOSDevice && Ops.isIOSDevice());
  }

  function getImportLoadOptions() {
    const maxEdge =
      isLowMemMobile() && Number(state.appSettings.mobileMaxEdge) > 0
        ? Number(state.appSettings.mobileMaxEdge)
        : isLowMemMobile() ? 0 : Number(state.appSettings.desktopMaxEdge ?? 2048);
    return maxEdge > 0 ? { maxEdge } : {};
  }

  function isRemoteClient() {
    const h = window.location.hostname;
    return !!h && h !== '127.0.0.1' && h !== 'localhost' && h !== '::1';
  }

  /** @type {'peek' | 'half' | 'expanded'} */
  let mobileSheetMode = 'half';

  /**
   * Controls the mobile bottom sheet snap state ('peek' | 'half' | 'expanded').
   * @param {'peek' | 'half' | 'expanded'} mode
   * @param {boolean} [refitCanvas=true]
   */
  function setMobileSheetState(mode, refitCanvas = true) {
    mobileSheetMode = mode;
    if (!sidebarPanel) return;
    sidebarPanel.style.height = '';
    sidebarPanel.classList.remove('dragging');
    sidebarPanel.setAttribute('data-sheet', mode);
    btnSheetPeek?.classList.toggle('active', mode === 'peek');
    btnSheetHalf?.classList.toggle('active', mode === 'half');
    btnSheetExpand?.classList.toggle('active', mode === 'expanded');
    if (refitCanvas && isMobileLayout()) {
      setTimeout(() => {
        viewport._syncCanvasSize();
        if (viewport.docW > 0 && viewport.docH > 0) {
          viewport.fitToViewport();
        } else {
          viewport.requestRender();
        }
      }, 240);
    }
  }

  function initMobileSheet() {
    if (!sidebarPanel || !sheetHandleBar) return;

    btnSheetPeek?.addEventListener('click', (e) => {
      e.stopPropagation();
      setMobileSheetState('peek');
    });
    btnSheetHalf?.addEventListener('click', (e) => {
      e.stopPropagation();
      setMobileSheetState('half');
    });
    btnSheetExpand?.addEventListener('click', (e) => {
      e.stopPropagation();
      setMobileSheetState('expanded');
    });

    let dragging = false;
    let startY = 0;
    let startH = 0;
    let lastY = 0;
    let moved = false;

    sheetHandleBar.addEventListener('pointerdown', (e) => {
      if (!isMobileLayout()) return;
      if (e.target instanceof HTMLElement && e.target.closest('.sheet-snap-btn')) return;
      dragging = true;
      moved = false;
      startY = e.clientY;
      lastY = e.clientY;
      startH = sidebarPanel.getBoundingClientRect().height;
      sidebarPanel.classList.add('dragging');
      try {
        sheetHandleBar.setPointerCapture(e.pointerId);
      } catch {}
    });

    sheetHandleBar.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dy = startY - e.clientY;
      if (Math.abs(dy) > 4) moved = true;
      lastY = e.clientY;
      const vh = window.innerHeight || 700;
      const minH = 54;
      const maxH = Math.round(vh * 0.84);
      const nextH = Math.max(minH, Math.min(maxH, startH + dy));
      sidebarPanel.style.height = `${nextH}px`;
    });

    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      sidebarPanel.classList.remove('dragging');
      if (!moved) {
        // Quick tap on handle cycles Peek -> Half -> Expanded -> Half
        const next =
          mobileSheetMode === 'peek'
            ? 'half'
            : mobileSheetMode === 'half'
            ? 'expanded'
            : 'peek';
        setMobileSheetState(next);
        return;
      }
      const vh = window.innerHeight || 700;
      const curH = sidebarPanel.getBoundingClientRect().height;
      const ratio = curH / vh;
      const delta = startY - lastY;
      if (ratio < 0.22 || (delta < -70 && ratio < 0.48)) {
        setMobileSheetState('peek');
      } else if (ratio > 0.62 || (delta > 70 && ratio > 0.42)) {
        setMobileSheetState('expanded');
      } else {
        setMobileSheetState('half');
      }
    };

    sheetHandleBar.addEventListener('pointerup', endDrag);
    sheetHandleBar.addEventListener('pointercancel', endDrag);

    let resizeFitTimer = 0;
    window.addEventListener('resize', () => {
      if (!isMobileLayout()) {
        sidebarPanel.style.height = '';
        sidebarPanel.classList.remove('dragging');
      }
      clearTimeout(resizeFitTimer);
      resizeFitTimer = window.setTimeout(() => {
        viewport._syncCanvasSize();
        if (viewport.docW > 0 && viewport.docH > 0) {
          viewport.fitToViewport();
        }
      }, 120);
    });
  }

  function handleEmptyCanvasClick() {
    if (isLowMemMobile()) pruneMemoryForStep(state.activeStep);
    if (state.activeStep === 1) {
      fileInputImg1.click();
    } else if (state.activeStep === 2) {
      fileInputImg2.click();
    } else if (state.activeStep === 4) {
      fileInputRefined.click();
    }
  }

  /**
   * Binds press-and-hold (or quick tap toggle) A/B flicker for both Touch & Mouse.
   * @param {HTMLElement | null} el
   * @param {boolean} [syncToolbar=false]
   */
  function bindFlickerControl(el, syncToolbar = false) {
    if (!el) return;
    let downTime = 0;
    let wasActiveOnDown = false;
    let activePointerId = -1;
    let lastPointerRelease = 0;

    el.addEventListener('pointerdown', (e) => {
      if (el instanceof HTMLButtonElement && el.disabled) return;
      e.preventDefault();
      activePointerId = e.pointerId;
      downTime = performance.now();
      wasActiveOnDown = state.flickerActive;
      try {
        el.setPointerCapture(e.pointerId);
      } catch {}
      state.flickerActive = true;
      el.classList.add('flicker-active');
      syncViewportScene();
    });

    const release = (e) => {
      if (activePointerId !== e.pointerId) return;
      activePointerId = -1;
      lastPointerRelease = performance.now();
      const heldMs = lastPointerRelease - downTime;
      if (heldMs >= 220) {
        // Hold-to-peek: restore on release
        state.flickerActive = false;
      } else {
        // Quick tap: toggle state
        state.flickerActive = !wasActiveOnDown;
      }
      el.classList.toggle('flicker-active', state.flickerActive);
      syncViewportScene();
      if (syncToolbar) renderStageToolbar();
    };

    el.addEventListener('pointerup', release);
    el.addEventListener('pointercancel', release);

    // Keyboard / assistive click fallback when not already handled by pointerdown/up
    el.addEventListener('click', () => {
      if (el instanceof HTMLButtonElement && el.disabled) return;
      if (performance.now() - lastPointerRelease < 400) return;
      state.flickerActive = !state.flickerActive;
      el.classList.toggle('flicker-active', state.flickerActive);
      syncViewportScene();
      if (syncToolbar) renderStageToolbar();
    });
  }

  let autoModalState = {
    /** @type {LoadedImage | null} */
    imgComplete: null,
    /** @type {LoadedImage | null} */
    imgFace: null,
  };

  const viewport = new ViewportClass(mainCanvas, {
    onSelectionComplete: handleSelectionComplete,
    onRegionClick: handleViewportRegionClick,
    onTransformChange: handleViewportTransformChange,
    onEmptyClick: handleEmptyCanvasClick,
    onBrushStart: handleViewportBrushStart,
    onBrushMove: handleViewportBrushMove,
    onBrushEnd: handleViewportBrushEnd,
    onStrokeStateChange: () => {
      if (state.activeStep === 1 || state.activeStep === 3) {
        renderStageToolbar();
        const sbUndo = /** @type {HTMLButtonElement | null} */ (document.getElementById('btnSbUndo1'));
        if (sbUndo) sbUndo.disabled = !viewport.hasActiveStroke() && !state.prevSelection1;
      }
    },
    onZoomChange: (z) => {
      zoomReadout.textContent = `${Math.round(z * 100)}%`;
    },
    onCompareChange: (r) => {
      state.compareRatio = r;
    },
  });

  // ===========================================================================
  // Toast Notifications
  // ===========================================================================
  function showToast(msg, isError = false) {
    toastContainer.innerHTML = '';
    const el = document.createElement('div');
    el.className = `toast${isError ? ' error' : ''}`;
    el.textContent = msg;
    toastContainer.appendChild(el);
    setTimeout(() => {
      if (!el.isConnected) return;
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.25s ease';
      setTimeout(() => el.remove(), 260);
    }, 2400);
  }

  // ===========================================================================
  // Lazy Pipeline Recomputation (Zero Lag Under Continuous Editing)
  // ===========================================================================

  function ensureEdt1() {
    if (!state.img1Canvas || !state.faceMask1) return;
    const W = state.img1Canvas.width;
    const H = state.img1Canvas.height;
    if (!state.edtFace1OutSq) {
      state.edtFace1OutSq = Geo.computeEDT2DSq(state.faceMask1, 1, W, H);
    }
    if (!state.edtFace1InSq) {
      state.edtFace1InSq = Geo.computeEDT2DSq(state.faceMask1, 0, W, H);
    }
  }

  function ensureCustomEdt() {
    if (!state.img1Canvas || !state.customRawMask2) return;
    if (state.edtCustomOutSq && state.edtCustomInSq) return;
    const W = state.img1Canvas.width;
    const H = state.img1Canvas.height;
    const normCustom = new Uint8Array(W * H);
    const want = state.customFaceIsOne2 ? 1 : 0;
    for (let i = 0; i < normCustom.length; i++) {
      normCustom[i] = state.customRawMask2[i] === want ? 1 : 0;
    }
    state.edtCustomOutSq = Geo.computeEDT2DSq(normCustom, 1, W, H);
    state.edtCustomInSq = Geo.computeEDT2DSq(normCustom, 0, W, H);
  }

  function restoreStep1DisplayCanvases(includeFaceBody = true, includeOverlay = true) {
    if (!state.img1Canvas || !state.faceMask1) return;
    const W = state.img1Canvas.width;
    const H = state.img1Canvas.height;
    if (includeFaceBody) {
      if (!state.face1Canvas) {
        setStateCanvas('face1Canvas', Ops.isolateByMask(state.img1Canvas, state.faceMask1, 1));
      }
      if (!state.corpo1Canvas) {
        setStateCanvas('corpo1Canvas', Ops.isolateByMask(state.img1Canvas, state.faceMask1, 0));
      }
    }
    if (includeOverlay && !state.mask1OverlayCanvas) {
      setStateCanvas(
        'mask1OverlayCanvas',
        Ops.createMaskOverlayCanvas(state.faceMask1, W, H, {
          tintOne: [56, 189, 248, 46],
          tintZero: [245, 158, 11, 28],
          borderColor: [56, 189, 248, 250],
          borderThickness: 2,
        })
      );
    }
  }

  /**
   * Releases heavy GPU canvases & Float32 EDT buffers not needed by `targetStep`,
   * keeping active RAM low on iOS Safari while preserving masks & loaded source images
   * so any previous step regenerates transparently on demand.
   * @param {number} targetStep
   */
  function pruneMemoryForStep(targetStep) {
    let released = 0;
    const dropCanvas = (key) => {
      if (state[key]) {
        setStateCanvas(key, null);
        released++;
      }
    };

    if (targetStep === 1) {
      dropCanvas('img2AlignedCanvas');
      dropCanvas('face2Canvas');
      dropCanvas('imgMergeCanvas');
      dropCanvas('faceImprecisaCanvas');
      dropCanvas('corpoSemBordasCanvas');
      dropCanvas('mergeOverlayCanvas');
      dropCanvas('refinedAlignedCanvas');
      dropCanvas('facePrecisaCanvas');
      dropCanvas('imgFinalUnblendedCanvas');
      dropCanvas('imgFinalCanvas');
      dropCanvas('imgPostCanvas');
      dropCanvas('skinMaskPreviewCanvas');
      state.edtMergeInsideSq = null;
    } else if (targetStep === 2) {
      dropCanvas('face1Canvas');
      dropCanvas('corpo1Canvas');
      dropCanvas('imgMergeCanvas');
      dropCanvas('faceImprecisaCanvas');
      dropCanvas('corpoSemBordasCanvas');
      dropCanvas('mergeOverlayCanvas');
      dropCanvas('refinedAlignedCanvas');
      dropCanvas('facePrecisaCanvas');
      dropCanvas('imgFinalUnblendedCanvas');
      dropCanvas('imgFinalCanvas');
      dropCanvas('imgDetailsCanvas');
      dropCanvas('imgPostCanvas');
      dropCanvas('skinMaskPreviewCanvas');
      state.edtFace1OutSq = null;
      state.edtFace1InSq = null;
      state.edtMergeInsideSq = null;
    } else if (targetStep === 3) {
      dropCanvas('face1Canvas');
      dropCanvas('corpo1Canvas');
      dropCanvas('mask1OverlayCanvas');
      dropCanvas('img2AlignedCanvas');
      dropCanvas('face2Canvas');
      dropCanvas('refinedAlignedCanvas');
      dropCanvas('facePrecisaCanvas');
      dropCanvas('imgFinalUnblendedCanvas');
      dropCanvas('imgFinalCanvas');
      dropCanvas('imgDetailsCanvas');
      dropCanvas('imgPostCanvas');
      dropCanvas('skinMaskPreviewCanvas');
      state.edtMergeInsideSq = null;
    } else if (targetStep === 4) {
      dropCanvas('face1Canvas');
      dropCanvas('corpo1Canvas');
      dropCanvas('mask1OverlayCanvas');
      dropCanvas('img2AlignedCanvas');
      dropCanvas('face2Canvas');
      if (state.imgRefined && state.refinedAlignedCanvas) {
        dropCanvas('faceImprecisaCanvas');
      }
      dropCanvas('imgFinalUnblendedCanvas');
      dropCanvas('imgFinalCanvas');
      dropCanvas('imgDetailsCanvas');
      dropCanvas('imgPostCanvas');
      dropCanvas('skinMaskPreviewCanvas');
      state.edtFace1OutSq = null;
      state.edtFace1InSq = null;
      state.edtCustomOutSq = null;
      state.edtCustomInSq = null;
      state.edtMergeInsideSq = null;
    } else if (targetStep === 5) {
      dropCanvas('face1Canvas');
      dropCanvas('corpo1Canvas');
      dropCanvas('mask1OverlayCanvas');
      dropCanvas('img2AlignedCanvas');
      dropCanvas('face2Canvas');
      dropCanvas('imgMergeCanvas');
      dropCanvas('faceImprecisaCanvas');
      dropCanvas('mergeOverlayCanvas');
      dropCanvas('refinedAlignedCanvas');
      dropCanvas('imgDetailsCanvas');
      dropCanvas('imgPostCanvas');
      dropCanvas('skinMaskPreviewCanvas');
      state.edtFace1OutSq = null;
      state.edtCustomOutSq = null;
      state.edtCustomInSq = null;
    } else if (targetStep === 5.5) {
      dropCanvas('face1Canvas');
      dropCanvas('corpo1Canvas');
      dropCanvas('mask1OverlayCanvas');
      dropCanvas('img2AlignedCanvas');
      dropCanvas('face2Canvas');
      dropCanvas('imgMergeCanvas');
      dropCanvas('faceImprecisaCanvas');
      dropCanvas('mergeOverlayCanvas');
      dropCanvas('refinedAlignedCanvas');
      dropCanvas('facePrecisaCanvas');
      dropCanvas('corpoSemBordasCanvas');
      dropCanvas('imgPostCanvas');
      dropCanvas('skinMaskPreviewCanvas');
      state.edtFace1OutSq = null;
      state.edtFace1InSq = null;
      state.edtCustomOutSq = null;
      state.edtCustomInSq = null;
    } else if (targetStep === 6) {
      dropCanvas('face1Canvas');
      dropCanvas('corpo1Canvas');
      dropCanvas('mask1OverlayCanvas');
      dropCanvas('img2AlignedCanvas');
      dropCanvas('face2Canvas');
      dropCanvas('imgMergeCanvas');
      dropCanvas('faceImprecisaCanvas');
      dropCanvas('corpoSemBordasCanvas');
      dropCanvas('mergeOverlayCanvas');
      dropCanvas('refinedAlignedCanvas');
      dropCanvas('facePrecisaCanvas');
      if (state.imgDetailsCanvas) {
        dropCanvas('imgFinalCanvas');
      }
      state.edtFace1OutSq = null;
      state.edtFace1InSq = null;
      state.edtCustomOutSq = null;
      state.edtCustomInSq = null;
    }
    if (targetStep !== 5) {
      releaseStep5PreviewCache();
    }
    if (targetStep !== 5.5) {
      releaseStep55PreviewCache();
    }
    if (targetStep !== 6) {
      releaseStep6PreviewCache();
    }
    if (targetStep < 5) {
      invalidateInspectOverlay();
    }
    return released;
  }

  /**
   * Ensures all dirty or pruned prerequisite steps up to `targetStep` are freshly computed,
   * automatically pruning earlier transient canvases on mobile between stages so peak RAM stays minimal.
   * @param {number} targetStep
   */
  function ensureStepComputed(targetStep) {
    const mobileMem = isLowMemMobile();

    if (targetStep === 1 && state.faceMask1) {
      restoreStep1DisplayCanvases(true, true);
    }

    if (targetStep >= 2) {
      if (state.faceMask1 && targetStep === 2) {
        restoreStep1DisplayCanvases(true, true);
      }
      const needStep2 =
        dirtySteps[2] ||
        (!!state.img2 && (!state.img2AlignedCanvas || (targetStep === 2 && !!state.faceMask1 && !state.face2Canvas)));
      const needStep3ForTarget =
        targetStep >= 3 &&
        (dirtySteps[3] ||
          (!!state.img2 &&
            !!state.faceMask1 &&
            (!state.imgMergeCanvas ||
              !state.mergeFaceMask ||
              !state.corpoSemBordasCanvas ||
              !state.mergeOverlayCanvas ||
              (targetStep === 3 && !state.faceImprecisaCanvas) ||
              (targetStep === 4 && !state.imgRefined && !state.faceImprecisaCanvas))));

      if (needStep2 && (targetStep === 2 || needStep3ForTarget)) {
        recomputeStep2Outputs(dirtySteps[2], true, targetStep === 2);
      } else if (needStep2 && targetStep > 2 && !needStep3ForTarget) {
        dirtySteps[2] = true;
      }
    }

    if (targetStep >= 3) {
      const needStep3 =
        dirtySteps[3] ||
        (!!state.img2 &&
          !!state.faceMask1 &&
          (!state.imgMergeCanvas ||
            !state.mergeFaceMask ||
            !state.corpoSemBordasCanvas ||
            !state.mergeOverlayCanvas ||
            (targetStep === 3 && !state.faceImprecisaCanvas) ||
            (targetStep === 4 && !state.imgRefined && !state.faceImprecisaCanvas)));

      if (needStep3) {
        if (state.mergeRegionMode === 'custom' && state.customRawMask2) {
          ensureCustomEdt();
        } else {
          ensureEdt1();
        }
        const rebuildBase = dirtySteps.step3RebuildBase || !state.imgMergeCanvas;
        recomputeStep3Outputs(rebuildBase, dirtySteps[3]);
      }
      if (mobileMem && targetStep >= 4) {
        pruneMemoryForStep(4);
      }
    }

    if (targetStep >= 4) {
      const needStep4 =
        dirtySteps[4] ||
        (!!state.imgRefined && (!state.refinedAlignedCanvas || !state.facePrecisaCanvas));
      if (needStep4) {
        recomputeStep4Outputs(dirtySteps[4]);
      }
      if (mobileMem && targetStep >= 5) {
        pruneMemoryForStep(5);
      }
    }

    if (targetStep >= 5) {
      const needStep5 =
        dirtySteps[5] ||
        (!!state.imgRefined &&
          (!state.imgFinalCanvas ||
            (state.step5View === 'compare-raw' && !state.imgFinalUnblendedCanvas)));
      if (needStep5) {
        recomputeStep5Outputs(dirtySteps[5]);
      }
    }

    if (targetStep >= 5.5) {
      const needStep55 =
        dirtySteps[5.5] || (!!state.imgFinalCanvas && !state.imgDetailsCanvas);
      if (needStep55) {
        recomputeStep55Outputs(dirtySteps[5.5]);
      }
    }

    if (targetStep >= 6) {
      const step6Src = state.imgDetailsCanvas || state.imgFinalCanvas;
      const needStep6 =
        dirtySteps[6] ||
        (!!step6Src &&
          (!state.imgPostCanvas ||
            (state.step6View === 'skin-mask' && !state.skinMaskPreviewCanvas)));
      if (needStep6) {
        recomputeStep6Outputs();
      }
      if (mobileMem) {
        pruneMemoryForStep(6);
      }
    }
  }

  /**
   * Unified step navigation: computes prerequisites on demand, prunes inactive mobile memory,
   * updates UI, and schedules disk checkpoint.
   * @param {1 | 2 | 3 | 4 | 5 | 6} stepNum
   */
  let navigationRevision = 0;
  async function ensureStepComputedAsync(targetStep, revision = navigationRevision) {
    if (targetStep < 5 || !Engine?.getEngineStatus().workerReady) {
      ensureStepComputed(targetStep);
      return true;
    }
    ensureStepComputed(4);
    if (!state.imgRefined || !state.mergeFaceMask) return true;
    if (dirtySteps[5] || !state.imgFinalCanvas) await commitStep5FullResAsync();
    if (revision !== navigationRevision) return false;
    if (targetStep >= 5.5 && (dirtySteps[5.5] || !state.imgDetailsCanvas)) await commitStep55FullResAsync();
    if (revision !== navigationRevision) return false;
    if (targetStep >= 6 && (dirtySteps[6] || !state.imgPostCanvas)) await commitStep6FullRes();
    return revision === navigationRevision;
  }

  async function navigateToStep(stepNum) {
    const revision = ++navigationRevision;
    if (state.activeView !== 'studio') setActiveView('studio');
    state.activeStep = stepNum;
    renderStepper();
    await ensureStepComputedAsync(stepNum, revision);
    if (revision !== navigationRevision) return;
    if (isLowMemMobile()) pruneMemoryForStep(stepNum);
    syncAllUI();
    scheduleAutoSaveProject(500);
  }

  let _liveRafId = 0;
  /** @type {(() => void) | null} */
  let _pendingLiveFn = null;
  function scheduleLiveRecompute(fn) {
    _pendingLiveFn = fn;
    if (_liveRafId) return;
    _liveRafId = requestAnimationFrame(() => {
      _liveRafId = 0;
      const run = _pendingLiveFn;
      _pendingLiveFn = null;
      if (run) run();
    });
  }

  /**
   * Recomputes faceMask1, EDT fields, and isolated pieces of imagem1.
   * Marks downstream Steps 2..6 dirty when `markDownstream` is true.
   */
  function recomputeStep1Outputs(recomputeEDT = true, markDownstream = true) {
    if (!state.img1Canvas || !state.rawMask1) {
      state.faceMask1 = null;
      state.edtFace1OutSq = null;
      state.edtFace1InSq = null;
      setStateCanvas('corpo1Canvas', null);
      setStateCanvas('face1Canvas', null);
      setStateCanvas('mask1OverlayCanvas', null);
      if (markDownstream) markDirtyFrom(2, true);
      return;
    }

    const W = state.img1Canvas.width;
    const H = state.img1Canvas.height;
    const n = W * H;
    const faceMask = new Uint8Array(n);
    const targetVal = state.faceIsOne1 ? 1 : 0;
    for (let i = 0; i < n; i++) {
      faceMask[i] = state.rawMask1[i] === targetVal ? 1 : 0;
    }
    state.faceMask1 = faceMask;

    if (recomputeEDT) {
      state.edtFace1OutSq = Geo.computeEDT2DSq(faceMask, 1, W, H);
      state.edtFace1InSq = Geo.computeEDT2DSq(faceMask, 0, W, H);
    }

    setStateCanvas('face1Canvas', Ops.isolateByMask(state.img1Canvas, faceMask, 1));
    setStateCanvas('corpo1Canvas', Ops.isolateByMask(state.img1Canvas, faceMask, 0));
    setStateCanvas(
      'mask1OverlayCanvas',
      Ops.createMaskOverlayCanvas(faceMask, W, H, {
        tintOne: [56, 189, 248, 46],
        tintZero: [245, 158, 11, 28],
        borderColor: [56, 189, 248, 250],
        borderThickness: 2,
      })
    );

    state.faceCentroid1 = Geo.computeMaskCentroid(faceMask, 1, W, H);
    state.bodyCentroid1 = Geo.computeMaskCentroid(faceMask, 0, W, H);

    if (markDownstream) markDirtyFrom(2, true);
  }

  /**
   * Recomputes normalized/padded imagem2, optional pixel-density match to imagem1,
   * and isolates its Face using the SAME selection & role from imagem1.
   */
  function recomputeStep2Outputs(markDownstream = true, applyDensity = true, isolateFace = true) {
    dirtySteps[2] = false;
    if (!state.img1Canvas || !state.img2) {
      setStateCanvas('img2AlignedCanvas', null);
      state.img2Placement = null;
      state.img2DensityResult = null;
      setStateCanvas('face2Canvas', null);
      if (markDownstream) markDirtyFrom(3, true);
      return;
    }

    const W = state.img1Canvas.width;
    const H = state.img1Canvas.height;
    const fullBox = { x: 0, y: 0, w: W, h: H };

    let { canvas, placement } = Ops.renderFittedWithPadding(
      state.img2,
      fullBox,
      W,
      H,
      state.img2Transform
    );

    if (applyDensity && state.matchImg2Density) {
      if (!state.img1DensityInfo) {
        state.img1DensityInfo = Ops.analyzeEffectivePixelDensity(state.img1Canvas, state.faceMask1);
      }
      const dRes = Ops.matchCanvasPixelDensity(
        canvas,
        state.img1Canvas,
        state.faceMask1,
        state.img1DensityInfo
      );
      if (dRes.adjusted && dRes.canvas !== canvas) {
        Ops.releaseCanvas(canvas);
        canvas = dRes.canvas;
      }
      state.img2DensityResult = dRes;
    } else if (!state.matchImg2Density) {
      state.img2DensityResult = null;
    }

    setStateCanvas('img2AlignedCanvas', canvas);
    state.img2Placement = placement;

    if (isolateFace && state.faceMask1) {
      setStateCanvas('face2Canvas', Ops.isolateByMask(canvas, state.faceMask1, 1));
    } else {
      setStateCanvas('face2Canvas', null);
    }

    if (markDownstream) markDirtyFrom(3, true);
  }

  /**
   * Recomputes imagemMerge and splits it into:
   * - (face + bordas imprecisas)
   * - (corpo sem bordas imprecisas)
   *
   * @param {boolean} [rebuildMergeBase=true]
   * @param {boolean} [markDownstream=true]
   */
  function recomputeStep3Outputs(rebuildMergeBase = true, markDownstream = true) {
    dirtySteps[3] = false;
    dirtySteps.step3RebuildBase = false;
    if (!state.img1Canvas || !state.faceMask1 || !state.img2) {
      setStateCanvas('imgMergeCanvas', null);
      state.mergeFaceMask = null;
      state.edtMergeInsideSq = null;
      state.mergeFaceBox = null;
      setStateCanvas('faceImprecisaCanvas', null);
      setStateCanvas('corpoSemBordasCanvas', null);
      setStateCanvas('mergeOverlayCanvas', null);
      if (markDownstream) markDirtyFrom(4);
      return;
    }

    const W = state.img1Canvas.width;
    const H = state.img1Canvas.height;

    if (rebuildMergeBase || !state.imgMergeCanvas) {
      if (!state.img2AlignedCanvas) {
        recomputeStep2Outputs(false, true, false);
      }
      if (!state.img2AlignedCanvas) {
        setStateCanvas('imgMergeCanvas', null);
        state.mergeFaceMask = null;
        if (markDownstream) markDirtyFrom(4);
        return;
      }
      // The original cut is where the photos meet. Expansion and a custom
      // lasso only define which part of that composition leaves the editor.
      if (state.skinTransition !== 'off' && !state.edtFace1InSq) {
        state.edtFace1InSq = Geo.computeEDT2DSq(state.faceMask1, 0, W, H);
      }
      setStateCanvas('imgMergeCanvas', Diagnostics.measure('step3.compose', () =>
        SkinTransition.compose(state.img2AlignedCanvas, state.img1Canvas, state.faceMask1, state.edtFace1InSq, state.skinTransition)
      ));
    }

    /** @type {Uint8Array | null} */
    let mMask = null;

    if (state.mergeRegionMode === 'expand') {
      ensureEdt1();
      if (state.edtFace1OutSq) {
        mMask = Geo.dilateMaskWithEDT(
          state.faceMask1,
          state.edtFace1OutSq,
          state.edtFace1InSq,
          state.expandPx
        );
      }
    } else if (state.mergeRegionMode === 'custom') {
      if (state.customRawMask2) {
        const n = W * H;
        const baseCustom = new Uint8Array(n);
        const want = state.customFaceIsOne2 ? 1 : 0;
        for (let i = 0; i < n; i++) {
          baseCustom[i] = state.customRawMask2[i] === want ? 1 : 0;
        }
        if (state.customExtraExpandPx !== 0) {
          ensureCustomEdt();
        }
        if (state.customExtraExpandPx !== 0 && state.edtCustomOutSq) {
          mMask = Geo.dilateMaskWithEDT(
            baseCustom,
            state.edtCustomOutSq,
            state.edtCustomInSq,
            state.customExtraExpandPx
          );
        } else {
          mMask = baseCustom;
        }
      } else {
        mMask = new Uint8Array(state.faceMask1);
      }
    }

    state.mergeFaceMask = mMask;

    if (!mMask) {
      setStateCanvas('faceImprecisaCanvas', null);
      setStateCanvas('corpoSemBordasCanvas', null);
      setStateCanvas('mergeOverlayCanvas', null);
      state.mergeFaceBox = null;
      state.edtMergeInsideSq = null;
      if (markDownstream) markDirtyFrom(4);
      return;
    }

    state.mergeFaceBox = Geo.computeMaskBoundingBox(mMask, W, H, 0);
    setStateCanvas('faceImprecisaCanvas', Ops.isolateByMask(state.imgMergeCanvas, mMask, 1));
    setStateCanvas('corpoSemBordasCanvas', Ops.isolateByMask(state.imgMergeCanvas, mMask, 0));

    setStateCanvas(
      'mergeOverlayCanvas',
      Ops.createMaskOverlayCanvas(mMask, W, H, {
        tintOne: [167, 139, 250, 46],
        tintZero: [16, 185, 129, 24],
        borderColor: [167, 139, 250, 250],
        borderThickness: 2,
      })
    );

    state.mergeFaceCentroid = Geo.computeMaskCentroid(mMask, 1, W, H);
    state.mergeBodyCentroid = Geo.computeMaskCentroid(mMask, 0, W, H);
    state.edtMergeInsideSq = null;

    if (markDownstream) markDirtyFrom(4);
  }

  /**
   * Recomputes aligned AI-refined face image and isolates (face + bordas precisas).
   */
  function recomputeStep4Outputs(markDownstream = true) {
    dirtySteps[4] = false;
    if (!state.img1Canvas || !state.mergeFaceMask || !state.imgRefined) {
      setStateCanvas('refinedAlignedCanvas', null);
      state.refinedPlacement = null;
      setStateCanvas('facePrecisaCanvas', null);
      if (markDownstream) markDirtyFrom(5);
      return;
    }

    const W = state.img1Canvas.width;
    const H = state.img1Canvas.height;
    const targetBox =
      state.refinedTargetMode === 'cropbox' && state.mergeFaceBox
        ? state.mergeFaceBox
        : { x: 0, y: 0, w: W, h: H };

    const { canvas, placement } = Ops.renderFittedWithPadding(
      state.imgRefined,
      targetBox,
      W,
      H,
      state.refinedTransform
    );
    setStateCanvas('refinedAlignedCanvas', canvas);
    state.refinedPlacement = placement;
    setStateCanvas('facePrecisaCanvas', Ops.isolateByMask(canvas, state.mergeFaceMask, 1));

    if (markDownstream) markDirtyFrom(5);
  }

  function ensureFinalUnblendedCanvas() {
    if (!state.imgFinalUnblendedCanvas && state.img1Canvas && state.imgRefined && state.mergeFaceMask) {
      if (!state.facePrecisaCanvas || !state.corpoSemBordasCanvas) {
        ensureStepComputed(4);
      }
      if (state.facePrecisaCanvas && state.corpoSemBordasCanvas && state.mergeFaceMask) {
        setStateCanvas(
          'imgFinalUnblendedCanvas',
          Ops.uniteByComplementaryMask(
            state.facePrecisaCanvas,
            state.corpoSemBordasCanvas,
            state.mergeFaceMask
          )
        );
        if (state.activeStep === 6 && isLowMemMobile()) {
          pruneMemoryForStep(6);
        }
      }
    }
    return state.imgFinalUnblendedCanvas;
  }

  /**
   * Builds or reuses a cached ~420px preview dataset for silky 60fps Step 6 slider drags.
   */
  function ensureStep6PreviewCache() {
    const step6Src = state.imgDetailsCanvas || state.imgFinalCanvas;
    if (!step6Src || !state.img1Canvas || !state.mergeFaceMask) return null;
    const proxyEdge = Engine?.getProxyMaxEdge?.(6, 420) || 420;
    if (
      _step6PreviewCache &&
      _step6PreviewCache.proxyEdge === proxyEdge &&
      _step6PreviewCache.sourceFinalCanvas === step6Src &&
      _step6PreviewCache.mergeFaceMaskRef === state.mergeFaceMask
    ) {
      return _step6PreviewCache;
    }
    const wasDragging = _step6DraggingPreview;
    releaseStep6PreviewCache();
    _step6DraggingPreview = wasDragging;

    const W = step6Src.width;
    const H = step6Src.height;
    const maxDim = Math.max(W, H);
    const scale = Math.min(1, proxyEdge / maxDim);
    const pw = Math.max(1, Math.round(W * scale));
    const ph = Math.max(1, Math.round(H * scale));

    const makeSmall = (srcC) => {
      const c = Ops.createCanvas(pw, ph);
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'medium';
        ctx.drawImage(srcC, 0, 0, pw, ph);
      }
      return c;
    };

    const downsampleMaskNearest = (mask) => {
      if (!mask) return null;
      const out = new Uint8Array(pw * ph);
      for (let y = 0; y < ph; y++) {
        const sy = Math.min(H - 1, Math.floor((y + 0.5) / scale));
        const sRow = sy * W;
        const dRow = y * pw;
        for (let x = 0; x < pw; x++) {
          const sx = Math.min(W - 1, Math.floor((x + 0.5) / scale));
          out[dRow + x] = mask[sRow + sx];
        }
      }
      return out;
    };

    const finalSmall = makeSmall(step6Src);
    const img1Small = makeSmall(state.img1Canvas);
    const mergeMaskSmall = /** @type {Uint8Array} */ (downsampleMaskNearest(state.mergeFaceMask));
    const origMaskSmall = downsampleMaskNearest(state.faceMask1);
    const edtSmall = Geo.computeEDT2DSq(mergeMaskSmall, 0, pw, ph);

    _step6PreviewCache = {
      proxyEdge,
      sourceFinalCanvas: step6Src,
      mergeFaceMaskRef: state.mergeFaceMask,
      scale,
      pw,
      ph,
      finalSmall,
      img1Small,
      mergeMaskSmall,
      origMaskSmall,
      edtSmall,
    };
    return _step6PreviewCache;
  }

  /**
   * Downsamples a binary or 0..255 Uint8Array mask from (W x H) to (pw x ph) nearest-neighbor.
   */
  function downsampleMaskToSize(mask, W, H, pw, ph) {
    if (!mask) return null;
    const scaleX = pw / Math.max(1, W);
    const scaleY = ph / Math.max(1, H);
    const out = new Uint8Array(pw * ph);
    for (let y = 0; y < ph; y++) {
      const sy = Math.min(H - 1, Math.floor((y + 0.5) / scaleY));
      const sRow = sy * W;
      const dRow = y * pw;
      for (let x = 0; x < pw; x++) {
        const sx = Math.min(W - 1, Math.floor((x + 0.5) / scaleX));
        out[dRow + x] = mask[sRow + sx];
      }
    }
    return out;
  }

  /**
   * Builds or reuses a cached ~460px Stage 5 dataset for 60fps interactive slider drags.
   */
  function ensureStep5PreviewCache() {
    if (
      !state.facePrecisaCanvas ||
      !state.corpoSemBordasCanvas ||
      !state.img1Canvas ||
      !state.mergeFaceMask
    ) {
      return null;
    }
    const proxyEdge = Engine?.getProxyMaxEdge?.(5, 460) || 460;
    if (
      _step5PreviewCache &&
      _step5PreviewCache.proxyEdge === proxyEdge &&
      _step5PreviewCache.faceRef === state.facePrecisaCanvas &&
      _step5PreviewCache.bodyRef === state.corpoSemBordasCanvas &&
      _step5PreviewCache.maskRef === state.mergeFaceMask
    ) {
      return _step5PreviewCache;
    }
    const wasDragging = _step5DraggingPreview;
    releaseStep5PreviewCache();
    _step5DraggingPreview = wasDragging;

    const W = state.img1Canvas.width;
    const H = state.img1Canvas.height;
    const maxDim = Math.max(W, H);
    const scale = Math.min(1, proxyEdge / maxDim);
    const pw = Math.max(1, Math.round(W * scale));
    const ph = Math.max(1, Math.round(H * scale));

    const makeSmall = (srcC) => {
      const c = Ops.createCanvas(pw, ph);
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'medium';
        ctx.drawImage(srcC, 0, 0, pw, ph);
      }
      return c;
    };

    const faceSmall = makeSmall(state.facePrecisaCanvas);
    const bodySmall = makeSmall(state.corpoSemBordasCanvas);
    const origSmall = makeSmall(state.img1Canvas);
    const mergeMaskSmall = /** @type {Uint8Array} */ (
      downsampleMaskToSize(state.mergeFaceMask, W, H, pw, ph)
    );
    const origMaskSmall = downsampleMaskToSize(state.faceMask1, W, H, pw, ph);
    const edtOutSmall = Geo.computeEDT2DSq(mergeMaskSmall, 0, pw, ph);
    const edtOrigInSmall = origMaskSmall ? Geo.computeEDT2DSq(origMaskSmall, 0, pw, ph) : null;
    const boxSmall = state.mergeFaceBox
      ? {
          x: Math.max(0, Math.floor(state.mergeFaceBox.x * scale)),
          y: Math.max(0, Math.floor(state.mergeFaceBox.y * scale)),
          w: Math.max(4, Math.round(state.mergeFaceBox.w * scale)),
          h: Math.max(4, Math.round(state.mergeFaceBox.h * scale)),
        }
      : null;

    _step5PreviewCache = {
      proxyEdge,
      faceRef: state.facePrecisaCanvas,
      bodyRef: state.corpoSemBordasCanvas,
      maskRef: state.mergeFaceMask,
      scale,
      pw,
      ph,
      faceSmall,
      bodySmall,
      origSmall,
      mergeMaskSmall,
      origMaskSmall,
      edtOutSmall,
      edtOrigInSmall,
      boxSmall,
    };
    return _step5PreviewCache;
  }

  function runStep5FastPreview() {
    const started = performance.now();
    try { return runStep5PreviewImpl(); } finally {
      const elapsed = performance.now() - started;
      Diagnostics.record('preview.5', elapsed);
      Engine?.recordPreviewTiming?.(5, elapsed);
    }
  }

  function runStep5PreviewImpl() {
    const cache = ensureStep5PreviewCache();
    if (!cache) return;
    const fm = state.finalMerge;
    const needsAdvanced = fm.mode !== 'none' || fm.colorMatchStrength > 0.001;
    setStateCanvas('_step5PreviewCanvas', null);

    if (!needsAdvanced) {
      setStateCanvas(
        '_step5PreviewCanvas',
        Ops.uniteByComplementaryMask(cache.faceSmall, cache.bodySmall, cache.mergeMaskSmall)
      );
      return;
    }

    const scaledOpts = {
      ...fm,
      radiusPx: Math.max(1, Math.round((fm.radiusPx || 28) * cache.scale)),
    };
    const out = Seam.mergeFinalAdvanced({
      facePreciseCanvas: cache.faceSmall,
      corpoSemBordasCanvas: cache.bodySmall,
      origFullCanvas: cache.origSmall,
      mergeFaceMask: cache.mergeMaskSmall,
      origFaceMask1: cache.origMaskSmall,
      edtToOutsideSq: cache.edtOutSmall,
      edtInsideOrigFaceSq: scaledOpts.protectCoreFace ? cache.edtOrigInSmall : null,
      mergeBox: cache.boxSmall,
      options: scaledOpts,
    });
    setStateCanvas('_step5PreviewCanvas', out);
  }

  /**
   * Commits full-resolution Step 5 merge offloaded to Web Worker (with sync CPU fallback).
   */
  async function commitStep5FullResAsync() {
    clearTimeout(_step5CommitTimer);
    if (
      !state.facePrecisaCanvas ||
      !state.corpoSemBordasCanvas ||
      !state.mergeFaceMask ||
      !state.img1Canvas
    ) {
      _step5DraggingPreview = false;
      recomputeStep5Outputs(true);
      syncViewportScene();
      updateSidebarThumbnails();
      return;
    }

    const fm = state.finalMerge;
    const needsAdvanced = fm.mode !== 'none' || fm.colorMatchStrength > 0.001;
    if (!needsAdvanced || !Engine || !Engine.getEngineStatus().workerReady) {
      _step5DraggingPreview = false;
      recomputeStep5Outputs(true);
      syncViewportScene();
      updateSidebarThumbnails();
      scheduleAutoSaveProject(500);
      return;
    }

    const snapshotOpts = { ...fm };
    const snapFace = state.facePrecisaCanvas;
    const snapBody = state.corpoSemBordasCanvas;
    const snapImg1 = state.img1Canvas;
    const snapMask = state.mergeFaceMask;

    const workerRes = await Engine.runStep5MergeAsync({
      facePreciseCanvas: snapFace,
      corpoSemBordasCanvas: snapBody,
      origFullCanvas: snapImg1,
      mergeFaceMask: snapMask,
      origFaceMask1: state.faceMask1,
      mergeBox: state.mergeFaceBox,
      options: snapshotOpts,
    });

    if (!workerRes) return;
    const inputsCurrent = state.facePrecisaCanvas === snapFace &&
      state.corpoSemBordasCanvas === snapBody && state.img1Canvas === snapImg1 &&
      state.mergeFaceMask === snapMask;
    if (workerRes.failed) {
      if (!inputsCurrent || !Engine.isStageCurrent(5, workerRes.seq)) return;
      _step5DraggingPreview = false;
      recomputeStep5Outputs(true);
      syncViewportScene();
      updateSidebarThumbnails();
      scheduleAutoSaveProject(500);
      return;
    }
    if (!inputsCurrent) {
      Ops.releaseCanvas(workerRes.canvas);
      return;
    }

    _step5DraggingPreview = false;
    setStateCanvas('_step5PreviewCanvas', null);
    dirtySteps[5] = false;
    releaseStep55PreviewCache();
    releaseStep6PreviewCache();
    invalidateInspectOverlay();
    setStateCanvas('imgFinalUnblendedCanvas', null);
    setStateCanvas('imgFinalCanvas', workerRes.canvas);
    state.detailMetrics = null;
    markDirtyFrom(5.5);

    syncViewportScene();
    updateSidebarThumbnails();
    scheduleAutoSaveProject(500);
  }

  /**
   * Builds or reuses a cached ~640px Stage 5.5 dataset for WebGL2 GPU (<2ms) or CPU proxy drags.
   */
  function ensureStep55PreviewCache() {
    if (!state.imgFinalCanvas || !state.img1Canvas || !state.mergeFaceMask) return null;
    const proxyEdge = Engine?.getProxyMaxEdge?.(5.5, 640) || 640;
    if (
      _step55PreviewCache &&
      _step55PreviewCache.proxyEdge === proxyEdge &&
      _step55PreviewCache.finalRef === state.imgFinalCanvas &&
      _step55PreviewCache.maskRef === state.mergeFaceMask
    ) {
      return _step55PreviewCache;
    }
    const wasDragging = _step55DraggingPreview;
    releaseStep55PreviewCache();
    _step55DraggingPreview = wasDragging;

    const W = state.imgFinalCanvas.width;
    const H = state.imgFinalCanvas.height;
    const maxDim = Math.max(W, H);
    const scale = Math.min(1, proxyEdge / maxDim);
    const pw = Math.max(1, Math.round(W * scale));
    const ph = Math.max(1, Math.round(H * scale));

    const makeSmall = (srcC) => {
      const c = Ops.createCanvas(pw, ph);
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'medium';
        ctx.drawImage(srcC, 0, 0, pw, ph);
      }
      return c;
    };

    const finalSmall = makeSmall(state.imgFinalCanvas);
    const origSmall = makeSmall(state.img1Canvas);
    const mergeMaskSmall = /** @type {Uint8Array} */ (
      downsampleMaskToSize(state.mergeFaceMask, W, H, pw, ph)
    );
    const edtSmall = Geo.computeEDT2DSq(mergeMaskSmall, 0, pw, ph);
    const smallMetrics = DetailPolish
      ? DetailPolish.analyzeDetailMetrics(finalSmall, origSmall, mergeMaskSmall, edtSmall)
      : null;

    _step55PreviewCache = {
      proxyEdge,
      finalRef: state.imgFinalCanvas,
      maskRef: state.mergeFaceMask,
      scale,
      pw,
      ph,
      finalSmall,
      origSmall,
      mergeMaskSmall,
      edtSmall,
      smallMetrics,
      restoreVer: -1,
      restoreSmall: null,
    };
    return _step55PreviewCache;
  }

  function runStep55FastPreview() {
    const started = performance.now();
    try { return runStep55PreviewImpl(); } finally {
      const elapsed = performance.now() - started;
      Diagnostics.record('preview.5.5', elapsed);
      Engine?.recordPreviewTiming?.(5.5, elapsed);
    }
  }

  function runStep55PreviewImpl() {
    const cache = ensureStep55PreviewCache();
    if (!cache || !DetailPolish) return;

    const W = state.imgFinalCanvas ? state.imgFinalCanvas.width : cache.pw;
    const H = state.imgFinalCanvas ? state.imgFinalCanvas.height : cache.ph;
    if (cache.restoreVer !== state._restoreMaskVersion) {
      cache.restoreSmall = state.restoreOrigMask
        ? downsampleMaskToSize(state.restoreOrigMask, W, H, cache.pw, cache.ph)
        : null;
      cache.restoreVer = state._restoreMaskVersion;
    }

    const scaledOpts = {
      ...state.detailPolish,
      featherPx: Math.max(3, Math.round((state.detailPolish.featherPx || 16) * cache.scale)),
    };

    if (Engine && Engine.getEngineStatus().webgl2Ready) {
      const target =
        state._step55PreviewCanvas || Ops.createCanvas(cache.pw, cache.ph);
      const rendered = Engine.renderStep55WebGL({
        inputFinalCanvas: cache.finalSmall,
        origImg1Canvas: cache.origSmall,
        mergeFaceMask: cache.mergeMaskSmall,
        edtToOutsideSq: cache.edtSmall,
        restoreOrigMask: cache.restoreSmall,
        restoreMaskVersion: state._restoreMaskVersion,
        options: scaledOpts,
        metrics: cache.smallMetrics,
        targetCanvas: target,
      });
      if (rendered) {
        if (state._step55PreviewCanvas !== rendered) {
          setStateCanvas('_step55PreviewCanvas', rendered);
        }
        return;
      }
    }

    const res = DetailPolish.applyDetailPolish({
      inputFinalCanvas: cache.finalSmall,
      origImg1Canvas: cache.origSmall,
      mergeFaceMask: cache.mergeMaskSmall,
      edtToOutsideSq: cache.edtSmall,
      mergeBox: null,
      restoreOrigMask: cache.restoreSmall,
      options: scaledOpts,
      metrics: cache.smallMetrics,
    });
    setStateCanvas('_step55PreviewCanvas', res.canvas);
  }

  /**
   * Commits full-resolution Step 5.5 details offloaded to Web Worker (with sync CPU fallback).
   */
  async function commitStep55FullResAsync() {
    clearTimeout(_step55CommitTimer);
    if (!state.imgFinalCanvas || !state.img1Canvas || !state.mergeFaceMask) {
      _step55DraggingPreview = false;
      recomputeStep55Outputs(true, false);
      syncViewportScene();
      updateSidebarLiveValues();
      updateSidebarThumbnails();
      return;
    }

    if (!Engine || !Engine.getEngineStatus().workerReady) {
      _step55DraggingPreview = false;
      recomputeStep55Outputs(true, false);
      syncViewportScene();
      updateSidebarLiveValues();
      updateSidebarThumbnails();
      scheduleAutoSaveProject(500);
      return;
    }

    const snapFinal = state.imgFinalCanvas;
    const snapImg1 = state.img1Canvas;
    const snapMask = state.mergeFaceMask;
    const snapOpts = { ...state.detailPolish };
    const snapRestoreVersion = state._restoreMaskVersion;

    if (!state.detailMetrics && DetailPolish) {
      if (!state.edtMergeInsideSq) {
        state.edtMergeInsideSq = Geo.computeEDT2DSq(snapMask, 0, snapImg1.width, snapImg1.height);
      }
      state.detailMetrics = DetailPolish.analyzeDetailMetrics(
        snapFinal,
        snapImg1,
        snapMask,
        state.edtMergeInsideSq
      );
    }

    const workerRes = await Engine.runStep55DetailsAsync({
      inputFinalCanvas: snapFinal,
      origImg1Canvas: snapImg1,
      mergeFaceMask: snapMask,
      restoreOrigMask: state.restoreOrigMask,
      restoreMaskVersion: state._restoreMaskVersion,
      mergeBox: state.mergeFaceBox,
      options: snapOpts,
      metrics: state.detailMetrics,
    });

    if (!workerRes) return;
    const inputsCurrent = state.imgFinalCanvas === snapFinal && state.img1Canvas === snapImg1 &&
      state.mergeFaceMask === snapMask && state._restoreMaskVersion === snapRestoreVersion;
    if (workerRes.failed) {
      if (!inputsCurrent || !Engine.isStageCurrent(5.5, workerRes.seq)) return;
      _step55DraggingPreview = false;
      recomputeStep55Outputs(true, false);
      syncViewportScene();
      updateSidebarLiveValues();
      updateSidebarThumbnails();
      scheduleAutoSaveProject(500);
      return;
    }
    if (!inputsCurrent) {
      Ops.releaseCanvas(workerRes.canvas);
      return;
    }

    _step55DraggingPreview = false;
    setStateCanvas('_step55PreviewCanvas', null);
    dirtySteps[5.5] = false;
    releaseStep6PreviewCache();
    invalidateInspectOverlay();
    setStateCanvas('imgDetailsCanvas', workerRes.canvas);
    state.detailMetrics = workerRes.metrics;
    markDirtyFrom(6);

    syncViewportScene();
    updateSidebarLiveValues();
    updateSidebarThumbnails();
    scheduleAutoSaveProject(500);
  }

  /**
   * Commits full-resolution Step 6 skin post-processing offloaded to Web Worker (with sync fallback).
   */
  async function commitStep6FullRes() {
    clearTimeout(_step6CommitTimer);
    const step6Src = state.imgDetailsCanvas || state.imgFinalCanvas;
    if (
      !step6Src ||
      !state.img1Canvas ||
      !state.mergeFaceMask ||
      !Engine ||
      !Engine.getEngineStatus().workerReady
    ) {
      _step6DraggingPreview = false;
      recomputeStep6Outputs();
      syncViewportScene();
      updateSidebarLiveValues();
      updateSidebarThumbnails();
      scheduleAutoSaveProject(600);
      return;
    }

    const snapSrc = step6Src;
    const snapImg1 = state.img1Canvas;
    const snapMask = state.mergeFaceMask;
    const snapOpts = { ...state.skinPost };

    const workerRes = await Engine.runStep6SkinAsync({
      inputFinalCanvas: snapSrc,
      origImg1Canvas: snapImg1,
      mergeFaceMask: snapMask,
      origFaceMask1: state.faceMask1,
      faceSamples: state.skinSamplesFace,
      bodySamples: state.skinSamplesBody,
      options: snapOpts,
      generateMaskPreview: state.step6View === 'skin-mask',
    });

    if (!workerRes) return;
    const latestSrc = state.imgDetailsCanvas || state.imgFinalCanvas;
    const inputsCurrent = latestSrc === snapSrc && state.img1Canvas === snapImg1 &&
      state.mergeFaceMask === snapMask;
    if (workerRes.failed) {
      if (!inputsCurrent || !Engine.isStageCurrent(6, workerRes.seq)) return;
      _step6DraggingPreview = false;
      recomputeStep6Outputs();
      syncViewportScene();
      updateSidebarLiveValues();
      updateSidebarThumbnails();
      scheduleAutoSaveProject(600);
      return;
    }
    if (!inputsCurrent) {
      Ops.releaseCanvas(workerRes.canvas);
      if (workerRes.maskPreviewCanvas) Ops.releaseCanvas(workerRes.maskPreviewCanvas);
      return;
    }

    _step6DraggingPreview = false;
    dirtySteps[6] = false;
    invalidateInspectOverlay();
    setStateCanvas('_step6PreviewCanvas', null);
    setStateCanvas('_step6PreviewMaskCanvas', null);
    setStateCanvas('imgPostCanvas', workerRes.canvas);
    setStateCanvas('skinMaskPreviewCanvas', workerRes.maskPreviewCanvas);
    state.skinDiagnostics = workerRes.diagnostics;

    syncViewportScene();
    updateSidebarLiveValues();
    updateSidebarThumbnails();
    scheduleAutoSaveProject(600);
  }

  /**
   * Executes fast ~420px Stage 6 preview during active slider dragging (~8ms per frame).
   */
  function runStep6FastPreview() {
    const started = performance.now();
    try { return runStep6PreviewImpl(); } finally {
      const elapsed = performance.now() - started;
      Diagnostics.record('preview.6', elapsed);
      Engine?.recordPreviewTiming?.(6, elapsed);
    }
  }

  function runStep6PreviewImpl() {
    const cache = ensureStep6PreviewCache();
    if (!cache) return;
    const s = cache.scale;
    const scalePts = (pts) => pts.map((p) => ({ x: p.x * s, y: p.y * s }));
    const scaledOpts = {
      ...state.skinPost,
      seamEqualizePx: Math.max(2, Math.round((state.skinPost.seamEqualizePx || 36) * s)),
    };

    setStateCanvas('_step6PreviewCanvas', null);
    setStateCanvas('_step6PreviewMaskCanvas', null);

    const res = SkinPost.applySkinPostProcess({
      inputFinalCanvas: cache.finalSmall,
      origImg1Canvas: cache.img1Small,
      mergeFaceMask: cache.mergeMaskSmall,
      origFaceMask1: cache.origMaskSmall,
      edtToOutsideSq: cache.edtSmall,
      faceSamples: scalePts(state.skinSamplesFace),
      bodySamples: scalePts(state.skinSamplesBody),
      options: scaledOpts,
      generateMaskPreview: state.step6View === 'skin-mask',
    });

    setStateCanvas('_step6PreviewCanvas', res.canvas);
    setStateCanvas('_step6PreviewMaskCanvas', res.maskPreviewCanvas);
    state.skinDiagnostics = res.diagnostics;
  }

  /**
   * Recomputes imagemFinal = (face + bordas precisas) + (corpo sem bordas imprecisas)
   * with the selected seam & skin-tone merge technique.
   */
  function recomputeStep5Outputs(markDownstream = true) {
    dirtySteps[5] = false;
    if (Engine) Engine.bumpStageSeq(5);
    releaseStep5PreviewCache();
    releaseStep55PreviewCache();
    releaseStep6PreviewCache();
    invalidateInspectOverlay();
    // Free previous Step 5 outputs BEFORE allocating new full-res canvas buffers
    setStateCanvas('imgFinalCanvas', null);
    setStateCanvas('imgFinalUnblendedCanvas', null);

    if (
      !state.facePrecisaCanvas ||
      !state.corpoSemBordasCanvas ||
      !state.mergeFaceMask ||
      !state.img1Canvas
    ) {
      if (markDownstream) markDirtyFrom(5.5);
      return;
    }

    const fm = state.finalMerge;
    const needsAdvanced = fm.mode !== 'none' || fm.colorMatchStrength > 0.001;

    if (!needsAdvanced) {
      const unblended = Ops.uniteByComplementaryMask(
        state.facePrecisaCanvas,
        state.corpoSemBordasCanvas,
        state.mergeFaceMask
      );
      setStateCanvas('imgFinalUnblendedCanvas', unblended);
      setStateCanvas('imgFinalCanvas', unblended);
      if (markDownstream) markDirtyFrom(5.5);
      return;
    }

    if (!isLowMemMobile() || state.step5View === 'compare-raw') {
      const unblended = Ops.uniteByComplementaryMask(
        state.facePrecisaCanvas,
        state.corpoSemBordasCanvas,
        state.mergeFaceMask
      );
      setStateCanvas('imgFinalUnblendedCanvas', unblended);
    }

    const W = state.img1Canvas.width;
    const H = state.img1Canvas.height;

    if (!state.edtMergeInsideSq) {
      state.edtMergeInsideSq = Geo.computeEDT2DSq(state.mergeFaceMask, 0, W, H);
    }
    if (fm.protectCoreFace && !state.edtFace1InSq && state.faceMask1) {
      state.edtFace1InSq = Geo.computeEDT2DSq(state.faceMask1, 0, W, H);
    }

    setStateCanvas(
      'imgFinalCanvas',
      Seam.mergeFinalAdvanced({
        facePreciseCanvas: state.facePrecisaCanvas,
        corpoSemBordasCanvas: state.corpoSemBordasCanvas,
        origFullCanvas: state.img1Canvas,
        mergeFaceMask: state.mergeFaceMask,
        origFaceMask1: state.faceMask1,
        edtToOutsideSq: state.edtMergeInsideSq,
        edtInsideOrigFaceSq: state.edtFace1InSq,
        mergeBox: state.mergeFaceBox,
        options: fm,
      })
    );

    state.detailMetrics = null;
    if (markDownstream) markDirtyFrom(5.5);
  }

  /**
   * Recomputes Step 5.5 ("Ajustar Detalhes"): Grain, Sharpness, 2D Relighting, Ambient Cast & Restore Brush.
   */
  function recomputeStep55Outputs(markDownstream = true, refreshMetrics = false) {
    dirtySteps[5.5] = false;
    if (Engine) Engine.bumpStageSeq(5.5);
    releaseStep55PreviewCache();
    releaseStep6PreviewCache();
    invalidateInspectOverlay();
    setStateCanvas('imgDetailsCanvas', null);

    if (!state.imgFinalCanvas || !state.img1Canvas || !state.mergeFaceMask) {
      state.detailMetrics = null;
      if (markDownstream) markDirtyFrom(6);
      return;
    }

    if (!state.edtMergeInsideSq) {
      state.edtMergeInsideSq = Geo.computeEDT2DSq(
        state.mergeFaceMask,
        0,
        state.img1Canvas.width,
        state.img1Canvas.height
      );
    }

    if (refreshMetrics || !state.detailMetrics) {
      state.detailMetrics = DetailPolish.analyzeDetailMetrics(
        state.imgFinalCanvas,
        state.img1Canvas,
        state.mergeFaceMask,
        state.edtMergeInsideSq
      );
    }

    const res = DetailPolish.applyDetailPolish({
      inputFinalCanvas: state.imgFinalCanvas,
      origImg1Canvas: state.img1Canvas,
      mergeFaceMask: state.mergeFaceMask,
      edtToOutsideSq: state.edtMergeInsideSq,
      mergeBox: state.mergeFaceBox,
      restoreOrigMask: state.restoreOrigMask,
      options: state.detailPolish,
      metrics: state.detailMetrics,
    });

    setStateCanvas('imgDetailsCanvas', res.canvas);
    state.detailMetrics = res.metrics;
    if (markDownstream) markDirtyFrom(6);
  }

  /**
   * Recomputes Stage 6 Post-Processing Skin Color Matching after Step 5 / 5.5.
   */
  function recomputeStep6Outputs() {
    dirtySteps[6] = false;
    if (Engine) Engine.bumpStageSeq(6);
    _step6DraggingPreview = false;
    invalidateInspectOverlay();
    setStateCanvas('_step6PreviewCanvas', null);
    setStateCanvas('_step6PreviewMaskCanvas', null);
    // Free previous Step 6 output buffers BEFORE allocating new canvases
    setStateCanvas('imgPostCanvas', null);
    setStateCanvas('skinMaskPreviewCanvas', null);

    const step6Src = state.imgDetailsCanvas || state.imgFinalCanvas;
    if (!step6Src || !state.img1Canvas || !state.mergeFaceMask) {
      state.skinDiagnostics = null;
      return;
    }

    if (!state.edtMergeInsideSq) {
      state.edtMergeInsideSq = Geo.computeEDT2DSq(
        state.mergeFaceMask,
        0,
        state.img1Canvas.width,
        state.img1Canvas.height
      );
    }

    const res = SkinPost.applySkinPostProcess({
      inputFinalCanvas: step6Src,
      origImg1Canvas: state.img1Canvas,
      mergeFaceMask: state.mergeFaceMask,
      origFaceMask1: state.faceMask1,
      edtToOutsideSq: state.edtMergeInsideSq,
      faceSamples: state.skinSamplesFace,
      bodySamples: state.skinSamplesBody,
      options: state.skinPost,
      generateMaskPreview: state.step6View === 'skin-mask',
    });

    setStateCanvas('imgPostCanvas', res.canvas);
    setStateCanvas('skinMaskPreviewCanvas', res.maskPreviewCanvas);
    state.skinDiagnostics = res.diagnostics;
  }

  /**
   * Releases inactive intermediate GPU canvases to keep continuous sessions light on RAM/VRAM.
   */
  function freeInactiveMemory() {
    Engine?.clearComputeCache?.();
    window.SplitMergeFaceSeg?.releaseResources?.();
    return pruneMemoryForStep(state.activeStep);
  }

  /**
   * Handles eyedropper clicks on canvas in Stage 6 (sample-face / sample-body).
   * @param {Point} pt
   */
  function handleViewportRegionClick(pt) {
    if (state.activeStep !== 6 || !state.imgFinalCanvas) return;
    const rounded = { x: Math.round(pt.x), y: Math.round(pt.y) };

    if (state.step6Tool === 'sample-face') {
      state.skinSamplesFace.push(rounded);
      if (state.skinSamplesFace.length > 6) state.skinSamplesFace.shift();
      recomputeStep6Outputs();
      syncAllUI();
      showToast(`Amostra da pele da Face F${state.skinSamplesFace.length} registrada!`);
    } else if (state.step6Tool === 'sample-body') {
      state.skinSamplesBody.push(rounded);
      if (state.skinSamplesBody.length > 6) state.skinSamplesBody.shift();
      recomputeStep6Outputs();
      syncAllUI();
      showToast(`Amostra da pele do Corpo C${state.skinSamplesBody.length} registrada!`);
    }
  }

  // ===========================================================================
  // Selection & Transform Event Handlers
  // ===========================================================================

  /**
   * @param {SelectionShape} sel
   */
  function handleSelectionComplete(sel) {
    if (!state.img1Canvas) return;
    const W = state.img1Canvas.width;
    const H = state.img1Canvas.height;
    const key = state.activeStep === 1 ? 'rawMask1' : 'customRawMask2';
    const beforeMask = state[key];
    const beforeMeta = maskEditMeta(key);

    if (state.activeStep === 1) {
      if (state.selection1) {
        state.prevSelection1 = {
          selection: state.selection1,
          rawMask: state.rawMask1,
          faceIsOne: state.faceIsOne1,
        };
      }
      state.selection1 = sel;
      state.rawMask1 = Geo.rasterizePolygonMask(sel.polygon, W, H);
      state.faceIsOne1 = Geo.guessFaceIsOne(state.rawMask1, W, H);
      state.maskVersion1++;
      editHistory.record(key, beforeMask, state[key], W, H, beforeMeta, maskEditMeta(key), 'Corte do rosto');
      state.step1View = 'split';
      recomputeStep1Outputs(true);
      syncAllUI();
      scheduleAutoSaveProject();
      showToast(
        sel.type === 'border-cut'
          ? 'Corte de 2 bordas concluído! Verifique Corpo e Face.'
          : 'Laço fechado concluído! Verifique Corpo e Face.'
      );
    } else if (state.activeStep === 3 && state.mergeRegionMode === 'custom') {
      if (state.customSelection2) {
        state.prevCustomSelection2 = {
          selection: state.customSelection2,
          rawMask: state.customRawMask2,
          faceIsOne: state.customFaceIsOne2,
        };
      }
      state.customSelection2 = sel;
      state.customRawMask2 = Geo.rasterizePolygonMask(sel.polygon, W, H);
      state.customFaceIsOne2 = state.faceMask1
        ? Geo.matchMaskSideToReference(state.customRawMask2, state.faceMask1)
        : Geo.guessFaceIsOne(state.customRawMask2, W, H);
      state.customMaskVersion2++;
      editHistory.record(key, beforeMask, state[key], W, H, beforeMeta, maskEditMeta(key), 'Região de correção');
      const normCustom = new Uint8Array(W * H);
      const want = state.customFaceIsOne2 ? 1 : 0;
      for (let i = 0; i < normCustom.length; i++) {
        normCustom[i] = state.customRawMask2[i] === want ? 1 : 0;
      }
      state.edtCustomOutSq = Geo.computeEDT2DSq(normCustom, 1, W, H);
      state.edtCustomInSq = Geo.computeEDT2DSq(normCustom, 0, W, H);

      state.step3View = 'split';
      recomputeStep3Outputs(false);
      syncAllUI();
      scheduleAutoSaveProject();
      showToast('Nova seleção de (face + bordas imprecisas) aplicada!');
    }
  }

  let _brushDirty = false;
  let _brushPatchRaf = 0;

  /**
   * Fast localized ROI update of mask overlay canvas during brush painting (~0.5ms per stroke move).
   * @param {HTMLCanvasElement | null} ovCanvas
   * @param {Uint8Array | null} rawMask
   * @param {boolean} faceIsOne
   * @param {{ minX: number, minY: number, maxX: number, maxY: number }} dirtyBox
   * @param {number} W
   * @param {number} H
   * @param {string} faceRgb
   */
  function patchOverlayRegion(ovCanvas, rawMask, faceIsOne, dirtyBox, W, H, faceRgb) {
    if (!ovCanvas || !rawMask || dirtyBox.maxX < dirtyBox.minX) return;
    const ctx = ovCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    const x0 = Math.max(0, dirtyBox.minX - 2);
    const y0 = Math.max(0, dirtyBox.minY - 2);
    const x1 = Math.min(W - 1, dirtyBox.maxX + 2);
    const y1 = Math.min(H - 1, dirtyBox.maxY + 2);
    const pw = x1 - x0 + 1;
    const ph = y1 - y0 + 1;
    const imgData = ctx.createImageData(pw, ph);
    const d = imgData.data;
    const [fr, fg, fb] = faceRgb === 'purple' ? [167, 139, 250] : [56, 189, 248];
    const [br, bg, bb] = faceRgb === 'purple' ? [16, 185, 129] : [245, 158, 11];
    const want = faceIsOne ? 1 : 0;

    for (let ly = 0; ly < ph; ly++) {
      const gy = y0 + ly;
      const gRow = gy * W;
      const dRow = ly * pw;
      for (let lx = 0; lx < pw; lx++) {
        const gx = x0 + lx;
        const idx = gRow + gx;
        const isFace = rawMask[idx] === want;
        const p = (dRow + lx) * 4;
        const isEdge =
          (gx > 0 && (rawMask[idx - 1] === want) !== isFace) ||
          (gx + 1 < W && (rawMask[idx + 1] === want) !== isFace) ||
          (gy > 0 && (rawMask[idx - W] === want) !== isFace) ||
          (gy + 1 < H && (rawMask[idx + W] === want) !== isFace);
        if (isEdge) {
          d[p] = 255;
          d[p + 1] = 255;
          d[p + 2] = 255;
          d[p + 3] = 235;
        } else if (isFace) {
          d[p] = fr;
          d[p + 1] = fg;
          d[p + 2] = fb;
          d[p + 3] = 72;
        } else {
          d[p] = br;
          d[p + 1] = bg;
          d[p + 2] = bb;
          d[p + 3] = 36;
        }
      }
    }
    ctx.putImageData(imgData, x0, y0);
  }

  function handleViewportBrushStart() {
    if (!state.img1Canvas || !DetailPolish) return;
    const W = state.img1Canvas.width;
    const H = state.img1Canvas.height;
    _brushDirty = false;

    if (state.activeStep === 1 && (state.step1Tool === 'brush-add' || state.step1Tool === 'brush-erase')) {
      const beforeMeta = maskEditMeta('rawMask1');
      if (!state.rawMask1) {
        state.rawMask1 = new Uint8Array(W * H);
        state.faceIsOne1 = true;
        state.selection1 = { type: 'auto-face', polygon: [], cutPath: [] };
      }
      editHistory.begin('rawMask1', state.rawMask1, W, H, beforeMeta, 'Pincel da seleção');
      if (!state.mask1OverlayCanvas) {
        setStateCanvas('mask1OverlayCanvas', Ops.createCanvas(W, H));
      }
    } else if (
      state.activeStep === 3 &&
      state.mergeRegionMode === 'custom' &&
      (state.step3Tool === 'brush-add' || state.step3Tool === 'brush-erase')
    ) {
      if (!state.customRawMask2) {
        state.customRawMask2 = state.faceMask1 ? new Uint8Array(state.faceMask1) : new Uint8Array(W * H);
        state.customFaceIsOne2 = true;
        state.customSelection2 = { type: 'auto-face', polygon: [], cutPath: [] };
      }
      editHistory.begin('customRawMask2', state.customRawMask2, W, H, maskEditMeta('customRawMask2'), 'Pincel das bordas');
      if (!state.mergeOverlayCanvas) {
        setStateCanvas('mergeOverlayCanvas', Ops.createCanvas(W, H));
      }
    } else if (
      state.activeStep === 5.5 &&
      (state.step55Tool === 'restore-add' || state.step55Tool === 'restore-erase')
    ) {
      const beforeMeta = maskEditMeta('restoreOrigMask');
      if (!state.restoreOrigMask || state.restoreOrigMask.length !== W * H) {
        state.restoreOrigMask = new Uint8Array(W * H);
      }
      editHistory.begin('restoreOrigMask', state.restoreOrigMask, W, H, beforeMeta, 'Restaurar original');
    }
  }

  function handleViewportBrushMove(p0, p1) {
    if (!state.img1Canvas || !DetailPolish) return;
    const W = state.img1Canvas.width;
    const H = state.img1Canvas.height;
    const radius = (state.activeStep === 5.5 ? state.restoreBrushSize : state.maskBrushSize) + 2;
    editHistory.capture(Math.min(p0.x, p1.x) - radius, Math.min(p0.y, p1.y) - radius,
      Math.max(p0.x, p1.x) + radius, Math.max(p0.y, p1.y) + radius);

    if (state.activeStep === 1 && state.rawMask1 && (state.step1Tool === 'brush-add' || state.step1Tool === 'brush-erase')) {
      const addFace = state.step1Tool === 'brush-add';
      const val01 = addFace ? (state.faceIsOne1 ? 1 : 0) : state.faceIsOne1 ? 0 : 1;
      const box = DetailPolish.paintBinaryMaskStroke(
        state.rawMask1,
        W,
        H,
        p0,
        p1,
        state.maskBrushSize,
        /** @type {0 | 1} */ (val01)
      );
      patchOverlayRegion(state.mask1OverlayCanvas, state.rawMask1, state.faceIsOne1, box, W, H, 'cyan');
      state.selection1 = { type: 'auto-face', polygon: [], cutPath: [] };
      _brushDirty = true;
      viewport.requestRender();
    } else if (
      state.activeStep === 3 &&
      state.mergeRegionMode === 'custom' &&
      state.customRawMask2 &&
      (state.step3Tool === 'brush-add' || state.step3Tool === 'brush-erase')
    ) {
      const addFace = state.step3Tool === 'brush-add';
      const val01 = addFace ? (state.customFaceIsOne2 ? 1 : 0) : state.customFaceIsOne2 ? 0 : 1;
      const box = DetailPolish.paintBinaryMaskStroke(
        state.customRawMask2,
        W,
        H,
        p0,
        p1,
        state.maskBrushSize,
        /** @type {0 | 1} */ (val01)
      );
      patchOverlayRegion(state.mergeOverlayCanvas, state.customRawMask2, state.customFaceIsOne2, box, W, H, 'purple');
      state.customSelection2 = { type: 'auto-face', polygon: [], cutPath: [] };
      _brushDirty = true;
      viewport.requestRender();
    } else if (
      state.activeStep === 5.5 &&
      state.restoreOrigMask &&
      (state.step55Tool === 'restore-add' || state.step55Tool === 'restore-erase')
    ) {
      DetailPolish.paintSoftBrushStroke(
        state.restoreOrigMask,
        W,
        H,
        p0,
        p1,
        state.restoreBrushSize,
        state.restoreBrushHardness,
        state.step55Tool === 'restore-erase'
      );
      state._restoreMaskVersion++;
      _brushDirty = true;
      if (!_brushPatchRaf) {
        _brushPatchRaf = requestAnimationFrame(() => {
          _brushPatchRaf = 0;
          _step55DraggingPreview = true;
          runStep55FastPreview();
          syncViewportScene();
        });
      }
    }
  }

  function handleViewportBrushEnd() {
    if (!_brushDirty) return;
    _brushDirty = false;
    if (_brushPatchRaf) { cancelAnimationFrame(_brushPatchRaf); _brushPatchRaf = 0; }
    _step55DraggingPreview = false;
    if (!state.img1Canvas) return;
    const W = state.img1Canvas.width;
    const H = state.img1Canvas.height;

    if (state.activeStep === 1 && state.rawMask1) {
      state.maskVersion1++;
      editHistory.commit(maskEditMeta('rawMask1'));
      recomputeStep1Outputs(true);
      syncAllUI();
      scheduleAutoSaveProject(500);
    } else if (state.activeStep === 3 && state.customRawMask2) {
      state.customMaskVersion2++;
      editHistory.commit(maskEditMeta('customRawMask2'));
      const normCustom = new Uint8Array(W * H);
      const want = state.customFaceIsOne2 ? 1 : 0;
      for (let i = 0; i < normCustom.length; i++) {
        normCustom[i] = state.customRawMask2[i] === want ? 1 : 0;
      }
      state.edtCustomOutSq = Geo.computeEDT2DSq(normCustom, 1, W, H);
      state.edtCustomInSq = Geo.computeEDT2DSq(normCustom, 0, W, H);
      recomputeStep3Outputs(false);
      syncAllUI();
      scheduleAutoSaveProject(500);
    } else if (state.activeStep === 5.5) {
      editHistory.commit(maskEditMeta('restoreOrigMask'));
      recomputeStep55Outputs(true, false);
      syncAllUI();
      scheduleAutoSaveProject(500);
    }
  }

  function undoCutAction() {
    if (viewport.undoStrokeSegment()) {
      renderStageToolbar();
      return;
    }
    if (applyEditHistory('undo')) return;
    if (state.activeStep === 1 && state.prevSelection1) {
      const snap = state.prevSelection1;
      state.prevSelection1 = null;
      state.selection1 = snap.selection;
      state.rawMask1 = snap.rawMask;
      state.faceIsOne1 = snap.faceIsOne;
      recomputeStep1Outputs(true);
      syncAllUI();
      scheduleAutoSaveProject();
      showToast('Seleção anterior restaurada.');
    } else if (state.activeStep === 3 && state.prevCustomSelection2) {
      const snap = state.prevCustomSelection2;
      state.prevCustomSelection2 = null;
      state.customSelection2 = snap.selection;
      state.customRawMask2 = snap.rawMask;
      state.customFaceIsOne2 = snap.faceIsOne;
      if (state.customRawMask2 && state.img1Canvas) {
        const W = state.img1Canvas.width;
        const H = state.img1Canvas.height;
        const normC = new Uint8Array(W * H);
        const want = state.customFaceIsOne2 ? 1 : 0;
        for (let i = 0; i < normC.length; i++) normC[i] = state.customRawMask2[i] === want ? 1 : 0;
        state.edtCustomOutSq = Geo.computeEDT2DSq(normC, 1, W, H);
        state.edtCustomInSq = Geo.computeEDT2DSq(normC, 0, W, H);
      }
      recomputeStep3Outputs(false);
      syncAllUI();
      scheduleAutoSaveProject();
      showToast('Corte anterior restaurado.');
    } else if (state.activeStep === 5.5 && state.prevRestoreOrigMask) {
      state.restoreOrigMask = state.prevRestoreOrigMask;
      state.prevRestoreOrigMask = null;
      state._restoreMaskVersion++;
      recomputeStep55Outputs(true, false);
      syncAllUI();
      scheduleAutoSaveProject();
      showToast('Pincelada anterior desfeita.');
    } else {
      showToast('Nada para desfazer no momento.');
    }
  }

  function smoothStep1Selection() {
    if (!state.img1Canvas || !state.rawMask1) {
      showToast('Faça uma seleção na imagem1 primeiro.', true);
      return;
    }
    const W = state.img1Canvas.width;
    const H = state.img1Canvas.height;
    const beforeMask = state.rawMask1, beforeMeta = maskEditMeta('rawMask1');

    state.prevSelection1 = {
      selection: state.selection1,
      rawMask: new Uint8Array(state.rawMask1),
      faceIsOne: state.faceIsOne1,
    };

    const sel = state.selection1;
    if (sel && sel.type === 'border-cut' && sel.cutPath && sel.cutPath.length >= 3) {
      const smoothedCut = Geo.smoothPolyline(sel.cutPath, false, 2);
      const polygon = Geo.buildBorderCutPolygon(smoothedCut, W, H);
      if (Geo.polygonArea(polygon) >= 16) {
        state.selection1 = {
          type: 'border-cut',
          polygon,
          cutPath: smoothedCut,
          pIn: smoothedCut[0],
          pOut: smoothedCut[smoothedCut.length - 1],
        };
        state.rawMask1 = Geo.rasterizePolygonMask(polygon, W, H);
      }
    } else if (sel && sel.type === 'lasso' && sel.polygon && sel.polygon.length >= 4) {
      let openPts = sel.polygon.slice();
      if (
        openPts.length > 3 &&
        Geo.dist(openPts[0], openPts[openPts.length - 1]) < 1e-2
      ) {
        openPts.pop();
      }
      const smoothedLoop = Geo.smoothPolyline(openPts, true, 2);
      const closedPoly = smoothedLoop.concat([{ ...smoothedLoop[0] }]);
      if (smoothedLoop.length >= 3 && Geo.polygonArea(closedPoly) >= 16) {
        state.selection1 = {
          type: 'lasso',
          polygon: closedPoly,
          cutPath: closedPoly,
        };
        state.rawMask1 = Geo.rasterizePolygonMask(closedPoly, W, H);
      }
    } else {
      state.rawMask1 = Geo.smoothBinaryMask(state.rawMask1, W, H, 4);
    }

    editHistory.record('rawMask1', beforeMask, state.rawMask1, W, H, beforeMeta, maskEditMeta('rawMask1'), 'Suavizar seleção');
    state.maskVersion1++;
    recomputeStep1Outputs(true);
    syncAllUI();
    scheduleAutoSaveProject();
    showToast('Seleção suavizada (menos quinas)! Clique novamente para suavizar mais.');
  }

  function handleViewportTransformChange(tx, ty, scale, rotation, isDragging) {
    if (typeof rotation === 'boolean' && isDragging === undefined) {
      isDragging = rotation;
      rotation = undefined;
    }
    if (state.activeStep === 2 && state.img2) {
      const rot = Number.isFinite(rotation) ? rotation : state.img2Transform.rotation || 0;
      state.img2Transform = {
        x: Math.round(tx * 10) / 10,
        y: Math.round(ty * 10) / 10,
        scale,
        rotation: rot,
        flipX: !!state.img2Transform.flipX,
      };
      updateSidebarLiveValues();
      const apply2 = () => {
        recomputeStep2Outputs(true, !isDragging);
        syncViewportScene();
        if (!isDragging) updateSidebarThumbnails();
      };
      if (isDragging) {
        scheduleLiveRecompute(apply2);
      } else {
        apply2();
        scheduleAutoSaveProject();
      }
    } else if (state.activeStep === 4 && state.imgRefined) {
      state.refinedTransform = { x: Math.round(tx * 10) / 10, y: Math.round(ty * 10) / 10, scale };
      updateSidebarLiveValues();
      const apply4 = () => {
        recomputeStep4Outputs();
        syncViewportScene();
        if (!isDragging) updateSidebarThumbnails();
      };
      if (isDragging) {
        scheduleLiveRecompute(apply4);
      } else {
        apply4();
        scheduleAutoSaveProject();
      }
    }
  }

  function toggleImg2FlipX() {
    if (!state.img2) return;
    state.img2Transform.flipX = !state.img2Transform.flipX;
    state.step2View = 'align';
    recomputeStep2Outputs();
    syncAllUI();
    scheduleAutoSaveProject(500);
    showToast(
      state.img2Transform.flipX
        ? '⇆ Imagem 2 espelhada horizontalmente (Flip X).'
        : 'Espelhamento horizontal removido.'
    );
  }

  function flipCorpoAndFaceRole() {
    if (!state.rawMask1) return;
    const beforeMeta = maskEditMeta('rawMask1');
    state.faceIsOne1 = !state.faceIsOne1;
    editHistory.record('rawMask1', state.rawMask1, state.rawMask1, state.img1Canvas.width, state.img1Canvas.height,
      beforeMeta, maskEditMeta('rawMask1'), 'Inverter Face e Corpo');
    recomputeStep1Outputs(true);
    syncAllUI();
    scheduleAutoSaveProject();
    showToast('Papéis Corpo ↔ Face invertidos (mantido fixo na imagem1 e imagem2).');
  }

  function flipCustomMergeRole() {
    if (!state.customRawMask2 || !state.img1Canvas) return;
    const beforeMeta = maskEditMeta('customRawMask2');
    state.customFaceIsOne2 = !state.customFaceIsOne2;
    const W = state.img1Canvas.width;
    const H = state.img1Canvas.height;
    editHistory.record('customRawMask2', state.customRawMask2, state.customRawMask2, W, H,
      beforeMeta, maskEditMeta('customRawMask2'), 'Inverter região');
    const normCustom = new Uint8Array(W * H);
    const want = state.customFaceIsOne2 ? 1 : 0;
    for (let i = 0; i < normCustom.length; i++) {
      normCustom[i] = state.customRawMask2[i] === want ? 1 : 0;
    }
    state.edtCustomOutSq = Geo.computeEDT2DSq(normCustom, 1, W, H);
    state.edtCustomInSq = Geo.computeEDT2DSq(normCustom, 0, W, H);
    recomputeStep3Outputs(false);
    syncAllUI();
    scheduleAutoSaveProject();
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ===========================================================================
  // Importing Images (Upload, Drag & Drop, Ctrl+V Paste)
  // ===========================================================================

  /**
   * @param {LoadedImage} loaded
   * @param {1 | 2 | 4} targetSlot
   */
  function applyLoadedImage(loaded, targetSlot) {
    if (targetSlot === 1) {
      editHistory.clear();
      const dimChanged =
        !state.img1 || state.img1.width !== loaded.width || state.img1.height !== loaded.height;
      state.img1 = loaded;
      state.img1DensityInfo = null;
      state.img2DensityResult = null;
      clearFaceDetectCache();
      clearPropMatchCache();
      clearLm3dCache();
      releaseStep6PreviewCache();
      setStateCanvas('img1Canvas', Ops.sourceToCanvas(loaded.img));
      if (!state.currentProjectName) {
        state.currentProjectName = (loaded.name || 'Projeto').replace(/\.[^.]+$/, '');
      }
      if (dimChanged) {
        state.selection1 = null;
        state.prevSelection1 = null;
        state.rawMask1 = null;
        state.customSelection2 = null;
        state.prevCustomSelection2 = null;
        state.customRawMask2 = null;
        state.restoreOrigMask = null;
        state.prevRestoreOrigMask = null;
        state._restoreMaskVersion++;
      }
      viewport.setDocumentSize(loaded.width, loaded.height, true);
      recomputeStep1Outputs(true);
      state.activeStep = 1;
      if (isLowMemMobile()) pruneMemoryForStep(1);
      syncAllUI();
      scheduleAutoSaveProject(500);
      showToast(
        loaded._wasDownscaled
          ? `Edição em ${loaded.width}×${loaded.height} px. Original ${loaded._origWidth}×${loaded._origHeight} preservado para exportação.`
          : `imagem1 carregada (${loaded.width} × ${loaded.height} px).`
      );
    } else if (targetSlot === 2) {
      if (!state.img1Canvas) {
        showToast('Importe primeiro a imagem1 na Etapa 1 para definir a proporção base.', true);
        state.activeStep = 1;
        syncAllUI();
        return;
      }
      state.img2 = loaded;
      state.img2Transform = { x: 0, y: 0, scale: 1, rotation: 0, flipX: false };
      clearPropMatchCache();
      clearLm3dCache();
      state.step2View = 'align';
      recomputeStep2Outputs();
      state.activeStep = 2;
      if (isLowMemMobile()) pruneMemoryForStep(2);
      syncAllUI();
      scheduleAutoSaveProject(500);

      const sameRatio =
        Math.abs(loaded.width / loaded.height - state.img1Canvas.width / state.img1Canvas.height) <
        0.004;
      showToast(
        loaded._wasDownscaled
          ? `imagem2 em ${loaded.width}×${loaded.height} px para editar. Original preservado.`
          : sameRatio
          ? `imagem2 carregada (${loaded.width} × ${loaded.height} px) — mesma proporção!`
          : `imagem2 carregada (${loaded.width} × ${loaded.height} px) — centralizada com padding transparente!`
      );
    } else if (targetSlot === 4) {
      ensureStepComputed(3);
      if (!state.imgMergeCanvas || !state.mergeFaceMask) {
        showToast('Conclua até a imagemMerge (Etapa 3) antes de importar a face refinada.', true);
        return;
      }
      state.imgRefined = loaded;
      state.refinedTransform = { x: 0, y: 0, scale: 1 };

      if (state.exportCroppedMode && state.mergeFaceBox) {
        state.refinedTargetMode = 'cropbox';
      } else if (state.mergeFaceBox && state.img1Canvas) {
        const fullRatio = state.img1Canvas.width / state.img1Canvas.height;
        const boxRatio = state.mergeFaceBox.w / state.mergeFaceBox.h;
        const imgRatio = loaded.width / loaded.height;
        if (
          Math.abs(imgRatio - boxRatio) < 0.03 &&
          Math.abs(imgRatio - fullRatio) > 0.08 &&
          loaded.width <= state.mergeFaceBox.w * 1.6
        ) {
          state.refinedTargetMode = 'cropbox';
        } else {
          state.refinedTargetMode = 'full';
        }
      } else {
        state.refinedTargetMode = 'full';
      }

      if (isLowMemMobile()) pruneMemoryForStep(4);
      state.step4View = 'align';
      recomputeStep4Outputs();
      state.activeStep = 4;
      if (isLowMemMobile()) pruneMemoryForStep(4);
      syncAllUI();
      scheduleAutoSaveProject(500);
      showToast(
        loaded._wasDownscaled
          ? `Resultado da IA otimizado para ${loaded.width}×${loaded.height} px (mobile estável)!`
          : 'Resultado da IA (face + bordas precisas) importado!'
      );
    }
  }

  /**
   * Determines which image slot receives a Ctrl+V paste or canvas drop based on activeStep.
   * @returns {1 | 2 | 4}
   */
  function currentImportSlot() {
    if (!state.img1) return 1;
    if (state.activeStep === 1) return 1;
    if (state.activeStep === 2) return 2;
    if (state.activeStep === 3) return state.img2 ? 4 : 2;
    return 4;
  }

  // File input listeners
  fileInputImg1.addEventListener('change', async () => {
    const f = fileInputImg1.files && fileInputImg1.files[0];
    fileInputImg1.value = '';
    if (!f) return;
    try {
      const loaded = await Ops.loadImageFromBlob(f, f.name, getImportLoadOptions());
      applyLoadedImage(loaded, 1);
    } catch (err) {
      showToast(err.message || 'Erro ao abrir imagem1.', true);
    }
  });

  fileInputImg2.addEventListener('change', async () => {
    const f = fileInputImg2.files && fileInputImg2.files[0];
    fileInputImg2.value = '';
    if (!f) return;
    try {
      const loaded = await Ops.loadImageFromBlob(f, f.name, getImportLoadOptions());
      applyLoadedImage(loaded, 2);
    } catch (err) {
      showToast(err.message || 'Erro ao abrir imagem2.', true);
    }
  });

  fileInputRefined.addEventListener('change', async () => {
    const f = fileInputRefined.files && fileInputRefined.files[0];
    fileInputRefined.value = '';
    if (!f) return;
    try {
      const loaded = await Ops.loadImageFromBlob(f, f.name, getImportLoadOptions());
      applyLoadedImage(loaded, 4);
    } catch (err) {
      showToast(err.message || 'Erro ao abrir imagem refinada.', true);
    }
  });

  // Global Ctrl+V Paste listener
  window.addEventListener('paste', async (e) => {
    try {
      const loaded = await Ops.extractImageFromPasteEvent(e, getImportLoadOptions());
      if (loaded) {
        e.preventDefault();
        applyLoadedImage(loaded, currentImportSlot());
      }
    } catch (err) {
      showToast(err.message || 'Falha ao colar imagem.', true);
    }
  });

  // Drag & drop onto canvas wrapper
  canvasDropWrap.addEventListener('dragover', (e) => {
    e.preventDefault();
    canvasDropWrap.classList.add('drag-over');
  });
  canvasDropWrap.addEventListener('dragleave', () => {
    canvasDropWrap.classList.remove('drag-over');
  });
  canvasDropWrap.addEventListener('drop', async (e) => {
    e.preventDefault();
    canvasDropWrap.classList.remove('drag-over');
    const files = e.dataTransfer ? Array.from(e.dataTransfer.files).filter((x) => x.type.startsWith('image/')) : [];
    if (files.length === 0) return;
    try {
      const loaded = await Ops.loadImageFromBlob(files[0], files[0].name, getImportLoadOptions());
      applyLoadedImage(loaded, currentImportSlot());
    } catch (err) {
      showToast(err.message || 'Falha ao soltar imagem.', true);
    }
  });

  // ===========================================================================
  // Sync Viewport Scene & Stage Toolbar
  // ===========================================================================

  // ===========================================================================
  // Studio Pro UX Helpers (Heatmap/Zebra, 1-Tap Presets, Snapshots A/B/C)
  // ===========================================================================

  function ensureInspectionOverlay(activeCanvas) {
    if (
      state.inspectMode === 'off' ||
      !StudioPro ||
      !activeCanvas ||
      !state.img1Canvas ||
      !state.mergeFaceMask
    ) {
      return null;
    }
    const key = `${state.inspectMode}:${state.activeStep}:${state.detailPolish.grainStrength}:${state.detailPolish.sharpnessAdjust}:${state.detailPolish.relightStrength}:${state.detailPolish.ambientCastStrength}:${state._restoreMaskVersion}:${Math.round(state.skinPost.strength * 100)}:${state.skinPost.method}:${state.finalMerge.mode}:${state.finalMerge.radiusPx}`;
    if (state._inspectOverlayCanvas && state._inspectOverlayKey === key) {
      return state._inspectOverlayCanvas;
    }
    const ov = StudioPro.buildInspectionOverlayCanvas(
      activeCanvas,
      state.img1Canvas,
      state.mergeFaceMask,
      state.edtMergeInsideSq,
      state.inspectMode
    );
    state._inspectOverlayKey = key;
    setStateCanvas('_inspectOverlayCanvas', ov);
    return state._inspectOverlayCanvas;
  }

  async function applyStudioPreset(presetId) {
    if (!StudioPro) return;
    const preset = StudioPro.STUDIO_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    if (!state.imgFinalCanvas && state.img1Canvas && state.imgRefined && state.mergeFaceMask) {
      await ensureStepComputedAsync(5);
    }
    state.detailPolish = { ...state.detailPolish, ...preset.detailPolish };
    state.skinPost = { ...state.skinPost, ...preset.skinPost };
    state.activePresetId = preset.id;
    state.activeSnapshotSlot = null;

    if (state.imgFinalCanvas) {
      state.detailMetrics = null;
      markDirtyFrom(5.5);
      await ensureStepComputedAsync(Math.max(5.5, state.activeStep));
    }
    syncAllUI();
    scheduleAutoSaveProject(500);
    showToast(`${preset.icon} Preset "${preset.title}" aplicado!`);
  }

  function saveStudioSnapshot(slot) {
    if (!StudioPro) return;
    if (!state.imgFinalCanvas && state.img1Canvas && state.imgRefined && state.mergeFaceMask) {
      ensureStepComputed(5);
    }
    const rec = StudioPro.createSnapshotRecord(slot, state);
    state.studioSnapshots[slot] = rec;
    state.activeSnapshotSlot = slot;
    syncAllUI();
    scheduleAutoSaveProject(400);
    showToast(`📸 Snapshot ${slot} salvo!`);
  }

  async function loadStudioSnapshot(slot) {
    const snap = state.studioSnapshots[slot];
    if (!snap) return;
    const mergeChanged =
      JSON.stringify(snap.finalMerge) !== JSON.stringify(state.finalMerge);
    state.finalMerge = { ...state.finalMerge, ...snap.finalMerge };
    state.detailPolish = { ...state.detailPolish, ...snap.detailPolish };
    state.skinPost = { ...state.skinPost, ...snap.skinPost };
    state.activePresetId = snap.activePresetId || null;
    state.activeSnapshotSlot = slot;

    if (state.img1Canvas && state.imgRefined && state.mergeFaceMask) {
      markDirtyFrom(mergeChanged || !state.imgFinalCanvas ? 5 : 5.5);
      await ensureStepComputedAsync(Math.max(5.5, state.activeStep));
    }
    syncAllUI();
    scheduleAutoSaveProject(400);
    showToast(`⚡ Snapshot ${slot} carregado!`);
  }

  function clearStudioSnapshot(slot) {
    state.studioSnapshots[slot] = null;
    if (state.activeSnapshotSlot === slot) state.activeSnapshotSlot = null;
    syncAllUI();
    scheduleAutoSaveProject(400);
  }

  function renderStudioProPresetsCard(disabledAttr = '') {
    if (!StudioPro) return '';
    const chipsHtml = StudioPro.STUDIO_PRESETS.map(
      (p) => `
      <button type="button" class="preset-chip ${state.activePresetId === p.id ? 'active' : ''}" data-preset-id="${p.id}" ${disabledAttr}>
        <span class="preset-chip-title">${p.icon} ${p.title}</span>
        <span class="preset-chip-sub">${p.sub}</span>
      </button>`
    ).join('');
    return `
      <div class="panel-card studio-pro-card">
        <div class="card-header">
          <div class="card-title">🎬 Presets por Cenário (1 Toque)</div>
          <span class="badge cyan">Pro UX</span>
        </div>
        <div class="preset-grid" id="studioPresetGrid">
          ${chipsHtml}
        </div>
      </div>
    `;
  }

  function renderStudioSnapshotsCard(disabledAttr = '') {
    if (!StudioPro) return '';
    /** @type {('A' | 'B' | 'C')[]} */
    const slots = ['A', 'B', 'C'];
    const slotsHtml = slots
      .map((s) => {
        const snap = state.studioSnapshots[s];
        const filled = Boolean(snap);
        const active = state.activeSnapshotSlot === s;
        const sub = StudioPro.formatSnapshotSub(snap);
        return `
          <div class="snap-slot-wrap">
            <button type="button" class="snap-slot ${filled ? 'filled' : ''} ${active ? 'active' : ''}" data-snap-slot="${s}" ${disabledAttr} title="${
          filled ? `Carregar versão ${s}` : `Salvar versão atual no slot ${s}`
        }">
              <span class="snap-slot-title">Snap ${s}</span>
              <span class="snap-slot-sub">${sub}</span>
            </button>
            ${
              filled
                ? `<div class="snap-mini-actions">
                    <button type="button" class="snap-mini-btn" data-snap-save="${s}" ${disabledAttr} title="Sobrescrever ${s}">💾</button>
                    <button type="button" class="snap-mini-btn" data-snap-clear="${s}" ${disabledAttr} title="Limpar ${s}">×</button>
                  </div>`
                : ''
            }
          </div>`;
      })
      .join('');
    return `
      <div class="panel-card studio-pro-card">
        <div class="card-header">
          <div class="card-title">📌 Snapshots A / B / C</div>
          <span class="badge">Comparar variações</span>
        </div>
        <div class="snap-grid" id="studioSnapGrid">
          ${slotsHtml}
        </div>
      </div>
    `;
  }

  function bindStudioProControls() {
    document.querySelectorAll('#studioPresetGrid [data-preset-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pid = btn.getAttribute('data-preset-id');
        if (pid) applyStudioPreset(pid);
      });
    });

    document.querySelectorAll('#studioSnapGrid [data-snap-slot]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const s = /** @type {'A' | 'B' | 'C'} */ (btn.getAttribute('data-snap-slot'));
        if (!s) return;
        if (state.studioSnapshots[s]) {
          loadStudioSnapshot(s);
        } else {
          saveStudioSnapshot(s);
        }
      });
    });

    document.querySelectorAll('#studioSnapGrid [data-snap-save]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const s = /** @type {'A' | 'B' | 'C'} */ (btn.getAttribute('data-snap-save'));
        if (s) saveStudioSnapshot(s);
      });
    });

    document.querySelectorAll('#studioSnapGrid [data-snap-clear]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const s = /** @type {'A' | 'B' | 'C'} */ (btn.getAttribute('data-snap-clear'));
        if (s) clearStudioSnapshot(s);
      });
    });
  }

  function syncViewportScene() {
    const rs = viewport.renderState;
    rs.onionCanvas = null;
    rs.onionOpacity = 0;
    rs.maskOverlayCanvas = null;
    rs.showMaskOverlay = state.showGuides;
    rs.guideCutPath = null;
    rs.guideIsLasso = false;
    rs.badges = [];
    rs.samplePins = [];
    rs.alignBox = null;
    rs.targetSubBox = null;
    rs.compareBeforeCanvas = null;

    viewport.setPrecisionOptions({
      enabled: state.precisionCut,
      sensitivity: state.appSettings.precisionSensitivity,
      loupeZoom: state.appSettings.loupeZoom,
      loupeSize: state.appSettings.loupeSize,
    });

    if (!state.img1Canvas) {
      viewport.mode = 'cut';
      rs.primaryCanvas = null;
      rs.emptyHintTitle = 'Importe ou cole a imagem1 (Ctrl+V)';
      rs.emptyHintSub = 'Arraste um arquivo para cá, clique em Escolher Arquivo ou pressione Ctrl+V';
      viewport.requestRender();
      return;
    }

    const W = state.img1Canvas.width;
    const H = state.img1Canvas.height;
    if (viewport.docW !== W || viewport.docH !== H) {
      viewport.setDocumentSize(W, H, true);
    }

    if (state.activeStep === 1) {
      const isBrush = state.step1Tool === 'brush-add' || state.step1Tool === 'brush-erase';
      if (isBrush) {
        viewport.mode = 'brush';
        viewport.setBrushOptions({
          radiusPx: state.maskBrushSize,
          color: state.step1Tool === 'brush-add' ? '#22d3ee' : '#f59e0b',
        });
      } else {
        viewport.mode = state.step1Tool === 'pan' ? 'pan' : 'cut';
      }
      if (state.step1View === 'body' && state.corpo1Canvas) {
        rs.primaryCanvas = state.corpo1Canvas;
      } else if (state.step1View === 'face' && state.face1Canvas) {
        rs.primaryCanvas = state.face1Canvas;
      } else {
        rs.primaryCanvas = state.img1Canvas;
        rs.maskOverlayCanvas = state.mask1OverlayCanvas;
      }

      if (state.showGuides && state.faceMask1 && state.step1View === 'split') {
        if (state.faceCentroid1.count > 0) {
          rs.badges.push({
            x: state.faceCentroid1.x,
            y: state.faceCentroid1.y,
            text: 'FACE (fixo img1/img2)',
            color: '#38bdf8',
          });
        }
        if (state.bodyCentroid1.count > 0) {
          rs.badges.push({
            x: state.bodyCentroid1.x,
            y: state.bodyCentroid1.y,
            text: 'CORPO (fixo img1/img2)',
            color: '#f59e0b',
          });
        }
      }
      stageHintText.textContent = isBrush
        ? 'Modo Pincel de Máscara: pinte para adicionar à Face (+ ciano) ou devolver ao Corpo (− âmbar). Use 2 dedos para zoom.'
        : state.precisionCut
        ? 'Modo Alta Precisão: deslize devagar com lupa; pode soltar o dedo, dar zoom com 2 dedos e continuar de onde parou.'
        : 'Etapa 1: Segure o mouse/dedo para cortar tocando 2 bordas (pode vir de fora da imagem) ou fechar um laço.';
    } else if (state.activeStep === 2) {
      if (!state.img2 || !state.img2AlignedCanvas) {
        viewport.mode = 'view';
        rs.primaryCanvas = null;
        rs.emptyHintTitle = 'Aguardando imagem2 (gerada com IA + referências)';
        rs.emptyHintSub = 'Importe ou cole (Ctrl+V) a imagem2 — o padding transparente será aplicado automaticamente';
      } else if (state.step2View === 'face' && state.face2Canvas) {
        viewport.mode = 'view';
        rs.primaryCanvas = state.face2Canvas;
        if (state.showGuides && state.selection1) {
          rs.guideCutPath = state.selection1.cutPath;
          rs.guideIsLasso = state.selection1.type === 'lasso';
        }
      } else if (state.step2View === 'split') {
        viewport.mode = 'view';
        rs.primaryCanvas = state.img2AlignedCanvas;
        rs.maskOverlayCanvas = state.mask1OverlayCanvas;
        if (state.showGuides && state.faceMask1) {
          rs.badges.push(
            { x: state.faceCentroid1.x, y: state.faceCentroid1.y, text: 'FACE (isolar da imagem2)', color: '#38bdf8' },
            { x: state.bodyCentroid1.x, y: state.bodyCentroid1.y, text: 'CORPO (descartado na imagem2)', color: '#64748b' }
          );
        }
      } else {
        // Align mode!
        viewport.mode = 'align';
        viewport.alignBaseTransform = { ...state.img2Transform };
        if (state.flickerActive) {
          // Flicker mode: displays pure imagem1 for instant A/B brain perception
          rs.primaryCanvas = state.img1Canvas;
          rs.onionCanvas = null;
          rs.onionOpacity = 0;
          rs.alignBox = null;
        } else {
          rs.primaryCanvas = state.img2AlignedCanvas;
          rs.onionCanvas = state.img1Canvas;
          rs.onionOpacity = state.img2OnionOpacity;
          rs.alignBox = state.img2Placement;
          rs.showAnatomicGuides = state.showAnatomicGuides;
          rs.faceCenter = state.faceCentroid1;
          rs.estimatedHeadWidth = state.faceCentroid1 && state.faceCentroid1.count > 100
            ? Math.sqrt(state.faceCentroid1.count) * 1.15
            : null;
        }
        if (state.showGuides && state.selection1) {
          rs.guideCutPath = state.selection1.cutPath;
          rs.guideIsLasso = state.selection1.type === 'lasso';
        }
      }
      stageHintText.textContent =
        'Etapa 2: Arraste para mover • Alça azul no topo gira • Cantos escalam • Segure F para piscar A/B.';
    } else if (state.activeStep === 3) {
      if (!state.imgMergeCanvas) {
        viewport.mode = 'view';
        rs.primaryCanvas = null;
        rs.emptyHintTitle = 'Conclua o corte na imagem1 e importe a imagem2';
        rs.emptyHintSub = 'A imagemMerge unirá automaticamente o Corpo (imagem1) + Face (imagem2)';
      } else {
        const isBrush3 = state.step3Tool === 'brush-add' || state.step3Tool === 'brush-erase';
        if (state.step3View !== 'split') {
          viewport.mode = 'pan';
        } else if (state.mergeRegionMode === 'custom' && isBrush3) {
          viewport.mode = 'brush';
          viewport.setBrushOptions({
            radiusPx: state.maskBrushSize,
            color: state.step3Tool === 'brush-add' ? '#a78bfa' : '#10b981',
          });
        } else {
          viewport.mode =
            state.mergeRegionMode === 'custom' && state.step3Tool === 'cut' ? 'cut' : 'pan';
        }

        if (state.step3View === 'face-imp' && state.faceImprecisaCanvas) {
          rs.primaryCanvas = state.faceImprecisaCanvas;
        } else if (state.step3View === 'body-clean' && state.corpoSemBordasCanvas) {
          rs.primaryCanvas = state.corpoSemBordasCanvas;
        } else {
          rs.primaryCanvas = state.imgMergeCanvas;
          rs.maskOverlayCanvas = state.mergeOverlayCanvas;
        }

        if (state.showGuides && state.step3View === 'split') {
          // Keep the isolated export preview free of the dashed source seam.
          if (state.selection1) {
            rs.guideCutPath = state.selection1.cutPath;
            rs.guideIsLasso = state.selection1.type === 'lasso';
          }
          if (state.exportCroppedMode && state.mergeFaceBox) {
            rs.targetSubBox = state.mergeFaceBox;
          }
          if (state.mergeFaceMask) {
            if (state.mergeFaceCentroid.count > 0) {
              rs.badges.push({
                x: state.mergeFaceCentroid.x,
                y: state.mergeFaceCentroid.y,
                text: 'FACE + BORDAS IMPRECISAS',
                color: '#a78bfa',
              });
            }
            if (state.mergeBodyCentroid.count > 0) {
              rs.badges.push({
                x: state.mergeBodyCentroid.x,
                y: state.mergeBodyCentroid.y,
                text: 'CORPO SEM BORDAS IMPRECISAS',
                color: '#10b981',
              });
            }
          }
        }
      }
      stageHintText.textContent =
        state.step3View !== 'split'
          ? 'Prévia sem guias. Use o zoom para conferir a transição. Volte a União + Seleção para editar o corte.'
          : state.mergeRegionMode === 'expand'
          ? 'Etapa 3: Ajuste a expansão automática para cobrir a junção tracejada (bordas imprecisas) ou mude para Novo Corte/Laço.'
          : 'Etapa 3 (Novo Corte/Laço): Segure o mouse para cortar tocando 2 bordas ou fechar um laço ao redor da face + bordas imprecisas.';
    } else if (state.activeStep === 4) {
      if (!state.imgRefined || !state.refinedAlignedCanvas) {
        viewport.mode = 'view';
        rs.primaryCanvas = state.faceImprecisaCanvas || null;
        if (!rs.primaryCanvas) {
          rs.emptyHintTitle = 'Aguardando (face + bordas precisas) da IA';
          rs.emptyHintSub = 'Copie (face + bordas imprecisas) na Etapa 3, refine na IA e cole (Ctrl+V) aqui';
        } else if (state.showGuides && state.exportCroppedMode && state.mergeFaceBox) {
          rs.targetSubBox = state.mergeFaceBox;
        }
      } else if (state.step4View === 'isolated' && state.facePrecisaCanvas) {
        viewport.mode = 'view';
        rs.primaryCanvas = state.facePrecisaCanvas;
      } else {
        viewport.mode = 'align';
        viewport.alignBaseTransform = { ...state.refinedTransform };
        rs.primaryCanvas = state.refinedAlignedCanvas;
        rs.onionCanvas = state.imgMergeCanvas;
        rs.onionOpacity = state.refinedOnionOpacity;
        rs.alignBox = state.refinedPlacement;
        rs.maskOverlayCanvas = state.mergeOverlayCanvas;
        if (state.refinedTargetMode === 'cropbox' && state.mergeFaceBox) {
          rs.targetSubBox = state.mergeFaceBox;
        }
      }
      stageHintText.textContent =
        'Etapa 4: Cole (Ctrl+V) o resultado da IA e ajuste posição/escala se necessário para isolar (face + bordas precisas).';
    } else if (state.activeStep === 5) {
      const activeFinal =
        _step5DraggingPreview && state._step5PreviewCanvas
          ? state._step5PreviewCanvas
          : state.imgFinalCanvas;
      if (!activeFinal) {
        viewport.mode = 'view';
        rs.primaryCanvas = state.imgMergeCanvas || null;
        rs.emptyHintTitle = 'Importe (face + bordas precisas) na Etapa 4 para gerar a imagemFinal';
        rs.emptyHintSub = '(face + bordas precisas) + (corpo sem bordas imprecisas) = imagemFinal';
      } else if (state.flickerActive && state.img1Canvas) {
        viewport.mode = 'pan';
        rs.primaryCanvas = state.img1Canvas;
        rs.badges.push({ x: W * 0.5, y: 28, text: '👁️ ORIGINAL (imagem1)', color: '#f59e0b' });
      } else if (state.step5View === 'compare-raw' && state.imgFinalUnblendedCanvas) {
        viewport.mode = 'compare';
        rs.primaryCanvas = activeFinal;
        rs.compareBeforeCanvas = state.imgFinalUnblendedCanvas;
        rs.compareLabelBefore = 'Antes: Corte Seco (Sem Suavização)';
        rs.compareLabelAfter = 'Depois: Merge & Tom de Pele';
        rs.compareRatio = state.compareRatio;
      } else if (state.step5View === 'compare-merge' && state.imgMergeCanvas) {
        viewport.mode = 'compare';
        rs.primaryCanvas = activeFinal;
        rs.compareBeforeCanvas = state.imgMergeCanvas;
        rs.compareLabelBefore = 'Antes: imagemMerge';
        rs.compareLabelAfter = 'Depois: imagemFinal';
        rs.compareRatio = state.compareRatio;
      } else if (state.step5View === 'compare-img1' && state.img1Canvas) {
        viewport.mode = 'compare';
        rs.primaryCanvas = activeFinal;
        rs.compareBeforeCanvas = state.img1Canvas;
        rs.compareLabelBefore = 'Antes: imagem1';
        rs.compareLabelAfter = 'Depois: imagemFinal';
        rs.compareRatio = state.compareRatio;
      } else {
        viewport.mode = 'pan';
        rs.primaryCanvas = activeFinal;
      }
      if (activeFinal && !state.flickerActive && state.inspectMode !== 'off') {
        const inspOv = ensureInspectionOverlay(activeFinal);
        if (inspOv) {
          rs.maskOverlayCanvas = inspOv;
          rs.showMaskOverlay = true;
          rs.badges.push({
            x: W * 0.5,
            y: 28,
            text: state.inspectMode === 'heatmap' ? '🔥 Heatmap ΔE (Costura)' : '🦓 Zebra de Borda',
            color: state.inspectMode === 'heatmap' ? '#f97316' : '#22d3ee',
          });
        }
      }
      stageHintText.textContent =
        'Etapa 5: Escolha a técnica de merge à direita ou avance para a Etapa 5.5 (Ajustar Detalhes) • Segure F para piscar A/B.';
    } else if (state.activeStep === 5.5) {
      const detailsCanvas =
        _step55DraggingPreview && state._step55PreviewCanvas
          ? state._step55PreviewCanvas
          : state.imgDetailsCanvas || state.imgFinalCanvas;
      const isRestoreBrush =
        state.step55Tool === 'restore-add' || state.step55Tool === 'restore-erase';
      if (!detailsCanvas || !state.imgFinalCanvas) {
        viewport.mode = 'view';
        rs.primaryCanvas = state.imgMergeCanvas || null;
        rs.emptyHintTitle = 'Conclua a Etapa 5 (imagemFinal) para ajustar detalhes';
        rs.emptyHintSub =
          'Grão ISO, nitidez de lente, direção da luz 2D, color cast e pincel Restaurar Original';
      } else if (state.flickerActive && state.img1Canvas) {
        viewport.mode = isRestoreBrush ? 'brush' : 'pan';
        rs.primaryCanvas = state.img1Canvas;
        rs.badges.push({ x: W * 0.5, y: 28, text: '👁️ ORIGINAL (imagem1)', color: '#f59e0b' });
      } else if (isRestoreBrush) {
        viewport.mode = 'brush';
        viewport.setBrushOptions({
          radiusPx: state.restoreBrushSize,
          color: state.step55Tool === 'restore-add' ? '#10b981' : '#f59e0b',
        });
        rs.primaryCanvas = detailsCanvas;
      } else if (state.step55View === 'compare-pre') {
        viewport.mode = 'compare';
        rs.primaryCanvas = detailsCanvas;
        rs.compareBeforeCanvas = state.imgFinalCanvas;
        rs.compareLabelBefore = 'Antes: imagemFinal (Pré-Detalhes)';
        rs.compareLabelAfter = 'Depois: Detalhes Casados';
        rs.compareRatio = state.compareRatio;
      } else if (state.step55View === 'compare-img1' && state.img1Canvas) {
        viewport.mode = 'compare';
        rs.primaryCanvas = detailsCanvas;
        rs.compareBeforeCanvas = state.img1Canvas;
        rs.compareLabelBefore = 'Antes: imagem1 (Original)';
        rs.compareLabelAfter = 'Depois: Ajustar Detalhes';
        rs.compareRatio = state.compareRatio;
      } else {
        viewport.mode = 'pan';
        rs.primaryCanvas = detailsCanvas;
      }
      if (detailsCanvas && state.imgFinalCanvas && !state.flickerActive && !isRestoreBrush && state.inspectMode !== 'off') {
        const inspOv = ensureInspectionOverlay(detailsCanvas);
        if (inspOv) {
          rs.maskOverlayCanvas = inspOv;
          rs.showMaskOverlay = true;
          rs.badges.push({
            x: W * 0.5,
            y: 28,
            text: state.inspectMode === 'heatmap' ? '🔥 Heatmap ΔE (Costura)' : '🦓 Zebra de Borda',
            color: state.inspectMode === 'heatmap' ? '#f97316' : '#22d3ee',
          });
        }
      }
      stageHintText.textContent = isRestoreBrush
        ? 'Pincel Restaurar Original: pinte sobre a imagem para revelar fios/acessórios da imagem1 (ou apague para reverter). Segure F para piscar A/B.'
        : 'Etapa 5.5 (Ajustar Detalhes): Case grão ISO, nitidez, direção da luz e matiz ambiente, ou use o pincel Restaurar Original.';
    } else if (state.activeStep === 6) {
      const isSampling =
        state.step6Tool === 'sample-face' || state.step6Tool === 'sample-body';

      if (state.showGuides) {
        state.skinSamplesFace.forEach((pt, idx) => {
          rs.samplePins.push({
            x: pt.x,
            y: pt.y,
            label: `F${idx + 1}`,
            color: '#38bdf8',
          });
        });
        state.skinSamplesBody.forEach((pt, idx) => {
          rs.samplePins.push({
            x: pt.x,
            y: pt.y,
            label: `C${idx + 1}`,
            color: '#f59e0b',
          });
        });
      }

      const postCanvas =
        _step6DraggingPreview && state._step6PreviewCanvas
          ? state._step6PreviewCanvas
          : state.imgPostCanvas;
      const maskPrevCanvas =
        _step6DraggingPreview && state._step6PreviewMaskCanvas
          ? state._step6PreviewMaskCanvas
          : state.skinMaskPreviewCanvas;
      const prePostCanvas = state.imgDetailsCanvas || state.imgFinalCanvas;

      if (!postCanvas || !prePostCanvas) {
        viewport.mode = 'view';
        rs.primaryCanvas = state.imgMergeCanvas || null;
        rs.emptyHintTitle = 'Conclua até a Etapa 5 / 5.5 para igualar o tom de pele';
        rs.emptyHintSub =
          'O pós-processamento analisa e iguala cientificamente a pele da Face × Corpo';
      } else if (state.flickerActive && state.img1Canvas) {
        viewport.mode = 'pan';
        rs.primaryCanvas = state.img1Canvas;
        rs.badges.push({ x: W * 0.5, y: 28, text: '👁️ ORIGINAL (imagem1)', color: '#f59e0b' });
      } else if (state.step6View === 'compare-pre' && !isSampling) {
        viewport.mode = 'compare';
        rs.primaryCanvas = postCanvas;
        rs.compareBeforeCanvas = prePostCanvas;
        rs.compareLabelBefore = 'Antes: Pré-Pós';
        rs.compareLabelAfter = 'Depois: Tom de Pele Igualado';
        rs.compareRatio = state.compareRatio;
      } else if (
        state.step6View === 'compare-raw' &&
        state.imgFinalUnblendedCanvas &&
        !isSampling
      ) {
        viewport.mode = 'compare';
        rs.primaryCanvas = postCanvas;
        rs.compareBeforeCanvas = state.imgFinalUnblendedCanvas;
        rs.compareLabelBefore = 'Antes: Corte Seco (Bruto)';
        rs.compareLabelAfter = 'Depois: Merge + Pós de Pele';
        rs.compareRatio = state.compareRatio;
      } else if (state.step6View === 'compare-img1' && state.img1Canvas && !isSampling) {
        viewport.mode = 'compare';
        rs.primaryCanvas = postCanvas;
        rs.compareBeforeCanvas = state.img1Canvas;
        rs.compareLabelBefore = 'Antes: imagem1 (Original)';
        rs.compareLabelAfter = 'Depois: Pós de Pele';
        rs.compareRatio = state.compareRatio;
      } else if (state.step6View === 'skin-mask' && maskPrevCanvas) {
        viewport.mode = isSampling ? 'sample' : 'pan';
        rs.primaryCanvas = maskPrevCanvas;
        if (state.showGuides && state.selection1) {
          rs.guideCutPath = state.selection1.cutPath;
          rs.guideIsLasso = state.selection1.type === 'lasso';
        }
      } else {
        viewport.mode = isSampling ? 'sample' : 'pan';
        rs.primaryCanvas = postCanvas;
      }

      if (postCanvas && prePostCanvas && !state.flickerActive && state.step6View !== 'skin-mask' && state.inspectMode !== 'off') {
        const inspOv = ensureInspectionOverlay(postCanvas);
        if (inspOv) {
          rs.maskOverlayCanvas = inspOv;
          rs.showMaskOverlay = true;
          rs.badges.push({
            x: W * 0.5,
            y: 28,
            text: state.inspectMode === 'heatmap' ? '🔥 Heatmap ΔE (Costura)' : '🦓 Zebra de Borda',
            color: state.inspectMode === 'heatmap' ? '#f97316' : '#22d3ee',
          });
        }
      }

      if (state.step6Tool === 'sample-face') {
        stageHintText.textContent =
          'Conta-Gotas (Face): Clique em áreas de pele limpa na Face (bochecha, testa, queixo) para calibrar.';
      } else if (state.step6Tool === 'sample-body') {
        stageHintText.textContent =
          'Conta-Gotas (Corpo): Clique em áreas de pele limpa no Corpo/Pescoço/Colo para calibrar o alvo.';
      } else if (state.step6View === 'skin-mask') {
        stageHintText.textContent =
          'Mapa Seletivo de Pele: Ciano = pele da Face | Âmbar = pele do Corpo | Cinza = olhos, lábios, cabelo e roupas protegidos.';
      } else {
        stageHintText.textContent =
          'Etapa 6 (Pós): Iguale o tom de pele entre as 2 versões (Face × Corpo) usando Transporte Ótimo Oklab, Curvas CDF ou Melanina×Hemoglobina.';
      }
    }

    viewport._updateCursor();
    viewport.requestRender();
  }

  // ===========================================================================
  // Stepper & Toolbar Rendering
  // ===========================================================================

  function renderStepper() {
    /** @type {{ id: 1 | 2 | 3 | 4 | 5 | 5.5 | 6, num: string, label: string, done: boolean }[]} */
    const steps = [
      { id: 1, num: '1', label: 'img1 • Corpo', done: !!(state.img1 && state.faceMask1) },
      { id: 2, num: '2', label: 'img2 • Face', done: !!(state.img2 && state.faceMask1) },
      { id: 3, num: '3', label: 'Merge • Bordas', done: !!(state.img2 && state.faceMask1) },
      { id: 4, num: '4', label: 'IA • Precisa', done: !!(state.imgRefined && state.mergeFaceMask) },
      { id: 5, num: '5', label: 'imgFinal', done: !!(state.imgFinalCanvas || (state.imgRefined && state.mergeFaceMask)) },
      { id: 5.5, num: '5.5', label: 'Detalhes', done: !!(state.imgDetailsCanvas || (state.imgRefined && state.mergeFaceMask)) },
      { id: 6, num: '6', label: 'Pós • Pele', done: !!(state.skinPost.enabled && (state.imgPostCanvas || (state.imgRefined && state.mergeFaceMask))) },
    ];

    /** @type {HTMLButtonElement | null} */
    let activeBtn = null;
    steps.forEach((s, idx) => {
      let btn = stepperNav.querySelector(`[data-step="${s.id}"]`);
      const isNew = !btn;
      if (!btn) btn = document.createElement('button');
      const isActive = state.activeStep === s.id;
      btn.className = `step-btn${isActive ? ' active' : ''}${s.done ? ' done' : ''}`;
      btn.dataset.step = String(s.id);
      const labelHtml = `<span class="step-num">${s.done && !isActive ? '✓' : s.num}</span><span>${s.label}</span>`;
      if (btn.innerHTML !== labelHtml) btn.innerHTML = labelHtml;
      if (isActive) btn.setAttribute('aria-current', 'step'); else btn.removeAttribute('aria-current');
      if (isActive) {
        activeBtn = btn;
        if (sheetStepLabel) {
          sheetStepLabel.textContent = `${s.num}. ${s.label}`;
        }
      }
      if (isNew) {
        btn.addEventListener('click', () => { navigateToStep(s.id); });
        stepperNav.appendChild(btn);
      }

      if (isNew && idx < steps.length - 1) {
        const arrow = document.createElement('span');
        arrow.className = 'step-arrow';
        arrow.textContent = '›';
        stepperNav.appendChild(arrow);
      }
    });

    if (activeBtn && isMobileLayout()) {
      activeBtn.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }
  }

  function togglePrecisionCut() {
    state.precisionCut = !state.precisionCut;
    viewport.setPrecisionOptions({
      enabled: state.precisionCut,
      sensitivity: state.appSettings.precisionSensitivity,
      loupeZoom: state.appSettings.loupeZoom,
      loupeSize: state.appSettings.loupeSize,
    });
    if (state.precisionCut && state.activeStep === 1) {
      state.step1Tool = 'cut';
      state.step1View = 'split';
    } else if (state.precisionCut && state.activeStep === 3) {
      state.step3Tool = 'cut';
    }
    syncAllUI();
    showToast(
      state.precisionCut
        ? 'Lupa de Alta Precisão ativada: pode soltar o dedo e continuar de onde parou.'
        : 'Modo de corte rápido ativado.'
    );
  }

  function renderStageToolbar() {
    stageModeToolbar.innerHTML = '';

    /**
     * @param {string} label
     * @param {boolean} active
     * @param {() => void} onClick
     * @param {string} [id]
     */
    const addPill = (label, active, onClick, id = '') => {
      const b = document.createElement('button');
      if (id) b.id = id;
      b.className = `tool-pill${active ? ' active' : ''}`;
      b.textContent = label;
      b.addEventListener('click', onClick);
      stageModeToolbar.appendChild(b);
      return b;
    };

    const strokeInfo = viewport.getStrokeState();

    if (state.activeStep === 1) {
      addPill('✂ Cortar / Laço', state.step1Tool === 'cut', () => {
        state.step1Tool = 'cut';
        if (isMobileLayout() && mobileSheetMode === 'expanded') setMobileSheetState('peek');
        syncViewportScene();
        renderStageToolbar();
        renderSidebar();
      });
      if (state.img1Canvas) {
        addPill('🧠 IA Rosto/Cabeça', false, openFaceDetectModal);
        addPill('🖌 + Face', state.step1Tool === 'brush-add', () => {
          state.step1Tool = state.step1Tool === 'brush-add' ? 'cut' : 'brush-add';
          state.step1View = 'split';
          if (isMobileLayout() && mobileSheetMode === 'expanded') setMobileSheetState('peek');
          syncViewportScene();
          renderStageToolbar();
          renderSidebar();
        });
        addPill('🧹 − Corpo', state.step1Tool === 'brush-erase', () => {
          state.step1Tool = state.step1Tool === 'brush-erase' ? 'cut' : 'brush-erase';
          state.step1View = 'split';
          if (isMobileLayout() && mobileSheetMode === 'expanded') setMobileSheetState('peek');
          syncViewportScene();
          renderStageToolbar();
          renderSidebar();
        });
      }
      addPill('🔍 Precisão Lupa', state.precisionCut, togglePrecisionCut);
      if (strokeInfo.active || state.prevSelection1) {
        addPill('↩ Desfazer', false, undoCutAction);
      }
      if (state.faceMask1 && !strokeInfo.active) {
        addPill('〰 Suavizar', false, smoothStep1Selection);
      }
      if (strokeInfo.active && strokeInfo.points >= 3) {
        addPill('✓ Fechar Laço', true, () => viewport.finishPrecisionLasso());
      }
      if (strokeInfo.active) {
        addPill('✕ Cancelar', false, () => viewport.cancelActiveStroke());
      }
      addPill('✨ Auto Selecionar', false, () => {
        openAutoSelectModal();
      });
      addPill('✋ Mover Vista', state.step1Tool === 'pan', () => {
        state.step1Tool = 'pan';
        syncViewportScene();
        renderStageToolbar();
      });
      if (state.faceMask1) {
        addPill('⇄ Inverter Corpo/Face', false, flipCorpoAndFaceRole);
        addPill('Divisão', state.step1View === 'split', () => {
          state.step1View = 'split';
          syncViewportScene();
          renderStageToolbar();
        });
        addPill('Só Corpo', state.step1View === 'body', () => {
          state.step1View = 'body';
          syncViewportScene();
          renderStageToolbar();
        });
        addPill('Só Face', state.step1View === 'face', () => {
          state.step1View = 'face';
          syncViewportScene();
          renderStageToolbar();
        });
      }
    } else if (state.activeStep === 2) {
      addPill('✥ Ajustar Manual', state.step2View === 'align', () => {
        state.step2View = 'align';
        syncViewportScene();
        renderStageToolbar();
      });
      if (state.img1Canvas && state.img2) {
        addPill('📐 Cabeça/Ombros (IA)', false, openPropMatchModal);
        addPill('🧬 Landmarks 3D', false, openLm3dModal);
        addPill('⇆ Espelhar X', !!state.img2Transform.flipX, toggleImg2FlipX);
      }
      addPill('🎯 Alinhar Olhos (IPD)', false, () => {
        openEyeCalibrateModal();
      });
      addPill('📏 Guias Cranianas', state.showAnatomicGuides, () => {
        state.showAnatomicGuides = !state.showAnatomicGuides;
        syncViewportScene();
        renderStageToolbar();
      });
      const flickPill = document.createElement('button');
      flickPill.className = `tool-pill${state.flickerActive ? ' active flicker-active' : ''}`;
      flickPill.textContent = '👁️ Piscar A/B';
      flickPill.title = 'Segure para piscar ou toque rápido para alternar (Tecla F)';
      stageModeToolbar.appendChild(flickPill);
      bindFlickerControl(flickPill, true);
      addPill('↶ -90°', false, () => {
        state.img2Transform.rotation =
          Math.round(((state.img2Transform.rotation || 0) - 90) * 10) / 10;
        recomputeStep2Outputs();
        syncViewportScene();
        updateSidebarLiveValues();
        showToast(`Imagem 2 girada para ${(state.img2Transform.rotation || 0).toFixed(1)}°`);
      });
      addPill('↷ +90°', false, () => {
        state.img2Transform.rotation =
          Math.round(((state.img2Transform.rotation || 0) + 90) * 10) / 10;
        recomputeStep2Outputs();
        syncViewportScene();
        updateSidebarLiveValues();
        showToast(`Imagem 2 girada para ${(state.img2Transform.rotation || 0).toFixed(1)}°`);
      });
      addPill('Divisão c/ Seleção', state.step2View === 'split', () => {
        state.step2View = 'split';
        syncViewportScene();
        renderStageToolbar();
      });
      addPill('Só Face Isolada', state.step2View === 'face', () => {
        state.step2View = 'face';
        syncViewportScene();
        renderStageToolbar();
      });
      if (state.faceMask1) {
        addPill('⇄ Inverter Corpo/Face', false, flipCorpoAndFaceRole);
      }
    } else if (state.activeStep === 3) {
      if (state.mergeRegionMode === 'custom') {
        addPill('✂ Desenhar Corte/Laço', state.step3Tool === 'cut', () => {
          state.step3Tool = 'cut';
          state.step3View = 'split';
          syncViewportScene();
          renderStageToolbar();
          renderSidebar();
        });
        addPill('🖌 + Face', state.step3Tool === 'brush-add', () => {
          state.step3Tool = state.step3Tool === 'brush-add' ? 'cut' : 'brush-add';
          state.step3View = 'split';
          syncViewportScene();
          renderStageToolbar();
          renderSidebar();
        });
        addPill('🧹 − Corpo', state.step3Tool === 'brush-erase', () => {
          state.step3Tool = state.step3Tool === 'brush-erase' ? 'cut' : 'brush-erase';
          state.step3View = 'split';
          syncViewportScene();
          renderStageToolbar();
          renderSidebar();
        });
        addPill('🔍 Precisão Lupa', state.precisionCut, togglePrecisionCut);
        if (strokeInfo.active || state.prevCustomSelection2) {
          addPill('↩ Desfazer', false, undoCutAction);
        }
        if (strokeInfo.active && strokeInfo.points >= 3) {
          addPill('✓ Fechar Laço', true, () => viewport.finishPrecisionLasso());
        }
        if (strokeInfo.active) {
          addPill('✕ Cancelar', false, () => viewport.cancelActiveStroke());
        }
        addPill('✋ Mover Vista', state.step3Tool === 'pan', () => {
          state.step3Tool = 'pan';
          syncViewportScene();
          renderStageToolbar();
        });
      }
      addPill('União + Seleção', state.step3View === 'split', () => {
        state.step3View = 'split';
        syncViewportScene();
        renderStageToolbar();
      });
      addPill('Ver recorte sem guias', state.step3View === 'face-imp', () => {
        state.step3View = 'face-imp';
        syncViewportScene();
        renderStageToolbar();
      }, 'pillPreviewCut3');
      addPill('Corpo s/ Bordas', state.step3View === 'body-clean', () => {
        state.step3View = 'body-clean';
        syncViewportScene();
        renderStageToolbar();
      });
    } else if (state.activeStep === 4) {
      addPill('✥ Ajustar Posição/Escala', state.step4View === 'align', () => {
        state.step4View = 'align';
        syncViewportScene();
        renderStageToolbar();
      });
      addPill('Ver Face + Bordas Precisas', state.step4View === 'isolated', () => {
        state.step4View = 'isolated';
        syncViewportScene();
        renderStageToolbar();
      });
    } else if (state.activeStep === 5) {
      addPill('✨ imagemFinal', state.step5View === 'final', () => {
        state.step5View = 'final';
        syncViewportScene();
        renderStageToolbar();
      });
      addPill('↔ vs Corte Seco', state.step5View === 'compare-raw', () => {
        state.step5View = 'compare-raw';
        ensureFinalUnblendedCanvas();
        syncViewportScene();
        renderStageToolbar();
      });
      addPill('↔ vs imagemMerge', state.step5View === 'compare-merge', () => {
        state.step5View = 'compare-merge';
        if (!state.imgMergeCanvas && state.img2 && state.faceMask1) ensureStepComputed(3);
        syncViewportScene();
        renderStageToolbar();
      });
      addPill('◧ Cortina A/B', state.step5View === 'compare-img1', () => {
        state.step5View = state.step5View === 'compare-img1' ? 'final' : 'compare-img1';
        syncViewportScene();
        renderStageToolbar();
        renderSidebar();
      }, 'pillCurtain5');
      if (state.img1Canvas && state.imgFinalCanvas) {
        addPill('🔥 Heatmap ΔE', state.inspectMode === 'heatmap', () => {
          state.inspectMode = state.inspectMode === 'heatmap' ? 'off' : 'heatmap';
          syncViewportScene();
          renderStageToolbar();
        }, 'pillInspectHeatmap');
        addPill('🦓 Zebra Borda', state.inspectMode === 'zebra', () => {
          state.inspectMode = state.inspectMode === 'zebra' ? 'off' : 'zebra';
          syncViewportScene();
          renderStageToolbar();
        }, 'pillInspectZebra');
        const fp5 = document.createElement('button');
        fp5.className = `tool-pill${state.flickerActive ? ' active flicker-active' : ''}`;
        fp5.textContent = '👁️ Piscar A/B';
        fp5.title = 'Segure ou toque para alternar entre imagem1 original e imagemFinal (Tecla F)';
        stageModeToolbar.appendChild(fp5);
        bindFlickerControl(fp5, true);
      }
    } else if (state.activeStep === 5.5) {
      addPill('🎛 Detalhes Casados', state.step55View === 'details' && state.step55Tool === 'pan', () => {
        state.step55Tool = 'pan';
        state.step55View = 'details';
        syncViewportScene();
        renderStageToolbar();
        renderSidebar();
      });
      addPill('🖌 Restaurar Original', state.step55Tool === 'restore-add', () => {
        state.step55Tool = state.step55Tool === 'restore-add' ? 'pan' : 'restore-add';
        if (isMobileLayout() && state.step55Tool !== 'pan' && mobileSheetMode === 'expanded') {
          setMobileSheetState('peek');
        }
        syncViewportScene();
        renderStageToolbar();
        renderSidebar();
      });
      addPill('🧹 Apagar Restauro', state.step55Tool === 'restore-erase', () => {
        state.step55Tool = state.step55Tool === 'restore-erase' ? 'pan' : 'restore-erase';
        if (isMobileLayout() && state.step55Tool !== 'pan' && mobileSheetMode === 'expanded') {
          setMobileSheetState('peek');
        }
        syncViewportScene();
        renderStageToolbar();
        renderSidebar();
      });
      addPill('↔ vs Pré-Detalhes', state.step55View === 'compare-pre', () => {
        state.step55Tool = 'pan';
        state.step55View = 'compare-pre';
        syncViewportScene();
        renderStageToolbar();
      });
      addPill('◧ Cortina A/B', state.step55View === 'compare-img1', () => {
        state.step55Tool = 'pan';
        state.step55View = state.step55View === 'compare-img1' ? 'details' : 'compare-img1';
        syncViewportScene();
        renderStageToolbar();
        renderSidebar();
      }, 'pillCurtain55');
      if (state.img1Canvas && state.imgFinalCanvas) {
        addPill('🔥 Heatmap ΔE', state.inspectMode === 'heatmap', () => {
          state.inspectMode = state.inspectMode === 'heatmap' ? 'off' : 'heatmap';
          syncViewportScene();
          renderStageToolbar();
        }, 'pillInspectHeatmap');
        addPill('🦓 Zebra Borda', state.inspectMode === 'zebra', () => {
          state.inspectMode = state.inspectMode === 'zebra' ? 'off' : 'zebra';
          syncViewportScene();
          renderStageToolbar();
        }, 'pillInspectZebra');
        const fp55 = document.createElement('button');
        fp55.className = `tool-pill${state.flickerActive ? ' active flicker-active' : ''}`;
        fp55.textContent = '👁️ Piscar A/B';
        fp55.title = 'Segure ou toque para comparar com imagem1 original (Tecla F)';
        stageModeToolbar.appendChild(fp55);
        bindFlickerControl(fp55, true);
      }
    } else if (state.activeStep === 6) {
      addPill('✨ Pós-Processado', state.step6View === 'post' && state.step6Tool === 'pan', () => {
        state.step6Tool = 'pan';
        state.step6View = 'post';
        syncAllUI();
      });
      addPill('↔ vs Pré-Pós', state.step6View === 'compare-pre' && state.step6Tool === 'pan', () => {
        state.step6Tool = 'pan';
        state.step6View = 'compare-pre';
        syncAllUI();
      });
      addPill('◧ Cortina A/B', state.step6View === 'compare-img1' && state.step6Tool === 'pan', () => {
        state.step6Tool = 'pan';
        state.step6View = state.step6View === 'compare-img1' ? 'post' : 'compare-img1';
        syncAllUI();
      }, 'pillCurtain6');
      addPill('👁 Mapa de Pele', state.step6View === 'skin-mask', () => {
        state.step6View = 'skin-mask';
        if (!state.skinMaskPreviewCanvas && state.imgFinalCanvas) {
          recomputeStep6Outputs();
        }
        syncAllUI();
      });
      addPill('🎯 Amostrar Face', state.step6Tool === 'sample-face', () => {
        state.step6Tool = state.step6Tool === 'sample-face' ? 'pan' : 'sample-face';
        if (state.step6Tool !== 'pan' && state.step6View.startsWith('compare')) {
          state.step6View = 'post';
        }
        if (isMobileLayout() && state.step6Tool !== 'pan' && mobileSheetMode === 'expanded') {
          setMobileSheetState('peek');
        }
        syncAllUI();
      });
      addPill('🎯 Amostrar Corpo', state.step6Tool === 'sample-body', () => {
        state.step6Tool = state.step6Tool === 'sample-body' ? 'pan' : 'sample-body';
        if (state.step6Tool !== 'pan' && state.step6View.startsWith('compare')) {
          state.step6View = 'post';
        }
        if (isMobileLayout() && state.step6Tool !== 'pan' && mobileSheetMode === 'expanded') {
          setMobileSheetState('peek');
        }
        syncAllUI();
      });
      if (state.skinSamplesFace.length > 0 || state.skinSamplesBody.length > 0) {
        addPill('↺ Limpar Amostras', false, () => {
          state.skinSamplesFace = [];
          state.skinSamplesBody = [];
          state.step6Tool = 'pan';
          recomputeStep6Outputs();
          syncAllUI();
          showToast('Amostragem restaurada para detecção automática de pele.');
        });
      }
      if (state.img1Canvas && state.imgPostCanvas) {
        addPill('🔥 Heatmap ΔE', state.inspectMode === 'heatmap', () => {
          state.inspectMode = state.inspectMode === 'heatmap' ? 'off' : 'heatmap';
          syncViewportScene();
          renderStageToolbar();
        }, 'pillInspectHeatmap');
        addPill('🦓 Zebra Borda', state.inspectMode === 'zebra', () => {
          state.inspectMode = state.inspectMode === 'zebra' ? 'off' : 'zebra';
          syncViewportScene();
          renderStageToolbar();
        }, 'pillInspectZebra');
        const fp6 = document.createElement('button');
        fp6.className = `tool-pill${state.flickerActive ? ' active flicker-active' : ''}`;
        fp6.textContent = '👁️ Piscar A/B';
        fp6.title = 'Segure ou toque para alternar entre imagem1 original e Pós-Processamento (Tecla F)';
        stageModeToolbar.appendChild(fp6);
        bindFlickerControl(fp6, true);
      }
    }

    btnToggleOverlay.classList.toggle('active', state.showGuides);
  }

  // ===========================================================================
  // Right Sidebar Inspector Rendering
  // ===========================================================================

  /**
   * Renders a thumbnail preview canvas inside a container element.
   * @param {HTMLElement | null} wrap
   * @param {HTMLCanvasElement | null} sourceCanvas
   */
  function mountThumb(wrap, sourceCanvas) {
    if (!wrap) return;
    wrap.querySelectorAll('canvas').forEach((oldC) => Ops.releaseCanvas(oldC));
    wrap.innerHTML = '';
    if (!sourceCanvas) {
      const span = document.createElement('span');
      span.style.color = '#64748b';
      span.style.fontSize = '11px';
      span.textContent = 'Pendente';
      wrap.appendChild(span);
      return;
    }
    const maxW = 320;
    const maxH = 150;
    const s = Math.min(1, maxW / sourceCanvas.width, maxH / sourceCanvas.height);
    const tc = Ops.createCanvas(
      Math.max(1, Math.round(sourceCanvas.width * s)),
      Math.max(1, Math.round(sourceCanvas.height * s))
    );
    const ctx = tc.getContext('2d');
    if (ctx) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(sourceCanvas, 0, 0, tc.width, tc.height);
    }
    wrap.appendChild(tc);
  }

  /**
   * Helper to get the canvas to export for (face + bordas imprecisas) honoring full vs cropped mode.
   */
  function getFaceImprecisaExportCanvas() {
    let base = state.faceImprecisaCanvas;
    if (!base && state.imgMergeCanvas && state.mergeFaceMask) {
      base = Ops.isolateByMask(state.imgMergeCanvas, state.mergeFaceMask, 1);
    }
    if (!base) return null;
    if (state.exportCroppedMode && state.mergeFaceBox) {
      return Ops.cropCanvas(base, state.mergeFaceBox);
    }
    return base;
  }

  function renderSidebar() {
    sidebarContent.innerHTML = '';

    if (state.activeStep === 1) {
      renderSidebarStep1();
    } else if (state.activeStep === 2) {
      renderSidebarStep2();
    } else if (state.activeStep === 3) {
      renderSidebarStep3();
    } else if (state.activeStep === 4) {
      renderSidebarStep4();
    } else if (state.activeStep === 5) {
      renderSidebarStep5();
    } else if (state.activeStep === 5.5) {
      renderSidebarStep55();
    } else if (state.activeStep === 6) {
      renderSidebarStep6();
    }

    updateSidebarThumbnails();
    updateSidebarLiveValues();
    sidebarContent.dataset.step = String(state.activeStep);
  }

  function renderSidebarStep1() {
    const dimBadge = state.img1
      ? `<span class="badge cyan">${state.img1.width} × ${state.img1.height} px</span>`
      : `<span class="badge">Não carregada</span>`;

    const selBadge = state.selection1
      ? `<span class="badge emerald">${
          state.selection1.type === 'border-cut'
            ? 'Corte 2 Bordas'
            : state.selection1.type === 'auto-face'
            ? 'Auto (Rosto Pronto)'
            : 'Laço'
        }</span>`
      : `<span class="badge amber">Desenhe ou Auto</span>`;

    sidebarContent.innerHTML = `
      <div class="panel-card highlight-cyan">
        <div class="card-header">
          <div class="card-title">1. imagem1 — Cortar e Isolar Corpo</div>
          ${dimBadge}
        </div>
        <div class="btn-row">
          <button class="btn btn-primary btn-sm" style="flex:1" id="sbImportImg1">📂 Escolher imagem1</button>
          <button class="btn btn-sm" style="flex:1" id="sbPasteImg1">📋 Colar (Ctrl+V)</button>
        </div>
        <div class="btn-row" style="margin-top:2px">
          <button class="btn btn-prompt" style="flex:1" id="btnPromptOrigHair" title="Copiar prompt: estrita preservação do cabelo original na IA">
            📋 prompt; cabelo original
          </button>
          <button class="btn btn-prompt" style="flex:1" id="btnPromptRefHair" title="Copiar prompt: substituir cabelo pela referência na IA">
            📋 prompt; cabelo referencia
          </button>
        </div>
      </div>

      <div class="panel-card">
        <div class="card-header">
          <div class="card-title">Seleção &amp; Corte de Precisão</div>
          ${selBadge}
        </div>
        <div class="btn-row">
          <button class="btn btn-sm ${state.precisionCut ? 'btn-primary' : ''}" style="flex:1.3" id="btnSbPrecision1" title="Ativa lupa ampliada, sensibilidade reduzida e permite soltar o dedo e continuar">
            🔍 ${state.precisionCut ? 'Lupa Precisão ON' : 'Lupa Precisão'}
          </button>
          <button class="btn btn-sm" id="btnSbUndo1" ${!viewport.hasActiveStroke() && !state.prevSelection1 ? 'disabled' : ''} title="Desfaz último trecho desenhado ou seleção anterior">
            ↩ Desfazer
          </button>
        </div>
        ${
          state.precisionCut
            ? `<div class="precision-status-bar"><span>Lupa ${state.appSettings.loupeZoom.toFixed(1)}× • Solte o dedo e continue de onde parou</span></div>`
            : ''
        }
        <div class="btn-row">
          <button class="btn btn-sm btn-primary" style="flex:1;font-weight:700" id="btnFaceDetectIA" ${!state.img1Canvas ? 'disabled' : ''} title="Detecção IA (MediaPipe Selfie Multiclass): selecione só rosto, rosto + cabelos ou cabeça até os ombros com folga">
            🧠 Selecionar Rosto / Cabeça (IA)
          </button>
        </div>
        <div class="btn-row">
          <button class="btn btn-sm ${state.step1Tool === 'brush-add' ? 'btn-primary' : ''}" style="flex:1" id="btnSbBrushAdd1" ${!state.img1Canvas ? 'disabled' : ''} title="Pincel para adicionar área ao Rosto/Cabeça">
            🖌 + Face
          </button>
          <button class="btn btn-sm ${state.step1Tool === 'brush-erase' ? 'btn-amber' : ''}" style="flex:1" id="btnSbBrushErase1" ${!state.img1Canvas ? 'disabled' : ''} title="Pincel para remover do Rosto (devolver ao Corpo)">
            🧹 − Corpo
          </button>
        </div>
        ${
          state.step1Tool === 'brush-add' || state.step1Tool === 'brush-erase'
            ? `<div class="brush-bar">
                <div class="control-row">
                  <span class="control-label">Tamanho do pincel</span>
                  <span class="control-val" id="valMaskBrush1">${state.maskBrushSize} px</span>
                </div>
                <input type="range" id="rngMaskBrush1" min="6" max="120" step="2" value="${state.maskBrushSize}" />
              </div>`
            : ''
        }
        <div class="btn-row">
          <button class="btn btn-sm" style="flex:1.4;font-weight:700" id="btnAutoSelectFace" title="Auto selecionar caso já possua imagem completa e rosto já isolado (complemento vira corpo)">
            ✨ Auto Selecionar
          </button>
          <button class="btn btn-sm" id="sbSmoothCut1" ${!state.faceMask1 ? 'disabled' : ''} title="Suaviza quinas e cantos da seleção atual mantendo bordas">
            〰 Suavizar
          </button>
          <button class="btn btn-amber btn-sm" style="flex:1" id="sbFlipRole1" ${!state.faceMask1 ? 'disabled' : ''}>
            ⇄ Inverter
          </button>
          <button class="btn btn-ghost btn-sm" id="sbClearCut1" ${!state.faceMask1 ? 'disabled' : ''}>
            Limpar
          </button>
        </div>
      </div>

      <div class="panel-card">
        <div class="card-header">
          <div class="card-title">Peças da imagem1</div>
          <button class="btn btn-xs btn-ghost" id="copyOrigImg1" ${!state.img1Canvas ? 'disabled' : ''}>📋 Copiar img1</button>
        </div>
        <div class="piece-grid">
          <div class="piece-card featured">
            <div class="piece-title"><span>Corpo Isolado</span><span class="badge amber">Corpo</span></div>
            <div class="piece-thumb-wrap" id="thumbCorpo1"></div>
            <div class="piece-actions">
              <button class="btn" id="copyCorpo1" ${!state.corpo1Canvas ? 'disabled' : ''}>📋 Copiar</button>
              <button class="btn" id="dlCorpo1" ${!state.corpo1Canvas ? 'disabled' : ''}>⬇ Salvar</button>
            </div>
          </div>
          <div class="piece-card">
            <div class="piece-title"><span>Face Isolada</span><span class="badge cyan">Face</span></div>
            <div class="piece-thumb-wrap" id="thumbFace1"></div>
            <div class="piece-actions">
              <button class="btn" id="copyFace1" ${!state.face1Canvas ? 'disabled' : ''}>📋 Copiar</button>
              <button class="btn" id="dlFace1" ${!state.face1Canvas ? 'disabled' : ''}>⬇ Salvar</button>
            </div>
          </div>
        </div>
      </div>

      <button class="btn btn-primary btn-block" id="sbNextTo2" ${!state.img1Canvas ? 'disabled' : ''}>
        Avançar para Etapa 2 (imagem2) →
      </button>
    `;

    document.getElementById('btnSbPrecision1')?.addEventListener('click', togglePrecisionCut);
    document.getElementById('btnSbUndo1')?.addEventListener('click', undoCutAction);
    document.getElementById('btnSbBrushAdd1')?.addEventListener('click', () => {
      state.step1Tool = state.step1Tool === 'brush-add' ? 'cut' : 'brush-add';
      state.step1View = 'split';
      syncAllUI();
    });
    document.getElementById('btnSbBrushErase1')?.addEventListener('click', () => {
      state.step1Tool = state.step1Tool === 'brush-erase' ? 'cut' : 'brush-erase';
      state.step1View = 'split';
      syncAllUI();
    });
    const rngBr1 = /** @type {HTMLInputElement | null} */ (document.getElementById('rngMaskBrush1'));
    rngBr1?.addEventListener('input', () => {
      state.maskBrushSize = Number(rngBr1.value) || 28;
      const vEl = document.getElementById('valMaskBrush1');
      if (vEl) vEl.textContent = `${state.maskBrushSize} px`;
      viewport.setBrushOptions({ radiusPx: state.maskBrushSize });
    });
    document.getElementById('sbSmoothCut1')?.addEventListener('click', smoothStep1Selection);
    document.getElementById('sbImportImg1')?.addEventListener('click', () => {
      if (isLowMemMobile()) pruneMemoryForStep(state.activeStep);
      fileInputImg1.click();
    });
    document.getElementById('sbPasteImg1')?.addEventListener('click', () => triggerClipboardPaste(1));
    document.getElementById('btnFaceDetectIA')?.addEventListener('click', openFaceDetectModal);
    document.getElementById('btnAutoSelectFace')?.addEventListener('click', openAutoSelectModal);
    document.getElementById('sbFlipRole1')?.addEventListener('click', flipCorpoAndFaceRole);
    document.getElementById('sbClearCut1')?.addEventListener('click', () => {
      const beforeMask = state.rawMask1, beforeMeta = maskEditMeta('rawMask1');
      if (state.selection1) {
        state.prevSelection1 = {
          selection: state.selection1,
          rawMask: state.rawMask1,
          faceIsOne: state.faceIsOne1,
        };
      }
      viewport.cancelActiveStroke();
      state.selection1 = null;
      state.rawMask1 = null;
      editHistory.record('rawMask1', beforeMask, null, state.img1Canvas.width, state.img1Canvas.height,
        beforeMeta, maskEditMeta('rawMask1'), 'Limpar seleção');
      state.maskVersion1++;
      recomputeStep1Outputs(true);
      syncAllUI();
      scheduleAutoSaveProject();
    });

    document.getElementById('btnPromptOrigHair')?.addEventListener('click', async () => {
      try {
        const txt = (Prompts && Prompts.originalHair) || '';
        await Ops.copyTextToClipboard(txt);
        showToast('prompt; cabelo original copiado para a área de transferência!');
      } catch (err) {
        showToast('Falha ao copiar prompt: ' + err.message, true);
      }
    });

    document.getElementById('btnPromptRefHair')?.addEventListener('click', async () => {
      try {
        const txt = (Prompts && Prompts.referenceHair) || '';
        await Ops.copyTextToClipboard(txt);
        showToast('prompt; cabelo referencia copiado para a área de transferência!');
      } catch (err) {
        showToast('Falha ao copiar prompt: ' + err.message, true);
      }
    });

    bindCopyDownload('copyCorpo1', 'dlCorpo1', () => state.corpo1Canvas, 'imagem1_corpo_isolado.png');
    bindCopyDownload('copyFace1', 'dlFace1', () => state.face1Canvas, 'imagem1_face_isolada.png');
    document.getElementById('copyOrigImg1')?.addEventListener('click', () => {
      if (state.img1Canvas) copyWithToast(state.img1Canvas, 'imagem1 copiada!', 'imagem1.png');
    });
    document.getElementById('sbNextTo2')?.addEventListener('click', () => {
      if (!state.faceMask1) {
        showToast('Dica: desenhe o corte na imagem1 agora ou volte depois — ela sincroniza automaticamente!');
      }
      navigateToStep(2);
    });
  }

  /**
   * Binds manual numeric inputs cleanly so users can select, delete, type negative numbers,
   * decimals (. or ,), and overwrite from any digit without cursor locking.
   *
   * @param {HTMLInputElement | null} inputEl
   * @param {{ min: number, max: number, decimals?: number, fallback?: number, onValid: (n: number) => void, onCommit?: (n: number) => void }} opts
   */
  function bindNumericInput(inputEl, opts) {
    if (!inputEl) return;
    const dec = opts.decimals ?? 0;
    const formatNum = (n) => (dec > 0 ? Number(n).toFixed(dec) : String(Math.round(n)));
    let valueOnFocus = inputEl.value;

    inputEl.addEventListener('focus', () => {
      valueOnFocus = inputEl.value;
      try {
        inputEl.select();
      } catch (_) {}
      const preventUp = (upEv) => {
        upEv.preventDefault();
        inputEl.removeEventListener('mouseup', preventUp);
      };
      inputEl.addEventListener('mouseup', preventUp, { once: true });
    });

    inputEl.addEventListener('input', () => {
      const normalized = inputEl.value.replace(/,/g, '.').trim();
      if (normalized === '' || normalized === '-' || normalized === '.' || normalized === '-.') {
        return;
      }
      const parsed = Number(normalized);
      if (!Number.isFinite(parsed)) return;
      const clamped = Math.max(opts.min, Math.min(opts.max, parsed));
      opts.onValid(clamped);
    });

    const commit = () => {
      const normalized = inputEl.value.replace(/,/g, '.').trim();
      let parsed = Number(normalized);
      if (normalized === '' || normalized === '-' || normalized === '.' || !Number.isFinite(parsed)) {
        parsed = opts.fallback !== undefined ? opts.fallback : Number(valueOnFocus) || 0;
      }
      const clamped = Math.max(opts.min, Math.min(opts.max, parsed));
      inputEl.value = formatNum(clamped);
      opts.onValid(clamped);
      if (opts.onCommit) opts.onCommit(clamped);
    };

    inputEl.addEventListener('blur', commit);
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        inputEl.blur();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        inputEl.value = valueOnFocus;
        inputEl.blur();
      }
    });
  }

  function renderSidebarStep2() {
    const w1 = state.img1Canvas ? state.img1Canvas.width : 0;
    const h1 = state.img1Canvas ? state.img1Canvas.height : 0;
    const hasDiffRatio =
      state.img2 && w1 > 0
        ? Math.abs(state.img2.width / state.img2.height - w1 / h1) >= 0.004
        : false;

    const img2Badge = state.img2
      ? `<span class="badge ${hasDiffRatio ? 'amber' : 'emerald'}">${state.img2.width}×${state.img2.height}</span>`
      : `<span class="badge">Pendente</span>`;

    const dRes = state.img2DensityResult;
    const densityStatusText = !state.matchImg2Density
      ? 'Desativado'
      : dRes && dRes.adjusted
      ? dRes.mode === 'dereplicate-sharpen'
        ? `Replicação ~${dRes.d2.repFactor.toFixed(1)}× corrigida`
        : dRes.mode === 'match-blocky'
        ? `Ajustada p/ blocos img1 (~${dRes.d1.effW}px)`
        : `Ajustada p/ ${dRes.d1.effW}×${dRes.d1.effH}px`
      : dRes
      ? 'Densidade compatível'
      : state.img2
      ? 'Pronto'
      : 'Aguardando';

    sidebarContent.innerHTML = `
      <div class="panel-card highlight-cyan">
        <div class="card-header">
          <div class="card-title">2. imagem2 — Padding &amp; Face</div>
          ${img2Badge}
        </div>
        <div class="btn-row">
          <button class="btn btn-primary btn-sm" style="flex:1" id="sbImportImg2">📂 Escolher imagem2</button>
          <button class="btn btn-sm" style="flex:1" id="sbPasteImg2">📋 Colar (Ctrl+V)</button>
        </div>
        <label class="checkbox-row" style="margin:2px 0 0;justify-content:space-between">
          <span style="display:flex;align-items:center;gap:6px">
            <input type="checkbox" id="chkMatchImg2Density" ${state.matchImg2Density ? 'checked' : ''} />
            <span>Igualar densidade de pixel à img1</span>
          </span>
          <span class="badge ${dRes && dRes.adjusted ? 'cyan' : ''}" id="badgeDensityStatus">${densityStatusText}</span>
        </label>
      </div>

      <div class="panel-card">
        <div class="card-header">
          <div class="card-title">Ajuste Manual e Anatômico</div>
          <div style="display:flex;gap:3px">
            <button class="btn btn-xs btn-primary" id="btnSbEyeCalib" ${!state.img2 ? 'disabled' : ''} title="Calibrador matemático por 2 cliques nos olhos (IPD)">🎯 Olhos</button>
            <button class="btn btn-xs ${state.showAnatomicGuides ? 'btn-amber' : ''}" id="btnSbAnatomic" ${!state.img2 ? 'disabled' : ''} title="Alternar guias anatômicas cranianas e ombros">📏 Guias</button>
            <button class="btn btn-xs" id="btnSbFlicker" ${!state.img2 ? 'disabled' : ''} title="Segure para piscar/alternar com o original (Tecla F)">👁️ Piscar</button>
          </div>
        </div>
        <div class="btn-row" style="margin-bottom:4px">
          <button class="btn btn-sm btn-primary" style="flex:1.2;font-weight:700" id="btnSbPropMatchIA" ${!state.img2 || !state.img1Canvas ? 'disabled' : ''} title="Mede cabeça e ombros por IA (MediaPipe) nas duas imagens e ajusta a imagem2 para ficar proporcional à imagem1">
            📐 Cabeça / Ombros (IA)
          </button>
          <button class="btn btn-sm" style="flex:1;font-weight:700" id="btnSbLandmarks3D" ${!state.img2 || !state.img1Canvas ? 'disabled' : ''} title="Alinha olhos, nariz e boca em 1 clique + verifica ângulo 3D Yaw/Pitch/Roll">
            🧬 Landmarks 3D
          </button>
          <button class="btn btn-sm ${state.img2Transform.flipX ? 'btn-amber' : ''}" id="btnImg2FlipX" ${!state.img2 ? 'disabled' : ''} title="Espelha imagem2 horizontalmente (útil quando o rosto olha para o lado oposto)">
            ⇆ Flip X
          </button>
        </div>
        <div class="control-row">
          <div class="control-label">
            <span>Escala</span>
            <span class="control-val" id="valImg2Scale">100%</span>
          </div>
          <div class="slider-line">
            <input type="range" id="rngImg2Scale" min="20" max="300" step="0.5" value="${state.img2Transform.scale * 100}" ${!state.img2 ? 'disabled' : ''} />
            <input type="text" inputmode="decimal" autocomplete="off" spellcheck="false" class="num-input" id="numImg2Scale" value="${Math.round(state.img2Transform.scale * 100)}" ${!state.img2 ? 'disabled' : ''} />
          </div>
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Rotação</span>
            <span class="control-val" id="valImg2Rot">${(state.img2Transform.rotation || 0).toFixed(1)}°</span>
          </div>
          <div class="slider-line">
            <input type="range" id="rngImg2Rot" min="-180" max="180" step="0.5" value="${state.img2Transform.rotation || 0}" ${!state.img2 ? 'disabled' : ''} />
            <input type="text" inputmode="decimal" autocomplete="off" spellcheck="false" class="num-input" style="width:54px" id="numImg2Rot" value="${(state.img2Transform.rotation || 0).toFixed(1)}" ${!state.img2 ? 'disabled' : ''} />
            <button class="btn btn-xs" id="btnRotNudgeLeft" ${!state.img2 ? 'disabled' : ''} title="Girar -1°">↶-1°</button>
            <button class="btn btn-xs" id="btnRotReset" ${!state.img2 ? 'disabled' : ''} title="Zerar Rotação">↺0°</button>
            <button class="btn btn-xs" id="btnRotNudgeRight" ${!state.img2 ? 'disabled' : ''} title="Girar +1°">↷+1°</button>
          </div>
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Posição X / Y (px)</span>
            <span class="control-val" id="valImg2XY">0, 0</span>
          </div>
          <div class="slider-line">
            <input type="text" inputmode="decimal" autocomplete="off" spellcheck="false" class="num-input" style="flex:1" id="numImg2X" value="${Math.round(state.img2Transform.x)}" ${!state.img2 ? 'disabled' : ''} title="Deslocamento X" />
            <input type="text" inputmode="decimal" autocomplete="off" spellcheck="false" class="num-input" style="flex:1" id="numImg2Y" value="${Math.round(state.img2Transform.y)}" ${!state.img2 ? 'disabled' : ''} title="Deslocamento Y" />
            <button class="btn btn-xs" id="btnImg2ResetContain" ${!state.img2 ? 'disabled' : ''} title="Centralizar">🎯 Centralizar</button>
            <button class="btn btn-xs" id="btnImg2Cover" ${!state.img2 ? 'disabled' : ''} title="Preencher">⛶ Preencher</button>
          </div>
          <div class="nudge-row">
            <button class="btn btn-xs" id="btnImg2NudgeL" ${!state.img2 ? 'disabled' : ''} title="Mover 2px para esquerda">←</button>
            <button class="btn btn-xs" id="btnImg2NudgeU" ${!state.img2 ? 'disabled' : ''} title="Mover 2px para cima">↑</button>
            <button class="btn btn-xs" id="btnImg2NudgeD" ${!state.img2 ? 'disabled' : ''} title="Mover 2px para baixo">↓</button>
            <button class="btn btn-xs" id="btnImg2NudgeR" ${!state.img2 ? 'disabled' : ''} title="Mover 2px para direita">→</button>
          </div>
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Sobreposição imagem1</span>
            <span class="control-val" id="valImg2Onion">${Math.round(state.img2OnionOpacity * 100)}%</span>
          </div>
          <input type="range" id="rngImg2Onion" min="0" max="100" step="1" value="${Math.round(state.img2OnionOpacity * 100)}" ${!state.img2 ? 'disabled' : ''} />
        </div>
      </div>

      <div class="panel-card">
        <div class="card-header">
          <div class="card-title">Face Isolada (Mesma Seleção)</div>
          <button class="btn btn-xs btn-amber" id="sbFlipRole2" ${!state.faceMask1 ? 'disabled' : ''}>⇄ Inverter</button>
        </div>
        <div class="piece-grid">
          <div class="piece-card featured">
            <div class="piece-title"><span>Face (img2)</span><span class="badge cyan">Face</span></div>
            <div class="piece-thumb-wrap" id="thumbFace2"></div>
            <div class="piece-actions">
              <button class="btn" id="copyFace2" ${!(state.face2Canvas || (state.img2 && state.faceMask1)) ? 'disabled' : ''}>📋 Copiar</button>
              <button class="btn" id="dlFace2" ${!(state.face2Canvas || (state.img2 && state.faceMask1)) ? 'disabled' : ''}>⬇ Salvar</button>
            </div>
          </div>
          <div class="piece-card">
            <div class="piece-title"><span>img2 c/ Padding</span></div>
            <div class="piece-thumb-wrap" id="thumbImg2Pad"></div>
            <div class="piece-actions">
              <button class="btn" id="copyImg2Pad" ${!(state.img2AlignedCanvas || state.img2) ? 'disabled' : ''}>📋 Copiar</button>
              <button class="btn" id="dlImg2Pad" ${!(state.img2AlignedCanvas || state.img2) ? 'disabled' : ''}>⬇ Salvar</button>
            </div>
          </div>
        </div>
      </div>

      ${
        state.img2 && !state.faceMask1
          ? `<div class="panel-card" style="border-color:rgba(245,158,11,0.45);background:rgba(245,158,11,0.08)">
              <div style="font-size:11.5px;color:#fbbf24;font-weight:600">⚠ Falta fazer o corte (Corpo vs Face) na imagem1 antes de avançar.</div>
              <button class="btn btn-amber btn-xs" id="btnGoCutStep1">✂ Ir cortar na Etapa 1</button>
            </div>`
          : ''
      }

      <button class="btn btn-primary btn-block" id="sbNextTo3" ${!(state.img1Canvas && state.img2 && state.faceMask1) ? 'disabled' : ''}>
        Unir Corpo + Face → Etapa 3 (imagemMerge) →
      </button>
    `;

    const chkDens = /** @type {HTMLInputElement | null} */ (document.getElementById('chkMatchImg2Density'));
    chkDens?.addEventListener('change', () => {
      state.matchImg2Density = chkDens.checked;
      recomputeStep2Outputs(true, true);
      syncAllUI();
      scheduleAutoSaveProject(500);
    });
    document.getElementById('btnGoCutStep1')?.addEventListener('click', () => navigateToStep(1));

    document.getElementById('sbImportImg2')?.addEventListener('click', () => {
      if (isLowMemMobile()) pruneMemoryForStep(state.activeStep);
      fileInputImg2.click();
    });
    document.getElementById('sbPasteImg2')?.addEventListener('click', () => triggerClipboardPaste(2));
    document.getElementById('sbFlipRole2')?.addEventListener('click', flipCorpoAndFaceRole);
    document.getElementById('btnSbPropMatchIA')?.addEventListener('click', openPropMatchModal);
    document.getElementById('btnSbLandmarks3D')?.addEventListener('click', openLm3dModal);
    document.getElementById('btnImg2FlipX')?.addEventListener('click', toggleImg2FlipX);
    document.getElementById('btnSbEyeCalib')?.addEventListener('click', openEyeCalibrateModal);
    document.getElementById('btnSbAnatomic')?.addEventListener('click', () => {
      state.showAnatomicGuides = !state.showAnatomicGuides;
      syncViewportScene();
      renderSidebar();
      renderStageToolbar();
    });
    const sbFlick = document.getElementById('btnSbFlicker');
    bindFlickerControl(sbFlick, true);

    const rngScale = /** @type {HTMLInputElement | null} */ (document.getElementById('rngImg2Scale'));
    const numScale = /** @type {HTMLInputElement | null} */ (document.getElementById('numImg2Scale'));
    const rngRot = /** @type {HTMLInputElement | null} */ (document.getElementById('rngImg2Rot'));
    const numRot = /** @type {HTMLInputElement | null} */ (document.getElementById('numImg2Rot'));
    const numX = /** @type {HTMLInputElement | null} */ (document.getElementById('numImg2X'));
    const numY = /** @type {HTMLInputElement | null} */ (document.getElementById('numImg2Y'));
    const rngOnion = /** @type {HTMLInputElement | null} */ (document.getElementById('rngImg2Onion'));

    rngScale?.addEventListener('input', () => {
      state.step2View = 'align';
      state.img2Transform.scale = Math.max(0.1, Number(rngScale.value) / 100);
      updateSidebarLiveValues();
      scheduleLiveRecompute(() => {
        recomputeStep2Outputs(true, false);
        syncViewportScene();
      });
    });
    rngScale?.addEventListener('change', () => {
      recomputeStep2Outputs(true, true);
      syncViewportScene();
      updateSidebarThumbnails();
      scheduleAutoSaveProject();
    });

    bindNumericInput(numScale, {
      min: 10,
      max: 800,
      decimals: 0,
      fallback: 100,
      onValid: (val) => {
        state.step2View = 'align';
        state.img2Transform.scale = val / 100;
        updateSidebarLiveValues();
        scheduleLiveRecompute(() => {
          recomputeStep2Outputs(true, false);
          syncViewportScene();
        });
      },
      onCommit: () => {
        recomputeStep2Outputs(true, true);
        syncViewportScene();
        updateSidebarThumbnails();
        scheduleAutoSaveProject();
      },
    });

    rngRot?.addEventListener('input', () => {
      state.step2View = 'align';
      state.img2Transform.rotation = Number(rngRot.value) || 0;
      updateSidebarLiveValues();
      scheduleLiveRecompute(() => {
        recomputeStep2Outputs(true, false);
        syncViewportScene();
      });
    });
    rngRot?.addEventListener('change', () => {
      recomputeStep2Outputs(true, true);
      syncViewportScene();
      updateSidebarThumbnails();
      scheduleAutoSaveProject();
    });

    bindNumericInput(numRot, {
      min: -180,
      max: 180,
      decimals: 1,
      fallback: 0,
      onValid: (val) => {
        state.step2View = 'align';
        state.img2Transform.rotation = val;
        updateSidebarLiveValues();
        scheduleLiveRecompute(() => {
          recomputeStep2Outputs(true, false);
          syncViewportScene();
        });
      },
      onCommit: () => {
        recomputeStep2Outputs(true, true);
        syncViewportScene();
        updateSidebarThumbnails();
        scheduleAutoSaveProject();
      },
    });

    document.getElementById('btnRotNudgeLeft')?.addEventListener('click', () => {
      state.step2View = 'align';
      state.img2Transform.rotation =
        Math.round(((state.img2Transform.rotation || 0) - 1) * 10) / 10;
      recomputeStep2Outputs();
      syncViewportScene();
      updateSidebarLiveValues();
      updateSidebarThumbnails();
      scheduleAutoSaveProject();
    });

    document.getElementById('btnRotReset')?.addEventListener('click', () => {
      state.step2View = 'align';
      state.img2Transform.rotation = 0;
      recomputeStep2Outputs();
      syncViewportScene();
      updateSidebarLiveValues();
      updateSidebarThumbnails();
      scheduleAutoSaveProject();
    });

    document.getElementById('btnRotNudgeRight')?.addEventListener('click', () => {
      state.step2View = 'align';
      state.img2Transform.rotation =
        Math.round(((state.img2Transform.rotation || 0) + 1) * 10) / 10;
      recomputeStep2Outputs();
      syncViewportScene();
      updateSidebarLiveValues();
      updateSidebarThumbnails();
      scheduleAutoSaveProject();
    });

    bindNumericInput(numX, {
      min: -5000,
      max: 5000,
      decimals: 0,
      fallback: 0,
      onValid: (val) => {
        state.step2View = 'align';
        state.img2Transform.x = val;
        updateSidebarLiveValues();
        scheduleLiveRecompute(() => {
          recomputeStep2Outputs(true, false);
          syncViewportScene();
        });
      },
      onCommit: () => {
        recomputeStep2Outputs(true, true);
        syncViewportScene();
        updateSidebarThumbnails();
        scheduleAutoSaveProject();
      },
    });
    bindNumericInput(numY, {
      min: -5000,
      max: 5000,
      decimals: 0,
      fallback: 0,
      onValid: (val) => {
        state.step2View = 'align';
        state.img2Transform.y = val;
        updateSidebarLiveValues();
        scheduleLiveRecompute(() => {
          recomputeStep2Outputs(true, false);
          syncViewportScene();
        });
      },
      onCommit: () => {
        recomputeStep2Outputs(true, true);
        syncViewportScene();
        updateSidebarThumbnails();
        scheduleAutoSaveProject();
      },
    });

    const nudgeImg2 = (dx, dy) => {
      state.step2View = 'align';
      state.img2Transform.x = Math.round((state.img2Transform.x + dx) * 10) / 10;
      state.img2Transform.y = Math.round((state.img2Transform.y + dy) * 10) / 10;
      recomputeStep2Outputs();
      syncViewportScene();
      updateSidebarLiveValues();
      updateSidebarThumbnails();
    };
    document.getElementById('btnImg2NudgeL')?.addEventListener('click', () => nudgeImg2(-2, 0));
    document.getElementById('btnImg2NudgeR')?.addEventListener('click', () => nudgeImg2(2, 0));
    document.getElementById('btnImg2NudgeU')?.addEventListener('click', () => nudgeImg2(0, -2));
    document.getElementById('btnImg2NudgeD')?.addEventListener('click', () => nudgeImg2(0, 2));

    rngOnion?.addEventListener('input', () => {
      state.step2View = 'align';
      state.img2OnionOpacity = Number(rngOnion.value) / 100;
      syncViewportScene();
      updateSidebarLiveValues();
    });

    document.getElementById('btnImg2ResetContain')?.addEventListener('click', () => {
      state.img2Transform = { x: 0, y: 0, scale: 1, rotation: 0, flipX: false };
      state.step2View = 'align';
      recomputeStep2Outputs();
      syncAllUI();
    });

    document.getElementById('btnImg2Cover')?.addEventListener('click', () => {
      if (!state.img2 || !state.img1Canvas) return;
      const W1 = state.img1Canvas.width;
      const H1 = state.img1Canvas.height;
      const fitS = Math.min(W1 / state.img2.width, H1 / state.img2.height);
      const coverS = Math.max(W1 / state.img2.width, H1 / state.img2.height);
      state.img2Transform = { x: 0, y: 0, scale: coverS / fitS, rotation: 0, flipX: !!state.img2Transform.flipX };
      state.step2View = 'align';
      recomputeStep2Outputs();
      syncAllUI();
    });

    bindCopyDownload('copyFace2', 'dlFace2', () => state.face2Canvas, 'imagem2_face_isolada.png');
    bindCopyDownload('copyImg2Pad', 'dlImg2Pad', () => state.img2AlignedCanvas, 'imagem2_padding_alinhada.png');

    document.getElementById('sbNextTo3')?.addEventListener('click', () => {
      navigateToStep(3);
    });
  }

  function renderSidebarStep3() {
    const maxExpand = state.img1Canvas
      ? Math.round(Math.max(180, Math.min(state.img1Canvas.width, state.img1Canvas.height) * 0.35))
      : 250;

    sidebarContent.innerHTML = `
      <div class="panel-card highlight-cyan">
        <div class="card-header">
          <div class="card-title">3. imagemMerge — Unir &amp; Bordas</div>
          <span class="badge emerald">Corpo + Face</span>
        </div>
        <div class="control-row">
          <label class="control-label" for="selSkinTransition">Transição de pele</label>
          <select id="selSkinTransition" class="input-select" aria-describedby="skinTransitionHint">
            <option value="auto" ${state.skinTransition === 'auto' ? 'selected' : ''}>Automática</option>
            <option value="narrow" ${state.skinTransition === 'narrow' ? 'selected' : ''}>Curta</option>
            <option value="wide" ${state.skinTransition === 'wide' ? 'selected' : ''}>Ampla</option>
            <option value="off" ${state.skinTransition === 'off' ? 'selected' : ''}>Desligada — corte exato</option>
          </select>
        </div>
        <p class="help-text" id="skinTransitionHint">Suaviza a mudança de tom junto ao corte usando a pele do corpo como referência. Confira em “Ver recorte sem guias” antes de copiar ou salvar.</p>
        <div class="btn-row">
          <button class="btn btn-sm" style="flex:1" id="copyMergeFull" ${!state.imgMergeCanvas ? 'disabled' : ''}>📋 Copiar imagemMerge</button>
          <button class="btn btn-sm" style="flex:1" id="dlMergeFull" ${!state.imgMergeCanvas ? 'disabled' : ''}>⬇ Salvar PNG</button>
        </div>
      </div>

      <div class="panel-card">
        <div class="card-header">
          <div class="card-title">Região (Face + Bordas Imprecisas)</div>
        </div>
        <div class="segmented">
          <button class="seg-btn ${state.mergeRegionMode === 'expand' ? 'active' : ''}" id="segModeExpand">
            Expansão Automática
          </button>
          <button class="seg-btn ${state.mergeRegionMode === 'custom' ? 'active' : ''}" id="segModeCustom">
            Novo Corte / Laço
          </button>
        </div>

        ${
          state.mergeRegionMode === 'expand'
            ? `
          <div class="control-row" style="margin-top:4px">
            <div class="control-label">
              <span>Expansão da Face sobre Corpo</span>
              <span class="control-val" id="valExpandPx">+${state.expandPx} px</span>
            </div>
            <div class="slider-line">
              <input type="range" id="rngExpandPx" min="-20" max="${maxExpand}" step="1" value="${state.expandPx}" ${!state.imgMergeCanvas ? 'disabled' : ''} />
              <input type="text" inputmode="decimal" autocomplete="off" spellcheck="false" class="num-input" id="numExpandPx" value="${state.expandPx}" ${!state.imgMergeCanvas ? 'disabled' : ''} />
            </div>
          </div>
        `
            : `
          <div class="btn-row" style="margin-top:4px">
            <button class="btn btn-xs ${state.step3Tool === 'brush-add' ? 'btn-primary' : ''}" style="flex:1" id="btnSbBrushAdd3" ${!state.imgMergeCanvas ? 'disabled' : ''}>
              🖌 + Face
            </button>
            <button class="btn btn-xs ${state.step3Tool === 'brush-erase' ? 'btn-emerald' : ''}" style="flex:1" id="btnSbBrushErase3" ${!state.imgMergeCanvas ? 'disabled' : ''}>
              🧹 − Corpo
            </button>
            <button class="btn btn-xs btn-amber" id="btnFlipCustom2" ${!state.customRawMask2 ? 'disabled' : ''}>
              ⇄
            </button>
            <button class="btn btn-xs btn-ghost" id="btnClearCustom2" ${!state.customRawMask2 ? 'disabled' : ''}>
              Limpar
            </button>
          </div>
          ${
            state.step3Tool === 'brush-add' || state.step3Tool === 'brush-erase'
              ? `<div class="brush-bar" style="margin-top:4px">
                  <div class="control-row">
                    <span class="control-label">Tamanho do pincel</span>
                    <span class="control-val" id="valMaskBrush3">${state.maskBrushSize} px</span>
                  </div>
                  <input type="range" id="rngMaskBrush3" min="6" max="120" step="2" value="${state.maskBrushSize}" />
                </div>`
              : ''
          }
          <div class="control-row">
            <div class="control-label">
              <span>Ajuste fino extra</span>
              <span class="control-val" id="valCustomExtraPx">${state.customExtraExpandPx >= 0 ? '+' : ''}${state.customExtraExpandPx} px</span>
            </div>
            <input type="range" id="rngCustomExtraPx" min="-30" max="150" step="1" value="${state.customExtraExpandPx}" ${!state.customRawMask2 ? 'disabled' : ''} />
          </div>
        `
        }
      </div>

      <div class="panel-card">
        <div class="card-header">
          <div class="card-title">Peças Isoladas da imagemMerge</div>
          <label class="checkbox-row" style="margin:0">
            <input type="checkbox" id="chkExportCrop" ${state.exportCroppedMode ? 'checked' : ''} />
            <span>Recorte Focado</span>
          </label>
        </div>

        <div class="piece-grid">
          <div class="piece-card featured">
            <div class="piece-title">
              <span>Face + Bordas</span>
              <span class="badge cyan">Para IA</span>
            </div>
            <div class="piece-thumb-wrap" id="thumbFaceImp"></div>
            <div class="piece-actions">
              <button class="btn btn-primary" id="copyFaceImp" ${!state.faceImprecisaCanvas ? 'disabled' : ''}>📋 Copiar</button>
              <button class="btn" id="dlFaceImp" ${!state.faceImprecisaCanvas ? 'disabled' : ''}>⬇ Salvar</button>
            </div>
          </div>

          <div class="piece-card">
            <div class="piece-title">
              <span>Corpo s/ Bordas</span>
            </div>
            <div class="piece-thumb-wrap" id="thumbCorpoClean"></div>
            <div class="piece-actions">
              <button class="btn" id="copyCorpoClean" ${!state.corpoSemBordasCanvas ? 'disabled' : ''}>📋 Copiar</button>
              <button class="btn" id="dlCorpoClean" ${!state.corpoSemBordasCanvas ? 'disabled' : ''}>⬇ Salvar</button>
            </div>
          </div>
        </div>
      </div>

      <button class="btn btn-primary btn-block" id="sbNextTo4" ${!(state.img1Canvas && state.img2 && state.faceMask1 && (state.faceImprecisaCanvas || state.mergeFaceMask)) ? 'disabled' : ''}>
        Ir para Etapa 4: IA → Face + Bordas Precisas →
      </button>
    `;

    bindCopyDownload('copyMergeFull', 'dlMergeFull', () => state.imgMergeCanvas, 'imagemMerge.png');

    document.getElementById('selSkinTransition')?.addEventListener('change', event => {
      state.skinTransition = SkinTransition.modeFor(event.target.value);
      recomputeStep3Outputs(true);
      if (isLowMemMobile()) pruneMemoryForStep(3);
      syncViewportScene();
      updateSidebarThumbnails();
      scheduleAutoSaveProject();
    });

    document.getElementById('segModeExpand')?.addEventListener('click', () => {
      state.mergeRegionMode = 'expand';
      recomputeStep3Outputs(false);
      syncAllUI();
      scheduleAutoSaveProject();
    });

    document.getElementById('segModeCustom')?.addEventListener('click', () => {
      state.mergeRegionMode = 'custom';
      state.step3Tool = 'cut';
      state.step3View = 'split';
      recomputeStep3Outputs(false);
      syncAllUI();
      scheduleAutoSaveProject();
    });

    const rngExpand = /** @type {HTMLInputElement | null} */ (document.getElementById('rngExpandPx'));
    const numExpand = /** @type {HTMLInputElement | null} */ (document.getElementById('numExpandPx'));

    rngExpand?.addEventListener('input', () => {
      state.expandPx = Number(rngExpand.value) || 0;
      updateSidebarLiveValues();
      scheduleLiveRecompute(() => {
        recomputeStep3Outputs(false);
        syncViewportScene();
      });
    });
    rngExpand?.addEventListener('change', () => {
      recomputeStep3Outputs(false);
      syncViewportScene();
      updateSidebarThumbnails();
      scheduleAutoSaveProject();
    });

    bindNumericInput(numExpand, {
      min: -50,
      max: maxExpand,
      decimals: 0,
      fallback: state.expandPx,
      onValid: (val) => {
        state.expandPx = Math.round(val);
        updateSidebarLiveValues();
        scheduleLiveRecompute(() => {
          recomputeStep3Outputs(false);
          syncViewportScene();
        });
      },
      onCommit: () => {
        recomputeStep3Outputs(false);
        syncViewportScene();
        updateSidebarThumbnails();
        scheduleAutoSaveProject();
      },
    });

    document.getElementById('btnSbBrushAdd3')?.addEventListener('click', () => {
      state.step3Tool = state.step3Tool === 'brush-add' ? 'cut' : 'brush-add';
      state.step3View = 'split';
      syncAllUI();
    });
    document.getElementById('btnSbBrushErase3')?.addEventListener('click', () => {
      state.step3Tool = state.step3Tool === 'brush-erase' ? 'cut' : 'brush-erase';
      state.step3View = 'split';
      syncAllUI();
    });
    const rngBr3 = /** @type {HTMLInputElement | null} */ (document.getElementById('rngMaskBrush3'));
    rngBr3?.addEventListener('input', () => {
      state.maskBrushSize = Number(rngBr3.value) || 28;
      const vEl = document.getElementById('valMaskBrush3');
      if (vEl) vEl.textContent = `${state.maskBrushSize} px`;
      viewport.setBrushOptions({ radiusPx: state.maskBrushSize });
    });

    document.getElementById('btnFlipCustom2')?.addEventListener('click', flipCustomMergeRole);
    document.getElementById('btnClearCustom2')?.addEventListener('click', () => {
      const beforeMask = state.customRawMask2, beforeMeta = maskEditMeta('customRawMask2');
      state.customSelection2 = null;
      state.customRawMask2 = null;
      state.customExtraExpandPx = 0;
      editHistory.record('customRawMask2', beforeMask, null, state.img1Canvas.width, state.img1Canvas.height,
        beforeMeta, maskEditMeta('customRawMask2'), 'Limpar região');
      state.customMaskVersion2++;
      state.edtCustomOutSq = state.edtCustomInSq = null;
      recomputeStep3Outputs(false);
      syncAllUI();
      scheduleAutoSaveProject();
    });

    const rngCustomExtra = /** @type {HTMLInputElement | null} */ (
      document.getElementById('rngCustomExtraPx')
    );
    rngCustomExtra?.addEventListener('input', () => {
      state.customExtraExpandPx = Number(rngCustomExtra.value) || 0;
      recomputeStep3Outputs(false);
      syncViewportScene();
      updateSidebarLiveValues();
    });
    rngCustomExtra?.addEventListener('change', () => {
      updateSidebarThumbnails();
      scheduleAutoSaveProject();
    });

    const chkCrop = /** @type {HTMLInputElement | null} */ (document.getElementById('chkExportCrop'));
    chkCrop?.addEventListener('change', () => {
      state.exportCroppedMode = chkCrop.checked;
      state.refinedTargetMode = chkCrop.checked ? 'cropbox' : 'full';
      recomputeStep4Outputs();
      syncViewportScene();
      updateSidebarThumbnails();
      scheduleAutoSaveProject();
    });

    bindCopyDownload(
      'copyFaceImp',
      'dlFaceImp',
      getFaceImprecisaExportCanvas,
      'face_mais_bordas_imprecisas.png'
    );
    bindCopyDownload(
      'copyCorpoClean',
      'dlCorpoClean',
      () => state.corpoSemBordasCanvas,
      'corpo_sem_bordas_imprecisas.png'
    );

    document.getElementById('sbNextTo4')?.addEventListener('click', () => {
      navigateToStep(4);
    });
  }

  function renderSidebarStep4() {
    sidebarContent.innerHTML = `
      <div class="panel-card highlight-cyan">
        <div class="card-header">
          <div class="card-title">4. IA → Face + Bordas Precisas</div>
          ${state.imgRefined ? `<span class="badge emerald">${state.imgRefined.width}×${state.imgRefined.height}</span>` : `<span class="badge">Pendente</span>`}
        </div>
        <div class="btn-row">
          <button class="btn btn-sm btn-ghost" style="flex:1.2" id="sbQuickCopyImp" ${!(state.imgMergeCanvas && state.mergeFaceMask) ? 'disabled' : ''}>
            📋 Copiar p/ IA
          </button>
          <button class="btn btn-primary btn-sm" style="flex:1" id="sbImportRefined">📂 Abrir</button>
          <button class="btn btn-sm" style="flex:1" id="sbPasteRefined">📋 Colar</button>
        </div>
      </div>

      <div class="panel-card">
        <div class="card-header">
          <div class="card-title">Encaixe &amp; Ajuste Manual</div>
        </div>
        <div class="segmented">
          <button class="seg-btn ${state.refinedTargetMode === 'full' ? 'active' : ''}" id="segRefFull">
            Quadro Completo
          </button>
          <button class="seg-btn ${state.refinedTargetMode === 'cropbox' ? 'active' : ''}" id="segRefCrop">
            Recorte da Seleção
          </button>
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Escala</span>
            <span class="control-val" id="valRefScale">100%</span>
          </div>
          <div class="slider-line">
            <input type="range" id="rngRefScale" min="20" max="300" step="0.5" value="${state.refinedTransform.scale * 100}" ${!state.imgRefined ? 'disabled' : ''} />
            <input type="text" inputmode="decimal" autocomplete="off" spellcheck="false" class="num-input" id="numRefScale" value="${Math.round(state.refinedTransform.scale * 100)}" ${!state.imgRefined ? 'disabled' : ''} />
          </div>
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Posição X / Y (px)</span>
            <span class="control-val" id="valRefXY">0, 0</span>
          </div>
          <div class="slider-line">
            <input type="text" inputmode="decimal" autocomplete="off" spellcheck="false" class="num-input" style="flex:1" id="numRefX" value="${Math.round(state.refinedTransform.x)}" ${!state.imgRefined ? 'disabled' : ''} />
            <input type="text" inputmode="decimal" autocomplete="off" spellcheck="false" class="num-input" style="flex:1" id="numRefY" value="${Math.round(state.refinedTransform.y)}" ${!state.imgRefined ? 'disabled' : ''} />
          </div>
          <div class="nudge-row">
            <button class="btn btn-xs" id="btnRefNudgeL" ${!state.imgRefined ? 'disabled' : ''} title="Mover 2px para esquerda">←</button>
            <button class="btn btn-xs" id="btnRefNudgeU" ${!state.imgRefined ? 'disabled' : ''} title="Mover 2px para cima">↑</button>
            <button class="btn btn-xs" id="btnRefNudgeD" ${!state.imgRefined ? 'disabled' : ''} title="Mover 2px para baixo">↓</button>
            <button class="btn btn-xs" id="btnRefNudgeR" ${!state.imgRefined ? 'disabled' : ''} title="Mover 2px para direita">→</button>
          </div>
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Sobreposição imagemMerge</span>
            <span class="control-val" id="valRefOnion">${Math.round(state.refinedOnionOpacity * 100)}%</span>
          </div>
          <input type="range" id="rngRefOnion" min="0" max="100" step="1" value="${Math.round(state.refinedOnionOpacity * 100)}" ${!state.imgRefined ? 'disabled' : ''} />
        </div>

        <div class="btn-row">
          <button class="btn btn-sm" style="flex:1" id="btnRefReset" ${!state.imgRefined ? 'disabled' : ''}>
            🎯 Centralizar
          </button>
          <button class="btn btn-sm" style="flex:1" id="btnRefCover" ${!state.imgRefined ? 'disabled' : ''}>
            ⛶ Preencher
          </button>
        </div>
      </div>

      <div class="panel-card">
        <div class="card-header">
          <div class="card-title">Peça Isolada (Face + Bordas Precisas)</div>
        </div>
        <div class="piece-grid single">
          <div class="piece-card featured">
            <div class="piece-title">
              <span>Face + Bordas Precisas</span>
              <span class="badge emerald">Refinada</span>
            </div>
            <div class="piece-thumb-wrap" id="thumbFacePrec"></div>
            <div class="piece-actions">
              <button class="btn" id="copyFacePrec" ${!state.facePrecisaCanvas ? 'disabled' : ''}>📋 Copiar</button>
              <button class="btn" id="dlFacePrec" ${!state.facePrecisaCanvas ? 'disabled' : ''}>⬇ Salvar</button>
            </div>
          </div>
        </div>
      </div>

      <button class="btn btn-emerald btn-block" id="sbNextTo5" ${!(state.img1Canvas && state.imgRefined && state.mergeFaceMask) ? 'disabled' : ''}>
        ✨ Ver imagemFinal (União Completa) →
      </button>
    `;

    document.getElementById('sbQuickCopyImp')?.addEventListener('click', () => {
      const c = getFaceImprecisaExportCanvas();
      if (c) {
        copyWithToast(
          c,
          '(Face + bordas imprecisas) copiada para a área de transferência!',
          'face_mais_bordas_imprecisas.png'
        );
      }
    });

    document.getElementById('sbImportRefined')?.addEventListener('click', () => {
      if (isLowMemMobile()) pruneMemoryForStep(state.activeStep);
      fileInputRefined.click();
    });
    document.getElementById('sbPasteRefined')?.addEventListener('click', () => triggerClipboardPaste(4));

    document.getElementById('segRefFull')?.addEventListener('click', () => {
      state.refinedTargetMode = 'full';
      state.refinedTransform = { x: 0, y: 0, scale: 1 };
      recomputeStep4Outputs();
      syncAllUI();
    });
    document.getElementById('segRefCrop')?.addEventListener('click', () => {
      state.refinedTargetMode = 'cropbox';
      state.refinedTransform = { x: 0, y: 0, scale: 1 };
      recomputeStep4Outputs();
      syncAllUI();
    });

    const rngScale = /** @type {HTMLInputElement | null} */ (document.getElementById('rngRefScale'));
    const numScale = /** @type {HTMLInputElement | null} */ (document.getElementById('numRefScale'));
    const numX = /** @type {HTMLInputElement | null} */ (document.getElementById('numRefX'));
    const numY = /** @type {HTMLInputElement | null} */ (document.getElementById('numRefY'));
    const rngOnion = /** @type {HTMLInputElement | null} */ (document.getElementById('rngRefOnion'));

    rngScale?.addEventListener('input', () => {
      state.step4View = 'align';
      state.refinedTransform.scale = Math.max(0.1, Number(rngScale.value) / 100);
      updateSidebarLiveValues();
      scheduleLiveRecompute(() => {
        recomputeStep4Outputs();
        syncViewportScene();
      });
    });
    rngScale?.addEventListener('change', () => {
      recomputeStep4Outputs();
      syncViewportScene();
      updateSidebarThumbnails();
      scheduleAutoSaveProject();
    });

    bindNumericInput(numScale, {
      min: 10,
      max: 800,
      decimals: 0,
      fallback: 100,
      onValid: (val) => {
        state.step4View = 'align';
        state.refinedTransform.scale = val / 100;
        updateSidebarLiveValues();
        scheduleLiveRecompute(() => {
          recomputeStep4Outputs();
          syncViewportScene();
        });
      },
      onCommit: () => {
        recomputeStep4Outputs();
        syncViewportScene();
        updateSidebarThumbnails();
        scheduleAutoSaveProject();
      },
    });

    bindNumericInput(numX, {
      min: -5000,
      max: 5000,
      decimals: 0,
      fallback: 0,
      onValid: (val) => {
        state.step4View = 'align';
        state.refinedTransform.x = val;
        updateSidebarLiveValues();
        scheduleLiveRecompute(() => {
          recomputeStep4Outputs();
          syncViewportScene();
        });
      },
      onCommit: () => {
        recomputeStep4Outputs();
        syncViewportScene();
        updateSidebarThumbnails();
        scheduleAutoSaveProject();
      },
    });
    bindNumericInput(numY, {
      min: -5000,
      max: 5000,
      decimals: 0,
      fallback: 0,
      onValid: (val) => {
        state.step4View = 'align';
        state.refinedTransform.y = val;
        updateSidebarLiveValues();
        scheduleLiveRecompute(() => {
          recomputeStep4Outputs();
          syncViewportScene();
        });
      },
      onCommit: () => {
        recomputeStep4Outputs();
        syncViewportScene();
        updateSidebarThumbnails();
        scheduleAutoSaveProject();
      },
    });

    const nudgeRef = (dx, dy) => {
      state.step4View = 'align';
      state.refinedTransform.x = Math.round((state.refinedTransform.x + dx) * 10) / 10;
      state.refinedTransform.y = Math.round((state.refinedTransform.y + dy) * 10) / 10;
      recomputeStep4Outputs();
      syncViewportScene();
      updateSidebarLiveValues();
      updateSidebarThumbnails();
    };
    document.getElementById('btnRefNudgeL')?.addEventListener('click', () => nudgeRef(-2, 0));
    document.getElementById('btnRefNudgeR')?.addEventListener('click', () => nudgeRef(2, 0));
    document.getElementById('btnRefNudgeU')?.addEventListener('click', () => nudgeRef(0, -2));
    document.getElementById('btnRefNudgeD')?.addEventListener('click', () => nudgeRef(0, 2));

    rngOnion?.addEventListener('input', () => {
      state.step4View = 'align';
      state.refinedOnionOpacity = Number(rngOnion.value) / 100;
      syncViewportScene();
      updateSidebarLiveValues();
    });

    document.getElementById('btnRefReset')?.addEventListener('click', () => {
      state.refinedTransform = { x: 0, y: 0, scale: 1 };
      state.step4View = 'align';
      recomputeStep4Outputs();
      syncAllUI();
    });

    document.getElementById('btnRefCover')?.addEventListener('click', () => {
      if (!state.imgRefined || !state.img1Canvas) return;
      const box =
        state.refinedTargetMode === 'cropbox' && state.mergeFaceBox
          ? state.mergeFaceBox
          : { x: 0, y: 0, w: state.img1Canvas.width, h: state.img1Canvas.height };
      const fitS = Math.min(box.w / state.imgRefined.width, box.h / state.imgRefined.height);
      const coverS = Math.max(box.w / state.imgRefined.width, box.h / state.imgRefined.height);
      state.refinedTransform = { x: 0, y: 0, scale: coverS / fitS };
      state.step4View = 'align';
      recomputeStep4Outputs();
      syncAllUI();
    });

    bindCopyDownload('copyFacePrec', 'dlFacePrec', () => state.facePrecisaCanvas, 'face_mais_bordas_precisas.png');

    document.getElementById('sbNextTo5')?.addEventListener('click', () => {
      navigateToStep(5);
    });
  }

  let _step5RafPending = false;
  function scheduleStep5LiveUpdate() {
    if (Engine) Engine.bumpStageSeq(5);
    _step5DraggingPreview = true;
    updateSidebarLiveValues();
    clearTimeout(_step5CommitTimer);
    _step5CommitTimer = window.setTimeout(() => {
      commitStep5FullResAsync().catch(() => {});
    }, 320);
    if (_step5RafPending) return;
    _step5RafPending = true;
    requestAnimationFrame(() => {
      _step5RafPending = false;
      if (!_step5DraggingPreview) return;
      runStep5FastPreview();
      syncViewportScene();
      updateSidebarLiveValues();
    });
  }

  function renderSidebarStep5() {
    const dimText = state.imgFinalCanvas
      ? `${state.imgFinalCanvas.width} × ${state.imgFinalCanvas.height} px`
      : 'Pendente';

    const fm = state.finalMerge;
    const disabledAttr = !(state.imgFinalCanvas || (state.img1Canvas && state.imgRefined && state.mergeFaceMask)) ? 'disabled' : '';

    /** @type {{ id: FinalMergeMode, title: string, sub: string, span2?: boolean }[]} */
    const techniques = [
      { id: 'none', title: 'Corte Exato', sub: 'Sem suavização' },
      { id: 'feather', title: 'Feather', sub: 'Cross-fade clássico' },
      { id: 'multiband', title: 'Multi-Band ★', sub: 'Pirâmide nitidez' },
      { id: 'poisson', title: 'Poisson Clone ★', sub: 'Gradiente de luz/cor' },
      { id: 'lab_skin', title: 'Pele CIE LAB ★', sub: 'Iguala tom/calor' },
      { id: 'luma_chroma', title: 'Luma × Chroma', sub: 'Cor ampla • Detalhe firme' },
      { id: 'edge_aware', title: 'Adaptativo (Pele × Roupa)', sub: 'Suave na pele, firme na roupa', span2: true },
    ];

    const techButtonsHtml = techniques
      .map(
        (t) => `
        <button class="tech-btn ${fm.mode === t.id ? 'active' : ''}" data-tech="${t.id}" ${
          t.span2 ? 'style="grid-column: span 2"' : ''
        } ${disabledAttr}>
          <span class="tech-btn-title">${t.title}</span>
          <span class="tech-btn-sub">${t.sub}</span>
        </button>`
      )
      .join('');

    sidebarContent.innerHTML = `
      <div class="panel-card highlight-emerald">
        <div class="card-header">
          <div class="card-title">5. imagemFinal — Resultado Unido</div>
          <span class="badge emerald">${dimText}</span>
        </div>
        <div class="piece-grid single">
          <div class="piece-card featured" style="border-color:rgba(16,185,129,0.5)">
            <div class="piece-thumb-wrap" id="thumbFinal"></div>
          </div>
        </div>
        <div class="btn-row">
          <button class="btn btn-emerald btn-sm" style="flex:1" id="copyImgFinal" ${disabledAttr}>
            📋 Copiar
          </button>
          <button class="btn btn-primary btn-sm" style="flex:1" id="dlImgFinal" ${disabledAttr}>
            ⬇ Salvar PNG
          </button>
        </div>
      </div>

      <div class="panel-card highlight-cyan">
        <div class="card-header">
          <div class="card-title">Técnicas de Fusão &amp; Pele</div>
          <span class="badge cyan">IA × Original</span>
        </div>

        <div class="tech-grid" id="techGrid">
          ${techButtonsHtml}
        </div>

        ${
          fm.mode !== 'none'
            ? `
          <div class="control-row">
            <div class="control-label">
              <span>${fm.mode === 'poisson' ? 'Suavização micro' : 'Raio de fusão'}</span>
              <span class="control-val" id="valFinalRadius">${fm.radiusPx} px</span>
            </div>
            <input type="range" id="rngFinalRadius" min="1" max="110" step="1" value="${fm.radiusPx}" ${disabledAttr} />
          </div>
        `
            : ''
        }

        ${
          fm.mode === 'poisson'
            ? `
          <div class="control-row">
            <div class="control-label">
              <span>Alcance na pele</span>
              <span class="control-val" id="valPoissonReach">${Math.round(fm.poissonReach * 100)}%</span>
            </div>
            <input type="range" id="rngPoissonReach" min="10" max="100" step="1" value="${Math.round(fm.poissonReach * 100)}" ${disabledAttr} />
          </div>
        `
            : ''
        }

        <div class="control-row">
          <div class="control-label">
            <span>Harmonizar Tom de Pele (CIE LAB)</span>
            <span class="control-val" id="valColorMatch">${
              fm.mode === 'lab_skin'
                ? `${Math.round(Math.max(0.85, fm.colorMatchStrength) * 100)}%`
                : `${Math.round(fm.colorMatchStrength * 100)}%`
            }</span>
          </div>
          <input type="range" id="rngColorMatch" min="0" max="100" step="1" value="${
            fm.mode === 'lab_skin'
              ? Math.round(Math.max(0.85, fm.colorMatchStrength) * 100)
              : Math.round(fm.colorMatchStrength * 100)
          }" ${disabledAttr} />
        </div>

        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <label class="checkbox-row" style="margin:0">
            <input type="checkbox" id="chkPrioritizeSkin" ${fm.prioritizeSkin ? 'checked' : ''} ${disabledAttr} />
            <span>Priorizar tons de pele</span>
          </label>
          ${
            fm.mode !== 'none' && fm.mode !== 'poisson'
              ? `
            <label class="checkbox-row" style="margin:0">
              <input type="checkbox" id="chkProtectCore" ${fm.protectCoreFace ? 'checked' : ''} ${disabledAttr} />
              <span>Proteger face central</span>
            </label>
          `
              : ''
          }
        </div>
      </div>

      <div class="panel-card">
        <div class="card-header">
          <div class="card-title">Comparar &amp; Avançar</div>
          <div style="display:flex;gap:4px;align-items:center">
            <button class="btn btn-xs ${state.step5View === 'compare-img1' ? 'btn-primary' : ''}" id="btnSbCurtain5" ${disabledAttr} title="Cortina deslizante A/B (imagem1 × Resultado)">◧ Cortina</button>
            <button class="btn btn-xs" id="btnSbFlicker5" ${disabledAttr} title="Segure ou toque para piscar com imagem1 original (Tecla F)">👁️ Piscar A/B</button>
          </div>
        </div>
        <div class="segmented">
          <button class="seg-btn ${state.step5View === 'final' ? 'active' : ''}" id="segCmpNone">Final</button>
          <button class="seg-btn ${state.step5View === 'compare-raw' ? 'active' : ''}" id="segCmpRaw" title="Comparar com corte seco">vs Seco</button>
          <button class="seg-btn ${state.step5View === 'compare-merge' ? 'active' : ''}" id="segCmpMerge">vs Merge</button>
          <button class="seg-btn ${state.step5View === 'compare-img1' ? 'active' : ''}" id="segCmpImg1">vs img1</button>
        </div>
        <button class="btn btn-primary btn-block" style="margin-top:2px" id="sbNextTo55" ${disabledAttr}>
          Avançar para Etapa 5.5: Ajustar Detalhes →
        </button>
      </div>
    `;

    bindCopyDownload('copyImgFinal', 'dlImgFinal', () => state.imgFinalCanvas, 'imagemFinal.png');
    bindFlickerControl(document.getElementById('btnSbFlicker5'), true);
    document.getElementById('btnSbCurtain5')?.addEventListener('click', () => {
      state.step5View = state.step5View === 'compare-img1' ? 'final' : 'compare-img1';
      syncAllUI();
    });

    document.getElementById('sbNextTo55')?.addEventListener('click', () => {
      navigateToStep(5.5);
    });

    document.querySelectorAll('#techGrid .tech-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextMode = /** @type {FinalMergeMode} */ (btn.getAttribute('data-tech') || 'none');
        state.finalMerge.mode = nextMode;
        if (nextMode !== 'none' && state.finalMerge.radiusPx <= 0) {
          state.finalMerge.radiusPx = 28;
        }
        if (nextMode === 'lab_skin' && state.finalMerge.colorMatchStrength < 0.85) {
          state.finalMerge.colorMatchStrength = 0.85;
        }
        recomputeStep5Outputs();
        syncAllUI();
        scheduleAutoSaveProject();
      });
    });

    const rngRadius = /** @type {HTMLInputElement | null} */ (document.getElementById('rngFinalRadius'));
    rngRadius?.addEventListener('input', () => {
      state.finalMerge.radiusPx = Number(rngRadius.value) || 1;
      scheduleStep5LiveUpdate();
    });
    rngRadius?.addEventListener('change', () => {
      commitStep5FullResAsync().catch(() => {});
    });

    const rngPoisson = /** @type {HTMLInputElement | null} */ (document.getElementById('rngPoissonReach'));
    rngPoisson?.addEventListener('input', () => {
      state.finalMerge.poissonReach = (Number(rngPoisson.value) || 75) / 100;
      scheduleStep5LiveUpdate();
    });
    rngPoisson?.addEventListener('change', () => {
      commitStep5FullResAsync().catch(() => {});
    });

    const rngColor = /** @type {HTMLInputElement | null} */ (document.getElementById('rngColorMatch'));
    rngColor?.addEventListener('input', () => {
      const val = (Number(rngColor.value) || 0) / 100;
      state.finalMerge.colorMatchStrength = val;
      if (state.finalMerge.mode === 'lab_skin' && val < 0.85) {
        state.finalMerge.mode = 'feather';
      }
      scheduleStep5LiveUpdate();
    });
    rngColor?.addEventListener('change', () => {
      commitStep5FullResAsync().catch(() => {});
    });

    const chkSkin = /** @type {HTMLInputElement | null} */ (document.getElementById('chkPrioritizeSkin'));
    chkSkin?.addEventListener('change', () => {
      state.finalMerge.prioritizeSkin = chkSkin.checked;
      recomputeStep5Outputs();
      syncViewportScene();
      updateSidebarThumbnails();
    });

    const chkCore = /** @type {HTMLInputElement | null} */ (document.getElementById('chkProtectCore'));
    chkCore?.addEventListener('change', () => {
      state.finalMerge.protectCoreFace = chkCore.checked;
      recomputeStep5Outputs();
      syncViewportScene();
      updateSidebarThumbnails();
    });

    document.getElementById('segCmpNone')?.addEventListener('click', () => {
      state.step5View = 'final';
      syncAllUI();
    });
    document.getElementById('segCmpRaw')?.addEventListener('click', () => {
      state.step5View = 'compare-raw';
      ensureFinalUnblendedCanvas();
      syncAllUI();
    });
    document.getElementById('segCmpMerge')?.addEventListener('click', () => {
      state.step5View = 'compare-merge';
      if (!state.imgMergeCanvas && state.img2 && state.faceMask1) ensureStepComputed(3);
      syncAllUI();
    });
    document.getElementById('segCmpImg1')?.addEventListener('click', () => {
      state.step5View = 'compare-img1';
      syncAllUI();
    });
  }

  let _step55Raf = 0;
  function scheduleStep55Update() {
    if (Engine) Engine.bumpStageSeq(5.5);
    _step55DraggingPreview = true;
    updateSidebarLiveValues();
    clearTimeout(_step55CommitTimer);
    _step55CommitTimer = window.setTimeout(() => {
      commitStep55FullResAsync().catch(() => {});
    }, 260);
    if (_step55Raf) return;
    _step55Raf = requestAnimationFrame(() => {
      _step55Raf = 0;
      if (!_step55DraggingPreview) return;
      runStep55FastPreview();
      syncViewportScene();
      updateSidebarLiveValues();
    });
  }

  function renderSidebarStep55() {
    const dp = state.detailPolish;
    const m = state.detailMetrics;
    const outC = state.imgDetailsCanvas || state.imgFinalCanvas;
    const dimText = outC ? `${outC.width} × ${outC.height} px` : 'Pendente';
    const disabledAttr = !state.imgFinalCanvas ? 'disabled' : '';
    const lightLabel = m && m.valid ? m.lightDirLabel : 'Frontal';

    sidebarContent.innerHTML = `
      <div class="panel-card highlight-cyan">
        <div class="card-header">
          <div class="card-title">5.5 Ajustar Detalhes</div>
          <div style="display:flex;gap:4px;align-items:center">
            <button class="btn btn-xs ${state.step55View === 'compare-img1' ? 'btn-primary' : ''}" id="btnSbCurtain55" ${disabledAttr} title="Cortina deslizante A/B">◧ Cortina</button>
            <button class="btn btn-xs" id="btnSbFlicker55" ${disabledAttr} title="Segure ou toque para piscar com imagem1 original (Tecla F)">👁️ A/B</button>
            <span class="badge cyan">${dimText}</span>
          </div>
        </div>
        <div class="piece-grid single">
          <div class="piece-card featured">
            <div class="piece-thumb-wrap" id="thumbDetails"></div>
          </div>
        </div>
        <div class="btn-row">
          <button class="btn btn-sm btn-primary" style="flex:1;font-weight:700" id="btnAutoMatchDetails" ${disabledAttr}>
            ✨ Auto-Calibrar Detalhes
          </button>
          <button class="btn btn-sm btn-ghost" id="btnResetDetails" ${disabledAttr} title="Zerar todos os ajustes de detalhes">
            ↺ Zerar
          </button>
        </div>
      </div>

      <div class="panel-card">
        <div class="card-header">
          <div class="card-title">Grão, Foco, Luz 2D &amp; Ambiente</div>
          <span class="badge">${lightLabel}</span>
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Grão / Ruído ISO (casar textura)</span>
            <span class="control-val" id="valDetGrain">${dp.grainStrength}%</span>
          </div>
          <input type="range" id="rngDetGrain" min="0" max="100" step="1" value="${dp.grainStrength}" ${disabledAttr} />
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Nitidez / Foco de Lente</span>
            <span class="control-val" id="valDetSharp">${dp.sharpnessAdjust > 0 ? '+' : ''}${dp.sharpnessAdjust}%</span>
          </div>
          <input type="range" id="rngDetSharp" min="-100" max="100" step="1" value="${dp.sharpnessAdjust}" ${disabledAttr} />
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Direção de Luz / Relighting 2D</span>
            <span class="control-val" id="valDetRelight">${dp.relightStrength}%</span>
          </div>
          <input type="range" id="rngDetRelight" min="0" max="100" step="1" value="${dp.relightStrength}" ${disabledAttr} />
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Balanço Esq ↔ Dir da Luz</span>
            <span class="control-val" id="valDetRelightBias">${dp.relightBias > 0 ? '+' : ''}${dp.relightBias}</span>
          </div>
          <input type="range" id="rngDetRelightBias" min="-100" max="100" step="1" value="${dp.relightBias}" ${disabledAttr} />
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Color Cast Ambiente (cabelo/sombras)</span>
            <span class="control-val" id="valDetCast">${dp.ambientCastStrength}%</span>
          </div>
          <input type="range" id="rngDetCast" min="0" max="100" step="1" value="${dp.ambientCastStrength}" ${disabledAttr} />
        </div>
      </div>

      <div class="panel-card">
        <div class="card-header">
          <div class="card-title">Pincel Restaurar Original (img1)</div>
        </div>
        <div class="btn-row">
          <button class="btn btn-sm ${state.step55Tool === 'restore-add' ? 'btn-emerald' : ''}" style="flex:1" id="btnDetBrushRestore" ${disabledAttr} title="Pinte suavemente para recuperar cabelo, brinco ou colar da imagem1">
            🖌 Restaurar img1
          </button>
          <button class="btn btn-sm ${state.step55Tool === 'restore-erase' ? 'btn-amber' : ''}" style="flex:1" id="btnDetBrushErase" ${disabledAttr}>
            🧹 Apagar
          </button>
        </div>
        <div class="control-row" style="margin-top:3px">
          <div class="control-label">
            <span>Tamanho do pincel</span>
            <span class="control-val" id="valDetBrushSize">${state.restoreBrushSize} px</span>
          </div>
          <input type="range" id="rngDetBrushSize" min="6" max="140" step="2" value="${state.restoreBrushSize}" ${disabledAttr} />
        </div>
        <div class="btn-row">
          <button class="btn btn-xs" id="btnDetUndoBrush" ${!state.prevRestoreOrigMask ? 'disabled' : ''}>↩ Desfazer</button>
          <button class="btn btn-xs btn-ghost" style="flex:1" id="btnDetClearBrush" ${!state.restoreOrigMask ? 'disabled' : ''}>Limpar Restauro</button>
        </div>
      </div>

      ${renderStudioProPresetsCard(disabledAttr)}
      ${renderStudioSnapshotsCard(disabledAttr)}

      <button class="btn btn-primary btn-block" id="sbNextTo6" ${disabledAttr}>
        Ir para Etapa 6: Pós-Processamento (Igualar Pele) →
      </button>
    `;

    bindFlickerControl(document.getElementById('btnSbFlicker55'), true);
    document.getElementById('btnSbCurtain55')?.addEventListener('click', () => {
      state.step55Tool = 'pan';
      state.step55View = state.step55View === 'compare-img1' ? 'details' : 'compare-img1';
      syncAllUI();
    });
    bindStudioProControls();

    document.getElementById('btnAutoMatchDetails')?.addEventListener('click', () => {
      if (!state.imgFinalCanvas || !state.img1Canvas || !state.mergeFaceMask) return;
      if (!state.detailMetrics) recomputeStep55Outputs(false, true);
      const dm = state.detailMetrics;
      state.detailPolish.enabled = true;
      state.detailPolish.grainStrength = dm ? dm.recommendedGrain : 18;
      state.detailPolish.sharpnessAdjust = dm ? dm.recommendedSharpness : 0;
      state.detailPolish.relightStrength = 60;
      state.detailPolish.ambientCastStrength = 55;
      recomputeStep55Outputs(true, false);
      syncAllUI();
      scheduleAutoSaveProject(500);
      showToast('✨ Detalhes calibrados automaticamente a partir da imagem1!');
    });

    document.getElementById('btnResetDetails')?.addEventListener('click', () => {
      const beforeMask = state.restoreOrigMask, beforeMeta = maskEditMeta('restoreOrigMask');
      state.detailPolish = {
        enabled: true,
        grainStrength: 0,
        sharpnessAdjust: 0,
        relightStrength: 0,
        relightBias: 0,
        ambientCastStrength: 0,
        featherPx: 16,
      };
      state.restoreOrigMask = null;
      state.prevRestoreOrigMask = null;
      editHistory.record('restoreOrigMask', beforeMask, null, state.img1Canvas.width, state.img1Canvas.height,
        beforeMeta, maskEditMeta('restoreOrigMask'), 'Limpar restauro');
      state._restoreMaskVersion++;
      recomputeStep55Outputs(true, false);
      syncAllUI();
      scheduleAutoSaveProject();
    });

    const bindRange55 = (id, assignFn) => {
      const el = /** @type {HTMLInputElement | null} */ (document.getElementById(id));
      el?.addEventListener('input', () => {
        assignFn(Number(el.value));
        scheduleStep55Update();
      });
      el?.addEventListener('change', () => {
        commitStep55FullResAsync().catch(() => {});
      });
    };

    bindRange55('rngDetGrain', (v) => { state.detailPolish.grainStrength = v; });
    bindRange55('rngDetSharp', (v) => { state.detailPolish.sharpnessAdjust = v; });
    bindRange55('rngDetRelight', (v) => { state.detailPolish.relightStrength = v; });
    bindRange55('rngDetRelightBias', (v) => { state.detailPolish.relightBias = v; });
    bindRange55('rngDetCast', (v) => { state.detailPolish.ambientCastStrength = v; });

    document.getElementById('btnDetBrushRestore')?.addEventListener('click', () => {
      state.step55Tool = state.step55Tool === 'restore-add' ? 'pan' : 'restore-add';
      syncAllUI();
    });
    document.getElementById('btnDetBrushErase')?.addEventListener('click', () => {
      state.step55Tool = state.step55Tool === 'restore-erase' ? 'pan' : 'restore-erase';
      syncAllUI();
    });

    const rngBS = /** @type {HTMLInputElement | null} */ (document.getElementById('rngDetBrushSize'));
    rngBS?.addEventListener('input', () => {
      state.restoreBrushSize = Number(rngBS.value) || 32;
      const vEl = document.getElementById('valDetBrushSize');
      if (vEl) vEl.textContent = `${state.restoreBrushSize} px`;
      viewport.setBrushOptions({ radiusPx: state.restoreBrushSize });
    });

    document.getElementById('btnDetUndoBrush')?.addEventListener('click', undoCutAction);
    document.getElementById('btnDetClearBrush')?.addEventListener('click', () => {
      const before = state.restoreOrigMask;
      const beforeMeta = maskEditMeta('restoreOrigMask');
      state.restoreOrigMask = null;
      editHistory.record('restoreOrigMask', before, null, state.img1Canvas.width, state.img1Canvas.height,
        beforeMeta, maskEditMeta('restoreOrigMask'), 'Limpar restauro');
      state._restoreMaskVersion++;
      recomputeStep55Outputs(true, false);
      syncAllUI();
      scheduleAutoSaveProject();
    });

    document.getElementById('sbNextTo6')?.addEventListener('click', () => {
      navigateToStep(6);
    });
  }

  let _step6RafPending = false;

  function scheduleStep6LiveUpdate() {
    if (Engine) Engine.bumpStageSeq(6);
    _step6DraggingPreview = true;
    updateSidebarLiveValues();
    clearTimeout(_step6CommitTimer);
    _step6CommitTimer = window.setTimeout(commitStep6FullRes, 420);
    if (_step6RafPending) return;
    _step6RafPending = true;
    requestAnimationFrame(() => {
      _step6RafPending = false;
      if (!_step6DraggingPreview) return;
      runStep6FastPreview();
      syncViewportScene();
      updateSidebarLiveValues();
    });
  }

  /**
   * Formats an RGB tuple as CSS rgb(...) string.
   * @param {[number, number, number] | undefined} rgb
   * @param {string} fallback
   */
  function fmtRgbCss(rgb, fallback = '#334155') {
    if (!rgb) return fallback;
    return `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
  }

  function renderSidebarStep6() {
    const dimText = state.imgPostCanvas
      ? `${state.imgPostCanvas.width} × ${state.imgPostCanvas.height} px`
      : 'Pendente';

    const sp = state.skinPost;
    const diag = state.skinDiagnostics;
    const disabledAttr = !(state.imgDetailsCanvas || state.imgFinalCanvas) ? 'disabled' : '';

    /** @type {{ id: SkinPostMethod, title: string, sub: string, span2?: boolean }[]} */
    const skinMethods = [
      { id: 'oklab_ot', title: 'Oklab 3×3 OT ★', sub: 'Transporte Ótimo 3D' },
      { id: 'cdf_curves', title: 'Curvas CDF ★', sub: 'Sombras • Meios • Altas' },
      { id: 'melanin_hemo', title: 'Melanina × Hemo ★', sub: 'Biofísico (Tom + Rubor)' },
      { id: 'zones_lgg', title: 'Lift / Gamma / Gain', sub: '3 Zonas Tonais' },
      {
        id: 'spatial_oklab',
        title: 'Espacial + Oklab 3×3',
        sub: 'Global + local costura',
        span2: true,
      },
    ];

    const methodBtnsHtml = skinMethods
      .map(
        (m) => `
        <button class="tech-btn ${sp.method === m.id ? 'active' : ''}" data-skin-method="${m.id}" ${
          m.span2 ? 'style="grid-column: span 2"' : ''
        } ${disabledAttr}>
          <span class="tech-btn-title">${m.title}</span>
          <span class="tech-btn-sub">${m.sub}</span>
        </button>`
      )
      .join('');

    const fBeforeCss = diag?.valid ? fmtRgbCss(diag.faceRgbBefore) : '#475569';
    const bBeforeCss = diag?.valid ? fmtRgbCss(diag.bodyRgbBefore) : '#475569';
    const fAfterCss = diag?.valid ? fmtRgbCss(diag.faceRgbAfter) : '#475569';
    const bAfterCss = diag?.valid ? fmtRgbCss(diag.bodyRgbAfter) : '#475569';

    const dBefore = diag?.valid ? diag.deltaEBefore.toFixed(1) : '—';
    const dAfter = diag?.valid ? diag.deltaEAfter.toFixed(1) : '—';
    const deltaClass = !diag?.valid
      ? ''
      : diag.deltaEAfter < 1.8
      ? 'emerald'
      : diag.deltaEAfter < 4.0
      ? 'amber'
      : 'cyan';

    const faceSampleLabel =
      state.skinSamplesFace.length > 0 ? `Face (${state.skinSamplesFace.length})` : 'Face (Auto)';
    const bodySampleLabel =
      state.skinSamplesBody.length > 0 ? `Corpo (${state.skinSamplesBody.length})` : 'Corpo (Auto)';

    let subtabHtml = '';
    if (state.step6Subtab === 'engine') {
      subtabHtml = `
        <div class="control-row">
          <div class="control-label"><span>Direção da Igualação</span></div>
          <div class="segmented">
            <button class="seg-btn ${sp.direction === 'face_to_body' ? 'active' : ''}" id="segDirF2B" ${disabledAttr}>Face → Corpo</button>
            <button class="seg-btn ${sp.direction === 'body_to_face' ? 'active' : ''}" id="segDirB2F" ${disabledAttr}>Corpo → Face</button>
            <button class="seg-btn ${sp.direction === 'mutual' ? 'active' : ''}" id="segDirMut" ${disabledAttr}>Mútuo 50/50</button>
          </div>
        </div>

        <div class="tech-grid" id="skinMethodGrid" style="margin-top:2px">
          ${methodBtnsHtml}
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Intensidade Geral</span>
            <span class="control-val" id="valSkinStrength">${Math.round(sp.strength * 100)}%</span>
          </div>
          <input type="range" id="rngSkinStrength" min="0" max="150" step="1" value="${Math.round(sp.strength * 100)}" ${disabledAttr} />
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Igualar Luminosidade / Exposição</span>
            <span class="control-val" id="valSkinLuma">${Math.round(sp.lumaMatch * 100)}%</span>
          </div>
          <input type="range" id="rngSkinLuma" min="0" max="120" step="1" value="${Math.round(sp.lumaMatch * 100)}" ${disabledAttr} />
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Igualar Cor / Subtom (Matiz &amp; Croma)</span>
            <span class="control-val" id="valSkinChroma">${Math.round(sp.chromaMatch * 100)}%</span>
          </div>
          <input type="range" id="rngSkinChroma" min="0" max="120" step="1" value="${Math.round(sp.chromaMatch * 100)}" ${disabledAttr} />
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Harmonia de Pele na Borda (Sem Degrau)</span>
            <span class="control-val" id="valSkinBorderStr">${Math.round((sp.borderMatchStrength ?? 0.9) * 100)}%</span>
          </div>
          <input type="range" id="rngSkinBorderStr" min="0" max="100" step="1" value="${Math.round((sp.borderMatchStrength ?? 0.9) * 100)}" ${disabledAttr} />
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Alcance da Transição de Borda</span>
            <span class="control-val" id="valSkinSeamPx">${sp.seamEqualizePx} px</span>
          </div>
          <input type="range" id="rngSkinSeamPx" min="0" max="90" step="1" value="${sp.seamEqualizePx}" ${disabledAttr} />
        </div>

        <label class="checkbox-row" style="margin-top:2px">
          <input type="checkbox" id="chkSkinBorderMutual" ${sp.borderMutualMeet !== false ? 'checked' : ''} ${disabledAttr} />
          <span>Convergência Mútua nas Bordas (Rosto ↔ Corpo)</span>
        </label>

        <label class="checkbox-row" style="margin-top:2px">
          <input type="checkbox" id="chkSkinProtect" ${sp.protectFeatures ? 'checked' : ''} ${disabledAttr} />
          <span>Proteger olhos, dentes, boca, cabelo e roupas</span>
        </label>
      `;
    } else if (state.step6Subtab === 'fine') {
      subtabHtml = `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:2px">
          <span style="font-size:10.5px;color:var(--text-secondary);font-weight:600">Ajuste Manual dos Subtons</span>
          <button class="btn btn-xs btn-ghost" id="btnResetFineSkin" ${disabledAttr}>↺ Resetar</button>
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Temperatura (Frio ↔ Dourado/Quente)</span>
            <span class="control-val" id="valSkinTemp">${sp.tempOffset > 0 ? '+' : ''}${sp.tempOffset}</span>
          </div>
          <input type="range" id="rngSkinTemp" min="-50" max="50" step="1" value="${sp.tempOffset}" ${disabledAttr} />
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Subtom (Oliva ↔ Rosado/Magenta)</span>
            <span class="control-val" id="valSkinTint">${sp.tintOffset > 0 ? '+' : ''}${sp.tintOffset}</span>
          </div>
          <input type="range" id="rngSkinTint" min="-50" max="50" step="1" value="${sp.tintOffset}" ${disabledAttr} />
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Brilho Seletivo da Pele</span>
            <span class="control-val" id="valSkinLight">${sp.lightOffset > 0 ? '+' : ''}${sp.lightOffset}</span>
          </div>
          <input type="range" id="rngSkinLight" min="-50" max="50" step="1" value="${sp.lightOffset}" ${disabledAttr} />
        </div>

        <div class="control-row">
          <div class="control-label">
            <span>Saturação da Pele</span>
            <span class="control-val" id="valSkinSat">${Math.round(sp.satScale * 100)}%</span>
          </div>
          <input type="range" id="rngSkinSat" min="50" max="150" step="1" value="${Math.round(sp.satScale * 100)}" ${disabledAttr} />
        </div>
      `;
    } else if (state.step6Subtab === 'samples') {
      subtabHtml = `
        <div class="btn-row">
          <button class="btn btn-sm ${state.step6Tool === 'sample-face' ? 'btn-primary' : ''}" style="flex:1" id="btnSampleFace" ${disabledAttr} title="Clique na pele da Face para calibrar">
            🎯 ${faceSampleLabel}
          </button>
          <button class="btn btn-sm ${state.step6Tool === 'sample-body' ? 'btn-amber' : ''}" style="flex:1" id="btnSampleBody" ${disabledAttr} title="Clique na pele do Corpo para calibrar">
            🎯 ${bodySampleLabel}
          </button>
          <button class="btn btn-sm btn-ghost" id="btnClearSkinSamples" ${
            state.skinSamplesFace.length === 0 && state.skinSamplesBody.length === 0 ? 'disabled' : ''
          } title="Detecção automática">
            ↺ Auto
          </button>
        </div>

        <div class="control-row" style="margin-top:4px">
          <div class="control-label">
            <span>Seletividade da Detecção de Pele</span>
            <span class="control-val" id="valSkinSelectivity">${Math.round(sp.maskSelectivity * 100)}%</span>
          </div>
          <input type="range" id="rngSkinSelectivity" min="0" max="100" step="1" value="${Math.round(sp.maskSelectivity * 100)}" ${disabledAttr} />
        </div>

        <div class="control-row" style="margin-top:4px">
          <div class="control-label"><span>Visualização &amp; Comparação</span></div>
          <div class="segmented">
            <button class="seg-btn ${state.step6View === 'post' ? 'active' : ''}" id="segS6Post">Pós</button>
            <button class="seg-btn ${state.step6View === 'compare-pre' ? 'active' : ''}" id="segS6Pre" title="Comparar Pré vs Pós">vs Pré</button>
            <button class="seg-btn ${state.step6View === 'compare-raw' ? 'active' : ''}" id="segS6Raw" title="Comparar Corte Seco vs Pós">vs Seco</button>
            <button class="seg-btn ${state.step6View === 'skin-mask' ? 'active' : ''}" id="segS6Mask" title="Visualizar máscara de pele">Mapa</button>
          </div>
        </div>
      `;
    }

    sidebarContent.innerHTML = `
      <div class="panel-card highlight-emerald">
        <div class="card-header">
          <div class="card-title">6. Pós • Tom de Pele</div>
          <span class="badge ${deltaClass} delta-pill" id="pillDeltaE">ΔE00: ${dBefore} → ${dAfter}</span>
        </div>

        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
          <label class="checkbox-row" style="margin:0">
            <input type="checkbox" id="chkSkinEnabled" ${sp.enabled ? 'checked' : ''} ${disabledAttr} />
            <span style="font-weight:600">Ativar Pós-Processamento</span>
          </label>
          <span class="badge emerald">${dimText}</span>
        </div>

        <div style="display:flex;gap:6px;align-items:center;margin:2px 0">
          <div class="piece-thumb-wrap" id="thumbPostFinal" style="flex:1;height:54px"></div>
          <div class="skin-meter" style="flex:1.2;padding:3px 5px">
            <div class="swatch-col">
              <div class="swatch-dot" id="swFaceBefore" style="background:${fBeforeCss}"></div>
              <div class="swatch-caption">Face Antes</div>
            </div>
            <div class="swatch-col" style="flex:1.2">
              <div class="swatch-Split" title="Esquerda: Face Pós | Direita: Corpo Pós">
                <div class="swatch-half" id="swHalfFaceAfter" style="background:${fAfterCss}"></div>
                <div class="swatch-half" id="swHalfBodyAfter" style="background:${bAfterCss}"></div>
              </div>
              <div class="swatch-caption">Depois (F | C)</div>
            </div>
            <div class="swatch-col">
              <div class="swatch-dot" id="swBodyTarget" style="background:${bBeforeCss}"></div>
              <div class="swatch-caption">Corpo Ref.</div>
            </div>
          </div>
        </div>

        <div class="btn-row">
          <button class="btn btn-sm ${state.step6View === 'compare-img1' ? 'btn-primary' : ''}" id="btnSbCurtain6" ${disabledAttr} title="Cortina deslizante A/B">◧ Cortina</button>
          <button class="btn btn-sm" id="btnSbFlicker6" ${disabledAttr} title="Segure ou toque para piscar com imagem1 original (Tecla F)">👁️ A/B</button>
          <button class="btn btn-emerald btn-sm" style="flex:1" id="copyImgPost" ${disabledAttr}>
            📋 Copiar Final
          </button>
          <button class="btn btn-primary btn-sm" style="flex:1" id="dlImgPost" ${disabledAttr}>
            ⬇ Salvar PNG
          </button>
        </div>
      </div>

      <div class="panel-card highlight-cyan" style="display:flex;flex-direction:column;gap:5px">
        <div class="subtabs-nav">
          <button class="subtab-btn ${state.step6Subtab === 'engine' ? 'active' : ''}" id="btnSubtabEngine">⚙ Motor</button>
          <button class="subtab-btn ${state.step6Subtab === 'fine' ? 'active' : ''}" id="btnSubtabFine">🎨 Ajuste Fino</button>
          <button class="subtab-btn ${state.step6Subtab === 'samples' ? 'active' : ''}" id="btnSubtabSamples">🎯 Amostras</button>
        </div>
        <div id="subtabBox">
          ${subtabHtml}
        </div>
      </div>

      ${renderStudioProPresetsCard(disabledAttr)}
      ${renderStudioSnapshotsCard(disabledAttr)}
    `;

    bindFlickerControl(document.getElementById('btnSbFlicker6'), true);
    document.getElementById('btnSbCurtain6')?.addEventListener('click', () => {
      state.step6Tool = 'pan';
      state.step6View = state.step6View === 'compare-img1' ? 'post' : 'compare-img1';
      syncAllUI();
    });
    bindStudioProControls();
    bindCopyDownload(
      'copyImgPost',
      'dlImgPost',
      () => state.imgPostCanvas,
      'imagemFinal_pele_igualada.png'
    );

    const chkEnabled = /** @type {HTMLInputElement | null} */ (document.getElementById('chkSkinEnabled'));
    chkEnabled?.addEventListener('change', () => {
      state.skinPost.enabled = chkEnabled.checked;
      recomputeStep6Outputs();
      syncAllUI();
    });

    document.getElementById('btnSubtabEngine')?.addEventListener('click', () => {
      state.step6Subtab = 'engine';
      renderSidebarStep6();
      updateSidebarThumbnails();
      updateSidebarLiveValues();
    });
    document.getElementById('btnSubtabFine')?.addEventListener('click', () => {
      state.step6Subtab = 'fine';
      renderSidebarStep6();
      updateSidebarThumbnails();
      updateSidebarLiveValues();
    });
    document.getElementById('btnSubtabSamples')?.addEventListener('click', () => {
      state.step6Subtab = 'samples';
      renderSidebarStep6();
      updateSidebarThumbnails();
      updateSidebarLiveValues();
    });

    /**
     * Helper to bind a Step 6 slider with live rAF preview + thumbnail update on release.
     * @param {string} id
     * @param {(val: number) => void} applyVal
     */
    const bindStep6Range = (id, applyVal) => {
      const el = /** @type {HTMLInputElement | null} */ (document.getElementById(id));
      if (!el) return;
      el.addEventListener('input', () => {
        applyVal(Number(el.value));
        scheduleStep6LiveUpdate();
      });
      el.addEventListener('change', () => {
        applyVal(Number(el.value));
        commitStep6FullRes();
      });
    };

    if (state.step6Subtab === 'engine') {
      const setDir = (/** @type {SkinMatchDirection} */ dir) => {
        state.skinPost.direction = dir;
        recomputeStep6Outputs();
        syncAllUI();
      };
      document.getElementById('segDirF2B')?.addEventListener('click', () => setDir('face_to_body'));
      document.getElementById('segDirB2F')?.addEventListener('click', () => setDir('body_to_face'));
      document.getElementById('segDirMut')?.addEventListener('click', () => setDir('mutual'));

      document.querySelectorAll('#skinMethodGrid .tech-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const m = /** @type {SkinPostMethod} */ (btn.getAttribute('data-skin-method') || 'oklab_ot');
          state.skinPost.method = m;
          recomputeStep6Outputs();
          syncAllUI();
        });
      });

      bindStep6Range('rngSkinStrength', (v) => {
        state.skinPost.strength = v / 100;
      });
      bindStep6Range('rngSkinLuma', (v) => {
        state.skinPost.lumaMatch = v / 100;
      });
      bindStep6Range('rngSkinChroma', (v) => {
        state.skinPost.chromaMatch = v / 100;
      });
      bindStep6Range('rngSkinBorderStr', (v) => {
        state.skinPost.borderMatchStrength = v / 100;
      });
      bindStep6Range('rngSkinSeamPx', (v) => {
        state.skinPost.seamEqualizePx = Math.round(v);
      });

      const chkMutual = /** @type {HTMLInputElement | null} */ (document.getElementById('chkSkinBorderMutual'));
      chkMutual?.addEventListener('change', () => {
        state.skinPost.borderMutualMeet = chkMutual.checked;
        recomputeStep6Outputs();
        syncViewportScene();
        updateSidebarLiveValues();
        updateSidebarThumbnails();
        scheduleAutoSaveProject();
      });

      const chkProt = /** @type {HTMLInputElement | null} */ (document.getElementById('chkSkinProtect'));
      chkProt?.addEventListener('change', () => {
        state.skinPost.protectFeatures = chkProt.checked;
        recomputeStep6Outputs();
        syncViewportScene();
        updateSidebarLiveValues();
        updateSidebarThumbnails();
        scheduleAutoSaveProject();
      });
    } else if (state.step6Subtab === 'fine') {
      bindStep6Range('rngSkinTemp', (v) => {
        state.skinPost.tempOffset = Math.round(v);
      });
      bindStep6Range('rngSkinTint', (v) => {
        state.skinPost.tintOffset = Math.round(v);
      });
      bindStep6Range('rngSkinLight', (v) => {
        state.skinPost.lightOffset = Math.round(v);
      });
      bindStep6Range('rngSkinSat', (v) => {
        state.skinPost.satScale = v / 100;
      });

      document.getElementById('btnResetFineSkin')?.addEventListener('click', () => {
        state.skinPost.tempOffset = 0;
        state.skinPost.tintOffset = 0;
        state.skinPost.lightOffset = 0;
        state.skinPost.satScale = 1.0;
        recomputeStep6Outputs();
        syncAllUI();
      });
    } else if (state.step6Subtab === 'samples') {
      document.getElementById('btnSampleFace')?.addEventListener('click', () => {
        state.step6Tool = state.step6Tool === 'sample-face' ? 'pan' : 'sample-face';
        if (state.step6Tool !== 'pan' && state.step6View.startsWith('compare')) {
          state.step6View = 'post';
        }
        syncAllUI();
      });

      document.getElementById('btnSampleBody')?.addEventListener('click', () => {
        state.step6Tool = state.step6Tool === 'sample-body' ? 'pan' : 'sample-body';
        if (state.step6Tool !== 'pan' && state.step6View.startsWith('compare')) {
          state.step6View = 'post';
        }
        syncAllUI();
      });

      document.getElementById('btnClearSkinSamples')?.addEventListener('click', () => {
        state.skinSamplesFace = [];
        state.skinSamplesBody = [];
        state.step6Tool = 'pan';
        recomputeStep6Outputs();
        syncAllUI();
        showToast('Amostragem restaurada para detecção automática de pele.');
      });

      bindStep6Range('rngSkinSelectivity', (v) => {
        state.skinPost.maskSelectivity = v / 100;
      });

      document.getElementById('segS6Post')?.addEventListener('click', () => {
        state.step6Tool = 'pan';
        state.step6View = 'post';
        syncAllUI();
      });
      document.getElementById('segS6Pre')?.addEventListener('click', () => {
        state.step6Tool = 'pan';
        state.step6View = 'compare-pre';
        syncAllUI();
      });
      document.getElementById('segS6Raw')?.addEventListener('click', () => {
        state.step6Tool = 'pan';
        state.step6View = 'compare-raw';
        ensureFinalUnblendedCanvas();
        syncAllUI();
      });
      document.getElementById('segS6Mask')?.addEventListener('click', () => {
        state.step6View = 'skin-mask';
        if (!state.skinMaskPreviewCanvas && state.imgFinalCanvas) {
          recomputeStep6Outputs();
        }
        syncAllUI();
      });
    }
  }

  /**
   * Updates numeric labels & input values without replacing DOM nodes (preserves slider drag focus!).
   */
  function updateSidebarLiveValues() {
    const setTxt = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };
    const setVal = (id, val) => {
      const el = /** @type {HTMLInputElement | null} */ (document.getElementById(id));
      if (el && document.activeElement !== el) el.value = String(val);
    };

    if (state.activeStep === 2) {
      const pct = Math.round(state.img2Transform.scale * 100);
      const rot = (state.img2Transform.rotation || 0).toFixed(1);
      setTxt('valImg2Scale', `${pct}%`);
      setVal('rngImg2Scale', state.img2Transform.scale * 100);
      setVal('numImg2Scale', pct);
      setTxt('valImg2Rot', `${rot}°`);
      setVal('rngImg2Rot', state.img2Transform.rotation || 0);
      setVal('numImg2Rot', rot);
      setTxt('valImg2XY', `${Math.round(state.img2Transform.x)}, ${Math.round(state.img2Transform.y)}`);
      setVal('numImg2X', Math.round(state.img2Transform.x));
      setVal('numImg2Y', Math.round(state.img2Transform.y));
      setTxt('valImg2Onion', `${Math.round(state.img2OnionOpacity * 100)}%`);
    } else if (state.activeStep === 3) {
      setTxt('valExpandPx', `${state.expandPx >= 0 ? '+' : ''}${state.expandPx} px`);
      setVal('rngExpandPx', state.expandPx);
      setVal('numExpandPx', state.expandPx);
      setTxt(
        'valCustomExtraPx',
        `${state.customExtraExpandPx >= 0 ? '+' : ''}${state.customExtraExpandPx} px`
      );
    } else if (state.activeStep === 4) {
      const pct = Math.round(state.refinedTransform.scale * 100);
      setTxt('valRefScale', `${pct}%`);
      setVal('rngRefScale', state.refinedTransform.scale * 100);
      setVal('numRefScale', pct);
      setTxt(
        'valRefXY',
        `${Math.round(state.refinedTransform.x)}, ${Math.round(state.refinedTransform.y)}`
      );
      setVal('numRefX', Math.round(state.refinedTransform.x));
      setVal('numRefY', Math.round(state.refinedTransform.y));
      setTxt('valRefOnion', `${Math.round(state.refinedOnionOpacity * 100)}%`);
    } else if (state.activeStep === 5) {
      setTxt('valFinalRadius', `${state.finalMerge.radiusPx} px`);
      setTxt('valPoissonReach', `${Math.round(state.finalMerge.poissonReach * 100)}%`);
      const effC =
        state.finalMerge.mode === 'lab_skin'
          ? Math.max(0.85, state.finalMerge.colorMatchStrength)
          : state.finalMerge.colorMatchStrength;
      setTxt('valColorMatch', `${Math.round(effC * 100)}%`);
    } else if (state.activeStep === 5.5) {
      const dp = state.detailPolish;
      setTxt('valDetGrain', `${dp.grainStrength}%`);
      setTxt('valDetSharp', `${dp.sharpnessAdjust > 0 ? '+' : ''}${dp.sharpnessAdjust}%`);
      setTxt('valDetRelight', `${dp.relightStrength}%`);
      setTxt('valDetRelightBias', `${dp.relightBias > 0 ? '+' : ''}${dp.relightBias}`);
      setTxt('valDetCast', `${dp.ambientCastStrength}%`);
      setTxt('valDetBrushSize', `${state.restoreBrushSize} px`);
    } else if (state.activeStep === 6) {
      const sp = state.skinPost;
      setTxt('valSkinStrength', `${Math.round(sp.strength * 100)}%`);
      setTxt('valSkinLuma', `${Math.round(sp.lumaMatch * 100)}%`);
      setTxt('valSkinChroma', `${Math.round(sp.chromaMatch * 100)}%`);
      setTxt('valSkinSelectivity', `${Math.round(sp.maskSelectivity * 100)}%`);
      setTxt('valSkinBorderStr', `${Math.round((sp.borderMatchStrength ?? 0.9) * 100)}%`);
      setTxt('valSkinSeamPx', `${sp.seamEqualizePx} px`);
      setTxt('valSkinTemp', `${sp.tempOffset > 0 ? '+' : ''}${sp.tempOffset}`);
      setTxt('valSkinTint', `${sp.tintOffset > 0 ? '+' : ''}${sp.tintOffset}`);
      setTxt('valSkinLight', `${sp.lightOffset > 0 ? '+' : ''}${sp.lightOffset}`);
      setTxt('valSkinSat', `${Math.round(sp.satScale * 100)}%`);

      const diag = state.skinDiagnostics;
      if (diag && diag.valid) {
        const swFB = document.getElementById('swFaceBefore');
        const swBT = document.getElementById('swBodyTarget');
        const swFA = document.getElementById('swHalfFaceAfter');
        const swBA = document.getElementById('swHalfBodyAfter');
        if (swFB) swFB.style.background = fmtRgbCss(diag.faceRgbBefore);
        if (swBT) swBT.style.background = fmtRgbCss(diag.bodyRgbBefore);
        if (swFA) swFA.style.background = fmtRgbCss(diag.faceRgbAfter);
        if (swBA) swBA.style.background = fmtRgbCss(diag.bodyRgbAfter);

        const pill = document.getElementById('pillDeltaE');
        if (pill) {
          pill.textContent = `ΔE00: ${diag.deltaEBefore.toFixed(1)} → ${diag.deltaEAfter.toFixed(1)}`;
          const cls =
            diag.deltaEAfter < 1.8 ? 'emerald' : diag.deltaEAfter < 4.0 ? 'amber' : 'cyan';
          pill.className = `badge ${cls} delta-pill`;
        }
      }
    }
  }

  function updateSidebarThumbnails() {
    if (state.activeStep === 1) {
      mountThumb(document.getElementById('thumbCorpo1'), state.corpo1Canvas);
      mountThumb(document.getElementById('thumbFace1'), state.face1Canvas);
    } else if (state.activeStep === 2) {
      mountThumb(document.getElementById('thumbFace2'), state.face2Canvas);
      mountThumb(document.getElementById('thumbImg2Pad'), state.img2AlignedCanvas);
    } else if (state.activeStep === 3) {
      mountThumb(document.getElementById('thumbFaceImp'), getFaceImprecisaExportCanvas());
      mountThumb(document.getElementById('thumbCorpoClean'), state.corpoSemBordasCanvas);
    } else if (state.activeStep === 4) {
      mountThumb(document.getElementById('thumbFacePrec'), state.facePrecisaCanvas);
    } else if (state.activeStep === 5) {
      mountThumb(document.getElementById('thumbFinal'), state.imgFinalCanvas);
    } else if (state.activeStep === 5.5) {
      mountThumb(document.getElementById('thumbDetails'), state.imgDetailsCanvas || state.imgFinalCanvas);
    } else if (state.activeStep === 6) {
      mountThumb(document.getElementById('thumbPostFinal'), state.imgPostCanvas);
    }
  }

  /**
   * @param {string} copyId
   * @param {string} dlId
   * @param {() => HTMLCanvasElement | null} getCanvas
   * @param {string} filename
   */
  function bindCopyDownload(copyId, dlId, getCanvas, filename) {
    document.getElementById(copyId)?.addEventListener('click', () => {
      ensureStepComputed(state.activeStep);
      const c = getCanvas();
      if (c) copyWithToast(c, `${filename} copiado para a área de transferência!`, filename);
    });
    document.getElementById(dlId)?.addEventListener('click', async () => {
      ensureStepComputed(state.activeStep);
      const c = getCanvas();
      if (!c) return;

      if (Ops.isIOSDevice()) {
        // Trigger native iOS Share Sheet synchronously within click gesture (no extra tab opened!)
        const sharePromise = Ops.shareOrDownloadCanvas(c, filename);
        const isLocalLan =
          window.location.protocol === 'http:' &&
          (!isRemoteClient() || /^\d+\.\d+\.\d+\.\d+$/.test(window.location.hostname));
        if (isLocalLan) {
          Ops.saveCanvasToData(c, filename, state.targetDataFolder).catch(() => {});
        }
        const action = await sharePromise;
        if (action === 'shared') {
          showToast("Toque em 'Salvar Imagem' para guardar direto na Fototeca.");
        } else if (action === 'downloaded') {
          showToast(`Download de ${filename} concluído.`);
        }
        return;
      }

      const res = await Ops.saveCanvasToData(c, filename, state.targetDataFolder);
      if (res.viaApi) {
        if (isRemoteClient()) {
          await Ops.shareOrDownloadCanvas(c, filename);
          showToast(`Salvo em /${res.path} e baixado no dispositivo!`);
        } else {
          showToast(`Salvo com sucesso em /${res.path}!`);
        }
      } else {
        showToast(`Download de ${filename} concluído.`);
      }
    });
  }

  async function initDataFolderControl() {
    const sel = /** @type {HTMLSelectElement | null} */ (document.getElementById('selDataFolder'));
    const btnOpen = document.getElementById('btnOpenDataFolder');
    if (!sel) return;

    try {
      const res = await Ops.getDataFolders();
      sel.innerHTML = '';
      const rootOpt = document.createElement('option');
      rootOpt.value = '';
      rootOpt.textContent = '/data (raiz)';
      sel.appendChild(rootOpt);

      if (res && res.folders && res.folders.length > 0) {
        res.folders.forEach((f) => {
          const opt = document.createElement('option');
          opt.value = f;
          opt.textContent = `/data/${f}`;
          sel.appendChild(opt);
        });
        if (res.defaultFolder) {
          state.targetDataFolder = res.defaultFolder;
          sel.value = res.defaultFolder;
        }
      } else {
        const opt4 = document.createElement('option');
        opt4.value = '4';
        opt4.textContent = '/data/4';
        sel.appendChild(opt4);
        state.targetDataFolder = '4';
        sel.value = '4';
      }

      const newOpt = document.createElement('option');
      newOpt.value = '__new__';
      newOpt.textContent = '+ Nova pasta...';
      sel.appendChild(newOpt);
    } catch (e) {
      sel.innerHTML = '<option value="4">/data/4</option><option value="">/data</option>';
      state.targetDataFolder = '4';
    }

    sel.addEventListener('change', () => {
      if (sel.value === '__new__') {
        const name = prompt('Nome da nova pasta em /data:', '5');
        if (name && name.trim()) {
          const clean = name.trim().replace(/[^a-zA-Z0-9_\-]/g, '');
          const opt = document.createElement('option');
          opt.value = clean;
          opt.textContent = `/data/${clean}`;
          sel.insertBefore(opt, sel.lastChild);
          sel.value = clean;
          state.targetDataFolder = clean;
          showToast(`Pasta /data/${clean} selecionada como padrão.`);
        } else {
          sel.value = state.targetDataFolder;
        }
      } else {
        state.targetDataFolder = sel.value;
        showToast(`Destino padrão de download: /data${state.targetDataFolder ? '/' + state.targetDataFolder : ''}`);
      }
    });

    btnOpen?.addEventListener('click', () => {
      Ops.openDataFolder(state.targetDataFolder);
    });
  }

  async function copyWithToast(canvas, successMsg, fallbackFilename = 'imagem.png') {
    try {
      await Ops.copyCanvasToClipboard(canvas);
      showToast(successMsg);
    } catch (err) {
      // On mobile HTTP LAN, Clipboard API for PNG may be unavailable -> seamlessly share or download!
      const action = await Ops.shareOrDownloadCanvas(canvas, fallbackFilename);
      if (action === 'shared') {
        showToast('Imagem compartilhada!');
      } else if (action === 'downloaded') {
        showToast(`PNG baixado no dispositivo (${fallbackFilename}).`);
      } else if (err && err.message) {
        showToast(err.message, true);
      }
    }
  }

  async function triggerClipboardPaste(slot) {
    try {
      const loaded = await Ops.readImageFromClipboardAPI(getImportLoadOptions());
      if (!loaded) {
        showToast('Nenhuma imagem encontrada na área de transferência. Use Ctrl+V!', true);
        return;
      }
      applyLoadedImage(loaded, slot);
    } catch (err) {
      showToast(err.message || 'Pressione Ctrl+V no teclado para colar a imagem.', true);
    }
  }

  // ===========================================================================
  // Modal: Auto Seleção com Rosto Isolado (Face + Complemento = Corpo)
  // ===========================================================================

  /**
   * Checks whether an image has meaningful transparent pixels (alpha < 240).
   * @param {LoadedImage | null} loaded
   * @returns {boolean}
   */
  function checkImageHasAlpha(loaded) {
    if (!loaded || !loaded.img) return false;
    const canvas = Ops.sourceToCanvas(loaded.img);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return false;
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const len = data.length;
    let transparentCount = 0;
    const step = len > 4000000 ? 16 : 4;
    for (let i = 3; i < len; i += step) {
      if (data[i] < 240) {
        transparentCount++;
        if (transparentCount > 40) return true;
      }
    }
    return transparentCount > 8;
  }

  function openAutoSelectModal() {
    if (state.img1 && !autoModalState.imgComplete) {
      autoModalState.imgComplete = state.img1;
    }
    updateAutoModalUI();
    modalAutoSelect?.classList.add('open');
  }

  function closeAutoSelectModal() {
    modalAutoSelect?.classList.remove('open');
  }

  function renderAutoThumb(container, loaded, emptyLabel) {
    if (!container) return;
    container.innerHTML = '';
    if (!loaded || !loaded.img) {
      container.innerHTML = `<span style="color:#64748b;font-size:10px">${emptyLabel}</span>`;
      return;
    }
    const thumbCanvas = document.createElement('canvas');
    const aspect = (loaded.width || 1) / (loaded.height || 1);
    const maxH = 52;
    const maxW = 90;
    let tw = maxH * aspect;
    let th = maxH;
    if (tw > maxW) {
      tw = maxW;
      th = maxW / aspect;
    }
    thumbCanvas.width = Math.max(1, Math.round(tw));
    thumbCanvas.height = Math.max(1, Math.round(th));
    thumbCanvas.style.maxHeight = '100%';
    thumbCanvas.style.maxWidth = '100%';
    thumbCanvas.style.objectFit = 'contain';
    thumbCanvas.style.borderRadius = '3px';
    const ctx = thumbCanvas.getContext('2d');
    if (ctx) {
      ctx.drawImage(loaded.img, 0, 0, thumbCanvas.width, thumbCanvas.height);
    }
    container.appendChild(thumbCanvas);
  }

  function updateAutoModalUI() {
    const badgeImg1 = document.getElementById('badgeAutoImg1');
    const thumbImg1 = document.getElementById('thumbAutoImg1');
    const badgeFace = document.getElementById('badgeAutoFace');
    const thumbFace = document.getElementById('thumbAutoFace');
    const btnApply = /** @type {HTMLButtonElement | null} */ (
      document.getElementById('btnAutoApply')
    );

    if (badgeImg1 && thumbImg1) {
      if (autoModalState.imgComplete) {
        badgeImg1.className = 'badge emerald';
        badgeImg1.textContent = `${autoModalState.imgComplete.width} × ${autoModalState.imgComplete.height}`;
        renderAutoThumb(thumbImg1, autoModalState.imgComplete, 'Nenhuma imagem');
      } else {
        badgeImg1.className = 'badge';
        badgeImg1.textContent = 'Pendente';
        thumbImg1.innerHTML = '<span style="color:#64748b;font-size:10px">Nenhuma imagem</span>';
      }
    }

    if (badgeFace && thumbFace) {
      if (autoModalState.imgFace) {
        badgeFace.className = 'badge cyan';
        badgeFace.textContent = `${autoModalState.imgFace.width} × ${autoModalState.imgFace.height}`;
        renderAutoThumb(thumbFace, autoModalState.imgFace, 'Nenhum recorte');
      } else {
        badgeFace.className = 'badge';
        badgeFace.textContent = 'Pendente';
        thumbFace.innerHTML = '<span style="color:#64748b;font-size:10px">Nenhum recorte</span>';
      }
    }

    if (btnApply) {
      btnApply.disabled = !(autoModalState.imgComplete && autoModalState.imgFace);
    }
  }

  /**
   * Applies auto-separation: computes mask where face is 1, and complement is 0 (Corpo).
   * @param {LoadedImage | null} loadedComplete
   * @param {LoadedImage | null} loadedFace
   */
  function applyAutoSeparation(loadedComplete, loadedFace) {
    if (!loadedComplete || !loadedFace) {
      showToast('Selecione tanto a imagem completa quanto o rosto isolado.', true);
      return;
    }

    // Ensure complete image is set as imagem1
    if (!state.img1 || state.img1 !== loadedComplete) {
      applyLoadedImage(loadedComplete, 1);
    }

    if (!state.img1Canvas) {
      showToast('Erro ao carregar a imagem completa.', true);
      return;
    }

    const { mask, facePixelCount, bodyPixelCount } = Ops.createMaskFromIsolatedFace(
      state.img1Canvas,
      loadedFace.img
    );

    if (facePixelCount === 0) {
      showToast(
        'Não foi possível isolar o rosto. Certifique-se que o rosto possui fundo transparente, preto ou branco, ou corresponde ao original.',
        true
      );
      return;
    }

    const beforeMask = state.rawMask1, beforeMeta = maskEditMeta('rawMask1');
    state.rawMask1 = mask;
    state.faceIsOne1 = true; // Face = 1, Complement = 0 (Corpo)
    state.selection1 = {
      type: 'auto-face',
      polygon: [],
      cutPath: [],
    };
    state.step1View = 'split';
    editHistory.record('rawMask1', beforeMask, state.rawMask1, state.img1Canvas.width, state.img1Canvas.height,
      beforeMeta, maskEditMeta('rawMask1'), 'Seleção por imagem isolada');
    state.maskVersion1++;
    recomputeStep1Outputs(true);
    closeAutoSelectModal();
    syncAllUI();
    scheduleAutoSaveProject();
    showToast(
      `✨ Auto seleção concluída! Rosto isolado (${facePixelCount.toLocaleString()} px) e Corpo (${bodyPixelCount.toLocaleString()} px).`
    );
  }

  /**
   * Handles multi-file Explorer selection (Ctrl+Click or Drag 2 files).
   * @param {FileList} files
   */
  async function handleAutoPairFiles(files) {
    if (!files || files.length === 0) return;

    try {
      showToast('Analisando imagens...');
      if (files.length === 1 && state.img1) {
        const loadedFace = await Ops.loadImageFromBlob(files[0], files[0].name, getImportLoadOptions());
        autoModalState.imgComplete = state.img1;
        autoModalState.imgFace = loadedFace;
        updateAutoModalUI();
        applyAutoSeparation(state.img1, loadedFace);
        return;
      }

      if (files.length < 2) {
        showToast('Selecione 2 imagens no Explorer (original + rosto isolado).', true);
        return;
      }

      const loadOpts = getImportLoadOptions();
      const loadedA = await Ops.loadImageFromBlob(files[0], files[0].name, loadOpts);
      const loadedB = await Ops.loadImageFromBlob(files[1], files[1].name, loadOpts);

      const aHasAlpha = checkImageHasAlpha(loadedA);
      const bHasAlpha = checkImageHasAlpha(loadedB);

      let comp = null;
      let face = null;

      if (aHasAlpha && !bHasAlpha) {
        face = loadedA;
        comp = loadedB;
      } else if (!aHasAlpha && bHasAlpha) {
        comp = loadedA;
        face = loadedB;
      } else {
        const bgA = Ops.detectSolidSeparationBg(loadedA.img);
        const bgB = Ops.detectSolidSeparationBg(loadedB.img);

        if (bgA.type !== 'none' && bgB.type === 'none') {
          face = loadedA;
          comp = loadedB;
        } else if (bgB.type !== 'none' && bgA.type === 'none') {
          comp = loadedA;
          face = loadedB;
        } else if (bgA.type !== 'none' && bgB.type !== 'none' && Math.abs(bgA.borderRatio - bgB.borderRatio) > 0.1) {
          if (bgA.borderRatio > bgB.borderRatio) {
            face = loadedA;
            comp = loadedB;
          } else {
            comp = loadedA;
            face = loadedB;
          }
        } else {
          const nameA = (files[0].name || '').toLowerCase();
          const nameB = (files[1].name || '').toLowerCase();
          const faceKeys = ['face', 'rosto', 'crop', 'cut', 'isola', 'head', 'recorte'];
          const aIsFace = faceKeys.some((k) => nameA.includes(k));
          const bIsFace = faceKeys.some((k) => nameB.includes(k));

          if (aIsFace && !bIsFace) {
            face = loadedA;
            comp = loadedB;
          } else if (!aIsFace && bIsFace) {
            comp = loadedA;
            face = loadedB;
          } else {
            comp = loadedA;
            face = loadedB;
          }
        }
      }

      autoModalState.imgComplete = comp;
      autoModalState.imgFace = face;
      updateAutoModalUI();
      applyAutoSeparation(comp, face);
    } catch (err) {
      showToast(err.message || 'Erro ao processar par de imagens.', true);
    }
  }

  function initAutoSelectModal() {
    const btnClose = document.getElementById('btnCloseAutoModal');
    const btnCancel = document.getElementById('btnAutoCancel');
    const btnPickBoth = document.getElementById('btnAutoPickBoth');
    const btnChooseImg1 = document.getElementById('btnAutoChooseImg1');
    const btnPasteImg1 = document.getElementById('btnAutoPasteImg1');
    const btnChooseFace = document.getElementById('btnAutoChooseFace');
    const btnPasteFace = document.getElementById('btnAutoPasteFace');
    const btnApply = document.getElementById('btnAutoApply');

    btnClose?.addEventListener('click', closeAutoSelectModal);
    btnCancel?.addEventListener('click', closeAutoSelectModal);
    modalAutoSelect?.addEventListener('click', (e) => {
      if (e.target === modalAutoSelect) closeAutoSelectModal();
    });

    btnPickBoth?.addEventListener('click', () => {
      if (fileInputAutoPair) {
        fileInputAutoPair.value = '';
        fileInputAutoPair.click();
      }
    });

    fileInputAutoPair?.addEventListener('change', (e) => {
      const files = /** @type {HTMLInputElement} */ (e.target).files;
      if (files && files.length > 0) {
        handleAutoPairFiles(files);
      }
    });

    btnChooseImg1?.addEventListener('click', () => {
      if (fileInputAutoImg1) {
        fileInputAutoImg1.value = '';
        fileInputAutoImg1.click();
      }
    });

    fileInputAutoImg1?.addEventListener('change', async (e) => {
      const file = /** @type {HTMLInputElement} */ (e.target).files?.[0];
      if (file) {
        try {
          autoModalState.imgComplete = await Ops.loadImageFromBlob(
            file,
            file.name,
            getImportLoadOptions()
          );
          updateAutoModalUI();
        } catch (err) {
          showToast(err.message || 'Erro ao carregar imagem.', true);
        }
      }
    });

    btnPasteImg1?.addEventListener('click', async () => {
      try {
        const loaded = await Ops.readImageFromClipboardAPI(getImportLoadOptions());
        if (loaded) {
          autoModalState.imgComplete = loaded;
          updateAutoModalUI();
          showToast('Imagem completa colada!');
        } else {
          showToast('Nenhuma imagem na área de transferência.', true);
        }
      } catch (err) {
        showToast(err.message || 'Pressione Ctrl+V para colar.', true);
      }
    });

    btnChooseFace?.addEventListener('click', () => {
      if (fileInputAutoFace) {
        fileInputAutoFace.value = '';
        fileInputAutoFace.click();
      }
    });

    fileInputAutoFace?.addEventListener('change', async (e) => {
      const file = /** @type {HTMLInputElement} */ (e.target).files?.[0];
      if (file) {
        try {
          autoModalState.imgFace = await Ops.loadImageFromBlob(
            file,
            file.name,
            getImportLoadOptions()
          );
          updateAutoModalUI();
        } catch (err) {
          showToast(err.message || 'Erro ao carregar rosto.', true);
        }
      }
    });

    btnPasteFace?.addEventListener('click', async () => {
      try {
        const loaded = await Ops.readImageFromClipboardAPI(getImportLoadOptions());
        if (loaded) {
          autoModalState.imgFace = loaded;
          updateAutoModalUI();
          showToast('Rosto isolado colado!');
        } else {
          showToast('Nenhuma imagem na área de transferência.', true);
        }
      } catch (err) {
        showToast(err.message || 'Pressione Ctrl+V para colar.', true);
      }
    });

    btnApply?.addEventListener('click', () => {
      applyAutoSeparation(autoModalState.imgComplete, autoModalState.imgFace);
    });
  }

  // ===========================================================================
  // Modal: Seleção IA Rosto / Cabeça (MediaPipe Selfie Multiclass)
  // ===========================================================================
  const modalFaceDetect = /** @type {HTMLElement | null} */ (
    document.getElementById('modalFaceDetect')
  );

  const faceDetectState = {
    open: false,
    /** @type {'face' | 'face-hair' | 'head-shoulders'} */
    mode: 'face-hair',
    marginPx: 10,
    smoothPx: 3,
    shoulderPct: 70,
    includeCollar: true,
    excludeChest: false,
    chestTopPct: 50,
    chestWidthPct: 90,
    tiltOffsetDeg: 0,
    detectedTiltDeg: 0,
    selectedFaceIndex: 0,
    /** @type {{ index: number, cx: number, cy: number, bbox: RectBox, count: number }[]} */
    detectedFaces: [],
    /** @type {{ categories: Uint8Array, width: number, height: number, labels: string[] } | null} */
    catData: null,
    /** @type {HTMLCanvasElement | null} */
    catForCanvas: null,
    /** @type {HTMLCanvasElement | null} */
    previewBgCanvas: null,
    previewW: 0,
    previewH: 0,
    running: false,
    runToken: 0,
  };

  function clearFaceDetectCache() {
    faceDetectState.runToken++;
    faceDetectState.running = false;
    faceDetectState.selectedFaceIndex = 0;
    faceDetectState.detectedFaces = [];
    faceDetectState.catData = null;
    faceDetectState.catForCanvas = null;
    if (faceDetectState.previewBgCanvas) {
      Ops.releaseCanvas(faceDetectState.previewBgCanvas);
      faceDetectState.previewBgCanvas = null;
    }
    faceDetectState.previewW = 0;
    faceDetectState.previewH = 0;
    const prevCanvas = /** @type {HTMLCanvasElement | null} */ (
      document.getElementById('canvasFaceDetectPreview')
    );
    if (prevCanvas) {
      prevCanvas.width = 1;
      prevCanvas.height = 1;
    }
  }

  function setFaceDetectOverlay(show, text = '', isError = false) {
    const overlay = document.getElementById('fdStatusOverlay');
    const txt = document.getElementById('fdStatusText');
    if (!overlay || !txt) return;
    txt.textContent = text;
    overlay.classList.toggle('hidden', !show);
    overlay.classList.toggle('is-error', isError);
  }

  function syncFaceDetectControlsUI() {
    const grid = document.getElementById('fdModeGrid');
    if (grid) {
      grid.querySelectorAll('.fd-mode-btn').forEach((btn) => {
        const m = btn.getAttribute('data-fd-mode');
        btn.classList.toggle('active', m === faceDetectState.mode);
      });
    }
    const shoulderRow = document.getElementById('fdShoulderRow');
    if (shoulderRow) {
      shoulderRow.style.display = faceDetectState.mode === 'head-shoulders' ? '' : 'none';
    }
    const rngMargin = /** @type {HTMLInputElement | null} */ (document.getElementById('rngFdMargin'));
    const valMargin = document.getElementById('valFdMargin');
    if (rngMargin) rngMargin.value = String(faceDetectState.marginPx);
    if (valMargin) valMargin.textContent = `${faceDetectState.marginPx} px`;

    const rngSmooth = /** @type {HTMLInputElement | null} */ (document.getElementById('rngFdSmooth'));
    const valSmooth = document.getElementById('valFdSmooth');
    if (rngSmooth) rngSmooth.value = String(faceDetectState.smoothPx);
    if (valSmooth) valSmooth.textContent = `${faceDetectState.smoothPx} px`;

    const rngShoulder = /** @type {HTMLInputElement | null} */ (document.getElementById('rngFdShoulder'));
    const valShoulder = document.getElementById('valFdShoulder');
    if (rngShoulder) rngShoulder.value = String(faceDetectState.shoulderPct);
    if (valShoulder) valShoulder.textContent = `${faceDetectState.shoulderPct}%`;

    const chkCollar = /** @type {HTMLInputElement | null} */ (document.getElementById('chkFdCollar'));
    if (chkCollar) chkCollar.checked = faceDetectState.includeCollar;

    const chestBox = document.getElementById('fdChestBox');
    if (chestBox) {
      chestBox.style.display = faceDetectState.mode === 'face' ? 'none' : '';
    }
    const btnChest = document.getElementById('btnFdExcludeChest');
    if (btnChest) {
      btnChest.classList.toggle('active', faceDetectState.excludeChest);
      btnChest.setAttribute('aria-pressed', faceDetectState.excludeChest ? 'true' : 'false');
      btnChest.textContent = `🛡️ Não selecionar seios / tórax: ${faceDetectState.excludeChest ? 'ON' : 'OFF'}`;
    }
    const chestSliders = document.getElementById('fdChestSliders');
    if (chestSliders) {
      chestSliders.style.display = faceDetectState.excludeChest ? '' : 'none';
    }
    const rngChestTop = /** @type {HTMLInputElement | null} */ (document.getElementById('rngFdChestTop'));
    const valChestTop = document.getElementById('valFdChestTop');
    if (rngChestTop) rngChestTop.value = String(faceDetectState.chestTopPct);
    if (valChestTop) valChestTop.textContent = `${faceDetectState.chestTopPct}%`;

    const rngChestW = /** @type {HTMLInputElement | null} */ (document.getElementById('rngFdChestWidth'));
    const valChestW = document.getElementById('valFdChestWidth');
    if (rngChestW) rngChestW.value = String(faceDetectState.chestWidthPct);
    if (valChestW) valChestW.textContent = `${faceDetectState.chestWidthPct}%`;

    const rngTilt = /** @type {HTMLInputElement | null} */ (document.getElementById('rngFdTiltOffset'));
    const valTilt = document.getElementById('valFdTilt');
    if (rngTilt) rngTilt.value = String(faceDetectState.tiltOffsetDeg);
    if (valTilt) {
      const det = faceDetectState.detectedTiltDeg || 0;
      const off = faceDetectState.tiltOffsetDeg || 0;
      valTilt.textContent =
        `Auto ${det > 0 ? '+' : ''}${det}°` + (off !== 0 ? ` (${off > 0 ? '+' : ''}${off}°)` : '');
    }
  }

  function prepareFaceDetectPreviewBg() {
    if (!state.img1Canvas) return;
    const src = state.img1Canvas;
    const maxEdge = 420;
    const scale = Math.min(1, maxEdge / Math.max(src.width, src.height));
    const pw = Math.max(16, Math.round(src.width * scale));
    const ph = Math.max(16, Math.round(src.height * scale));

    if (!faceDetectState.previewBgCanvas) {
      faceDetectState.previewBgCanvas = document.createElement('canvas');
    }
    const bg = faceDetectState.previewBgCanvas;
    bg.width = pw;
    bg.height = ph;
    const bCtx = bg.getContext('2d');
    if (bCtx) {
      bCtx.imageSmoothingEnabled = true;
      bCtx.imageSmoothingQuality = 'high';
      bCtx.drawImage(src, 0, 0, pw, ph);
    }
    faceDetectState.previewW = pw;
    faceDetectState.previewH = ph;

    const prevCanvas = /** @type {HTMLCanvasElement | null} */ (
      document.getElementById('canvasFaceDetectPreview')
    );
    if (prevCanvas) {
      prevCanvas.width = pw;
      prevCanvas.height = ph;
      const pCtx = prevCanvas.getContext('2d');
      if (pCtx) pCtx.drawImage(bg, 0, 0);
    }
  }

  function updateFaceDetectPreview() {
    const btnApply = /** @type {HTMLButtonElement | null} */ (document.getElementById('btnFdApply'));
    const summaryEl = document.getElementById('fdSummaryLine');
    const prevCanvas = /** @type {HTMLCanvasElement | null} */ (
      document.getElementById('canvasFaceDetectPreview')
    );
    if (
      !FaceSeg ||
      !state.img1Canvas ||
      !faceDetectState.catData ||
      !faceDetectState.previewBgCanvas ||
      !prevCanvas
    ) {
      if (btnApply) btnApply.disabled = true;
      return;
    }

    const scaleRatio = faceDetectState.previewW / Math.max(1, state.img1Canvas.width);
    const previewMargin = Math.round(faceDetectState.marginPx * scaleRatio);
    const previewSmooth =
      faceDetectState.smoothPx > 0 ? Math.max(1, Math.round(faceDetectState.smoothPx * scaleRatio)) : 0;

    const res = FaceSeg.buildHeadRegionMaskFromCategories(
      faceDetectState.catData,
      faceDetectState.previewW,
      faceDetectState.previewH,
      {
        mode: faceDetectState.mode,
        marginPx: previewMargin,
        smoothPx: previewSmooth,
        shoulderDepth: faceDetectState.shoulderPct / 100,
        includeCollar: faceDetectState.includeCollar,
        excludeChest: faceDetectState.mode !== 'face' && faceDetectState.excludeChest,
        chestTop: faceDetectState.chestTopPct / 100,
        chestWidth: faceDetectState.chestWidthPct / 100,
        tiltOffsetDeg: faceDetectState.tiltOffsetDeg,
        faceIndex: faceDetectState.selectedFaceIndex,
      }
    );

    faceDetectState.detectedTiltDeg = res.detectedTiltDeg || 0;
    faceDetectState.detectedFaces = res.faces || [];
    faceDetectState.selectedFaceIndex = res.selectedFaceIndex || 0;

    const multiBar = document.getElementById('fdMultiFaceBar');
    if (multiBar) {
      if (faceDetectState.detectedFaces.length > 1) {
        multiBar.style.display = 'flex';
        multiBar.innerHTML =
          '<span>Múltiplos rostos:</span>' +
          faceDetectState.detectedFaces
            .map(
              (f, idx) =>
                `<button type="button" class="fd-face-chip ${
                  idx === faceDetectState.selectedFaceIndex ? 'active' : ''
                }" data-fd-face="${idx}">Pessoa ${idx + 1}</button>`
            )
            .join('');
        multiBar.querySelectorAll('[data-fd-face]').forEach((btn) => {
          btn.addEventListener('click', () => {
            faceDetectState.selectedFaceIndex = Number(btn.getAttribute('data-fd-face')) || 0;
            updateFaceDetectPreview();
          });
        });
      } else {
        multiBar.style.display = 'none';
        multiBar.innerHTML = '';
      }
    }
    const valTilt = document.getElementById('valFdTilt');
    if (valTilt) {
      const det = faceDetectState.detectedTiltDeg;
      const off = faceDetectState.tiltOffsetDeg || 0;
      valTilt.textContent =
        `Auto ${det > 0 ? '+' : ''}${det}°` + (off !== 0 ? ` (${off > 0 ? '+' : ''}${off}°)` : '');
    }

    if (!res.hasFace) {
      const pCtx = prevCanvas.getContext('2d');
      if (pCtx && faceDetectState.previewBgCanvas) {
        pCtx.drawImage(faceDetectState.previewBgCanvas, 0, 0);
      }
      if (btnApply) btnApply.disabled = true;
      if (summaryEl) {
        summaryEl.textContent = 'Nenhum rosto identificado claramente. Tente outro enquadramento ou use o corte manual.';
      }
      return;
    }

    FaceSeg.renderPreviewOverlay(
      prevCanvas,
      faceDetectState.previewBgCanvas,
      res.mask,
      faceDetectState.previewW,
      faceDetectState.previewH,
      faceDetectState.detectedFaces,
      faceDetectState.selectedFaceIndex
    );

    const pct = ((res.facePixels / Math.max(1, faceDetectState.previewW * faceDetectState.previewH)) * 100).toFixed(1);
    const modeLabel =
      faceDetectState.mode === 'face'
        ? 'Só Rosto'
        : faceDetectState.mode === 'face-hair'
        ? 'Rosto + Cabelos'
        : 'Cabeça até os Ombros';

    if (summaryEl) {
      const chestTag =
        faceDetectState.mode !== 'face' && faceDetectState.excludeChest ? ' • Seios protegidos' : '';
      summaryEl.textContent = `${modeLabel} • ~${pct}% da imagem selecionada • Folga +${faceDetectState.marginPx} px${chestTag}`;
    }
    if (btnApply) btnApply.disabled = false;
  }

  async function runFaceDetectSegmentation() {
    if (!FaceSeg || !state.img1Canvas) return;
    const token = ++faceDetectState.runToken;
    faceDetectState.running = true;

    const btnApply = /** @type {HTMLButtonElement | null} */ (document.getElementById('btnFdApply'));
    const summaryEl = document.getElementById('fdSummaryLine');
    if (btnApply) btnApply.disabled = true;
    if (summaryEl) summaryEl.textContent = 'Analisando imagem com MediaPipe Selfie Multiclass...';
    setFaceDetectOverlay(true, 'Preparando detecção IA...', false);

    try {
      const catData = await FaceSeg.segmentImageCategories(state.img1Canvas, (msg) => {
        if (token === faceDetectState.runToken && faceDetectState.open) {
          setFaceDetectOverlay(true, msg, false);
        }
      });

      if (token !== faceDetectState.runToken || !faceDetectState.open) return;
      faceDetectState.running = false;
      faceDetectState.catData = catData;
      faceDetectState.catForCanvas = state.img1Canvas;
      setFaceDetectOverlay(false, '', false);
      updateFaceDetectPreview();
    } catch (err) {
      if (token !== faceDetectState.runToken || !faceDetectState.open) return;
      faceDetectState.running = false;
      const errMsg =
        'Não foi possível executar o MediaPipe. Verifique sua conexão na 1ª utilização e clique em "Reanalisar".';
      setFaceDetectOverlay(true, errMsg, true);
      if (summaryEl) {
        summaryEl.textContent = (err && err.message) ? `Erro: ${err.message}` : errMsg;
      }
      if (btnApply) btnApply.disabled = true;
    }
  }

  function openFaceDetectModal() {
    if (!state.img1Canvas) {
      showToast('Carregue a imagem1 na Etapa 1 primeiro.', true);
      return;
    }
    if (!FaceSeg) {
      showToast('Módulo de detecção facial indisponível.', true);
      return;
    }
    faceDetectState.open = true;
    prepareFaceDetectPreviewBg();
    syncFaceDetectControlsUI();
    modalFaceDetect?.classList.add('open');

    if (faceDetectState.catData && faceDetectState.catForCanvas === state.img1Canvas) {
      setFaceDetectOverlay(false, '', false);
      updateFaceDetectPreview();
    } else {
      runFaceDetectSegmentation();
    }
  }

  function closeFaceDetectModal() {
    faceDetectState.open = false;
    modalFaceDetect?.classList.remove('open');
    clearFaceDetectCache();
  }

  function applyFaceDetectMask() {
    if (!FaceSeg || !state.img1Canvas || !faceDetectState.catData) return;
    const W = state.img1Canvas.width;
    const H = state.img1Canvas.height;

    const res = FaceSeg.buildHeadRegionMaskFromCategories(faceDetectState.catData, W, H, {
      mode: faceDetectState.mode,
      marginPx: faceDetectState.marginPx,
      smoothPx: faceDetectState.smoothPx,
      shoulderDepth: faceDetectState.shoulderPct / 100,
      includeCollar: faceDetectState.includeCollar,
      excludeChest: faceDetectState.mode !== 'face' && faceDetectState.excludeChest,
      chestTop: faceDetectState.chestTopPct / 100,
      chestWidth: faceDetectState.chestWidthPct / 100,
      tiltOffsetDeg: faceDetectState.tiltOffsetDeg,
      faceIndex: faceDetectState.selectedFaceIndex,
    });

    if (!res.hasFace) {
      showToast('Nenhum rosto encontrado para aplicar.', true);
      return;
    }

    if (state.selection1) {
      state.prevSelection1 = {
        selection: state.selection1,
        rawMask: state.rawMask1,
        faceIsOne: state.faceIsOne1,
      };
    }

    const beforeMask = state.rawMask1, beforeMeta = maskEditMeta('rawMask1');
    state.rawMask1 = res.mask;
    state.faceIsOne1 = true;
    state.selection1 = {
      type: 'auto-face',
      polygon: [],
      cutPath: [],
    };
    state.step1View = 'split';
    editHistory.record('rawMask1', beforeMask, state.rawMask1, state.img1Canvas.width, state.img1Canvas.height,
      beforeMeta, maskEditMeta('rawMask1'), 'Seleção automática');
    state.maskVersion1++;
    recomputeStep1Outputs(true);

    const modeName =
      faceDetectState.mode === 'face'
        ? 'Só Rosto'
        : faceDetectState.mode === 'face-hair'
        ? 'Rosto + Cabelos'
        : 'Cabeça até os Ombros';
    const marginUsed = faceDetectState.marginPx;

    closeFaceDetectModal();
    syncAllUI();
    scheduleAutoSaveProject(500);
    showToast(
      `🧠 ${modeName} (+${marginUsed} px de folga) aplicado! Face: ${res.facePixels.toLocaleString()} px.`
    );
  }

  function initFaceDetectModal() {
    const btnClose = document.getElementById('btnCloseFaceDetect');
    const btnCancel = document.getElementById('btnFdCancel');
    const btnRetry = document.getElementById('btnFdRetry');
    const btnApply = document.getElementById('btnFdApply');
    const modeGrid = document.getElementById('fdModeGrid');
    const rngMargin = /** @type {HTMLInputElement | null} */ (document.getElementById('rngFdMargin'));
    const rngSmooth = /** @type {HTMLInputElement | null} */ (document.getElementById('rngFdSmooth'));
    const rngShoulder = /** @type {HTMLInputElement | null} */ (document.getElementById('rngFdShoulder'));
    const chkCollar = /** @type {HTMLInputElement | null} */ (document.getElementById('chkFdCollar'));
    const btnExcludeChest = document.getElementById('btnFdExcludeChest');
    const rngChestTop = /** @type {HTMLInputElement | null} */ (document.getElementById('rngFdChestTop'));
    const rngChestWidth = /** @type {HTMLInputElement | null} */ (document.getElementById('rngFdChestWidth'));
    const rngTiltOffset = /** @type {HTMLInputElement | null} */ (document.getElementById('rngFdTiltOffset'));

    btnClose?.addEventListener('click', closeFaceDetectModal);
    btnCancel?.addEventListener('click', closeFaceDetectModal);
    modalFaceDetect?.addEventListener('click', (e) => {
      if (e.target === modalFaceDetect) closeFaceDetectModal();
    });

    btnRetry?.addEventListener('click', () => {
      faceDetectState.catData = null;
      faceDetectState.catForCanvas = null;
      runFaceDetectSegmentation();
    });

    btnApply?.addEventListener('click', applyFaceDetectMask);

    const prevCanvas = /** @type {HTMLCanvasElement | null} */ (
      document.getElementById('canvasFaceDetectPreview')
    );
    prevCanvas?.addEventListener('click', (e) => {
      if (!faceDetectState.detectedFaces || faceDetectState.detectedFaces.length <= 1) return;
      const rect = prevCanvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const px = ((e.clientX - rect.left) * prevCanvas.width) / rect.width;
      const py = ((e.clientY - rect.top) * prevCanvas.height) / rect.height;
      let bestIdx = -1;
      let bestDist = Infinity;
      for (const f of faceDetectState.detectedFaces) {
        const d = Math.hypot(px - f.cx, py - f.cy);
        const maxR = Math.max(f.bbox.w, f.bbox.h) * 0.9;
        if (d <= maxR && d < bestDist) {
          bestDist = d;
          bestIdx = f.index;
        }
      }
      if (bestIdx >= 0 && bestIdx !== faceDetectState.selectedFaceIndex) {
        faceDetectState.selectedFaceIndex = bestIdx;
        updateFaceDetectPreview();
      }
    });

    modeGrid?.querySelectorAll('.fd-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-fd-mode');
        if (mode === 'face' || mode === 'face-hair' || mode === 'head-shoulders') {
          faceDetectState.mode = mode;
          syncFaceDetectControlsUI();
          updateFaceDetectPreview();
        }
      });
    });

    rngMargin?.addEventListener('input', () => {
      faceDetectState.marginPx = Number(rngMargin.value) || 0;
      const valEl = document.getElementById('valFdMargin');
      if (valEl) valEl.textContent = `${faceDetectState.marginPx} px`;
      updateFaceDetectPreview();
    });

    rngSmooth?.addEventListener('input', () => {
      faceDetectState.smoothPx = Number(rngSmooth.value) || 0;
      const valEl = document.getElementById('valFdSmooth');
      if (valEl) valEl.textContent = `${faceDetectState.smoothPx} px`;
      updateFaceDetectPreview();
    });

    rngShoulder?.addEventListener('input', () => {
      faceDetectState.shoulderPct = Number(rngShoulder.value) || 70;
      const valEl = document.getElementById('valFdShoulder');
      if (valEl) valEl.textContent = `${faceDetectState.shoulderPct}%`;
      updateFaceDetectPreview();
    });

    chkCollar?.addEventListener('change', () => {
      faceDetectState.includeCollar = !!chkCollar.checked;
      updateFaceDetectPreview();
    });

    btnExcludeChest?.addEventListener('click', () => {
      faceDetectState.excludeChest = !faceDetectState.excludeChest;
      syncFaceDetectControlsUI();
      updateFaceDetectPreview();
    });

    rngChestTop?.addEventListener('input', () => {
      faceDetectState.chestTopPct = Number(rngChestTop.value) || 50;
      const valEl = document.getElementById('valFdChestTop');
      if (valEl) valEl.textContent = `${faceDetectState.chestTopPct}%`;
      updateFaceDetectPreview();
    });

    rngChestWidth?.addEventListener('input', () => {
      faceDetectState.chestWidthPct = Number(rngChestWidth.value) || 90;
      const valEl = document.getElementById('valFdChestWidth');
      if (valEl) valEl.textContent = `${faceDetectState.chestWidthPct}%`;
      updateFaceDetectPreview();
    });

    rngTiltOffset?.addEventListener('input', () => {
      faceDetectState.tiltOffsetDeg = Number(rngTiltOffset.value) || 0;
      updateFaceDetectPreview();
    });
  }

  // ===========================================================================
  // Modal: Proporção IA — Cabeça & Ombros (Etapa 2: imagem2 -> imagem1)
  // ===========================================================================
  const modalPropMatch = /** @type {HTMLElement | null} */ (
    document.getElementById('modalPropMatch')
  );

  const propMatchState = {
    open: false,
    /** @type {'head' | 'balanced' | 'shoulders'} */
    metric: 'balanced',
    alignPosition: true,
    alignRotation: true,
    scaleBiasPct: 0,
    /** @type {any} */
    m1: null,
    /** @type {any} */
    m2: null,
    /** @type {HTMLCanvasElement | null} */
    m1ForCanvas: null,
    /** @type {LoadedImage | null} */
    m2ForImg: null,
    /** @type {any} */
    calcResult: null,
    runToken: 0,
  };

  function clearPropMatchCache() {
    propMatchState.runToken++;
    propMatchState.m1 = null;
    propMatchState.m2 = null;
    propMatchState.m1ForCanvas = null;
    propMatchState.m2ForImg = null;
    propMatchState.calcResult = null;
    const c1 = /** @type {HTMLCanvasElement | null} */ (document.getElementById('canvasPropImg1'));
    const c2 = /** @type {HTMLCanvasElement | null} */ (document.getElementById('canvasPropImg2'));
    if (c1) {
      c1.width = 1;
      c1.height = 1;
    }
    if (c2) {
      c2.width = 1;
      c2.height = 1;
    }
  }

  function setPropMatchOverlay(show, text = '', isError = false) {
    const overlay = document.getElementById('pmStatusOverlay');
    const txt = document.getElementById('pmStatusText');
    if (!overlay || !txt) return;
    txt.textContent = text;
    overlay.classList.toggle('hidden', !show);
    overlay.classList.toggle('is-error', isError);
  }

  function syncPropMatchControlsUI() {
    const grid = document.getElementById('pmMetricGrid');
    if (grid) {
      grid.querySelectorAll('.fd-mode-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.getAttribute('data-pm-metric') === propMatchState.metric);
      });
    }
    const chkPos = /** @type {HTMLInputElement | null} */ (document.getElementById('chkPmAlignPos'));
    const chkRot = /** @type {HTMLInputElement | null} */ (document.getElementById('chkPmAlignRot'));
    const rngBias = /** @type {HTMLInputElement | null} */ (document.getElementById('rngPmBias'));
    const valBias = document.getElementById('valPmBias');
    if (chkPos) chkPos.checked = propMatchState.alignPosition;
    if (chkRot) chkRot.checked = propMatchState.alignRotation;
    if (rngBias) rngBias.value = String(propMatchState.scaleBiasPct);
    if (valBias) {
      valBias.textContent = `${propMatchState.scaleBiasPct > 0 ? '+' : ''}${propMatchState.scaleBiasPct}%`;
    }
  }

  function updatePropMatchStatsLabels() {
    const b1 = document.getElementById('badgePropImg1');
    const s1 = document.getElementById('statsPropImg1');
    const b2 = document.getElementById('badgePropImg2');
    const s2 = document.getElementById('statsPropImg2');

    const fmtMetrics = (m, bEl, sEl, badgeCls) => {
      if (!bEl || !sEl) return;
      if (!m || !m.hasFace) {
        bEl.className = 'badge amber';
        bEl.textContent = 'Sem rosto';
        sEl.textContent = 'Rosto não identificado';
        return;
      }
      bEl.className = `badge ${badgeCls}`;
      bEl.textContent = `${m.torsoAngleDeg > 0 ? '+' : ''}${m.torsoAngleDeg}°`;
      const shTxt = m.hasShoulders ? `${Math.round(m.shoulderWidth)}px` : '—';
      sEl.textContent = `Cabeça: ${Math.round(m.headSize)}px • Ombros: ${shTxt}`;
    };

    fmtMetrics(propMatchState.m1, b1, s1, 'cyan');
    fmtMetrics(propMatchState.m2, b2, s2, 'emerald');
  }

  function updatePropMatchCalc() {
    const banner = document.getElementById('pmResultBanner');
    const btnApply = /** @type {HTMLButtonElement | null} */ (document.getElementById('btnPmApply'));
    const m1 = propMatchState.m1;
    const m2 = propMatchState.m2;

    if (!FaceSeg || !state.img1Canvas || !state.img2 || !m1 || !m2 || !m1.hasFace || !m2.hasFace) {
      propMatchState.calcResult = null;
      if (banner) {
        banner.textContent =
          m1 && m2 && (!m1.hasFace || !m2.hasFace)
            ? 'Rosto não detectado em uma das imagens. Use 🎯 Alinhar Olhos ou ajuste manual.'
            : 'Aguardando medição das imagens 1 e 2...';
      }
      if (btnApply) btnApply.disabled = true;
      return;
    }

    const res = FaceSeg.computeProportionMatchTransform(
      m1,
      m2,
      state.img2.width,
      state.img2.height,
      state.img1Canvas.width,
      state.img1Canvas.height,
      {
        metric: propMatchState.metric,
        alignPosition: propMatchState.alignPosition,
        alignRotation: propMatchState.alignRotation,
        scaleBiasPct: propMatchState.scaleBiasPct,
      }
    );
    propMatchState.calcResult = res;

    if (banner) {
      const mLabel =
        res.usedMetric === 'head'
          ? 'Cabeça'
          : res.usedMetric === 'shoulders'
          ? 'Ombros'
          : 'Equilibrado (65/35)';
      const fallbackTxt = res.fellBackToHead ? ' (sem ombros → usado cabeça)' : '';
      banner.textContent = `Métrica: ${mLabel}${fallbackTxt} • Escala: ${Math.round(res.scale * 100)}% • Rotação: ${res.rotation > 0 ? '+' : ''}${res.rotation.toFixed(1)}°`;
    }
    if (btnApply) btnApply.disabled = false;
  }

  async function runPropMatchAnalysis() {
    if (!FaceSeg || !state.img1Canvas || !state.img2) return;
    const token = ++propMatchState.runToken;
    const btnApply = /** @type {HTMLButtonElement | null} */ (document.getElementById('btnPmApply'));
    if (btnApply) btnApply.disabled = true;
    setPropMatchOverlay(true, 'Medindo cabeça e ombros na imagem1...', false);

    try {
      // Run sequentially so only one lightweight segmentation payload lives in memory at a time
      const cat1 = await FaceSeg.segmentImageCategories(state.img1Canvas, (msg) => {
        if (token === propMatchState.runToken && propMatchState.open) {
          setPropMatchOverlay(true, `imagem1: ${msg}`, false);
        }
      });
      if (token !== propMatchState.runToken || !propMatchState.open) return;

      const m1 = FaceSeg.measureHeadAndShoulders(
        cat1,
        state.img1Canvas.width,
        state.img1Canvas.height
      );

      setPropMatchOverlay(true, 'Medindo cabeça e ombros na imagem2...', false);
      const cat2 = await FaceSeg.segmentImageCategories(state.img2.img, (msg) => {
        if (token === propMatchState.runToken && propMatchState.open) {
          setPropMatchOverlay(true, `imagem2: ${msg}`, false);
        }
      });
      if (token !== propMatchState.runToken || !propMatchState.open) return;

      const m2 = FaceSeg.measureHeadAndShoulders(cat2, state.img2.width, state.img2.height);

      propMatchState.m1 = m1;
      propMatchState.m2 = m2;
      propMatchState.m1ForCanvas = state.img1Canvas;
      propMatchState.m2ForImg = state.img2;

      const c1 = /** @type {HTMLCanvasElement | null} */ (document.getElementById('canvasPropImg1'));
      const c2 = /** @type {HTMLCanvasElement | null} */ (document.getElementById('canvasPropImg2'));
      if (c1) FaceSeg.renderProportionOverlay(c1, state.img1Canvas, m1);
      if (c2) FaceSeg.renderProportionOverlay(c2, state.img2.img, m2);

      setPropMatchOverlay(false, '', false);
      updatePropMatchStatsLabels();
      updatePropMatchCalc();
    } catch (err) {
      if (token !== propMatchState.runToken || !propMatchState.open) return;
      const errMsg =
        'Falha ao carregar MediaPipe. Verifique sua conexão na 1ª utilização e clique em "Reanalisar".';
      setPropMatchOverlay(true, errMsg, true);
      const banner = document.getElementById('pmResultBanner');
      if (banner) banner.textContent = (err && err.message) ? `Erro: ${err.message}` : errMsg;
      if (btnApply) btnApply.disabled = true;
    }
  }

  function openPropMatchModal() {
    if (!state.img1Canvas || !state.img2) {
      showToast('Carregue imagem1 e imagem2 antes de medir proporções.', true);
      return;
    }
    if (!FaceSeg) {
      showToast('Módulo de detecção IA indisponível.', true);
      return;
    }
    propMatchState.open = true;
    syncPropMatchControlsUI();
    modalPropMatch?.classList.add('open');

    if (
      propMatchState.m1 &&
      propMatchState.m2 &&
      propMatchState.m1ForCanvas === state.img1Canvas &&
      propMatchState.m2ForImg === state.img2
    ) {
      const c1 = /** @type {HTMLCanvasElement | null} */ (document.getElementById('canvasPropImg1'));
      const c2 = /** @type {HTMLCanvasElement | null} */ (document.getElementById('canvasPropImg2'));
      if (c1) FaceSeg.renderProportionOverlay(c1, state.img1Canvas, propMatchState.m1);
      if (c2) FaceSeg.renderProportionOverlay(c2, state.img2.img, propMatchState.m2);
      setPropMatchOverlay(false, '', false);
      updatePropMatchStatsLabels();
      updatePropMatchCalc();
    } else {
      runPropMatchAnalysis();
    }
  }

  function closePropMatchModal() {
    propMatchState.open = false;
    modalPropMatch?.classList.remove('open');
    clearPropMatchCache();
  }

  function applyPropMatchTransform() {
    if (!propMatchState.calcResult || !state.img2) return;
    const res = propMatchState.calcResult;
    state.img2Transform = {
      x: propMatchState.alignPosition ? res.x : state.img2Transform.x,
      y: propMatchState.alignPosition ? res.y : state.img2Transform.y,
      scale: res.scale,
      rotation: propMatchState.alignRotation ? res.rotation : state.img2Transform.rotation || 0,
    };
    state.step2View = 'align';
    recomputeStep2Outputs();
    closePropMatchModal();
    syncAllUI();
    scheduleAutoSaveProject(500);
    showToast(
      `📐 Proporção aplicada! Escala ${Math.round(res.scale * 100)}% • Rotação ${res.rotation > 0 ? '+' : ''}${res.rotation.toFixed(1)}°`
    );
  }

  function initPropMatchModal() {
    const btnClose = document.getElementById('btnClosePropMatch');
    const btnCancel = document.getElementById('btnPmCancel');
    const btnRetry = document.getElementById('btnPmRetry');
    const btnApply = document.getElementById('btnPmApply');
    const metricGrid = document.getElementById('pmMetricGrid');
    const chkPos = /** @type {HTMLInputElement | null} */ (document.getElementById('chkPmAlignPos'));
    const chkRot = /** @type {HTMLInputElement | null} */ (document.getElementById('chkPmAlignRot'));
    const rngBias = /** @type {HTMLInputElement | null} */ (document.getElementById('rngPmBias'));

    btnClose?.addEventListener('click', closePropMatchModal);
    btnCancel?.addEventListener('click', closePropMatchModal);
    modalPropMatch?.addEventListener('click', (e) => {
      if (e.target === modalPropMatch) closePropMatchModal();
    });

    btnRetry?.addEventListener('click', () => {
      propMatchState.m1 = null;
      propMatchState.m2 = null;
      runPropMatchAnalysis();
    });

    btnApply?.addEventListener('click', applyPropMatchTransform);

    metricGrid?.querySelectorAll('.fd-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const m = btn.getAttribute('data-pm-metric');
        if (m === 'head' || m === 'balanced' || m === 'shoulders') {
          propMatchState.metric = m;
          syncPropMatchControlsUI();
          updatePropMatchCalc();
        }
      });
    });

    chkPos?.addEventListener('change', () => {
      propMatchState.alignPosition = !!chkPos.checked;
      updatePropMatchCalc();
    });

    chkRot?.addEventListener('change', () => {
      propMatchState.alignRotation = !!chkRot.checked;
      updatePropMatchCalc();
    });

    rngBias?.addEventListener('input', () => {
      propMatchState.scaleBiasPct = Number(rngBias.value) || 0;
      const valEl = document.getElementById('valPmBias');
      if (valEl) {
        valEl.textContent = `${propMatchState.scaleBiasPct > 0 ? '+' : ''}${propMatchState.scaleBiasPct}%`;
      }
      updatePropMatchCalc();
    });
  }

  // ===========================================================================
  // Modal: Alinhar por Landmarks 3D (MediaPipe Face Landmarker)
  // ===========================================================================
  const modalLandmarks3D = /** @type {HTMLElement | null} */ (
    document.getElementById('modalLandmarks3D')
  );

  const lm3dState = {
    open: false,
    flipX: false,
    /** @type {any} */
    lm1: null,
    /** @type {any} */
    lm2: null,
    /** @type {HTMLCanvasElement | null} */
    lm1ForCanvas: null,
    /** @type {LoadedImage | null} */
    lm2ForImg: null,
    /** @type {any} */
    calcResult: null,
    runToken: 0,
  };

  function clearLm3dCache() {
    lm3dState.runToken++;
    lm3dState.lm1 = null;
    lm3dState.lm2 = null;
    lm3dState.lm1ForCanvas = null;
    lm3dState.lm2ForImg = null;
    lm3dState.calcResult = null;
    const c1 = /** @type {HTMLCanvasElement | null} */ (document.getElementById('canvasLmImg1'));
    const c2 = /** @type {HTMLCanvasElement | null} */ (document.getElementById('canvasLmImg2'));
    if (c1) {
      c1.width = 1;
      c1.height = 1;
    }
    if (c2) {
      c2.width = 1;
      c2.height = 1;
    }
  }

  function setLm3dOverlay(show, text = '', isError = false) {
    const ov = document.getElementById('pmLmOverlay');
    const txt = document.getElementById('pmLmStatusText');
    if (!ov || !txt) return;
    txt.textContent = text;
    ov.classList.toggle('hidden', !show);
    ov.classList.toggle('is-error', isError);
  }

  function updateLm3dStatsAndPreview() {
    const b1 = document.getElementById('badgeLmImg1');
    const s1 = document.getElementById('statsLmImg1');
    const b2 = document.getElementById('badgeLmImg2');
    const s2 = document.getElementById('statsLmImg2');

    const fmtLm = (lm, bEl, sEl, badgeCls, isFlipped) => {
      if (!bEl || !sEl) return;
      if (!lm || !lm.hasFace) {
        bEl.className = 'badge amber';
        bEl.textContent = 'Sem rosto';
        sEl.textContent = 'Rosto não detectado';
        return;
      }
      const p = lm.pose || { yaw: 0, pitch: 0, roll: 0 };
      const yaw = isFlipped ? -p.yaw : p.yaw;
      const roll = isFlipped ? -p.roll : p.roll;
      bEl.className = `badge ${badgeCls}`;
      bEl.textContent = `Yaw ${yaw > 0 ? '+' : ''}${yaw}°`;
      sEl.textContent = `Yaw ${yaw}° • Pitch ${p.pitch}° • Roll ${roll}°`;
    };

    fmtLm(lm3dState.lm1, b1, s1, 'cyan', false);
    fmtLm(lm3dState.lm2, b2, s2, 'emerald', lm3dState.flipX);

    const c1 = /** @type {HTMLCanvasElement | null} */ (document.getElementById('canvasLmImg1'));
    const c2 = /** @type {HTMLCanvasElement | null} */ (document.getElementById('canvasLmImg2'));
    if (FaceSeg && c1 && state.img1Canvas) {
      FaceSeg.renderLandmarks3DOverlay(c1, state.img1Canvas, lm3dState.lm1, false);
    }
    if (FaceSeg && c2 && state.img2) {
      FaceSeg.renderLandmarks3DOverlay(c2, state.img2.img, lm3dState.lm2, lm3dState.flipX);
    }
  }

  function updateLm3dCalc() {
    const poseBanner = document.getElementById('lmPoseBanner');
    const resBanner = document.getElementById('lmResultBanner');
    const btnSuggest = document.getElementById('btnLmFlipSuggest');
    const btnApply = /** @type {HTMLButtonElement | null} */ (document.getElementById('btnLmApply'));
    const chkFlip = /** @type {HTMLInputElement | null} */ (document.getElementById('chkLmFlipX'));
    if (chkFlip) chkFlip.checked = lm3dState.flipX;

    const lm1 = lm3dState.lm1;
    const lm2 = lm3dState.lm2;
    if (!FaceSeg || !state.img1Canvas || !state.img2 || !lm1 || !lm2 || !lm1.hasFace || !lm2.hasFace) {
      lm3dState.calcResult = null;
      if (btnSuggest) btnSuggest.style.display = 'none';
      if (poseBanner) {
        poseBanner.className = 'fd-summary-line';
        poseBanner.textContent =
          lm1 && lm2 && (!lm1.hasFace || !lm2.hasFace)
            ? 'Rosto não detectado em uma das imagens. Use 🎯 Alinhar Olhos ou ajuste manual.'
            : 'Aguardando análise de pose 3D...';
      }
      if (resBanner) resBanner.textContent = 'Escala • Rotação • Translação';
      if (btnApply) btnApply.disabled = true;
      return;
    }

    const res = FaceSeg.computeLandmark3DAlignTransform(
      lm1,
      lm2,
      state.img2.width,
      state.img2.height,
      state.img1Canvas.width,
      state.img1Canvas.height,
      { flipX: lm3dState.flipX }
    );
    lm3dState.calcResult = res;

    if (poseBanner) {
      poseBanner.className = `fd-summary-line lm-pose-${res.compatibility}`;
      poseBanner.textContent = res.compatMessage + (Number.isFinite(res.fitErrorPx)
        ? ` · Concordância geométrica ${Math.round(res.fitConfidence * 100)}% · erro ${res.fitErrorPx.toFixed(1)} px. Confira o encaixe; ajuste pelos olhos se necessário.` : '');
    }
    if (btnSuggest) {
      btnSuggest.style.display = res.suggestFlipX ? '' : 'none';
    }
    if (resBanner) {
      resBanner.textContent = `Escala: ${Math.round(res.scale * 100)}% • Rotação: ${res.rotation > 0 ? '+' : ''}${res.rotation.toFixed(1)}° • Pos: (${res.x}, ${res.y})${res.flipX ? ' • ⇆ Flip X' : ''}`;
    }
    if (btnApply) btnApply.disabled = false;
  }

  async function runLm3dAnalysis() {
    if (!FaceSeg || !state.img1Canvas || !state.img2) return;
    const token = ++lm3dState.runToken;
    const btnApply = /** @type {HTMLButtonElement | null} */ (document.getElementById('btnLmApply'));
    if (btnApply) btnApply.disabled = true;
    setLm3dOverlay(true, 'Analisando landmarks 3D na imagem1...', false);

    try {
      const lm1 = await FaceSeg.detectFaceLandmarks3D(state.img1Canvas, (msg) => {
        if (token === lm3dState.runToken && lm3dState.open) setLm3dOverlay(true, `imagem1: ${msg}`, false);
      });
      if (token !== lm3dState.runToken || !lm3dState.open) return;

      setLm3dOverlay(true, 'Analisando landmarks 3D na imagem2...', false);
      const lm2 = await FaceSeg.detectFaceLandmarks3D(state.img2.img, (msg) => {
        if (token === lm3dState.runToken && lm3dState.open) setLm3dOverlay(true, `imagem2: ${msg}`, false);
      });
      if (token !== lm3dState.runToken || !lm3dState.open) return;

      lm3dState.lm1 = lm1;
      lm3dState.lm2 = lm2;
      lm3dState.lm1ForCanvas = state.img1Canvas;
      lm3dState.lm2ForImg = state.img2;
      setLm3dOverlay(false, '', false);
      updateLm3dStatsAndPreview();
      updateLm3dCalc();
    } catch (err) {
      if (token !== lm3dState.runToken || !lm3dState.open) return;
      const errMsg =
        'Não foi possível carregar Face Landmarker 3D. Verifique sua conexão e clique em "Reanalisar".';
      setLm3dOverlay(true, errMsg, true);
      const resBanner = document.getElementById('lmResultBanner');
      if (resBanner) resBanner.textContent = (err && err.message) ? `Erro: ${err.message}` : errMsg;
      if (btnApply) btnApply.disabled = true;
    }
  }

  function openLm3dModal() {
    if (!state.img1Canvas || !state.img2) {
      showToast('Carregue imagem1 e imagem2 antes de alinhar por Landmarks 3D.', true);
      return;
    }
    if (!FaceSeg) {
      showToast('Módulo de Landmarks 3D indisponível.', true);
      return;
    }
    lm3dState.open = true;
    lm3dState.flipX = !!state.img2Transform.flipX;
    modalLandmarks3D?.classList.add('open');

    if (
      lm3dState.lm1 &&
      lm3dState.lm2 &&
      lm3dState.lm1ForCanvas === state.img1Canvas &&
      lm3dState.lm2ForImg === state.img2
    ) {
      setLm3dOverlay(false, '', false);
      updateLm3dStatsAndPreview();
      updateLm3dCalc();
    } else {
      runLm3dAnalysis();
    }
  }

  function closeLm3dModal() {
    lm3dState.open = false;
    modalLandmarks3D?.classList.remove('open');
    clearLm3dCache();
  }

  function applyLm3dTransform() {
    if (!lm3dState.calcResult || !state.img2) return;
    const { scale, rotation, x, y, flipX } = lm3dState.calcResult;
    state.img2Transform = { x, y, scale, rotation, flipX };
    state.step2View = 'align';
    recomputeStep2Outputs();
    closeLm3dModal();
    syncAllUI();
    scheduleAutoSaveProject(500);
    showToast(
      `🧬 Landmarks 3D aplicados! Escala ${Math.round(scale * 100)}% • Rot ${rotation.toFixed(1)}°${flipX ? ' • ⇆ Flip X' : ''}`
    );
  }

  function initLm3dModal() {
    const btnClose = document.getElementById('btnCloseLm3d');
    const btnCancel = document.getElementById('btnLmCancel');
    const btnRetry = document.getElementById('btnLmRetry');
    const btnApply = document.getElementById('btnLmApply');
    const chkFlip = /** @type {HTMLInputElement | null} */ (document.getElementById('chkLmFlipX'));
    const btnSuggest = document.getElementById('btnLmFlipSuggest');

    btnClose?.addEventListener('click', closeLm3dModal);
    btnCancel?.addEventListener('click', closeLm3dModal);
    modalLandmarks3D?.addEventListener('click', (e) => {
      if (e.target === modalLandmarks3D) closeLm3dModal();
    });

    btnRetry?.addEventListener('click', () => {
      lm3dState.lm1 = null;
      lm3dState.lm2 = null;
      runLm3dAnalysis();
    });

    btnApply?.addEventListener('click', applyLm3dTransform);

    chkFlip?.addEventListener('change', () => {
      lm3dState.flipX = !!chkFlip.checked;
      updateLm3dStatsAndPreview();
      updateLm3dCalc();
    });

    btnSuggest?.addEventListener('click', () => {
      lm3dState.flipX = true;
      updateLm3dStatsAndPreview();
      updateLm3dCalc();
    });
  }

  // ===========================================================================
  // Modal: Alinhamento por Olhos (Calibrador IPD)
  // ===========================================================================
  const modalEyeCalibrate = /** @type {HTMLElement | null} */ (
    document.getElementById('modalEyeCalibrate')
  );
  const canvasEyeImg1 = /** @type {HTMLCanvasElement | null} */ (
    document.getElementById('canvasEyeImg1')
  );
  const canvasEyeImg2 = /** @type {HTMLCanvasElement | null} */ (
    document.getElementById('canvasEyeImg2')
  );

  let eyeCalibState = {
    /** @type {Point | null} */
    p1L: null,
    /** @type {Point | null} */
    p1R: null,
    /** @type {Point | null} */
    p2L: null,
    /** @type {Point | null} */
    p2R: null,
    calcResult: null,
  };

  function openEyeCalibrateModal() {
    if (!state.img1Canvas || !state.img2) {
      showToast('Importe ou cole a imagem2 antes de alinhar por olhos.', true);
      return;
    }
    renderEyeCalibCanvases();
    updateEyeCalibUI();
    modalEyeCalibrate?.classList.add('open');
  }

  function closeEyeCalibrateModal() {
    modalEyeCalibrate?.classList.remove('open');
  }

  function resetEyePoints() {
    eyeCalibState.p1L = null;
    eyeCalibState.p1R = null;
    eyeCalibState.p2L = null;
    eyeCalibState.p2R = null;
    eyeCalibState.calcResult = null;
    renderEyeCalibCanvases();
    updateEyeCalibUI();
  }

  function renderEyeCalibCanvases() {
    if (canvasEyeImg1 && state.img1Canvas) {
      const c = canvasEyeImg1;
      c.width = state.img1Canvas.width;
      c.height = state.img1Canvas.height;
      const ctx = c.getContext('2d');
      if (ctx) {
        ctx.drawImage(state.img1Canvas, 0, 0);
        drawEyePins(ctx, eyeCalibState.p1L, eyeCalibState.p1R, '#38bdf8', 'L1', 'R1');
      }
    }

    if (canvasEyeImg2 && state.img2) {
      const c = canvasEyeImg2;
      c.width = state.img2.width;
      c.height = state.img2.height;
      const ctx = c.getContext('2d');
      if (ctx) {
        ctx.drawImage(state.img2.img, 0, 0);
        drawEyePins(ctx, eyeCalibState.p2L, eyeCalibState.p2R, '#f59e0b', 'L2', 'R2');
      }
    }
  }

  function drawEyePins(ctx, pL, pR, color, labelL, labelR) {
    ctx.save();
    const minDim = Math.min(ctx.canvas.width || 600, ctx.canvas.height || 600);
    const pinR = Math.max(11, Math.round(minDim * 0.022));
    const cross = Math.round(pinR * 0.65);
    const strokeW = Math.max(3, Math.round(pinR * 0.28));

    if (pL && pR) {
      ctx.strokeStyle = color;
      ctx.lineWidth = strokeW;
      ctx.setLineDash([pinR * 0.75, pinR * 0.55]);
      ctx.beginPath();
      ctx.moveTo(pL.x, pL.y);
      ctx.lineTo(pR.x, pR.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    const drawPin = (p, label) => {
      if (!p) return;
      ctx.fillStyle = '#0f172a';
      ctx.strokeStyle = color;
      ctx.lineWidth = strokeW;
      ctx.beginPath();
      ctx.arc(p.x, p.y, pinR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = Math.max(2, Math.round(strokeW * 0.6));
      ctx.beginPath();
      ctx.moveTo(p.x - cross, p.y);
      ctx.lineTo(p.x + cross, p.y);
      ctx.moveTo(p.x, p.y - cross);
      ctx.lineTo(p.x, p.y + cross);
      ctx.stroke();

      ctx.fillStyle = color;
      ctx.font = `bold ${Math.max(12, Math.round(pinR * 1.1))}px system-ui, sans-serif`;
      ctx.fillText(label, p.x + pinR + 4, p.y + Math.round(pinR * 0.35));
    };

    drawPin(pL, labelL);
    drawPin(pR, labelR);
    ctx.restore();
  }

  function updateEyeCalibUI() {
    const badge1 = document.getElementById('badgeEyeImg1');
    const badge2 = document.getElementById('badgeEyeImg2');
    const stats1 = document.getElementById('statsEyeImg1');
    const stats2 = document.getElementById('statsEyeImg2');
    const banner = document.getElementById('eyeCalcStatus');
    const btnApply = /** @type {HTMLButtonElement | null} */ (
      document.getElementById('btnEyeApply')
    );

    if (badge1 && stats1) {
      if (!eyeCalibState.p1L) {
        badge1.className = 'badge cyan';
        badge1.textContent = 'Clique Olho Esquerdo';
        stats1.textContent = 'IPD: —';
      } else if (!eyeCalibState.p1R) {
        badge1.className = 'badge amber';
        badge1.textContent = 'Clique Olho Direito';
        stats1.textContent = 'Marcado Olho Esquerdo...';
      } else {
        const ipd1 = Math.round(Geo.dist(eyeCalibState.p1L, eyeCalibState.p1R));
        badge1.className = 'badge emerald';
        badge1.textContent = '✓ 2 Olhos Marcados';
        stats1.textContent = `IPD: ${ipd1} px`;
      }
    }

    if (badge2 && stats2) {
      if (!eyeCalibState.p2L) {
        badge2.className = 'badge';
        badge2.textContent = 'Clique Olho Esquerdo';
        stats2.textContent = 'IPD: —';
      } else if (!eyeCalibState.p2R) {
        badge2.className = 'badge amber';
        badge2.textContent = 'Clique Olho Direito';
        stats2.textContent = 'Marcado Olho Esquerdo...';
      } else {
        const ipd2 = Math.round(Geo.dist(eyeCalibState.p2L, eyeCalibState.p2R));
        badge2.className = 'badge emerald';
        badge2.textContent = '✓ 2 Olhos Marcados';
        stats2.textContent = `IPD: ${ipd2} px`;
      }
    }

    const ready = eyeCalibState.p1L && eyeCalibState.p1R && eyeCalibState.p2L && eyeCalibState.p2R;
    if (ready && state.img1Canvas && state.img2) {
      const res = Geo.computeSimilarityTransformFromEyes(
        eyeCalibState.p1L,
        eyeCalibState.p1R,
        eyeCalibState.p2L,
        eyeCalibState.p2R,
        state.img2.width,
        state.img2.height,
        state.img1Canvas.width,
        state.img1Canvas.height
      );
      eyeCalibState.calcResult = res;
      if (banner) {
        banner.textContent = `✨ IPD Base: ${res.ipd1}px | IPD Ref: ${res.ipd2}px | Escala: ${Math.round(res.scale * 100)}% | Rotação: ${res.rotation > 0 ? '+' : ''}${res.rotation.toFixed(1)}° | Translação: (${res.x}, ${res.y})`;
      }
      if (btnApply) btnApply.disabled = false;
    } else {
      eyeCalibState.calcResult = null;
      if (banner) {
        banner.textContent = 'Posicione os 2 olhos na imagem1 e os 2 olhos na imagem2';
      }
      if (btnApply) btnApply.disabled = true;
    }
  }

  function handleEyeCanvasClick(which, e) {
    const canvas = which === 1 ? canvasEyeImg1 : canvasEyeImg2;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    const x = Math.round((e.clientX - rect.left) * scaleX);
    const y = Math.round((e.clientY - rect.top) * scaleY);
    const pt = { x, y };

    if (which === 1) {
      if (!eyeCalibState.p1L || (eyeCalibState.p1L && eyeCalibState.p1R)) {
        eyeCalibState.p1L = pt;
        eyeCalibState.p1R = null;
      } else {
        eyeCalibState.p1R = pt;
      }
    } else {
      if (!eyeCalibState.p2L || (eyeCalibState.p2L && eyeCalibState.p2R)) {
        eyeCalibState.p2L = pt;
        eyeCalibState.p2R = null;
      } else {
        eyeCalibState.p2R = pt;
      }
    }

    renderEyeCalibCanvases();
    updateEyeCalibUI();
  }

  function initEyeCalibrateModal() {
    const btnClose = document.getElementById('btnCloseEyeModal');
    const btnCancel = document.getElementById('btnEyeCancel');
    const btnReset = document.getElementById('btnEyeResetPoints');
    const btnApply = document.getElementById('btnEyeApply');

    btnClose?.addEventListener('click', closeEyeCalibrateModal);
    btnCancel?.addEventListener('click', closeEyeCalibrateModal);
    btnReset?.addEventListener('click', resetEyePoints);

    modalEyeCalibrate?.addEventListener('click', (e) => {
      if (e.target === modalEyeCalibrate) closeEyeCalibrateModal();
    });

    canvasEyeImg1?.addEventListener('click', (e) => handleEyeCanvasClick(1, e));
    canvasEyeImg2?.addEventListener('click', (e) => handleEyeCanvasClick(2, e));

    btnApply?.addEventListener('click', () => {
      if (!eyeCalibState.calcResult) return;
      const { scale, rotation, x, y } = eyeCalibState.calcResult;
      state.img2Transform = { x, y, scale, rotation };
      state.step2View = 'align';
      recomputeStep2Outputs();
      syncAllUI();
      closeEyeCalibrateModal();
      showToast(
        `🎯 Alinhamento por olhos aplicado: Escala ${Math.round(scale * 100)}%, Rotação ${rotation.toFixed(1)}°!`
      );
    });

    // Global keyboard hotkeys for Step 2
    window.addEventListener('keydown', (e) => {
      const tag = (e.target && /** @type {HTMLElement} */ (e.target).tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if (e.code === 'KeyF' && !state.flickerActive && (state.activeStep === 2 || state.activeStep === 5 || state.activeStep === 5.5 || state.activeStep === 6)) {
        state.flickerActive = true;
        syncViewportScene();
      } else if (state.activeStep === 2) {
        if (e.key === '[') {
          state.img2Transform.rotation =
            Math.round(((state.img2Transform.rotation || 0) - 1) * 10) / 10;
          recomputeStep2Outputs();
          syncViewportScene();
          updateSidebarLiveValues();
        } else if (e.key === ']') {
          state.img2Transform.rotation =
            Math.round(((state.img2Transform.rotation || 0) + 1) * 10) / 10;
          recomputeStep2Outputs();
          syncViewportScene();
          updateSidebarLiveValues();
        }
      }
    });

    window.addEventListener('keyup', (e) => {
      if (e.code === 'KeyF' && state.flickerActive) {
        state.flickerActive = false;
        syncViewportScene();
      }
    });
  }

  // ===========================================================================
  // Themes, Settings & Disk-Persisted History (IndexedDB)
  // ===========================================================================

  /** @type {string[]} */
  let historyObjectUrls = [];
  function revokeHistoryObjectUrls() {
    while (historyObjectUrls.length > 0) {
      const u = historyObjectUrls.pop();
      if (u) {
        try {
          URL.revokeObjectURL(u);
        } catch (_) {}
      }
    }
  }

  function applyTheme(themeId, persist = false) {
    const chosen = THEMES.find((t) => t.id === themeId) || THEMES[0];
    state.appSettings.theme = chosen.id;
    document.documentElement.setAttribute('data-theme', chosen.id);
    if (metaThemeColor) {
      metaThemeColor.setAttribute('content', chosen.themeColor);
    }
    try {
      localStorage.setItem('sm_theme', chosen.id);
    } catch (_) {}
    viewport._gridPattern = null;
    viewport.requestRender();
    if (persist && Storage) {
      Storage.saveSettings(state.appSettings).catch(() => {});
    }
  }

  function setActiveView(view) {
    state.activeView = view;
    if (workspaceStudio) workspaceStudio.hidden = view !== 'studio';
    if (viewHistory) viewHistory.hidden = view !== 'history';
    if (viewSettings) viewSettings.hidden = view !== 'settings';

    btnViewStudio?.classList.toggle('active', view === 'studio');
    btnViewHistory?.classList.toggle('active', view === 'history');
    btnViewSettings?.classList.toggle('active', view === 'settings');

    if (view !== 'history') {
      revokeHistoryObjectUrls();
    }
    if (view === 'history') {
      renderHistoryView();
    } else if (view === 'settings') {
      renderSettingsView();
    } else {
      requestAnimationFrame(() => {
        viewport._syncCanvasSize();
        viewport.requestRender();
      });
    }
  }

  /**
   * Returns iOS-safe `{ data: ArrayBuffer, type }` bytes for a LoadedImage without allocating
   * temp canvases whenever original bytes were already captured during import.
   * @param {LoadedImage} loaded
   * @returns {Promise<{ data: ArrayBuffer, type: string } | null>}
   */
  async function loadedToStoredBytesCached(loaded) {
    if (!loaded || !loaded.img || !Storage) return null;
    if (loaded._diskBytes && loaded._diskBytes.data && loaded._diskBytes.data.byteLength > 0) {
      return loaded._diskBytes;
    }
    if (loaded._cachedBlob && loaded._cachedBlob.size > 0) {
      const bytes = await Storage.blobToStoredBytes(loaded._cachedBlob);
      if (bytes) {
        loaded._diskBytes = bytes;
        return bytes;
      }
    }
    const tmp =
      loaded.img instanceof HTMLCanvasElement ? loaded.img : Ops.sourceToCanvas(loaded.img);
    const encodeType = 'image/png';
    const bytes = await Storage.canvasToStoredBytes(tmp, encodeType, 0.93);
    if (tmp !== loaded.img) {
      Ops.releaseCanvas(tmp);
    }
    if (bytes) loaded._diskBytes = bytes;
    return bytes;
  }

  function attachOriginalBytes(loaded, bytes, size) {
    loaded._originalBytes = bytes || loaded._diskBytes;
    loaded._origWidth = size?.width || loaded.width;
    loaded._origHeight = size?.height || loaded.height;
    loaded._wasDownscaled = loaded._origWidth !== loaded.width || loaded._origHeight !== loaded.height;
  }

  /** Reads exact masks, including the binary PNG format used by older projects. */
  async function loadStoredMask(record, legacyEntry, w, h) {
    if (record) return Storage.decodeMask(record, w, h);
    const blob = Storage.storedToBlob(legacyEntry, 'image/png');
    if (!blob || !blob.size) return null;
    const loaded = await Ops.loadImageFromBlob(blob, 'mask.png');
    if (loaded.width !== w || loaded.height !== h) {
      throw new Error('Máscara salva incompatível com as dimensões da imagem.');
    }
    const canvas = Ops.sourceToCanvas(loaded.img);
    try {
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('Não foi possível ler a máscara salva.');
      const pixels = ctx.getImageData(0, 0, w, h).data;
      const mask = new Uint8Array(w * h);
      for (let i = 0; i < mask.length; i++) mask[i] = pixels[i * 4] >= 128 ? 1 : 0;
      return mask;
    } finally {
      Ops.releaseCanvas(canvas);
    }
  }

  let _autoSaveTimer = 0;
  let _saveInFlight = false;
  let _savePending = false;
  let _savePendingSilent = true;
  let _saveCompletion = Promise.resolve(true);
  let _projectOpening = false;
  let _projectLoading = false;

  function scheduleAutoSaveProject(delayMs = 500) {
    if (_projectLoading || !state.appSettings.autoSaveHistory || !state.img1Canvas || !Storage) return;
    clearTimeout(_autoSaveTimer);
    _autoSaveTimer = window.setTimeout(() => {
      saveCurrentProjectToDisk(true).catch(() => {});
    }, Math.max(0, delayMs));
  }

  function saveCurrentProjectToDisk(silent = true) {
    if (_projectLoading) return Promise.resolve(false);
    _savePending = true;
    _savePendingSilent = _savePendingSilent && silent;
    if (_saveInFlight) return _saveCompletion;
    _saveInFlight = true;
    _saveCompletion = (async () => {
      let result = false;
      try {
        do {
          const nextSilent = _savePendingSilent;
          _savePending = false;
          _savePendingSilent = true;
          result = await persistProjectSnapshot(nextSilent);
        } while (_savePending);
        return result;
      } finally { _saveInFlight = false; }
    })();
    return _saveCompletion;
  }

  async function persistProjectSnapshot(silent = true) {
    if (!Storage || !state.img1Canvas || !state.img1) {
      if (!silent) showToast('Importe pelo menos a imagem1 antes de salvar no histórico.', true);
      return false;
    }
    const started = performance.now();
    try {
      const isCompleted = !!(
        state.imgPostCanvas ||
        state.imgFinalCanvas ||
        (state.imgRefined && state.faceMask1)
      );
      const status = isCompleted ? 'completed' : 'in_progress';

      // Do not export a stale downstream result after changing an earlier stage.
      const finalTarget =
        (!dirtySteps[6] && !_step5DraggingPreview && !_step55DraggingPreview && !_step6DraggingPreview && state.imgPostCanvas) ||
        (!dirtySteps[5.5] && !_step5DraggingPreview && !_step55DraggingPreview && state.imgDetailsCanvas) ||
        (!dirtySteps[5] && !_step5DraggingPreview && state.imgFinalCanvas) || null;
      const thumbSrc =
        finalTarget ||
        (!dirtySteps[3] && state.imgMergeCanvas) ||
        state.face1Canvas ||
        state.img1Canvas;

      // Capture authoritative inputs before the first await. Editing can continue during encoding.
      const source1 = state.img1;
      const source2 = state.img2;
      const sourceRefined = state.imgRefined;
      const savedRevision = pipeline.revision;
      const width = state.img1Canvas.width;
      const height = state.img1Canvas.height;
      const mask1Data =
        state.selection1 && state.selection1.type === 'auto-face' && state.rawMask1
          ? Storage.encodeMask(state.rawMask1, width, height, state.maskVersion1)
          : null;
      const customMask2Data =
        state.customSelection2 && state.customSelection2.type === 'auto-face' && state.customRawMask2
          ? Storage.encodeMask(state.customRawMask2, width, height, state.customMaskVersion2)
          : null;
      const restoreMaskData = Storage.encodeMask(state.restoreOrigMask, width, height, state._restoreMaskVersion);

      const metaRecord = {
        id: state.currentProjectId,
        name:
          state.currentProjectName ||
          (state.img1.name ? state.img1.name.replace(/\.[^.]+$/, '') : 'Projeto sem título'),
        status,
        activeStep: state.activeStep,
        createdAt: state.currentProjectCreatedAt || Date.now(),
        updatedAt: Date.now(),
        width: state.img1Canvas.width,
        height: state.img1Canvas.height,
        thumbBlob: null,
        meta: {
          version: 4,
          sourceOriginalSizes: {
            img1: { width: source1._origWidth || width, height: source1._origHeight || height },
            img2: source2 ? { width: source2._origWidth || source2.width, height: source2._origHeight || source2.height } : null,
            imgRefined: sourceRefined ? { width: sourceRefined._origWidth || sourceRefined.width, height: sourceRefined._origHeight || sourceRefined.height } : null,
          },
          selection1: state.selection1,
          faceIsOne1: state.faceIsOne1,
          matchImg2Density: state.matchImg2Density,
          img2Transform: { ...state.img2Transform },
          img2OnionOpacity: state.img2OnionOpacity,
          mergeRegionMode: state.mergeRegionMode,
          skinTransition: state.skinTransition,
          expandPx: state.expandPx,
          customSelection2: state.customSelection2,
          customFaceIsOne2: state.customFaceIsOne2,
          customExtraExpandPx: state.customExtraExpandPx,
          exportCroppedMode: state.exportCroppedMode,
          refinedTargetMode: state.refinedTargetMode,
          refinedTransform: { ...state.refinedTransform },
          refinedOnionOpacity: state.refinedOnionOpacity,
          finalMerge: { ...state.finalMerge },
          detailPolish: { ...state.detailPolish },
          skinPost: { ...state.skinPost },
          skinSamplesFace: state.skinSamplesFace.slice(),
          skinSamplesBody: state.skinSamplesBody.slice(),
          studioSnapshots: state.studioSnapshots ? { ...state.studioSnapshots } : { A: null, B: null, C: null },
          activePresetId: state.activePresetId || null,
          img1Name: state.img1.name || 'imagem1.png',
          img2Name: state.img2 ? state.img2.name : '',
          refinedName: state.imgRefined ? state.imgRefined.name : '',
        },
      };

      // Geometry and sample arrays must describe the same revision as the mask snapshots.
      metaRecord.meta = JSON.parse(JSON.stringify(metaRecord.meta));
      // Sequential image encoding bounds mobile peak memory; derived images can be rebuilt.
      const thumbBytes = await Storage.createThumbnailStoredBytes(thumbSrc, 320);
      const img1Bytes = await loadedToStoredBytesCached(source1);
      const img2Bytes = source2 ? await loadedToStoredBytesCached(source2) : null;
      const imgRefinedBytes = sourceRefined ? await loadedToStoredBytesCached(sourceRefined) : null;
      const finalBytes =
        finalTarget && savedRevision === pipeline.revision && finalTarget.width === width && finalTarget.height === height &&
        [state.imgPostCanvas, state.imgDetailsCanvas, state.imgFinalCanvas].includes(finalTarget) && !(silent && isLowMemMobile())
          ? await (Storage.canvasToStoredBytesCached || Storage.canvasToStoredBytes)(finalTarget, 'image/png', 1, 0)
          : null;
      const storedMetaRecord = { ...metaRecord, thumbBytes };

      const blobsRecord = {
        id: metaRecord.id,
        img1Bytes,
        img2Bytes,
        imgRefinedBytes,
        img1OriginalBytes: source1._originalBytes || img1Bytes,
        img2OriginalBytes: source2 ? source2._originalBytes || img2Bytes : null,
        imgRefinedOriginalBytes: sourceRefined ? sourceRefined._originalBytes || imgRefinedBytes : null,
        finalBytes,
        mask1Data,
        customMask2Data,
        restoreMaskData,
      };

      await Storage.saveProject(storedMetaRecord, blobsRecord);
      try {
        if (state.currentProjectId === metaRecord.id) {
          localStorage.setItem(ACTIVE_PROJECT_KEY, metaRecord.id);
        }
      } catch (_) {}
      if (!silent) showToast('Projeto salvo no histórico em disco!');
      return true;
    } catch (err) {
      if (!silent) showToast((err && err.message) || 'Erro ao salvar projeto no disco.', true);
      return false;
    } finally {
      Diagnostics.record('project.save', performance.now() - started);
    }
  }

  /**
   * Opens a project saved in IndexedDB (supports both iOS-safe ArrayBuffer records and legacy Blobs).
   * @param {string} id
   * @param {{ autoResume?: boolean, maxStep?: number, safeNotice?: string, skipSave?: boolean }} [opts]
   */
  async function openStoredProject(id, opts = {}) {
    if (!Storage || _projectOpening) return false;
    _projectOpening = true;
    const shell = document.querySelector('.app-shell'), wasInert = shell.inert;
    shell.inert = true;
    const isAuto = !!opts.autoResume;
    try {
      clearTimeout(_autoSaveTimer);
      if (!opts.skipSave && state.img1 && !await saveCurrentProjectToDisk(false)) return false;
      _projectLoading = true;
      const rec = await Storage.loadProject(id);
      if (!rec || !rec.metaRecord || !rec.blobsRecord) {
        if (isAuto) {
          try {
            localStorage.removeItem(ACTIVE_PROJECT_KEY);
          } catch (_) {}
          return false;
        }
        showToast('Não foi possível localizar os arquivos deste projeto.', true);
        return false;
      }

      const { metaRecord, blobsRecord } = rec;
      const m = metaRecord.meta || {};

      const img1Entry = blobsRecord.img1Bytes || blobsRecord.img1Blob;
      const img1Blob = Storage.storedToBlob(img1Entry, 'image/png');
      if (!img1Blob || img1Blob.size <= 0) {
        if (isAuto) {
          try {
            localStorage.removeItem(ACTIVE_PROJECT_KEY);
          } catch (_) {}
          return false;
        }
        showToast(
          'Arquivo da imagem1 ausente ou corrompido (projeto antigo do iOS). Exclua-o no Histórico.',
          true
        );
        return false;
      }

      clearActiveProjectMemory();

      state.currentProjectId = metaRecord.id;
      state.currentProjectName = metaRecord.name || 'Projeto';
      state.currentProjectCreatedAt = metaRecord.createdAt || Date.now();

      const img1Loaded = await Ops.loadImageFromBlob(img1Blob, m.img1Name || 'imagem1.png');
      if (img1Entry && img1Entry.data instanceof ArrayBuffer) {
        img1Loaded._diskBytes = img1Entry;
      }
      state.img1 = img1Loaded;
      attachOriginalBytes(img1Loaded, blobsRecord.img1OriginalBytes, m.sourceOriginalSizes?.img1);
      setStateCanvas('img1Canvas', Ops.sourceToCanvas(img1Loaded.img));

      const W = state.img1Canvas.width;
      const H = state.img1Canvas.height;

      state.selection1 = m.selection1 || null;
      state.faceIsOne1 = m.faceIsOne1 !== undefined ? !!m.faceIsOne1 : true;
      if (state.selection1 && state.selection1.polygon && state.selection1.polygon.length >= 3) {
        state.rawMask1 = Geo.rasterizePolygonMask(state.selection1.polygon, W, H);
      } else {
        state.rawMask1 = await loadStoredMask(
          blobsRecord.mask1Data, blobsRecord.mask1Bytes || blobsRecord.mask1Blob, W, H
        );
      }

      const img2Entry = blobsRecord.img2Bytes || blobsRecord.img2Blob;
      const img2Blob = Storage.storedToBlob(img2Entry, 'image/png');
      if (img2Blob && img2Blob.size > 0) {
        const img2Loaded = await Ops.loadImageFromBlob(img2Blob, m.img2Name || 'imagem2.png');
        if (img2Entry && img2Entry.data instanceof ArrayBuffer) {
          img2Loaded._diskBytes = img2Entry;
        }
        state.img2 = img2Loaded;
        attachOriginalBytes(img2Loaded, blobsRecord.img2OriginalBytes, m.sourceOriginalSizes?.img2);
      }
      state.img2Transform = m.img2Transform
        ? { ...m.img2Transform }
        : { x: 0, y: 0, scale: 1, rotation: 0 };
      state.matchImg2Density = m.matchImg2Density !== undefined ? !!m.matchImg2Density : true;
      state.img2OnionOpacity = m.img2OnionOpacity ?? 0.35;
      state.mergeRegionMode = m.mergeRegionMode || 'expand';
      state.skinTransition = SkinTransition.modeFor(m.skinTransition);
      state.expandPx = m.expandPx ?? 36;
      state.customSelection2 = m.customSelection2 || null;
      state.customFaceIsOne2 = m.customFaceIsOne2 !== undefined ? !!m.customFaceIsOne2 : true;
      state.customExtraExpandPx = m.customExtraExpandPx ?? 0;

      if (
        state.customSelection2 &&
        state.customSelection2.polygon &&
        state.customSelection2.polygon.length >= 3
      ) {
        state.customRawMask2 = Geo.rasterizePolygonMask(state.customSelection2.polygon, W, H);
      } else {
        state.customRawMask2 = await loadStoredMask(blobsRecord.customMask2Data, null, W, H);
      }
      // Distances are derived lazily from the restored mask when an operation needs them.
      state.restoreOrigMask = await loadStoredMask(blobsRecord.restoreMaskData, null, W, H);
      state._restoreMaskVersion++;

      state.exportCroppedMode = !!m.exportCroppedMode;
      state.refinedTargetMode = m.refinedTargetMode || 'full';
      state.refinedTransform = m.refinedTransform
        ? { ...m.refinedTransform }
        : { x: 0, y: 0, scale: 1 };
      state.refinedOnionOpacity = m.refinedOnionOpacity ?? 0.32;

      const refEntry = blobsRecord.imgRefinedBytes || blobsRecord.imgRefinedBlob;
      const refBlob = Storage.storedToBlob(refEntry, 'image/png');
      if (refBlob && refBlob.size > 0) {
        const refLoaded = await Ops.loadImageFromBlob(refBlob, m.refinedName || 'refinada.png');
        if (refEntry && refEntry.data instanceof ArrayBuffer) {
          refLoaded._diskBytes = refEntry;
        }
        state.imgRefined = refLoaded;
        attachOriginalBytes(refLoaded, blobsRecord.imgRefinedOriginalBytes, m.sourceOriginalSizes?.imgRefined);
      }

      if (m.finalMerge) state.finalMerge = { ...state.finalMerge, ...m.finalMerge };
      if (m.detailPolish) state.detailPolish = { ...state.detailPolish, ...m.detailPolish };
      if (m.skinPost) state.skinPost = { ...state.skinPost, ...m.skinPost };
      state.skinSamplesFace = Array.isArray(m.skinSamplesFace) ? m.skinSamplesFace : [];
      state.skinSamplesBody = Array.isArray(m.skinSamplesBody) ? m.skinSamplesBody : [];
      state.studioSnapshots =
        m.studioSnapshots && typeof m.studioSnapshots === 'object'
          ? {
              A: m.studioSnapshots.A || null,
              B: m.studioSnapshots.B || null,
              C: m.studioSnapshots.C || null,
            }
          : { A: null, B: null, C: null };
      state.activePresetId = m.activePresetId || null;
      state.activeSnapshotSlot = null;

      /** @type {1 | 2 | 3 | 4 | 5 | 5.5 | 6} */
      const savedStep =
        metaRecord.activeStep === 5.5 || (metaRecord.activeStep >= 1 && metaRecord.activeStep <= 6)
          ? /** @type {1|2|3|4|5|5.5|6} */ (metaRecord.activeStep)
          : 1;
      /** @type {1 | 2 | 3 | 4 | 5 | 5.5 | 6} */
      const targetStep =
        opts.maxStep && opts.maxStep >= 1 && opts.maxStep <= 6
          ? /** @type {1|2|3|4|5|5.5|6} */ (Math.min(savedStep, opts.maxStep))
          : savedStep;
      state.activeStep = targetStep;
      recomputeStep1Outputs(targetStep >= 3, true);
      await ensureStepComputedAsync(targetStep);
      if (isLowMemMobile()) pruneMemoryForStep(targetStep);

      try {
        localStorage.setItem(ACTIVE_PROJECT_KEY, state.currentProjectId);
      } catch (_) {}

      viewport.setDocumentSize(W, H, true);
      setActiveView('studio');
      syncAllUI();
      showToast(
        opts.safeNotice ||
          (isAuto
            ? 'Projeto em andamento restaurado automaticamente!'
            : `Projeto "${state.currentProjectName}" reaberto do disco!`)
      );
      return true;
    } catch (err) {
      if (isAuto) {
        try {
          localStorage.removeItem(ACTIVE_PROJECT_KEY);
        } catch (_) {}
        return false;
      }
      showToast((err && err.message) || 'Falha ao reabrir projeto.', true);
      return false;
    } finally {
      _projectLoading = _projectOpening = false;
      shell.inert = wasInert || !!document.querySelector('.modal-backdrop.open');
    }
  }

  function formatBytes(bytes) {
    if (!bytes || bytes < 1024) return `${Math.round(bytes || 0)} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  async function renderHistoryView() {
    if (!viewHistory) return;
    revokeHistoryObjectUrls();
    const allProjects = Storage ? await Storage.listProjects() : [];
    const filtered = allProjects.filter((p) => {
      if (state.historyFilter === 'all') return true;
      return p.status === state.historyFilter;
    });

    const inProgCount = allProjects.filter((p) => p.status === 'in_progress').length;
    const compCount = allProjects.filter((p) => p.status === 'completed').length;

    const cardsHtml =
      filtered.length === 0
        ? `<div class="empty-state-box">
            <div style="font-size:26px">🗂️</div>
            <div style="font-weight:700;color:var(--text-main)">Nenhum projeto nesta categoria ainda</div>
            <div style="font-size:12px;max-width:380px">Os projetos em andamento e finalizados são gravados automaticamente no disco (IndexedDB), sem consumir RAM nem cache volátil.</div>
            <button class="btn btn-primary btn-sm" id="btnHistBackStudio">← Voltar ao Estúdio</button>
          </div>`
        : `<div class="history-grid">
            ${filtered
              .map((p) => {
                let thumbUrl = '';
                try {
                  const tBlob = Storage
                    ? Storage.storedToBlob(p.thumbBytes || p.thumbBlob, 'image/jpeg')
                    : p.thumbBlob;
                  if (tBlob && tBlob.size > 0) {
                    thumbUrl = URL.createObjectURL(tBlob);
                    historyObjectUrls.push(thumbUrl);
                  }
                } catch (_) {}
                const dateStr = new Date(p.updatedAt || p.createdAt || Date.now()).toLocaleString(
                  'pt-BR',
                  { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }
                );
                const isCur = p.id === state.currentProjectId && !!state.img1Canvas;
                const badgeText = p.status === 'completed' ? '✓ Finalizado' : `Etapa ${p.activeStep || 1} • Em andamento`;
                return `
                  <article class="history-card ${isCur ? 'current' : ''}">
                    <div class="history-thumb-wrap">
                      ${thumbUrl ? `<img src="${thumbUrl}" alt="${escapeHtml(p.name)}" loading="lazy" />` : '<span style="color:var(--text-muted);font-size:11px">Sem miniatura</span>'}
                      <span class="history-status-badge ${p.status}">${badgeText}</span>
                    </div>
                    <div class="history-card-body">
                      <div class="history-card-name" title="${escapeHtml(p.name)}">${escapeHtml(p.name || 'Projeto')}</div>
                      <div class="history-card-meta">
                        <span>${p.width || '?'}×${p.height || '?'} px</span>
                        <span>${dateStr}</span>
                      </div>
                      <div class="history-card-actions">
                        <button class="btn btn-primary btn-sm" style="flex:1.4" data-hist-open="${escapeHtml(p.id)}">📂 Abrir</button>
                        <button class="btn btn-sm" data-hist-dl="${escapeHtml(p.id)}" title="Baixar / Salvar PNG">⬇</button>
                        <button class="btn btn-sm btn-ghost" data-hist-ren="${escapeHtml(p.id)}" title="Renomear">✎</button>
                        <button class="btn btn-sm btn-ghost" data-hist-del="${escapeHtml(p.id)}" title="Excluir do disco">🗑</button>
                      </div>
                    </div>
                  </article>
                `;
              })
              .join('')}
          </div>`;

    viewHistory.innerHTML = `
      <div class="view-inner">
        <div class="view-header">
          <div>
            <h1 class="view-title">Histórico de Projetos</h1>
            <p class="view-subtitle">Salvos diretamente no disco do dispositivo (IndexedDB) • zero consumo contínuo de RAM</p>
          </div>
          <div class="btn-row">
            ${
              state.img1Canvas
                ? `<button class="btn btn-emerald btn-sm" id="btnHistSaveNow">💾 Salvar Projeto Atual</button>`
                : ''
            }
            <button class="btn btn-sm" id="btnHistToStudio">🎨 Ir ao Estúdio</button>
          </div>
        </div>

        <div class="filter-pills">
          <button class="filter-pill ${state.historyFilter === 'all' ? 'active' : ''}" data-hist-filter="all">Todos (${allProjects.length})</button>
          <button class="filter-pill ${state.historyFilter === 'in_progress' ? 'active' : ''}" data-hist-filter="in_progress">Em andamento (${inProgCount})</button>
          <button class="filter-pill ${state.historyFilter === 'completed' ? 'active' : ''}" data-hist-filter="completed">Finalizados (${compCount})</button>
        </div>

        ${cardsHtml}
      </div>
    `;

    document.getElementById('btnHistToStudio')?.addEventListener('click', () => setActiveView('studio'));
    document.getElementById('btnHistBackStudio')?.addEventListener('click', () => setActiveView('studio'));
    document.getElementById('btnHistSaveNow')?.addEventListener('click', async () => {
      await ensureStepComputedAsync(state.activeStep);
      const ok = await saveCurrentProjectToDisk(false);
      if (ok) renderHistoryView();
    });

    viewHistory.querySelectorAll('[data-hist-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.historyFilter = /** @type {'all' | 'in_progress' | 'completed'} */ (
          btn.getAttribute('data-hist-filter') || 'all'
        );
        renderHistoryView();
      });
    });

    viewHistory.querySelectorAll('[data-hist-open]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-hist-open');
        if (id) openStoredProject(id);
      });
    });

    viewHistory.querySelectorAll('[data-hist-dl]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-hist-dl');
        if (!id || !Storage) return;
        try {
          const rec = await Storage.loadProject(id);
          if (!rec || !rec.blobsRecord) {
            showToast('Projeto não encontrado no disco.', true);
            return;
          }
          const entry =
            rec.blobsRecord.finalBytes ||
            rec.blobsRecord.finalBlob ||
            rec.blobsRecord.img1Bytes ||
            rec.blobsRecord.img1Blob;
          const blob = Storage.storedToBlob(entry, 'image/png');
          if (!blob || blob.size <= 0) {
            showToast('Imagem não encontrada ou corrompida no disco.', true);
            return;
          }
          const loaded = await Ops.loadImageFromBlob(blob, `${rec.metaRecord.name || 'projeto'}.png`);
          const c = Ops.sourceToCanvas(loaded.img);
          await Ops.shareOrDownloadCanvas(c, `${rec.metaRecord.name || 'projeto'}.png`);
          Ops.releaseCanvas(c);
        } catch (err) {
          showToast((err && err.message) || 'Erro ao baixar imagem do histórico.', true);
        }
      });
    });

    viewHistory.querySelectorAll('[data-hist-ren]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-hist-ren');
        if (!id || !Storage) return;
        const nextName = prompt('Novo nome do projeto:');
        if (nextName && nextName.trim()) {
          await Storage.renameProject(id, nextName.trim());
          if (id === state.currentProjectId) state.currentProjectName = nextName.trim();
          renderHistoryView();
        }
      });
    });

    viewHistory.querySelectorAll('[data-hist-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-hist-del');
        if (!id || !Storage) return;
        if (!confirm('Remover este projeto permanentemente do disco?')) return;
        await Storage.deleteProject(id);
        try {
          if (localStorage.getItem(ACTIVE_PROJECT_KEY) === id) {
            localStorage.removeItem(ACTIVE_PROJECT_KEY);
          }
        } catch (_) {}
        renderHistoryView();
        showToast('Projeto removido do disco.');
      });
    });
  }

  async function renderSettingsView() {
    if (!viewSettings) return;
    const est = Storage ? await Storage.estimateStorage() : { supported: false, usage: 0, quota: 0 };
    const pctUsed = est.quota > 0 ? Math.min(100, Math.round((est.usage / est.quota) * 1000) / 10) : 0;
    const cfg = state.appSettings;

    const themeCardsHtml = THEMES.map(
      (t) => `
      <button type="button" class="theme-card ${cfg.theme === t.id ? 'active' : ''}" data-theme-id="${t.id}">
        <span class="theme-swatch">
          <span class="theme-swatch-accent" style="background:linear-gradient(135deg, ${t.accent}, ${t.accent2})"></span>
        </span>
        <div>
          <div class="theme-name">${t.name}</div>
          <div class="theme-sub">${t.sub}</div>
        </div>
      </button>
    `
    ).join('');

    viewSettings.innerHTML = `
      <div class="view-inner">
        <div class="view-header">
          <div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <h1 class="view-title">Configurações &amp; Temas</h1>
              <span class="badge cyan" id="appVersionBadge">${APP_VERSION}</span>
            </div>
            <p class="view-subtitle">Split &amp; Merge Studio ${APP_VERSION} • preferências persistidas em disco local (IndexedDB)</p>
          </div>
          <button class="btn btn-sm" id="btnSetToStudio">🎨 Voltar ao Estúdio</button>
        </div>

        <div class="settings-grid">
          <section class="settings-section" style="grid-column: 1 / -1">
            <div class="settings-section-title">
              <span>🎨 Tema Visual (Preto + Cor Principal)</span>
              <span class="badge cyan">${THEMES.find((x) => x.id === cfg.theme)?.name || 'Preto + Ciano'}</span>
            </div>
            <div class="theme-grid">
              ${themeCardsHtml}
            </div>
          </section>

          <section class="settings-section">
            <div class="settings-section-title">
              <span>🔍 Corte de Alta Precisão &amp; Lupa (Etapa 1)</span>
            </div>
            <label class="checkbox-row">
              <input type="checkbox" id="chkSetPrecMobile" ${cfg.precisionDefaultMobile ? 'checked' : ''} />
              <span>Ativar Lupa de Alta Precisão automaticamente no Mobile</span>
            </label>
            <div class="control-row">
              <div class="control-label">
                <span>Sensibilidade do movimento</span>
                <span class="control-val" id="valSetSens">${Math.round(cfg.precisionSensitivity * 100)}%</span>
              </div>
              <input type="range" id="rngSetSens" min="20" max="90" step="5" value="${Math.round(cfg.precisionSensitivity * 100)}" />
            </div>
            <div class="control-row">
              <div class="control-label">
                <span>Ampliação da Lupa</span>
                <span class="control-val" id="valSetZoom">${cfg.loupeZoom.toFixed(1)}×</span>
              </div>
              <input type="range" id="rngSetZoom" min="1.5" max="5.0" step="0.5" value="${cfg.loupeZoom}" />
            </div>
            <div class="control-row">
              <div class="control-label">
                <span>Diâmetro da Lupa</span>
                <span class="control-val" id="valSetSize">${cfg.loupeSize} px</span>
              </div>
              <input type="range" id="rngSetSize" min="100" max="176" step="4" value="${cfg.loupeSize}" />
            </div>
          </section>

          <section class="settings-section">
            <div class="settings-section-title">
              <span>💾 Disco &amp; Eficiência de Memória</span>
            </div>
            <label class="checkbox-row">
              <input type="checkbox" id="chkSetAutoSave" ${cfg.autoSaveHistory ? 'checked' : ''} />
              <span>Salvar projetos automaticamente no Histórico em disco</span>
            </label>
            <div class="control-row" style="margin-top:4px">
              <div class="control-label">
                <span>Resolução de edição no celular</span>
                <span class="badge cyan">${Number(cfg.mobileMaxEdge) > 0 ? `${cfg.mobileMaxEdge} px` : 'Original'}</span>
              </div>
              <select id="selSetMobileMaxEdge" class="input-select">
                <option value="1280" ${Number(cfg.mobileMaxEdge) === 1280 ? 'selected' : ''}>1280 px — Menos memória</option>
                <option value="1440" ${Number(cfg.mobileMaxEdge ?? 1440) === 1440 ? 'selected' : ''}>1440 px — Recomendado Mobile</option>
                <option value="1800" ${Number(cfg.mobileMaxEdge) === 1800 ? 'selected' : ''}>1800 px — Alta definição</option>
                <option value="2048" ${Number(cfg.mobileMaxEdge) === 2048 ? 'selected' : ''}>2048 px — Máximo Mobile</option>
                <option value="0" ${Number(cfg.mobileMaxEdge) === 0 ? 'selected' : ''}>Original — Sem redução (maior uso de RAM)</option>
              </select>
            </div>
            <div style="display:flex;flex-direction:column;gap:5px;margin-top:4px">
              <div class="control-label">
                <span>Uso estimado em disco (IndexedDB)</span>
                <span class="control-val">${est.supported ? `${formatBytes(est.usage)}${est.quota ? ` / ${formatBytes(est.quota)}` : ''}` : 'Indisponível'}</span>
              </div>
              <div class="storage-bar-track">
                <div class="storage-bar-fill" style="width:${Math.max(2, pctUsed)}%"></div>
              </div>
            </div>
            <div class="btn-row" style="margin-top:6px">
              <button class="btn btn-sm" style="flex:1" id="btnSetFreeRam">🧹 Liberar memória inativa</button>
              <button class="btn btn-sm btn-ghost" id="btnSetClearHist">🗑 Limpar Histórico</button>
            </div>
          </section>

          <section class="settings-section" id="engineStatusSection" style="grid-column: 1 / -1">
            <div class="settings-section-title">
              <span>⚡ Motor de Performance &amp; PWA Offline</span>
              <span class="badge emerald">Processamento adaptativo</span>
            </div>
            ${(() => {
              const es = Engine ? Engine.getEngineStatus() : { workerReady: false, webgl2Ready: false, proxyEnabled: false, pwaStatus: 'unavailable' };
              const pwaLabel =
                window.SplitMergeOffline?.getStatus().ready
                  ? 'Cache verificado'
                  : es.pwaStatus === 'registering'
                  ? 'Instalando Cache...'
                  : 'Verifique o cache abaixo';
              return `
                <div class="engine-status-grid">
                  <div class="engine-pill ${es.workerReady ? 'ok' : 'warn'}">
                    <span class="engine-pill-name">Web Worker (Etapas 5 / 5.5 / 6)</span>
                    <span class="engine-pill-val">${es.workerReady ? 'Ativo (Multi-Thread)' : 'Fallback CPU'}</span>
                  </div>
                  <div class="engine-pill ${es.webgl2Ready ? 'ok' : 'warn'}">
                    <span class="engine-pill-name">WebGL2 GPU Shader (Etapa 5.5)</span>
                    <span class="engine-pill-val">${es.webgl2Ready ? 'Ativo (WebGL2)' : 'Prévia em CPU'}</span>
                  </div>
                  <div class="engine-pill ok">
                    <span class="engine-pill-name">Proxy Workflow (Arrasto Sliders)</span>
                    <span class="engine-pill-val">Resolução ajustada ao tempo de cálculo</span>
                  </div>
                  <div class="engine-pill ${es.pwaStatus === 'active' ? 'ok' : 'warn'}">
                    <span class="engine-pill-name">PWA Offline (App + Modelos IA)</span>
                    <span class="engine-pill-val" id="pwaStatusText">${pwaLabel}</span>
                  </div>
                </div>
              `;
            })()}
            <div class="btn-row" style="margin-top:6px">
              <button class="btn btn-sm btn-ghost" id="btnClearPwaCache">🧹 Limpar cache offline (PWA)</button>
            </div>
          </section>
        </div>
      </div>
    `;

    document.getElementById('btnSetToStudio')?.addEventListener('click', () => setActiveView('studio'));

    viewSettings.querySelectorAll('[data-theme-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tid = btn.getAttribute('data-theme-id') || 'obsidian-cyan';
        applyTheme(tid, true);
        renderSettingsView();
        showToast('Tema atualizado!');
      });
    });

    const saveAndSyncViewport = () => {
      viewport.setPrecisionOptions({
        enabled: state.precisionCut,
        sensitivity: state.appSettings.precisionSensitivity,
        loupeZoom: state.appSettings.loupeZoom,
        loupeSize: state.appSettings.loupeSize,
      });
      if (Storage) Storage.saveSettings(state.appSettings).catch(() => {});
    };

    const chkPrecMob = /** @type {HTMLInputElement | null} */ (document.getElementById('chkSetPrecMobile'));
    chkPrecMob?.addEventListener('change', () => {
      state.appSettings.precisionDefaultMobile = chkPrecMob.checked;
      if (isMobileLayout()) state.precisionCut = chkPrecMob.checked;
      saveAndSyncViewport();
    });

    const rngSens = /** @type {HTMLInputElement | null} */ (document.getElementById('rngSetSens'));
    rngSens?.addEventListener('input', () => {
      state.appSettings.precisionSensitivity = (Number(rngSens.value) || 52) / 100;
      state.appSettings.settingsVersion = 2;
      const lbl = document.getElementById('valSetSens');
      if (lbl) lbl.textContent = `${Math.round(state.appSettings.precisionSensitivity * 100)}%`;
      saveAndSyncViewport();
    });

    const rngZoom = /** @type {HTMLInputElement | null} */ (document.getElementById('rngSetZoom'));
    rngZoom?.addEventListener('input', () => {
      state.appSettings.loupeZoom = Number(rngZoom.value) || 3.0;
      const lbl = document.getElementById('valSetZoom');
      if (lbl) lbl.textContent = `${state.appSettings.loupeZoom.toFixed(1)}×`;
      saveAndSyncViewport();
    });

    const rngSize = /** @type {HTMLInputElement | null} */ (document.getElementById('rngSetSize'));
    rngSize?.addEventListener('input', () => {
      state.appSettings.loupeSize = Number(rngSize.value) || 132;
      const lbl = document.getElementById('valSetSize');
      if (lbl) lbl.textContent = `${state.appSettings.loupeSize} px`;
      saveAndSyncViewport();
    });

    const chkAutoSave = /** @type {HTMLInputElement | null} */ (document.getElementById('chkSetAutoSave'));
    chkAutoSave?.addEventListener('change', () => {
      state.appSettings.autoSaveHistory = chkAutoSave.checked;
      if (Storage) Storage.saveSettings(state.appSettings).catch(() => {});
    });

    const selMobileMax = /** @type {HTMLSelectElement | null} */ (
      document.getElementById('selSetMobileMaxEdge')
    );
    selMobileMax?.addEventListener('change', () => {
      state.appSettings.mobileMaxEdge = Number(selMobileMax.value) || 0;
      state.appSettings.settingsVersion = 4;
      if (Storage) Storage.saveSettings(state.appSettings).catch(() => {});
      renderSettingsView();
      showToast(
        state.appSettings.mobileMaxEdge > 0
          ? `Limite mobile ajustado para ${state.appSettings.mobileMaxEdge} px.`
          : 'Modo Original ativado para importações.'
      );
    });

    document.getElementById('btnSetFreeRam')?.addEventListener('click', () => {
      const count = freeInactiveMemory();
      showToast(
        count > 0
          ? `Memória GPU liberada (${count} camadas inativas descarregadas).`
          : 'Memória já otimizada!'
      );
    });

    document.getElementById('btnClearPwaCache')?.addEventListener('click', async () => {
      try {
        if ('caches' in window) {
          const keys = await caches.keys();
          await Promise.all(keys.filter(k => k.startsWith('sm-studio-') || k.startsWith('sm-mediapipe-')).map((k) => caches.delete(k)));
        }
        await window.SplitMergeOffline?.verify();
        showToast('Cache offline (PWA / IA) limpo!');
      } catch (_) {
        showToast('Não foi possível limpar o cache offline.', true);
      }
    });

    document.getElementById('btnSetClearHist')?.addEventListener('click', async () => {
      if (!Storage) return;
      if (!confirm('Apagar TODOS os projetos salvos no histórico em disco?')) return;
      await Storage.clearAllProjects();
      try {
        localStorage.removeItem(ACTIVE_PROJECT_KEY);
      } catch (_) {}
      renderSettingsView();
      showToast('Histórico em disco apagado com sucesso.');
    });
  }

  function clearActiveProjectMemory() {
    navigationRevision++;
    editHistory.clear();
    Engine?.clearComputeCache?.();
    clearTimeout(_autoSaveTimer);
    clearTimeout(_step5CommitTimer);
    clearTimeout(_step55CommitTimer);
    clearTimeout(_step6CommitTimer);
    viewport.cancelActiveStroke();
    clearFaceDetectCache();
    clearPropMatchCache();
    clearLm3dCache();
    state.activeStep = 1;
    state.step1Tool = 'cut';
    state.step3Tool = 'cut';
    state.step3View = 'split';
    state.skinTransition = 'auto';
    state.img1 = null;
    state.img1DensityInfo = null;
    state.img2DensityResult = null;
    releaseStep5PreviewCache();
    releaseStep55PreviewCache();
    releaseStep6PreviewCache();
    invalidateInspectOverlay();
    state.inspectMode = 'off';
    state.studioSnapshots = { A: null, B: null, C: null };
    state.activeSnapshotSlot = null;
    state.activePresetId = null;
    state._restoreMaskVersion = 0;
    if (Engine) Engine.releaseWebGLResources();
    setStateCanvas('img1Canvas', null);
    state.selection1 = null;
    state.prevSelection1 = null;
    state.rawMask1 = null;
    state.faceMask1 = null;
    state.edtFace1OutSq = null;
    state.edtFace1InSq = null;
    setStateCanvas('corpo1Canvas', null);
    setStateCanvas('face1Canvas', null);
    setStateCanvas('mask1OverlayCanvas', null);

    state.img2 = null;
    state.img2Transform = { x: 0, y: 0, scale: 1, rotation: 0, flipX: false };
    setStateCanvas('img2AlignedCanvas', null);
    setStateCanvas('face2Canvas', null);

    state.customSelection2 = null;
    state.prevCustomSelection2 = null;
    state.customRawMask2 = null;
    state.edtCustomOutSq = null;
    state.edtCustomInSq = null;
    state.mergeFaceMask = null;
    state.edtMergeInsideSq = null;
    setStateCanvas('imgMergeCanvas', null);
    setStateCanvas('faceImprecisaCanvas', null);
    setStateCanvas('corpoSemBordasCanvas', null);
    setStateCanvas('mergeOverlayCanvas', null);

    state.imgRefined = null;
    state.refinedTransform = { x: 0, y: 0, scale: 1 };
    setStateCanvas('refinedAlignedCanvas', null);
    setStateCanvas('facePrecisaCanvas', null);

    state.finalMerge = {
      mode: 'none',
      radiusPx: 28,
      colorMatchStrength: 0,
      prioritizeSkin: true,
      poissonReach: 0.75,
      protectCoreFace: true,
    };
    setStateCanvas('imgFinalUnblendedCanvas', null);
    setStateCanvas('imgFinalCanvas', null);

    state.detailPolish = {
      enabled: true,
      grainStrength: 0,
      sharpnessAdjust: 0,
      relightStrength: 0,
      relightBias: 0,
      ambientCastStrength: 0,
      featherPx: 16,
    };
    state.detailMetrics = null;
    setStateCanvas('imgDetailsCanvas', null);
    state.restoreOrigMask = null;
    state.prevRestoreOrigMask = null;
    state.step55View = 'details';
    state.step55Tool = 'pan';

    state.skinSamplesFace = [];
    state.skinSamplesBody = [];
    state.step6Tool = 'pan';
    state.step6View = 'post';
    setStateCanvas('imgPostCanvas', null);
    setStateCanvas('skinMaskPreviewCanvas', null);
    state.skinDiagnostics = null;
    state.skinPost = {
      enabled: true,
      method: 'oklab_ot',
      direction: 'face_to_body',
      strength: 1.0,
      lumaMatch: 0.88,
      chromaMatch: 1.0,
      maskSelectivity: 0.72,
      protectFeatures: true,
      seamEqualizePx: 36,
      borderMatchStrength: 0.9,
      borderMutualMeet: true,
      tempOffset: 0,
      tintOffset: 0,
      lightOffset: 0,
      satScale: 1.0,
    };
    markDirtyFrom(2, true);
  }

  function syncAllUI() {
    const renderStarted = performance.now();
    renderStepper();
    renderStageToolbar();
    renderSidebar();
    syncViewportScene();
    syncEditHistoryButtons();
    Diagnostics.record('ui.render', performance.now() - renderStarted);
  }

  // ===========================================================================
  // Top Toolbar & Demo Controls
  // ===========================================================================
  btnToggleOverlay.addEventListener('click', () => {
    state.showGuides = !state.showGuides;
    btnToggleOverlay.classList.toggle('active', state.showGuides);
    syncViewportScene();
  });

  btnZoomIn.addEventListener('click', () => viewport.setZoom(viewport.zoom * 1.25));
  btnZoomOut.addEventListener('click', () => viewport.setZoom(viewport.zoom / 1.25));
  btnZoomFit.addEventListener('click', () => viewport.fitToViewport());

  btnResetAll.addEventListener('click', async () => {
    if (state.img1 && !confirm('Salvar o projeto atual no histórico e iniciar um novo?')) return;
    if (state.img1 && !await saveCurrentProjectToDisk(false)) {
      return;
    }
    try {
      localStorage.removeItem(ACTIVE_PROJECT_KEY);
    } catch (_) {}
    clearActiveProjectMemory();
    state.currentProjectId = generateProjectId();
    state.currentProjectName = '';
    state.currentProjectCreatedAt = Date.now();
    viewport.setDocumentSize(0, 0, false);
    setActiveView('studio');
    syncAllUI();
    showToast('Novo projeto iniciado (anterior preservado no histórico).');
  });

  /**
   * @param {1 | 2 | 3 | 4 | 5 | 6} [initialStep=1]
   * @param {boolean} [compareMode=false]
   */
  async function loadDemoProject(initialStep = 1, compareMode = false) {
    try {
      if (state.img1 && !await saveCurrentProjectToDisk(false)) return;
      clearActiveProjectMemory();
      const demo = await Ops.generateDemoAssets();
      state.currentProjectId = generateProjectId();
      state.currentProjectName = 'Demonstração Studio';
      state.currentProjectCreatedAt = Date.now();

      state.img1 = demo.img1;
      setStateCanvas('img1Canvas', Ops.sourceToCanvas(demo.img1.img));
      const W = demo.img1.width;
      const H = demo.img1.height;

      const cutPath = [
        { x: 0, y: H * 0.43 },
        { x: W * 0.28, y: H * 0.44 },
        { x: W * 0.5, y: H * 0.47 },
        { x: W * 0.72, y: H * 0.44 },
        { x: W, y: H * 0.43 },
      ];
      const poly = Geo.buildBorderCutPolygon(cutPath, W, H);
      state.selection1 = {
        type: 'border-cut',
        polygon: poly,
        cutPath,
        pIn: cutPath[0],
        pOut: cutPath[cutPath.length - 1],
      };
      state.rawMask1 = Geo.rasterizePolygonMask(poly, W, H);
      state.faceIsOne1 = Geo.guessFaceIsOne(state.rawMask1, W, H);

      state.img2 = demo.img2;
      state.img2Transform = { x: 0, y: -38, scale: 1 };

      state.mergeRegionMode = 'expand';
      state.expandPx = 42;
      state.exportCroppedMode = false;
      state.refinedTargetMode = 'full';
      state.refinedTransform = { x: 0, y: 0, scale: 1 };
      state.finalMerge = {
        mode: 'multiband',
        radiusPx: 26,
        colorMatchStrength: initialStep === 6 ? 0 : 0.75,
        prioritizeSkin: true,
        poissonReach: 0.75,
        protectCoreFace: true,
      };
      state.skinSamplesFace = [];
      state.skinSamplesBody = [];
      state.step6Tool = 'pan';
      state.skinPost = {
        enabled: true,
        method: 'oklab_ot',
        direction: 'face_to_body',
        strength: 1.0,
        lumaMatch: 0.92,
        chromaMatch: 1.0,
        maskSelectivity: 0.72,
        protectFeatures: true,
        seamEqualizePx: 36,
        borderMatchStrength: 0.9,
        borderMutualMeet: true,
        tempOffset: 0,
        tintOffset: 0,
        lightOffset: 0,
        satScale: 1.0,
      };

      recomputeStep1Outputs(true);
      state.imgRefined = await demo.refinedSample(null);
      await ensureStepComputedAsync(Math.max(4, initialStep));

      viewport.setDocumentSize(W, H, true);
      state.activeStep = initialStep;
      if (compareMode) {
        state.step5View = 'compare-raw';
        state.step6View = 'compare-pre';
      } else if (urlParams.get('view') === 'mask') {
        state.step6View = 'skin-mask';
      }
      setActiveView('studio');
      syncAllUI();
      viewport._draw();
      scheduleAutoSaveProject();
      showToast('Exemplo completo carregado! Navegue pelas Etapas 1 a 6 ou ajuste o tom de pele.');
    } catch (err) {
      showToast(err.message || 'Erro ao gerar exemplo.', true);
    }
  }

  btnLoadDemo.addEventListener('click', () => loadDemoProject(1, false));

  btnViewStudio?.addEventListener('click', () => setActiveView('studio'));
  btnViewHistory?.addEventListener('click', () => setActiveView('history'));
  btnViewSettings?.addEventListener('click', () => setActiveView('settings'));

  // Flush unsaved project cleanly when leaving/hiding tab or switching to external AI app
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && state.appSettings.autoSaveHistory && state.img1Canvas) {
      saveCurrentProjectToDisk(true).catch(() => {});
    }
  });

  window.addEventListener('pagehide', () => {
    if (state.appSettings.autoSaveHistory && state.img1Canvas) {
      saveCurrentProjectToDisk(true).catch(() => {});
    }
  });

  // Initial render (and disk-persisted settings bootstrap + optional ?demo=1&step=N deep link)
  const urlParams = new URLSearchParams(window.location.search);
  initMobileSheet();
  initDataFolderControl();
  initAutoSelectModal();
  initFaceDetectModal();
  initPropMatchModal();
  initLm3dModal();
  initEyeCalibrateModal();
  document.getElementById('btnUndoEdit').addEventListener('click', undoCutAction);
  document.getElementById('btnRedoEdit').addEventListener('click', () => applyEditHistory('redo'));
  document.addEventListener('keydown', event => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.defaultPrevented) return;
    if (event.target instanceof HTMLElement && event.target.closest('input,textarea,select,[contenteditable="true"],.modal-backdrop')) return;
    if (event.key.toLowerCase() === 'z' || event.key.toLowerCase() === 'y') {
      event.preventDefault();
      if (event.shiftKey || event.key.toLowerCase() === 'y') applyEditHistory('redo'); else undoCutAction();
    }
  });
  window.SplitMergeStudioTools.install({
    state, saveProject: saveCurrentProjectToDisk, openProject: openStoredProject, showToast,
    refreshDataFolders: initDataFolderControl,
    memoryBudget: () => (isLowMemMobile() ? 384 : 1024) * 1048576,
    cancelProcessing: () => {
      navigationRevision++;
      clearTimeout(_step5CommitTimer); clearTimeout(_step55CommitTimer); clearTimeout(_step6CommitTimer);
      Engine?.cancelProcessing?.();
      _step5DraggingPreview = _step55DraggingPreview = _step6DraggingPreview = false;
      markDirtyFrom(5);
      syncViewportScene();
    },
  });

  (async () => {
    if (
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator &&
      (location.protocol === 'https:' ||
        location.hostname === 'localhost' ||
        location.hostname === '127.0.0.1')
    ) {
      if (Engine) Engine.setPwaStatus('registering');
      navigator.serviceWorker
        .register('./sw.js')
        .then(() => {
          if (Engine) Engine.setPwaStatus('active');
        })
        .catch(() => {
          if (Engine) Engine.setPwaStatus('unavailable');
        });
    } else if (Engine) {
      Engine.setPwaStatus('local');
    }

    if (Storage) {
      try {
        state.appSettings = await Storage.loadSettings(DEFAULT_SETTINGS);
        let needsMigrateSave = false;
        if (
          !state.appSettings.settingsVersion &&
          Math.abs((state.appSettings.precisionSensitivity || 0) - 0.35) < 0.01
        ) {
          state.appSettings.precisionSensitivity = 0.52;
          needsMigrateSave = true;
        }
        if (state.appSettings.mobileMaxEdge === undefined) {
          state.appSettings.mobileMaxEdge = DEFAULT_SETTINGS.mobileMaxEdge;
          needsMigrateSave = true;
        }
        if ((state.appSettings.settingsVersion || 0) < 4) {
          if (state.appSettings.mobileMaxEdge === 2048) {
            state.appSettings.mobileMaxEdge = 1440;
          }
          needsMigrateSave = true;
        }
        if (needsMigrateSave) {
          state.appSettings.settingsVersion = 4;
          Storage.saveSettings(state.appSettings).catch(() => {});
        }
      } catch (_) {
        state.appSettings = { ...DEFAULT_SETTINGS };
      }
    }
    applyTheme(state.appSettings.theme, false);
    Engine?.setMemoryBudget?.(Number(state.appSettings.computeBudgetMB || (isLowMemMobile() ? 96 : 192)) * 1048576);
    if (isMobileLayout() && state.appSettings.precisionDefaultMobile) {
      state.precisionCut = true;
    }
    viewport.setPrecisionOptions({
      enabled: state.precisionCut,
      sensitivity: state.appSettings.precisionSensitivity,
      loupeZoom: state.appSettings.loupeZoom,
      loupeSize: state.appSettings.loupeSize,
    });
    syncAllUI();

    if (urlParams.get('demo') === '1') {
      const rawStep = urlParams.get('step');
      const reqStep = Number(rawStep);
      /** @type {1 | 2 | 3 | 4 | 5 | 6} */
      const validStep =
        reqStep >= 1 && reqStep <= 6 ? /** @type {1|2|3|4|5|6} */ (reqStep) : 1;
      loadDemoProject(validStep, urlParams.get('view') === 'compare');
    } else if (Storage && state.appSettings.autoSaveHistory) {
      let lastActiveId = null;
      try {
        lastActiveId = localStorage.getItem(ACTIVE_PROJECT_KEY);
      } catch (_) {}
      if (lastActiveId) {
        let guard = null;
        try {
          const rawG = localStorage.getItem(RESUME_GUARD_KEY);
          if (rawG) guard = JSON.parse(rawG);
        } catch (_) {}

        const recentGuard =
          guard && typeof guard.ts === 'number' && Date.now() - guard.ts < 25000 ? guard : null;

        if (recentGuard && recentGuard.count >= 2) {
          try {
            localStorage.removeItem(RESUME_GUARD_KEY);
          } catch (_) {}
          showToast(
            'Modo seguro ativado — reabra seu projeto quando quiser na aba Histórico.',
            true
          );
        } else if (recentGuard && recentGuard.count === 1) {
          try {
            localStorage.setItem(
              RESUME_GUARD_KEY,
              JSON.stringify({ ts: Date.now(), count: 2 })
            );
          } catch (_) {}
          await openStoredProject(lastActiveId, {
            autoResume: true,
            maxStep: 1,
            safeNotice:
              'Recuperação segura ativada — projeto restaurado na Etapa 1. Avance pela barra superior.',
          });
          setTimeout(() => {
            try {
              localStorage.removeItem(RESUME_GUARD_KEY);
            } catch (_) {}
          }, 1500);
        } else {
          try {
            localStorage.setItem(
              RESUME_GUARD_KEY,
              JSON.stringify({ ts: Date.now(), count: 1 })
            );
          } catch (_) {}
          await openStoredProject(lastActiveId, { autoResume: true });
          setTimeout(() => {
            try {
              localStorage.removeItem(RESUME_GUARD_KEY);
            } catch (_) {}
          }, 1500);
        }
      }
    }
  })();
})();
