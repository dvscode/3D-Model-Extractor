// DOM-level verification of the overlay: toggle open, select canvas, confirm the
// object tree renders, select an object, confirm Export enables.
import puppeteer from 'puppeteer-core';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 8200;
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png' };
const server = createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/test/index.html';
  try { const b = readFileSync(join(ROOT, p)); res.writeHead(200, { 'content-type': MIME[extname(p)] || 'application/octet-stream' }); res.end(b); }
  catch { res.writeHead(404); res.end('nf'); }
});
await new Promise((r) => server.listen(PORT, r));

const hookSrc = readFileSync(join(ROOT, 'src/hook.js'), 'utf8');
let contentSrc = readFileSync(join(ROOT, 'src/content.js'), 'utf8');

const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'] });
const page = await browser.newPage();
page.on('console', (m) => { if (m.type() === 'error') console.log('  [page error]', m.text()); });
page.on('pageerror', (e) => console.log('  [pageerror]', e.message));

// Stub chrome.* so the ISOLATED-world content script runs in-page, then load hook + content.
await page.evaluateOnNewDocument(hookSrc);
await page.evaluateOnNewDocument(`
  window.chrome = {
    runtime: {
      onMessage: { addListener: (fn) => { window.__M3E_ONMSG = fn; } },
      getURL: (p) => 'http://localhost:${PORT}/' + p,
    },
  };
`);
await page.evaluateOnNewDocument(contentSrc);
await page.goto(`http://localhost:${PORT}/test/index.html`, { waitUntil: 'networkidle0' });
await new Promise((r) => setTimeout(r, 1500));

let failures = 0;
const check = (n, ok, extra = '') => { console.log(`${ok ? '✅' : '❌'} ${n}${extra ? ' — ' + extra : ''}`); if (!ok) failures++; };
const q = (fn, ...a) => page.evaluate(fn, ...a);
const sroot = () => 'document.getElementById("m3e-host").shadowRoot';

// Open the overlay (simulate toolbar click)
await q(() => window.__M3E_ONMSG({ type: 'M3E_TOGGLE' }));
await new Promise((r) => setTimeout(r, 600));
check('overlay host mounted', await q(() => !!document.getElementById('m3e-host')));

const canvasCount = await q(() => document.getElementById('m3e-host').shadowRoot.querySelectorAll('.item').length);
check('canvas item rendered', canvasCount >= 1, `${canvasCount} item`);

// The reported bug: with a single canvas, the tree must auto-populate WITHOUT a click.
const autoNodes = await q(() => document.getElementById('m3e-host').shadowRoot.getElementById('tree').querySelectorAll('.node').length);
check('single canvas auto-selects and lists objects (no click needed)', autoNodes >= 1, `${autoNodes} node(s)`);

// Click the canvas row
await q(() => document.getElementById('m3e-host').shadowRoot.querySelector('.item').click());
await new Promise((r) => setTimeout(r, 800));

const treeInfo = await q(() => {
  const r = document.getElementById('m3e-host').shadowRoot;
  const tree = r.getElementById('tree');
  return { nodes: tree.querySelectorAll('.node').length, html: tree.innerHTML.slice(0, 120), height: tree.getBoundingClientRect().height };
});
check('object tree populated after selecting canvas', treeInfo.nodes >= 1, `${treeInfo.nodes} node(s), h=${Math.round(treeInfo.height)}px`);
if (!treeInfo.nodes) console.log('   tree.innerHTML:', JSON.stringify(treeInfo.html));

// Find and click the DemoCube node
const clicked = await q(() => {
  const r = document.getElementById('m3e-host').shadowRoot;
  const nodes = [...r.querySelectorAll('.node')];
  const target = nodes.find((n) => n.textContent.includes('DemoCube')) || nodes[nodes.length - 1];
  if (!target) return false;
  target.click();
  return true;
});
check('could click an object node', clicked);
await new Promise((r) => setTimeout(r, 300));

const exportState = await q(() => {
  const r = document.getElementById('m3e-host').shadowRoot;
  const btn = r.getElementById('export');
  return { disabled: btn.disabled, label: btn.textContent, selected: r.querySelectorAll('.node.sel').length };
});
check('object shows as selected', exportState.selected === 1);
check('Export button enabled after selection', !exportState.disabled, `"${exportState.label}"`);

await browser.close();
server.close();
console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll UI checks passed ✅');
process.exit(failures ? 1 : 0);
