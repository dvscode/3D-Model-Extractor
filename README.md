# 3D Model Extractor (three.js)

[![Security](https://github.com/dvscode/3D-Model-Extractor/actions/workflows/security.yml/badge.svg)](https://github.com/dvscode/3D-Model-Extractor/actions/workflows/security.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-blue.svg)
![Trivy](https://img.shields.io/badge/scanned%20by-Trivy-1904DA.svg)
![ClamAV](https://img.shields.io/badge/scanned%20by-ClamAV-38A3A5.svg)

A Chrome (MV3) extension that finds **three.js** canvases on any page, lets you browse
the live scene graph, and exports any object to **GLB** or **OBJ** — with UVs and textures.

> ⚠️ **Intended for legitimate use only.** See the [Responsible use](#responsible-use) section
> before you use this on content you don't own. Do not use it to copy or redistribute 3D assets
> you don't have the rights to.

## Screenshots

| Overlay & object tree | Canvas highlight | Export |
|-----------------------|------------------|--------|
| ![Overlay with the object tree](docs/screenshots/overlay.png) | ![Canvas highlight on the page](docs/screenshots/canvas-highlight.png) | ![Export step](docs/screenshots/export.png) |

## How it works

| Piece | World | Job |
|-------|-------|-----|
| `src/hook.js` | MAIN, `document_start` | Defines `window.__THREE_DEVTOOLS__` *before* three.js loads. three's `WebGLRenderer` dispatches an `observe` event to it, so the hook patches `render()` and builds a **canvas → scene(s) → camera** map — even when the app never exposes a global. |
| `src/content.js` | ISOLATED | The Shadow-DOM overlay UI. Talks to the hook over `postMessage` RPC; highlights the selected canvas on the page. |
| `dist/exporter.bundle.js` | MAIN (injected on first export) | Bundled `three` + `GLTFExporter` + `OBJExporter` + `JSZip`. Runs against the page's live objects (three's exporters duck-type via `.isMesh`/`.isMeshStandardMaterial`, so a bundled three works fine). |
| `src/background.js` | service worker | Toggles the overlay when you click the toolbar icon. |

- **GLB** → one file, UVs + textures embedded (native `GLTFExporter`).
- **OBJ** → `.obj` + `.mtl` + PNG textures, zipped (three's `OBJExporter` is geometry-only, so the MTL and texture extraction are done here).

## Build

```bash
npm install
npm run build      # → dist/exporter.bundle.js   (npm run watch to rebuild on change)
npm run icons      # regenerate placeholder icons (optional)
```

## Load in Chrome

1. `chrome://extensions` → enable **Developer mode**.
2. **Load unpacked** → select this folder.
3. Open a page with a three.js scene (or the test page below) and **reload it**
   (the hook must run at `document_start`, so pages open before install need a refresh).
4. Click the extension's toolbar icon to open the overlay.

## Use

1. **Canvas** — pick from the detected three.js canvases (hover to highlight on the page).
   If nothing shows, interact with the scene once, then hit **⟳**.
2. **Object** — click any node in the scene tree. Badges show `UV` and texture counts.
3. **Export** — choose **GLB** or **OBJ (.zip)**, toggle options, hit **Export**.
   The file downloads via the browser.

## Test page

`test/index.html` is a self-contained three.js scene. It loads a **procedurally textured
demo cube** immediately, and lets you **drop in your own model + textures** to test against.

Serve it over http (ES modules + the addon loaders don't work from `file://`):

```bash
npx serve .          # or: python3 -m http.server 8000
# open http://localhost:8000/test/
```

- Drop a `.glb` / `.gltf` / `.obj` (+`.mtl`) / `.fbx` **plus its texture images** onto the panel,
  or click **Choose files…**.
- Or drop your model at `test/models/model.glb` and it auto-loads on page open.
- The viewport starts at a quarter of the screen; use the **⛶** button (or press **F**) to
  toggle fullscreen.

Then open the extension, select the canvas, pick your object, and export.

## Debug logging

All three scripts log to the DevTools console, prefixed and color-coded:
`[m3e:hook]` (capture), `[m3e:ui]` (overlay), `[m3e:export]` (exporter). They're **on by
default**. Toggle via a single flag shared across all worlds (set it in the page console):

```js
localStorage.M3E_DEBUG = '0'   // silence
localStorage.M3E_DEBUG = '1'   // (or just remove it) → verbose
```

Console messages show up under log level **Verbose** (`console.debug`).

## Tests

```bash
npm run verify     # headless Chrome: capture + GLB/OBJ export against the demo scene
node test/verify-ui.mjs   # drives the overlay UI end-to-end (select canvas → object → export)
```

### Notes / limits (v1)

- Top frame only (no cross-iframe scenes yet).
- Compressed GPU textures (KTX2/DDS/Basis) can't be re-encoded to PNG and are skipped.
- Skinned/animated meshes export their current pose; GLB carries skins/animations where three supports it.

## Responsible use

This tool exists for **legitimate** purposes, such as:

- Recovering or re-exporting **your own** work.
- Debugging and inspecting three.js scenes you are developing.
- Interoperability, accessibility, format conversion, and education.
- Security/asset auditing with permission.
- Working with **freely licensed and community-contributed models** — assets released
  into the public domain (e.g. CC0) or under open licenses such as Creative Commons, and
  models shared on community platforms for reuse. Even when an asset is "free", always
  read and honor its specific license, attribution, and share-alike terms.

**Do not use it for piracy.** 3D models, textures, and other assets on a web page are
typically protected by copyright and/or the site's Terms of Service. Extracting, copying,
redistributing, or otherwise reusing assets you don't own or don't have a license/permission
to use may be unlawful. You are solely responsible for how you use this software and for
complying with all applicable laws and terms. Respect creators' rights.

The software is provided "as is", without warranty of any kind, and the authors accept no
liability for misuse (see [LICENSE](./LICENSE)).

## Contributing

Issues and pull requests are welcome. Please run the test suites (`npm run verify` and
`node test/verify-ui.mjs`) before submitting, and keep changes scoped and documented.

## Acknowledgments

Parts of this project were developed with the assistance of AI coding tools (Anthropic's
Claude / Claude Code). All AI-assisted contributions were reviewed, tested, and are
maintained by the human authors, who take responsibility for the code. The automated test
suites (`npm run verify`, `test/verify-ui.mjs`) back the behavior described here.

## License

[MIT](./LICENSE) © 2026 Dmitry Stolyarov

Bundles [three.js](https://github.com/mrdoob/three.js) (MIT) and
[JSZip](https://github.com/Stuk/jszip) (MIT/GPLv3 dual) at build time; their licenses apply to
those portions.
