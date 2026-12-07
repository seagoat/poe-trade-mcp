#!/usr/bin/env node
// Build self-contained, dependency-free releases of both MCP servers in this repo.
//
//   node scripts/release.mjs
//
// Output (checked in): release/dist/index.mjs (trade) and release/dist/appraisal.mjs
// (item appraisal). Both inline @modelcontextprotocol/server and the shared src/
// modules, so consumers install from a pinned git ref with no toolchain.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const ROOT = path.resolve(HERE, '..');
const OUT = path.join(ROOT, 'release');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'dist'), { recursive: true });

const banner = [
  "import { createRequire as __releaseCreateRequire } from 'node:module';",
  'const require = __releaseCreateRequire(import.meta.url);'
].join('\n');

for (const [entry, outfile] of [
  ['src/index.mjs', 'index.mjs'],
  ['appraisal/index.mjs', 'appraisal.mjs']
]) {
  await build({
    entryPoints: [path.join(ROOT, entry)],
    outfile: path.join(OUT, 'dist', outfile),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: false,
    logLevel: 'info',
    banner: { js: banner }
  });
}

const releasePkg = {
  name: pkg.name,
  version: pkg.version,
  description: pkg.description,
  type: 'module',
  main: 'release/dist/index.mjs',
  bin: { [pkg.name]: 'release/dist/index.mjs' },
  files: ['release'],
  engines: { node: '>=22' },
  license: 'MIT'
};
fs.writeFileSync(path.join(OUT, 'package.json'), JSON.stringify(releasePkg, null, 2) + '\n', 'utf8');

const kb = (f) => Math.round(fs.statSync(path.join(OUT, 'dist', f)).size / 1024);
console.log(`\nrelease ready: ${pkg.name}@${pkg.version} (trade ${kb('index.mjs')} KB, appraisal ${kb('appraisal.mjs')} KB)`);
console.log('next: git add release && commit && push');
