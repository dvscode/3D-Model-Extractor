// exporter-entry.js — bundled by esbuild into dist/exporter.bundle.js.
// Injected into the page's MAIN world on demand (first export). It reuses the
// live object graph captured by hook.js (window.__M3E_HOOK__) and runs three.js's
// own exporters against it. three's exporters duck-type via .isMesh /
// .isMeshStandardMaterial flags, so a bundled three works on the page's objects.
import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { OBJExporter } from 'three/examples/jsm/exporters/OBJExporter.js';
import JSZip from 'jszip';

const CH_IN = 'm3e/export-req';
const CH_OUT = 'm3e/export-res';

function debugOn() { try { return localStorage.getItem('M3E_DEBUG') !== '0'; } catch (_) { return true; } }
function dbg(...a) { if (debugOn()) try { console.debug('%c[m3e:export]', 'color:#ff8b3d', ...a); } catch (_) {} }

function log(id, message, level = 'info') {
  dbg(message);
  window.postMessage({ channel: CH_OUT, id, event: 'log', level, message }, '*');
}
function done(id, payload) {
  dbg('done', payload);
  window.postMessage({ channel: CH_OUT, id, event: 'done', ...payload }, '*');
}
function fail(id, message) {
  dbg('ERROR', message);
  window.postMessage({ channel: CH_OUT, id, event: 'error', message }, '*');
}

function findObject(index, uuid) {
  const state = window.__M3E_HOOK__;
  if (!state) return null;
  for (const entry of state.captures.values()) {
    if (state.canvasIndex.get(entry.canvas) !== index) continue;
    for (const scene of entry.scenes.values()) {
      let hit = null;
      scene.traverse((o) => { if (!hit && o.uuid === uuid) hit = o; });
      if (hit) return hit;
    }
  }
  return null;
}

function sanitize(name, fallback) {
  const base = (name || fallback || 'model').replace(/[^a-z0-9_\-]+/gi, '_').replace(/^_+|_+$/g, '');
  return base || fallback || 'model';
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 4000);
}

// ---------------------------------------------------------------------------
// GLB export — textures + UVs embedded natively.
// ---------------------------------------------------------------------------
// Sanitize the subtree so three's exporters don't crash on objects produced by a
// DIFFERENT three version than the one we bundle. Known cross-version traps, all of
// which surface as "Cannot read properties of undefined (reading 'x')":
//   • Object3D.pivot — added in three r180, defaults to null. GLTFExporter guards with
//     `if (object.pivot !== null)`, so objects from older three (pivot === undefined)
//     wrongly take the pivot path and dereference undefined.x. We set missing pivot to null.
//   • texture.offset / repeat / center and material.normalScale — GLTFExporter reads
//     `.x` on these Vector2s directly; older/custom objects may omit them.
// Everything we touch is recorded and restored afterwards so the live scene is unchanged.
const TEX_KEYS = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap',
  'emissiveMap', 'alphaMap', 'bumpMap', 'displacementMap', 'specularMap',
  'clearcoatMap', 'clearcoatNormalMap', 'clearcoatRoughnessMap', 'sheenColorMap',
  'transmissionMap', 'thicknessMap', 'lightMap', 'envMap'];

function isVec2(v) { return v && typeof v.x === 'number' && typeof v.y === 'number'; }

function sanitizeForExport(object) {
  const patches = [];
  const ensure = (owner, key, x, y) => {
    if (!isVec2(owner[key])) {
      patches.push({ owner, key, had: Object.prototype.hasOwnProperty.call(owner, key), old: owner[key] });
      owner[key] = new THREE.Vector2(x, y);
    }
  };
  const ensureNull = (owner, key) => {
    if (owner[key] === undefined) {
      patches.push({ owner, key, had: false, old: undefined });
      owner[key] = null;
    }
  };
  const seenTex = new Set(), seenMat = new Set();
  object.traverse((o) => {
    // Object3D fields newer three versions expect to exist (older objects omit them).
    ensureNull(o, 'pivot');
    const mats = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
    for (const m of mats) {
      if (!m || seenMat.has(m)) continue;
      seenMat.add(m);
      if (m.normalMap) ensure(m, 'normalScale', 1, 1);
      if (m.clearcoatNormalMap) ensure(m, 'clearcoatNormalScale', 1, 1);
      for (const k of TEX_KEYS) {
        const t = m[k];
        if (t && typeof t === 'object' && !seenTex.has(t)) {
          seenTex.add(t);
          ensure(t, 'offset', 0, 0);
          ensure(t, 'repeat', 1, 1);
          ensure(t, 'center', 0, 0);
        }
      }
    }
  });
  if (patches.length) dbg(`sanitized ${patches.length} missing field(s) (pivot/Vector2) before export`);
  return function restore() {
    for (const p of patches) {
      if (p.had) p.owner[p.key] = p.old; else delete p.owner[p.key];
    }
  };
}

// ---------------------------------------------------------------------------
function exportGLB(id, object, options) {
  const restore = sanitizeForExport(object);
  const finish = (fn) => { try { restore(); } catch (_) {} fn(); };
  const exporter = new GLTFExporter();
  const filename = sanitize(object.name, object.type) + '.glb';
  log(id, 'Serializing to GLB…');
  try {
    exporter.parse(
      object,
      (result) => finish(() => {
        const blob = result instanceof ArrayBuffer
          ? new Blob([result], { type: 'model/gltf-binary' })
          : new Blob([JSON.stringify(result, null, 2)], { type: 'model/gltf+json' });
        triggerDownload(blob, filename);
        done(id, { filename, bytes: blob.size });
      }),
      (err) => finish(() => {
        dbg('GLTFExporter error', err && err.stack);
        fail(id, 'GLTFExporter failed: ' + (err?.message || err));
      }),
      {
        binary: true,
        onlyVisible: options.onlyVisible !== false,
        embedImages: true,
        includeCustomExtensions: true,
        maxTextureSize: options.maxTextureSize || Infinity,
      }
    );
  } catch (err) {
    finish(() => {
      dbg('GLTFExporter threw synchronously', err && err.stack);
      fail(id, 'GLTFExporter failed: ' + (err?.message || err));
    });
  }
}

// ---------------------------------------------------------------------------
// OBJ export — OBJ (+UVs) + MTL + PNG textures, packaged in a .zip.
// three's OBJExporter emits geometry + `usemtl` refs only, so we build the MTL
// and extract texture images ourselves.
// ---------------------------------------------------------------------------
async function textureToPNG(texture) {
  const image = texture.image;
  if (!image) return null;
  let w = image.width || image.videoWidth || 0;
  let h = image.height || image.videoHeight || 0;

  const canvas = document.createElement('canvas');
  if (image.data && image.width && image.height) {
    // DataTexture: raw typed-array pixels.
    w = image.width; h = image.height;
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    const src = image.data;
    const out = ctx.createImageData(w, h);
    const channels = src.length / (w * h);
    for (let i = 0; i < w * h; i++) {
      out.data[i * 4 + 0] = src[i * channels + 0] ?? 0;
      out.data[i * 4 + 1] = src[i * channels + 1] ?? 0;
      out.data[i * 4 + 2] = src[i * channels + 2] ?? 0;
      out.data[i * 4 + 3] = channels >= 4 ? (src[i * channels + 3] ?? 255) : 255;
    }
    ctx.putImageData(out, 0, 0);
  } else {
    if (!w || !h) return null;
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    try {
      ctx.drawImage(image, 0, 0, w, h);
    } catch (_) {
      return null; // e.g. compressed textures that can't be drawn to 2D canvas
    }
  }
  const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
  return blob;
}

function colorToRGB(c) {
  if (!c) return '1.000 1.000 1.000';
  return `${c.r.toFixed(3)} ${c.g.toFixed(3)} ${c.b.toFixed(3)}`;
}

async function exportOBJ(id, object, options) {
  const restore = sanitizeForExport(object);
  try {
    return await exportOBJInner(id, object, options);
  } finally {
    try { restore(); } catch (_) {}
  }
}

async function exportOBJInner(id, object, options) {
  const objExporter = new OBJExporter();
  const baseName = sanitize(object.name, object.type);
  log(id, 'Serializing to OBJ…');
  let objText = objExporter.parse(object);
  objText = `# Exported by 3D Model Extractor\nmtllib ${baseName}.mtl\n` + objText;

  // Collect unique materials referenced by the object.
  const materials = new Map(); // name -> material
  object.traverse((o) => {
    if (!o.isMesh || !o.material) return;
    const arr = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of arr) {
      const name = m.name || m.uuid;
      if (!materials.has(name)) materials.set(name, m);
    }
  });

  const zip = new JSZip();
  const textureFiles = new Map(); // texture.uuid -> filename
  let texCount = 0;

  async function addTexture(tex) {
    if (!tex) return null;
    if (textureFiles.has(tex.uuid)) return textureFiles.get(tex.uuid);
    if (options.includeTextures === false) return null;
    const blob = await textureToPNG(tex);
    if (!blob) return null;
    const fname = `${baseName}_tex${texCount++}.png`;
    zip.file(fname, blob);
    textureFiles.set(tex.uuid, fname);
    return fname;
  }

  let mtl = '# Exported by 3D Model Extractor\n';
  for (const [name, m] of materials) {
    mtl += `\nnewmtl ${name.replace(/\s+/g, '_')}\n`;
    mtl += `Kd ${colorToRGB(m.color)}\n`;
    if (m.emissive) mtl += `Ke ${colorToRGB(m.emissive)}\n`;
    if (typeof m.opacity === 'number' && m.opacity < 1) mtl += `d ${m.opacity.toFixed(3)}\n`;
    if (typeof m.shininess === 'number') mtl += `Ns ${m.shininess.toFixed(1)}\n`;
    mtl += 'illum 2\n';
    const diffuse = await addTexture(m.map);
    if (diffuse) mtl += `map_Kd ${diffuse}\n`;
    const bump = await addTexture(m.normalMap || m.bumpMap);
    if (bump) mtl += `${m.normalMap ? 'norm' : 'bump'} ${bump}\n`;
    const alpha = await addTexture(m.alphaMap);
    if (alpha) mtl += `map_d ${alpha}\n`;
  }

  zip.file(`${baseName}.obj`, objText);
  zip.file(`${baseName}.mtl`, mtl);
  log(id, `Packaging ${textureFiles.size} texture(s) into zip…`);
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  triggerDownload(blob, `${baseName}.zip`);
  done(id, { filename: `${baseName}.zip`, bytes: blob.size, textures: textureFiles.size });
}

// ---------------------------------------------------------------------------
window.addEventListener('message', async (event) => {
  if (event.source !== window) return;
  const msg = event.data;
  if (!msg || msg.channel !== CH_IN) return;
  const { id, index, uuid, format, options = {} } = msg;
  try {
    dbg('export-req', { index, uuid: uuid && uuid.slice(0, 8), format, options });
    const object = findObject(index, uuid);
    if (!object) return fail(id, 'Object not found (it may have been disposed).');
    dbg('resolved object', object.type, `"${object.name}"`);
    log(id, `Exporting "${object.name || object.type}" as ${format.toUpperCase()}…`);
    if (format === 'glb') exportGLB(id, object, options);
    else if (format === 'obj') await exportOBJ(id, object, options);
    else fail(id, 'Unknown format: ' + format);
  } catch (err) {
    fail(id, String(err?.stack || err?.message || err));
  }
});

window.__M3E_EXPORTER_READY__ = true;
dbg('exporter bundle ready in MAIN world');
window.postMessage({ channel: CH_OUT, event: 'ready' }, '*');
