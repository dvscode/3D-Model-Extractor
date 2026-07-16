// Headless verification of the capture + export pipeline.
// Injects hook.js before page scripts (mimicking the MAIN-world document_start content
// script), loads the test page, then drives the same postMessage RPC the overlay uses.
import puppeteer from 'puppeteer-core';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 8199;

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png' };
const server = createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/test/index.html';
  try {
    const buf = readFileSync(join(ROOT, p));
    res.writeHead(200, { 'content-type': MIME[extname(p)] || 'application/octet-stream' });
    res.end(buf);
  } catch { res.writeHead(404); res.end('nf'); }
});
await new Promise((r) => server.listen(PORT, r));

const hookSrc = readFileSync(join(ROOT, 'src/hook.js'), 'utf8');
const exporterSrc = readFileSync(join(ROOT, 'dist/exporter.bundle.js'), 'utf8');

const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] });
const page = await browser.newPage();
page.on('console', (m) => { if (m.type() === 'error') console.log('  [page error]', m.text()); });

// This is the crux: run hook.js BEFORE any page script — exactly like world:MAIN + document_start.
await page.evaluateOnNewDocument(hookSrc);
await page.goto(`http://localhost:${PORT}/test/index.html`, { waitUntil: 'networkidle0' });
await new Promise((r) => setTimeout(r, 1500)); // let a few frames render

let failures = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? '✅' : '❌'} ${name}${extra ? ' — ' + extra : ''}`); if (!ok) failures++; };

// RPC helper mirroring content.js
async function rpc(cmd, args) {
  return page.evaluate((cmd, args) => new Promise((resolve) => {
    const id = Math.random();
    const on = (e) => {
      if (e.source === window && e.data?.channel === 'm3e/res' && e.data.id === id) {
        window.removeEventListener('message', on); resolve(e.data.result);
      }
    };
    window.addEventListener('message', on);
    window.postMessage({ channel: 'm3e/req', id, cmd, args }, '*');
  }), cmd, args);
}

// 1. Hook alive
const ping = await rpc('ping');
check('hook responds to ping', !!ping?.ok, `three r${ping?.revision}`);

// 2. Canvas captured
const list = await rpc('list');
const canvases = list?.canvases || [];
check('captured a three.js canvas', canvases.length >= 1, `${canvases.length} canvas`);
const cv = canvases[0];
check('canvas has a scene + meshes', cv && cv.sceneCount >= 1 && cv.meshCount >= 1,
  cv && `${cv.sceneCount} scene, ${cv.meshCount} mesh, ${cv.objectCount} obj`);

// 3. Object tree includes the demo cube
const tree = await rpc('tree', { index: cv.index });
let demo = null;
(function walk(nodes) { for (const n of nodes || []) { if (n.name === 'DemoCube') demo = n; walk(n.children); } })(tree?.roots);
check('scene tree contains DemoCube', !!demo);
check('DemoCube reports UV coords', !!demo?.hasUV);
check('DemoCube reports a texture map', !!demo?.material?.maps?.includes('map'));
check('DemoCube reports triangle/vertex counts', demo?.geom?.tris === 12 && demo?.geom?.verts === 24,
  demo?.geom && `${demo.geom.tris} tris, ${demo.geom.verts} verts`);

// 4. Export GLB — inject exporter bundle, capture the download bytes
await page.evaluateOnNewDocument(''); // no-op keep API warm
const glb = await page.evaluate(async (src, uuid, index) => {
  // Intercept the download so we can inspect the bytes instead of hitting disk.
  const grabbed = {};
  const origCreate = URL.createObjectURL;
  URL.createObjectURL = (blob) => { grabbed.blob = blob; return 'blob:intercepted'; };
  const a = document.createElement('a');
  Object.defineProperty(a, 'click', { value: () => {} });
  const origAnchor = document.createElement.bind(document);
  document.createElement = (t) => (t === 'a' ? a : origAnchor(t));

  const s = document.createElement.__proto__ ? origAnchor('script') : origAnchor('script');
  s.textContent = src; document.head.appendChild(s); // run exporter bundle in-page

  const result = await new Promise((resolve) => {
    const on = (e) => {
      if (e.source !== window || e.data?.channel !== 'm3e/export-res') return;
      if (e.data.event === 'done') { window.removeEventListener('message', on); resolve({ ok: true, ...e.data }); }
      if (e.data.event === 'error') { window.removeEventListener('message', on); resolve({ ok: false, message: e.data.message }); }
    };
    window.addEventListener('message', on);
    window.postMessage({ channel: 'm3e/export-req', id: 'glb1', index, uuid, format: 'glb', options: {} }, '*');
  });
  document.createElement = origAnchor;
  URL.createObjectURL = origCreate;
  if (grabbed.blob) result.head = Array.from(new Uint8Array(await grabbed.blob.slice(0, 4).arrayBuffer()));
  return result;
}, exporterSrc, demo.uuid, cv.index);

check('GLB export completed', glb?.ok, glb?.ok ? `${glb.bytes} bytes` : glb?.message);
const magic = glb?.head ? String.fromCharCode(...glb.head) : '';
check('GLB has valid glTF magic header', magic === 'glTF', `magic="${magic}"`);

// 5. Export OBJ (.zip)
const obj = await page.evaluate((uuid, index) => {
  const grabbed = {};
  const origCreate = URL.createObjectURL;
  URL.createObjectURL = (blob) => { grabbed.blob = blob; return 'blob:intercepted'; };
  const origAnchor = document.createElement.bind(document);
  const a = origAnchor('a'); a.click = () => {};
  document.createElement = (t) => (t === 'a' ? a : origAnchor(t));
  return new Promise(async (resolve) => {
    const on = async (e) => {
      if (e.source !== window || e.data?.channel !== 'm3e/export-res') return;
      if (e.data.event === 'done') {
        window.removeEventListener('message', on);
        const head = grabbed.blob ? Array.from(new Uint8Array(await grabbed.blob.slice(0, 2).arrayBuffer())) : [];
        document.createElement = origAnchor; URL.createObjectURL = origCreate;
        resolve({ ok: true, ...e.data, head });
      }
      if (e.data.event === 'error') { window.removeEventListener('message', on); resolve({ ok: false, message: e.data.message }); }
    };
    window.addEventListener('message', on);
    window.postMessage({ channel: 'm3e/export-req', id: 'obj1', index, uuid, format: 'obj', options: { includeTextures: true } }, '*');
  });
}, demo.uuid, cv.index);

check('OBJ export completed', obj?.ok, obj?.ok ? `${obj.bytes} bytes, ${obj.textures} tex` : obj?.message);
check('OBJ zip has PK header', obj?.head && obj.head[0] === 0x50 && obj.head[1] === 0x4b);
check('OBJ zip contains a texture', obj?.textures >= 1);

// 6. Regression for the reported crash: a texture missing offset/repeat/center made
// GLTFExporter throw "Cannot read properties of undefined (reading 'x')". Break the
// demo texture the same way, then confirm the sanitizer lets the export succeed.
const repro = await page.evaluate(async (uuid, index) => {
  // Find the live object and strip the Vector2 fields off its texture + material.
  const state = window.__M3E_HOOK__;
  let obj = null;
  for (const e of state.captures.values())
    for (const s of e.scenes.values()) s.traverse((o) => { if (o.uuid === uuid) obj = o; });
  const mat = obj && (Array.isArray(obj.material) ? obj.material[0] : obj.material);
  const tex = mat && mat.map;
  const before = { hadOffset: !!(tex && tex.offset), hadRepeat: !!(tex && tex.repeat) };
  if (tex) { delete tex.offset; delete tex.repeat; delete tex.center; }
  if (mat) { mat.normalMap = mat.normalMap; delete mat.normalScale; }
  // Simulate objects from an older three (no Object3D.pivot) — the reported crash.
  if (obj) obj.traverse((o) => { delete o.pivot; });

  const grabbed = {};
  const origCreate = URL.createObjectURL;
  URL.createObjectURL = (b) => { grabbed.blob = b; return 'blob:x'; };
  const origAnchor = document.createElement.bind(document);
  const a = origAnchor('a'); a.click = () => {};
  document.createElement = (t) => (t === 'a' ? a : origAnchor(t));
  const res = await new Promise((resolve) => {
    const on = (e) => {
      if (e.source !== window || e.data?.channel !== 'm3e/export-res') return;
      if (e.data.event === 'done') { window.removeEventListener('message', on); resolve({ ok: true, ...e.data }); }
      if (e.data.event === 'error') { window.removeEventListener('message', on); resolve({ ok: false, message: e.data.message }); }
    };
    window.addEventListener('message', on);
    window.postMessage({ channel: 'm3e/export-req', id: 'repro', index, uuid, format: 'glb', options: {} }, '*');
  });
  document.createElement = origAnchor;
  URL.createObjectURL = origCreate;
  if (grabbed.blob) res.head = String.fromCharCode(...new Uint8Array(await grabbed.blob.slice(0, 4).arrayBuffer()));
  // Confirm sanitizer restored the original absence (didn't leave junk on the live object).
  res.restoredOffset = !('offset' in tex);
  res.before = before;
  return res;
}, demo.uuid, cv.index);

check('GLB export survives older-three objects: missing pivot + texture Vector2s (crash regression)',
  repro?.ok && repro.head === 'glTF', repro?.ok ? `magic="${repro.head}"` : repro?.message);
check('sanitizer restored the live object (no leaked defaults)', repro?.restoredOffset === true);

await browser.close();
server.close();
console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed ✅');
process.exit(failures ? 1 : 0);
