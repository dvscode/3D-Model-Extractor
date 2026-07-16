import * as esbuild from 'esbuild';

const watch = process.argv.includes('--watch');

/** @type {esbuild.BuildOptions} */
const opts = {
  entryPoints: { 'exporter.bundle': 'src/exporter-entry.js' },
  bundle: true,
  outdir: 'dist',
  format: 'iife',
  target: 'chrome110',
  legalComments: 'none',
  // three + jsm exporters + jszip. Keep readable in dev, minify for size.
  minify: !watch,
  sourcemap: watch ? 'inline' : false,
};

if (watch) {
  const ctx = await esbuild.context(opts);
  await ctx.watch();
  console.log('[build] watching…');
} else {
  await esbuild.build(opts);
  console.log('[build] wrote dist/exporter.bundle.js');
}
