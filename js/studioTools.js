// Project, recovery, offline and diagnostics controls kept separate from image processing.
(function (global) {
  'use strict';
  const Storage = global.SplitMergeStorage;
  const formatBytes = value => `${(Number(value || 0) / 1048576).toFixed(1)} MB`;
  const offlineLabel = value => value.ready ? 'Aplicativo e modelos verificados para uso offline.' :
    `${({ idle: 'Ainda não verificado', checking: 'Verificando arquivos', preparing: 'Preparando arquivos', cancelled: 'Preparação cancelada', error: 'Falha na preparação', unsupported: 'Cache offline indisponível neste endereço' })[value.state] || 'Aguardando'}: ${value.completed || 0}/${value.total || 0} · ${formatBytes(value.bytes)}${value.error ? ' · ' + value.error : ''}`;
  function install(api) {
    let job = null, fileUrl = null, readyFile = null;
    const menu = document.createElement('details');
    menu.className = 'project-menu';
    menu.innerHTML = `<summary class="btn btn-sm">Projeto ▾</summary><div class="project-menu-panel">
      <button class="btn btn-sm" id="btnProjectArchive">Salvar projeto completo</button>
      <button class="btn btn-sm" id="btnProjectImport">Importar projeto</button>
      <label for="exportMaxEdge">Resolução de exportação</label>
      <select id="exportMaxEdge"><option value="0">Original preservado</option><option value="4096">Até 4096 px</option><option value="2048">Até 2048 px</option><option value="1440">Até 1440 px</option></select>
      <button class="btn btn-sm btn-emerald" id="btnExportOriginal">Preparar PNG em alta resolução</button>
      <a class="btn btn-sm" id="readyProjectDownload" hidden>Baixar arquivo pronto</a>
      <button class="btn btn-sm" id="btnShareReady" hidden>Compartilhar arquivo pronto</button>
      <input type="file" accept=".smproj,application/octet-stream" id="projectArchiveInput" hidden>
      <span class="help-text">O projeto inclui imagens, máscaras e ajustes. O PNG usa os originais disponíveis.</span>
    </div>`;
    document.querySelector('.topbar-actions').prepend(menu);
    const status = document.createElement('div');
    status.id = 'processingStatus'; status.className = 'processing-status'; status.hidden = true;
    status.innerHTML = `<span role="status" aria-live="polite" id="processingLabel"></span><progress id="processingProgress" max="1"></progress><button class="btn btn-xs" id="btnCancelProcessing">Cancelar</button>`;
    document.body.append(status);
    function progress(value, label) {
      status.hidden = false;
      document.getElementById('processingLabel').textContent = label;
      const meter = document.getElementById('processingProgress');
      if (Number.isFinite(value)) meter.value = Math.max(0, Math.min(1, value)); else meter.removeAttribute('value');
    }
    function offerFile(blob, name) {
      if (fileUrl) URL.revokeObjectURL(fileUrl);
      fileUrl = URL.createObjectURL(blob);
      readyFile = new File([blob], name, { type: blob.type || 'application/octet-stream' });
      const link = document.getElementById('readyProjectDownload');
      link.href = fileUrl; link.download = name; link.hidden = false; link.textContent = `Baixar ${name}`;
      document.getElementById('btnShareReady').hidden = !navigator.canShare?.({ files: [readyFile] });
      menu.open = true;
      link.focus();
    }
    async function task(label, fn, lock = false) {
      if (job) return;
      const controller = new AbortController(); job = controller;
      const shell = document.querySelector('.app-shell'), wasInert = shell.inert;
      if (lock) shell.inert = true;
      progress(0, label);
      try { await fn(controller.signal, data => progress(data.progress ?? data.fraction, data.label || label)); }
      catch (error) { api.showToast(error.name === 'AbortError' ? 'Operação cancelada.' : error.message || 'Não foi possível concluir.', error.name !== 'AbortError'); }
      finally {
        if (lock) shell.inert = wasInert || !!document.querySelector('.modal-backdrop.open');
        job = null; status.hidden = true;
      }
    }
    const cancel = () => { job?.abort(); api.cancelProcessing(); };
    document.getElementById('btnCancelProcessing').onclick = cancel;
    document.addEventListener('keydown', event => { if (event.key === 'Escape' && job) { event.preventDefault(); cancel(); } });
    global.SplitMergeEngine?.subscribeStatus(engine => {
      if (job) return;
      if (!engine.processing) { status.hidden = true; return; }
      progress(engine.processing.progress, `Processando etapa ${engine.processing.stage}…`);
    });
    document.getElementById('btnProjectArchive').onclick = () => task('Preparando projeto', async (signal, onProgress) => {
      if (!api.state.img1) throw new Error('Importe uma imagem antes de salvar o projeto.');
      const id = api.state.currentProjectId, name = api.state.currentProjectName || 'projeto';
      if (!await api.saveProject(false)) throw new Error('Não foi possível salvar o projeto atual.');
      const blob = await Storage.exportProject(id, { signal, onProgress });
      offerFile(blob, `${name}.smproj`);
      api.showToast('Projeto completo pronto para baixar.');
    });
    const input = document.getElementById('projectArchiveInput');
    document.getElementById('btnProjectImport').onclick = () => input.click();
    input.onchange = () => {
      const file = input.files[0]; input.value = ''; if (!file) return;
      task('Importando projeto', async (signal, onProgress) => {
        if (api.state.img1 && !await api.saveProject(false)) throw new Error('Salve o projeto atual antes de importar outro.');
        const imported = await Storage.importProject(file, { signal, onProgress });
        await api.openProject(imported.id, { skipSave: true });
        menu.open = false;
      }, true);
    };
    document.getElementById('btnExportOriginal').onclick = () => task('Preparando PNG', async (signal, onProgress) => {
      if (!api.state.img1Canvas) throw new Error('Importe as imagens e conclua o alinhamento.');
      const snapshot = global.SplitMergeExport.capture(api.state);
      const canvas = await global.SplitMergeExport.render(snapshot, {
        maxEdge: Number(document.getElementById('exportMaxEdge').value), stage: Math.max(5, api.state.activeStep),
        memoryBudget: api.memoryBudget(), signal, onProgress,
      });
      try {
        const blob = await Storage.canvasToBlob(canvas, 'image/png');
        if (signal.aborted) throw new DOMException('Cancelado', 'AbortError');
        if (!blob) throw new Error('O navegador não conseguiu codificar o PNG nesta resolução.');
        offerFile(blob, `imagem-final-${canvas.width}x${canvas.height}.png`);
        api.showToast('PNG pronto. Use Baixar ou Compartilhar no menu Projeto.');
      } finally { global.SplitMergeImageOps.releaseCanvas(canvas); }
    }, true);
    document.getElementById('btnShareReady').onclick = () => {
      if (readyFile && navigator.share) navigator.share({ files: [readyFile] }).catch(error => { if (error.name !== 'AbortError') api.showToast(error.message, true); });
    };

    function addSettings() {
      const grid = document.querySelector('#viewSettings .settings-grid');
      if (!grid || grid.querySelector('#advancedProjectTools')) return;
      const panel = document.createElement('section'); panel.className = 'settings-section'; panel.id = 'advancedProjectTools';
      panel.innerHTML = `<div class="settings-section-title">Projeto, desempenho e acesso offline</div>
        <label for="desktopEditEdge">Resolução de edição no computador</label><select id="desktopEditEdge"><option value="1440">1440 px — menos memória</option><option value="2048">2048 px — equilibrado</option><option value="3072">3072 px — mais detalhe</option><option value="0">Original — mais memória</option></select>
        <p class="help-text">Vale para próximas importações. O original é preservado no projeto para exportar em alta resolução.</p>
        <label for="computeMemory">Memória reservada para reutilizar cálculos</label><select id="computeMemory"><option value="64">64 MB</option><option value="128">128 MB</option><option value="192">192 MB</option><option value="256">256 MB</option></select>
        <div class="btn-row"><button class="btn btn-sm" id="prepareOffline">Preparar uso offline</button><button class="btn btn-sm" id="verifyOffline">Verificar</button><button class="btn btn-sm" id="cancelOffline">Cancelar download</button></div>
        <p id="offlineDetails" class="help-text" role="status"></p>
        <div id="pairingControls"><label for="pairingPin">Código exibido no computador servidor</label><div class="btn-row"><input id="pairingPin" inputmode="numeric" autocomplete="off" maxlength="12" placeholder="Código de pareamento"><button class="btn btn-sm" id="pairServer">Parear</button></div><p id="pairStatus" class="help-text"></p></div>
        <details><summary>Diagnóstico de desempenho</summary><p class="help-text">Medições desta sessão; valores variam com imagem e dispositivo.</p><pre id="performanceReport"></pre><button class="btn btn-sm" id="refreshPerformance">Atualizar</button><button class="btn btn-sm" id="exportPerformance">Baixar diagnóstico</button></details>`;
      grid.append(panel);
      const edge = panel.querySelector('#desktopEditEdge'); edge.value = String(api.state.appSettings.desktopMaxEdge ?? 2048);
      edge.onchange = () => { api.state.appSettings.desktopMaxEdge = Number(edge.value); Storage.saveSettings(api.state.appSettings); };
      const memory = panel.querySelector('#computeMemory'); memory.value = String(api.state.appSettings.computeBudgetMB ?? 192);
      memory.onchange = () => { api.state.appSettings.computeBudgetMB = Number(memory.value); global.SplitMergeEngine.setMemoryBudget(Number(memory.value) * 1048576); Storage.saveSettings(api.state.appSettings); };
      const offline = global.SplitMergeOffline;
      const showOffline = value => { panel.querySelector('#offlineDetails').textContent = offlineLabel(value); };
      if (offline) showOffline(offline.getStatus());
      panel.querySelector('#prepareOffline').onclick = async () => { try { await offline.prepare(); } catch (error) { api.showToast(error.message, true); } };
      panel.querySelector('#verifyOffline').onclick = async () => { try { await offline.verify(); } catch (error) { api.showToast(error.message, true); } };
      panel.querySelector('#cancelOffline').onclick = () => offline.cancel();
      const refreshPairing = async () => {
        const paired = await global.SplitMergeLocalApi?.status();
        panel.querySelector('#pairingControls').hidden = !paired?.available || !paired.requiresPairing;
        panel.querySelector('#pairStatus').textContent = paired?.paired ? 'Dispositivo pareado com o servidor.' : 'Pareie este dispositivo para salvar na pasta do computador.';
      };
      panel.querySelector('#pairServer').onclick = async () => { try { await global.SplitMergeLocalApi.pair(panel.querySelector('#pairingPin').value); await refreshPairing(); await api.refreshDataFolders(); } catch (error) { api.showToast(error.message, true); } };
      refreshPairing().catch(() => {});
      const refresh = () => { panel.querySelector('#performanceReport').textContent = JSON.stringify(global.SplitMergeDiagnostics.report(), null, 2); };
      panel.querySelector('#refreshPerformance').onclick = refresh;
      panel.querySelector('#exportPerformance').onclick = () => offerFile(new Blob([JSON.stringify(global.SplitMergeDiagnostics.report(), null, 2)], { type: 'application/json' }), 'diagnostico-desempenho.json');
      refresh();
    }
    global.SplitMergeOffline?.subscribe(value => {
      const text = document.getElementById('offlineDetails');
      if (text) text.textContent = offlineLabel(value);
      const badge = document.getElementById('pwaStatusText');
      if (badge) { badge.textContent = value.ready ? 'Cache verificado' : 'Verifique o cache abaixo'; badge.parentElement.className = `engine-pill ${value.ready ? 'ok' : 'warn'}`; }
    });
    function addHistoryActions() {
      document.querySelectorAll('#viewHistory [data-hist-open]').forEach(open => {
        const parent = open.parentElement;
        if (parent.querySelector('[data-archive-action]')) return;
        const id = open.getAttribute('data-hist-open');
        const exportButton = document.createElement('button'); exportButton.className = 'btn btn-xs'; exportButton.dataset.archiveAction = '1'; exportButton.textContent = 'Exportar projeto';
        exportButton.onclick = () => task('Preparando projeto', async (signal, onProgress) => offerFile(await Storage.exportProject(id, { signal, onProgress }), 'projeto.smproj'));
        const checkpoints = document.createElement('button'); checkpoints.className = 'btn btn-xs'; checkpoints.textContent = 'Recuperar versão';
        checkpoints.onclick = async () => {
          try {
            const items = await Storage.listCheckpoints(id);
            if (!items.length) { api.showToast('Este projeto ainda não tem versões anteriores.'); return; }
            const select = document.createElement('select'); select.setAttribute('aria-label', 'Versão do projeto');
            for (const entry of items) { const option = document.createElement('option'); option.value = entry.id; option.textContent = new Date(entry.savedAt).toLocaleString() + ` · etapa ${entry.activeStep || 1}`; select.append(option); }
            const restore = document.createElement('button'); restore.className = 'btn btn-xs'; restore.textContent = 'Restaurar versão selecionada';
            restore.onclick = () => task('Restaurando versão', async () => {
              if (api.state.img1 && !await api.saveProject(false)) throw new Error('Não foi possível salvar o projeto atual.');
              await Storage.restoreCheckpoint(id, select.value); await api.openProject(id, { skipSave: true });
            }, true);
            checkpoints.replaceWith(select, restore);
          } catch (error) { api.showToast(error.message, true); }
        };
        parent.append(exportButton, checkpoints);
      });
    }
    for (const [id, callback] of [['viewSettings', addSettings], ['viewHistory', addHistoryActions]]) {
      new MutationObserver(records => { if (records.some(record => [...record.addedNodes].some(node => node.nodeType === 1))) callback(); }).observe(document.getElementById(id), { childList: true, subtree: true });
    }
    return { task, offerFile };
  }
  global.SplitMergeStudioTools = { install };
})(window);
