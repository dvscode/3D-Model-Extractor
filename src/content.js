// content.js — ISOLATED world. Owns the overlay UI and bridges it to the
// MAIN-world hook (hook.js) and exporter bundle (exporter.bundle.js) via postMessage.
(function () {
  if (window.__M3E_CONTENT__) return;
  window.__M3E_CONTENT__ = true;

  const REQ = 'm3e/req';
  const RES = 'm3e/res';
  const EXP_REQ = 'm3e/export-req';
  const EXP_RES = 'm3e/export-res';

  // Debug logging — shared toggle via localStorage.M3E_DEBUG ('0' = off, else on).
  function debugOn() { try { return localStorage.getItem('M3E_DEBUG') !== '0'; } catch (_) { return true; } }
  function dbg(...a) { if (debugOn()) try { console.debug('%c[m3e:ui]', 'color:#c99cff', ...a); } catch (_) {} }
  dbg('content script loaded (isolated world)');

  // ---- RPC to hook -----------------------------------------------------------
  let rpcSeq = 0;
  const pending = new Map();
  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const m = e.data;
    if (!m || m.channel !== RES) return;
    const p = pending.get(m.id);
    if (p) { pending.delete(m.id); p.resolve(m.result); }
  });
  function call(cmd, args) {
    return new Promise((resolve, reject) => {
      const id = ++rpcSeq;
      dbg('RPC →', cmd, args || '');
      pending.set(id, { resolve, reject });
      window.postMessage({ channel: REQ, id, cmd, args }, '*');
      setTimeout(() => {
        if (pending.has(id)) { pending.delete(id); dbg('RPC timeout:', cmd); reject(new Error('hook timeout')); }
      }, 8000);
    });
  }

  // ---- Exporter injection + messaging ---------------------------------------
  let exporterInjected = false;
  const exportHandlers = new Map(); // id -> {onLog,onDone,onError}
  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const m = e.data;
    if (!m || m.channel !== EXP_RES) return;
    if (m.event === 'ready') return;
    const h = exportHandlers.get(m.id);
    if (!h) return;
    if (m.event === 'log') h.onLog(m.message, m.level);
    else if (m.event === 'done') { h.onDone(m); exportHandlers.delete(m.id); }
    else if (m.event === 'error') { h.onError(m.message); exportHandlers.delete(m.id); }
  });

  function injectExporter() {
    return new Promise((resolve, reject) => {
      if (exporterInjected) return resolve();
      const url = chrome.runtime.getURL('dist/exporter.bundle.js');
      dbg('injecting exporter bundle into MAIN world:', url);
      const s = document.createElement('script');
      s.src = url;
      s.onload = () => { exporterInjected = true; dbg('exporter bundle loaded'); s.remove(); resolve(); };
      s.onerror = () => { dbg('exporter bundle FAILED to load'); reject(new Error('failed to load exporter bundle')); };
      (document.head || document.documentElement).appendChild(s);
    });
  }

  let exportSeq = 0;
  function runExport(index, uuid, format, options, cbs) {
    const id = 'exp' + (++exportSeq);
    exportHandlers.set(id, cbs);
    window.postMessage({ channel: EXP_REQ, id, index, uuid, format, options }, '*');
  }

  // ---- UI state --------------------------------------------------------------
  const ui = { selectedCanvas: null, selectedUuid: null, selectedNode: null, canvases: [] };

  // ---- Overlay ---------------------------------------------------------------
  let host, root, els = {};
  function buildUI() {
    host = document.createElement('div');
    host.id = 'm3e-host';
    host.style.cssText = 'all:initial;position:fixed;top:16px;right:16px;z-index:2147483647;';
    root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>${STYLE}</style>
      <div class="panel">
        <header>
          <span class="title">3D Model Extractor</span>
          <span class="rev" id="rev"></span>
          <button class="icon" id="refresh" title="Rescan">⟳</button>
          <button class="icon" id="close" title="Close">✕</button>
        </header>
        <section class="step">
          <div class="label">1 · Canvas <span class="hint" id="canvasHint"></span></div>
          <div class="list" id="canvasList"></div>
        </section>
        <section class="step">
          <div class="label">2 · Object <span class="hint" id="treeHint"></span></div>
          <div class="tree" id="tree"></div>
        </section>
        <section class="step">
          <div class="label">3 · Export</div>
          <div class="row">
            <select id="format">
              <option value="glb">GLB (textures + UV embedded)</option>
              <option value="obj">OBJ + MTL + textures (.zip)</option>
            </select>
          </div>
          <label class="chk"><input type="checkbox" id="onlyVisible" checked> Only visible objects</label>
          <label class="chk"><input type="checkbox" id="withTex" checked> Include textures</label>
          <button class="primary" id="export" disabled>Export</button>
        </section>
        <div class="log" id="log"></div>
      </div>`;
    (document.body || document.documentElement).appendChild(host);

    els = {
      rev: root.getElementById('rev'),
      canvasList: root.getElementById('canvasList'),
      canvasHint: root.getElementById('canvasHint'),
      tree: root.getElementById('tree'),
      treeHint: root.getElementById('treeHint'),
      format: root.getElementById('format'),
      onlyVisible: root.getElementById('onlyVisible'),
      withTex: root.getElementById('withTex'),
      exportBtn: root.getElementById('export'),
      log: root.getElementById('log'),
    };
    root.getElementById('close').onclick = hide;
    root.getElementById('refresh').onclick = refresh;
    els.exportBtn.onclick = doExport;
  }

  function logLine(msg, level = 'info') {
    const div = document.createElement('div');
    div.className = 'logline ' + level;
    div.textContent = msg;
    els.log.appendChild(div);
    els.log.scrollTop = els.log.scrollHeight;
  }

  // ---- Canvas highlight ------------------------------------------------------
  let hl;
  function highlightCanvas(index) {
    clearHighlight();
    const canvas = document.querySelector(`canvas[data-m3e-index="${index}"]`);
    if (!canvas) return;
    const r = canvas.getBoundingClientRect();
    hl = document.createElement('div');
    hl.style.cssText = `position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #16d6c6;box-shadow:0 0 0 2px rgba(22,214,198,.3);left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;transition:opacity .3s;`;
    document.documentElement.appendChild(hl);
  }
  function clearHighlight() { if (hl) { hl.remove(); hl = null; } }

  // ---- Rendering -------------------------------------------------------------
  async function refresh() {
    dbg('rescan');
    els.canvasList.innerHTML = '<div class="muted">Scanning…</div>';
    els.tree.innerHTML = '';
    els.treeHint.textContent = '';
    ui.selectedCanvas = null; ui.selectedUuid = null; ui.selectedNode = null;
    updateExportBtn();
    let res;
    try { res = await call('list'); }
    catch (e) { els.canvasList.innerHTML = `<div class="err">Hook not responding. Reload the page after installing the extension.</div>`; return; }
    ui.canvases = res.canvases || [];
    dbg('scan complete:', ui.canvases.length, 'canvas(es)', res.revision ? 'three r' + res.revision : '(revision unknown)');
    els.rev.textContent = res.revision ? 'r' + res.revision : '';
    renderCanvasList();
  }

  function renderCanvasList() {
    els.canvasHint.textContent = ui.canvases.length ? `${ui.canvases.length} found` : '';
    if (!ui.canvases.length) {
      els.canvasList.innerHTML = `<div class="muted">No three.js canvas detected yet.<br>Interact with the scene, then hit ⟳.</div>`;
      els.tree.innerHTML = '';
      return;
    }
    els.canvasList.innerHTML = '';
    for (const c of ui.canvases) {
      const el = document.createElement('button');
      el.className = 'item' + (ui.selectedCanvas === c.index ? ' active' : '');
      el.innerHTML = `
        <div class="item-main">Canvas #${c.index} ${c.id ? '· #' + c.id : ''}</div>
        <div class="item-sub">${c.drawingW}×${c.drawingH}px · ${c.sceneCount} scene(s) · ${c.meshCount} mesh · ${fmtNum(c.triCount)} tris</div>`;
      el.onmouseenter = () => highlightCanvas(c.index);
      el.onmouseleave = () => { if (ui.selectedCanvas !== c.index) clearHighlight(); };
      el.onclick = () => selectCanvas(c.index);
      els.canvasList.appendChild(el);
    }
    // Convenience: with a single canvas, select it automatically so the object tree
    // shows without an extra click (the common case).
    if (ui.canvases.length === 1 && ui.selectedCanvas === null) {
      dbg('auto-selecting the only canvas');
      selectCanvas(ui.canvases[0].index);
    } else if (ui.selectedCanvas === null) {
      els.tree.innerHTML = `<div class="muted">Select a canvas above to list its objects.</div>`;
    }
  }

  async function selectCanvas(index) {
    dbg('select canvas', index);
    ui.selectedCanvas = index;
    ui.selectedUuid = null; ui.selectedNode = null;
    highlightCanvas(index);
    renderCanvasList();
    updateExportBtn();
    els.tree.innerHTML = '<div class="muted">Loading tree…</div>';
    let res;
    try { res = await call('tree', { index }); }
    catch (e) { dbg('tree error', e); els.tree.innerHTML = `<div class="err">${e.message}</div>`; return; }
    if (res.error) { dbg('tree returned error', res.error); els.tree.innerHTML = `<div class="err">${res.error}</div>`; return; }
    const roots = res.roots || [];
    dbg('tree loaded:', roots.length, 'root(s)', res.truncated ? '(truncated)' : '');
    els.treeHint.textContent = res.truncated ? '(truncated)' : '';
    els.tree.innerHTML = '';
    if (!roots.length) {
      els.tree.innerHTML = `<div class="muted">No objects captured for this canvas yet.<br>Interact with the scene, then hit ⟳.</div>`;
      return;
    }
    for (const rootNode of roots) els.tree.appendChild(renderNode(rootNode, 0));
  }

  function renderNode(node, depth) {
    const wrap = document.createElement('div');
    const rowEl = document.createElement('div');
    rowEl.className = 'node';
    rowEl.style.paddingLeft = (depth * 12 + 4) + 'px';

    const hasChildren = node.children && node.children.length;
    const twisty = document.createElement('span');
    twisty.className = 'twisty';
    twisty.textContent = hasChildren ? '▸' : '·';

    const icon = node.isMesh ? '▦' : node.isScene ? '◇' : node.isGroup ? '▤' : '○';
    const label = document.createElement('span');
    label.className = 'node-label';
    // Geometry size: own mesh count for a single mesh, aggregate for a group/scene.
    let info = '';
    if (node.geom) {
      info = ` · ${fmtNum(node.geom.tris)} tris · ${fmtNum(node.geom.verts)} verts`;
    } else if (node.stats.tris) {
      info = ` · ${fmtNum(node.stats.tris)} tris · ${node.stats.meshes} mesh`;
    } else if (node.stats.meshes) {
      info = ` · ${node.stats.meshes} mesh`;
    }
    const uvBadge = node.hasUV ? ' <span class="badge">UV</span>' : '';
    const texBadge = node.material && node.material.maps.length ? ` <span class="badge tex">${node.material.maps.length} tex</span>` : '';
    label.innerHTML = `<span class="icon">${icon}</span><span class="nm">${escapeHtml(node.name || node.type)}</span> <span class="ty">${node.type}</span><span class="cnt">${info}</span>${uvBadge}${texBadge}`;

    rowEl.appendChild(twisty);
    rowEl.appendChild(label);
    wrap.appendChild(rowEl);

    const childBox = document.createElement('div');
    if (hasChildren) {
      childBox.style.display = depth < 1 ? 'block' : 'none';
      twisty.textContent = childBox.style.display === 'block' ? '▾' : '▸';
      for (const c of node.children) childBox.appendChild(renderNode(c, depth + 1));
      twisty.onclick = (ev) => {
        ev.stopPropagation();
        const open = childBox.style.display === 'none';
        childBox.style.display = open ? 'block' : 'none';
        twisty.textContent = open ? '▾' : '▸';
      };
    }
    wrap.appendChild(childBox);

    rowEl.onclick = () => {
      root.querySelectorAll('.node.sel').forEach((n) => n.classList.remove('sel'));
      rowEl.classList.add('sel');
      ui.selectedUuid = node.uuid;
      ui.selectedNode = node;
      dbg('selected object', node.type, `"${node.name}"`, node.uuid.slice(0, 8),
        { meshes: node.stats.meshes, hasUV: node.hasUV, maps: node.material && node.material.maps });
      updateExportBtn();
    };
    return wrap;
  }

  function updateExportBtn() {
    const ready = ui.selectedCanvas !== null && ui.selectedUuid;
    els.exportBtn.disabled = !ready;
    els.exportBtn.textContent = ready ? `Export "${ui.selectedNode?.name || ui.selectedNode?.type}"` : 'Export';
  }

  async function doExport() {
    if (ui.selectedCanvas === null || !ui.selectedUuid) return;
    const format = els.format.value;
    const options = {
      onlyVisible: els.onlyVisible.checked,
      includeTextures: els.withTex.checked,
    };
    dbg('export requested', { canvas: ui.selectedCanvas, uuid: ui.selectedUuid, format, options });
    els.exportBtn.disabled = true;
    logLine(`Preparing exporter…`);
    try {
      await injectExporter();
    } catch (e) {
      logLine('Could not load exporter: ' + e.message, 'err');
      els.exportBtn.disabled = false;
      return;
    }
    runExport(ui.selectedCanvas, ui.selectedUuid, format, options, {
      onLog: (m, lvl) => logLine(m, lvl),
      onDone: (m) => {
        logLine(`✓ Saved ${m.filename} (${fmtBytes(m.bytes)})${m.textures != null ? `, ${m.textures} texture(s)` : ''}`, 'ok');
        els.exportBtn.disabled = false;
      },
      onError: (m) => { logLine('✗ ' + m, 'err'); els.exportBtn.disabled = false; },
    });
  }

  // ---- helpers ---------------------------------------------------------------
  function fmtNum(n) {
    if (n == null) return '0';
    if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'k';
    return String(n);
  }
  function fmtBytes(n) {
    if (!n) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB']; let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return n.toFixed(i ? 1 : 0) + ' ' + u[i];
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // ---- show/hide -------------------------------------------------------------
  let visible = false;
  function show() {
    if (!host) buildUI();
    host.style.display = 'block';
    visible = true;
    refresh();
  }
  function hide() {
    if (host) host.style.display = 'none';
    visible = false;
    clearHighlight();
  }
  function toggle() { visible ? hide() : show(); }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'M3E_TOGGLE') toggle();
  });

  window.addEventListener('scroll', () => { if (visible && ui.selectedCanvas !== null) highlightCanvas(ui.selectedCanvas); }, true);
  window.addEventListener('resize', () => { if (visible && ui.selectedCanvas !== null) highlightCanvas(ui.selectedCanvas); });

  const STYLE = `
    .panel{width:340px;max-height:82vh;overflow:auto;background:#1b1d21;color:#e6e8ea;font:13px/1.45 -apple-system,Segoe UI,Roboto,sans-serif;border:1px solid #33363d;border-radius:12px;box-shadow:0 12px 40px rgba(0,0,0,.5)}
    header{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid #2a2d33;position:sticky;top:0;background:#1b1d21;z-index:2}
    .title{font-weight:600;flex:0 0 auto}
    .rev{color:#7a8;font-size:11px;flex:1}
    .icon{background:#2a2d33;color:#cbd;border:none;border-radius:6px;width:26px;height:26px;cursor:pointer;font-size:14px}
    .icon:hover{background:#3a3d44}
    .step{padding:10px 12px;border-bottom:1px solid #24262b}
    .label{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#8b909a;margin-bottom:8px;font-weight:600}
    .hint{color:#5f6570;font-weight:400;text-transform:none;letter-spacing:0}
    .list{display:flex;flex-direction:column;gap:6px;max-height:150px;overflow:auto}
    .item{text-align:left;background:#24262b;border:1px solid transparent;border-radius:8px;padding:8px 10px;cursor:pointer;color:#e6e8ea}
    .item:hover{border-color:#3a4048}
    .item.active{border-color:#16d6c6;background:#12312e}
    .item-main{font-weight:600;font-size:12px}
    .item-sub{font-size:11px;color:#8b909a;margin-top:2px}
    .tree{min-height:52px;max-height:220px;overflow:auto;font-size:12px;background:#161719;border-radius:8px;padding:4px}
    .node{display:flex;align-items:center;gap:4px;padding:2px 4px;border-radius:5px;cursor:pointer;white-space:nowrap}
    .node:hover{background:#24262b}
    .node.sel{background:#12312e;outline:1px solid #16d6c6}
    .twisty{width:12px;display:inline-block;text-align:center;color:#8b909a;cursor:pointer;flex:0 0 auto}
    .node-label{overflow:hidden;text-overflow:ellipsis}
    .icon{ }
    .node-label .icon{color:#16d6c6;margin-right:4px}
    .nm{color:#e6e8ea}
    .ty{color:#6b7280;font-size:11px;margin-left:4px}
    .cnt{color:#8b909a}
    .badge{background:#2a3d5a;color:#9cc5ff;border-radius:4px;padding:0 4px;font-size:10px;margin-left:4px}
    .badge.tex{background:#3d2a5a;color:#c99cff}
    .row{margin-bottom:8px}
    select{width:100%;background:#24262b;color:#e6e8ea;border:1px solid #33363d;border-radius:7px;padding:7px}
    .chk{display:flex;align-items:center;gap:6px;font-size:12px;color:#c4c8cf;margin:6px 0}
    .primary{width:100%;margin-top:8px;background:#16d6c6;color:#06201d;border:none;border-radius:8px;padding:9px;font-weight:700;cursor:pointer}
    .primary:disabled{background:#2a2d33;color:#5f6570;cursor:not-allowed}
    .primary:not(:disabled):hover{background:#28e8d7}
    .log{padding:8px 12px;max-height:120px;overflow:auto;font:11px/1.5 ui-monospace,Menlo,monospace}
    .logline{color:#a9b0ba}
    .logline.ok{color:#5fd39a}
    .logline.err{color:#ff8b8b}
    .muted{color:#6b7280;font-size:12px;padding:4px}
    .err{color:#ff8b8b;font-size:12px;padding:4px}
  `;
})();
