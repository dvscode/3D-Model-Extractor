// hook.js — runs in the page's MAIN world at document_start, BEFORE three.js loads.
//
// Responsibilities:
//   1. Capture live three.js renderers/scenes without requiring the app to expose globals.
//   2. Maintain a canvas -> { scenes, camera, renderer } map.
//   3. Answer RPC requests from the content script (list canvases, dump object tree).
//
// The heavy export logic lives in dist/exporter.bundle.js which is injected on demand
// and reads the same window.__M3E_HOOK__ state.
(function () {
  if (window.__M3E_HOOK__) return;

  /** @type {Map<HTMLCanvasElement, {canvas:HTMLCanvasElement, scenes:Map<string,any>, camera:any, renderer:any}>} */
  const captures = new Map();
  const state = { captures, revision: null, canvasIndex: new WeakMap(), nextIndex: 0 };
  window.__M3E_HOOK__ = state;

  const MSG_IN = 'm3e/req';
  const MSG_OUT = 'm3e/res';
  const MAX_TREE_NODES = 20000;

  // Debug logging — on unless localStorage.M3E_DEBUG === '0'. localStorage is shared
  // across the page, the isolated content world, and the injected exporter, so one flag
  // controls them all: localStorage.M3E_DEBUG = '0' to silence, '1'/absent to log.
  function debugOn() { try { return localStorage.getItem('M3E_DEBUG') !== '0'; } catch (_) { return true; } }
  function dbg(...a) { if (debugOn()) try { console.debug('%c[m3e:hook]', 'color:#16d6c6', ...a); } catch (_) {} }
  dbg('hook installed at document_start');

  function indexOfCanvas(canvas) {
    let i = state.canvasIndex.get(canvas);
    if (i === undefined) {
      i = state.nextIndex++;
      state.canvasIndex.set(canvas, i);
    }
    canvas.setAttribute('data-m3e-index', String(i));
    return i;
  }

  function register(renderer, scene, camera) {
    try {
      if (!renderer || !scene) return;
      const canvas = renderer.domElement;
      if (!canvas || canvas.nodeName !== 'CANVAS') return;
      let entry = captures.get(canvas);
      if (!entry) {
        entry = { canvas, scenes: new Map(), camera: null, renderer };
        captures.set(canvas, entry);
        const idx = indexOfCanvas(canvas);
        dbg(`captured new canvas #${idx}`, `${canvas.width}x${canvas.height}`, canvas);
      }
      entry.renderer = renderer;
      if (camera) entry.camera = camera;
      // Only record real Object3D graphs (Scene or any Object3D used as a root).
      if (scene && (scene.isScene || scene.isObject3D) && !entry.scenes.has(scene.uuid)) {
        entry.scenes.set(scene.uuid, scene);
        dbg(`canvas #${state.canvasIndex.get(canvas)} +scene`, scene.type, scene.uuid.slice(0, 8),
          `(children: ${scene.children ? scene.children.length : 0})`);
      } else if (scene && (scene.isScene || scene.isObject3D)) {
        entry.scenes.set(scene.uuid, scene);
      }
    } catch (_) {}
  }

  // --- Strategy A: wrap a renderer's render() method. ---
  // NOTE: three's WebGLRenderer defines `this.render = function(){}` as an INSTANCE
  // property inside its constructor — it is NOT on WebGLRenderer.prototype. So we must
  // patch each renderer instance we get hold of, not the prototype.
  const patched = new WeakSet();
  function patchRenderer(renderer) {
    if (!renderer || patched.has(renderer) || typeof renderer.render !== 'function') return false;
    const orig = renderer.render;
    renderer.render = function (scene, camera) {
      try {
        // Only capture renders to the default framebuffer (what the user actually sees).
        const toScreen = !this.getRenderTarget || this.getRenderTarget() === null;
        if (toScreen) register(this, scene, camera);
      } catch (_) {}
      return orig.apply(this, arguments);
    };
    patched.add(renderer);
    dbg('patched renderer instance', renderer.constructor && renderer.constructor.name, renderer.domElement);
    return true;
  }

  // --- Strategy B: three.js dispatches CustomEvents to __THREE_DEVTOOLS__ on construction. ---
  // Defining it here (pre-three) lets us observe renderers regardless of globals.
  try {
    const devtools = new EventTarget();
    devtools.addEventListener('observe', (e) => {
      const obj = e.detail;
      if (!obj) return;
      // A renderer: has render() + a canvas. Patch this instance.
      if (typeof obj.render === 'function' && obj.domElement && obj.domElement.nodeName === 'CANVAS') {
        dbg('observe: renderer detected via __THREE_DEVTOOLS__');
        patchRenderer(obj);
      }
    });
    dbg('__THREE_DEVTOOLS__ defined; awaiting three.js');
    devtools.addEventListener('devtools', (e) => {
      try { state.revision = e.detail?.revision ?? state.revision; } catch (_) {}
    });
    Object.defineProperty(window, '__THREE_DEVTOOLS__', {
      value: devtools,
      configurable: true,
      writable: false,
    });
  } catch (_) {}

  // --- Strategy C: fallback for apps that expose a window.THREE global. ---
  // Wrap the WebGLRenderer constructor so every future instance gets patched, in case
  // the observe event was missed (e.g. hook injected slightly late). Also grabs REVISION.
  function wrapConstructor(T, key) {
    const Ctor = T && T[key];
    if (typeof Ctor !== 'function' || Ctor.__m3eWrapped) return;
    function Wrapped(...args) {
      const inst = Reflect.construct(Ctor, args, new.target || Wrapped);
      try { patchRenderer(inst); } catch (_) {}
      return inst;
    }
    Wrapped.prototype = Ctor.prototype;
    Object.setPrototypeOf(Wrapped, Ctor);
    Wrapped.__m3eWrapped = true;
    try { T[key] = Wrapped; } catch (_) {}
  }
  let polls = 0;
  const poll = setInterval(() => {
    polls++;
    const T = window.THREE;
    if (T) {
      if (T.REVISION && !state.revision) { state.revision = T.REVISION; dbg('window.THREE found, r' + T.REVISION); }
      wrapConstructor(T, 'WebGLRenderer');
      wrapConstructor(T, 'WebGPURenderer');
    }
    if (polls > 40) clearInterval(poll); // ~20s at 500ms
  }, 500);

  // ---------------------------------------------------------------------------
  // Scene-graph helpers
  // ---------------------------------------------------------------------------
  function scenesForCanvas(index) {
    for (const entry of captures.values()) {
      if (state.canvasIndex.get(entry.canvas) === index) return entry;
    }
    return null;
  }

  // Triangle + vertex count of a single mesh's own geometry.
  function geomStats(obj) {
    if (!obj.isMesh || !obj.geometry) return null;
    const g = obj.geometry;
    const pos = g.attributes && g.attributes.position;
    const verts = pos ? pos.count : 0;
    const tris = g.index ? g.index.count / 3 : (pos ? pos.count / 3 : 0);
    return { verts, tris: Math.round(tris) };
  }

  function countDescendants(obj) {
    let total = 0, meshes = 0, verts = 0, tris = 0;
    obj.traverse((o) => {
      total++;
      const gs = geomStats(o);
      if (gs) { meshes++; verts += gs.verts; tris += gs.tris; }
    });
    return { total: total - 1, meshes, verts, tris };
  }

  function summarize(obj) {
    const geo = obj.geometry;
    return {
      uuid: obj.uuid,
      name: obj.name || '',
      type: obj.type || obj.constructor?.name || 'Object3D',
      isMesh: !!obj.isMesh,
      isGroup: !!obj.isGroup,
      isScene: !!obj.isScene,
      visible: obj.visible !== false,
      childCount: obj.children ? obj.children.length : 0,
      hasUV: !!(geo && geo.attributes && geo.attributes.uv),
      geom: geomStats(obj),
      material: obj.material ? materialSummary(obj.material) : null,
    };
  }

  function materialSummary(mat) {
    const arr = Array.isArray(mat) ? mat : [mat];
    const maps = new Set();
    for (const m of arr) {
      for (const key of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap', 'alphaMap', 'bumpMap', 'specularMap']) {
        if (m && m[key]) maps.add(key);
      }
    }
    return { count: arr.length, name: arr.map((m) => m?.name).filter(Boolean).join(', '), maps: [...maps] };
  }

  let nodeBudget = 0;
  function buildNode(obj, depth) {
    if (nodeBudget++ > MAX_TREE_NODES) return null;
    const node = summarize(obj);
    node.stats = countDescendants(obj);
    node.children = [];
    if (obj.children && obj.children.length) {
      for (const c of obj.children) {
        const child = buildNode(c, depth + 1);
        if (child) node.children.push(child);
      }
    }
    return node;
  }

  function buildTree(index) {
    const entry = scenesForCanvas(index);
    if (!entry) return { error: 'canvas not found or no scene captured yet' };
    nodeBudget = 0;
    const roots = [];
    for (const scene of entry.scenes.values()) {
      const node = buildNode(scene, 0);
      if (node) roots.push(node);
    }
    return { roots, truncated: nodeBudget > MAX_TREE_NODES };
  }

  function listCanvases() {
    const out = [];
    for (const entry of captures.values()) {
      const c = entry.canvas;
      const index = state.canvasIndex.get(c);
      indexOfCanvas(c); // ensure data attribute is set for highlighting
      let rect = null;
      try {
        const r = c.getBoundingClientRect();
        rect = { x: r.x, y: r.y, width: r.width, height: r.height };
      } catch (_) {}
      let objectCount = 0, meshCount = 0, triCount = 0;
      for (const s of entry.scenes.values()) {
        const st = countDescendants(s);
        objectCount += st.total;
        meshCount += st.meshes;
        triCount += st.tris;
      }
      out.push({
        index,
        width: c.width,
        height: c.height,
        drawingW: c.width,
        drawingH: c.height,
        cssW: Math.round(rect?.width || 0),
        cssH: Math.round(rect?.height || 0),
        rect,
        id: c.id || '',
        className: typeof c.className === 'string' ? c.className : '',
        sceneCount: entry.scenes.size,
        objectCount,
        meshCount,
        triCount,
        connected: c.isConnected,
      });
    }
    out.sort((a, b) => a.index - b.index);
    return { canvases: out, revision: state.revision };
  }

  // ---------------------------------------------------------------------------
  // RPC: content script (ISOLATED world) <-> hook (MAIN world) via postMessage
  // ---------------------------------------------------------------------------
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.channel !== MSG_IN) return;
    const { id, cmd, args } = msg;
    let result;
    try {
      if (cmd === 'ping') result = { ok: true, revision: state.revision, canvases: captures.size };
      else if (cmd === 'list') result = listCanvases();
      else if (cmd === 'tree') result = buildTree(args.index);
      else result = { error: 'unknown cmd: ' + cmd };
    } catch (err) {
      result = { error: String(err && err.message || err) };
    }
    dbg(`RPC ${cmd}`, args || '', '→',
      cmd === 'list' ? `${result.canvases ? result.canvases.length : 0} canvas` :
      cmd === 'tree' ? `${result.roots ? result.roots.length : 0} root(s)` : result);
    window.postMessage({ channel: MSG_OUT, id, result }, '*');
  });
})();
