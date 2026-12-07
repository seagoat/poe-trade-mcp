// Seeds the local catalog cache from a raw /api/trade/data snapshot, so a cold
// start does not have to download ~3.5 MB. Safe to re-run: existing entries win.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { seedFromDirectory } from '../src/catalog.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const source =
  process.argv[2] ||
  'E:/worksrc/PathOfBuildingCommunity/_bdanalysis/poe1_cn/data/probe/trade-catalog';

const cfg = loadConfig();
const game = process.argv[3] || cfg.defaultGame;
const copied = seedFromDirectory(cfg, source, game);
console.log(`seed source: ${source}`);
console.log(`game: ${game}`);
console.log(copied.length ? `copied: ${copied.join(', ')}` : 'nothing copied (cache already populated)');
console.log(`cache dir: ${path.join(cfg.cacheDir, 'catalog', game)}`);
console.log(`repo root: ${path.resolve(here, '..')}`);
