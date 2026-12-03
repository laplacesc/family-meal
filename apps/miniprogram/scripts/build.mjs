// Builds src/ into dist/ (the developer tools' miniprogramRoot).
//   node scripts/build.mjs           one-off build
//   node scripts/build.mjs --watch   rebuild on change
// Environment (read at build time, inlined into app.js):
//   MP_CLOUD_ENV          WeChat Cloud Run environment ID that trial/release builds call; default the production one
//   MP_CLOUD_SERVICE      WeChat Cloud Run service name; default family-meal
//   MP_DEV_API_BASE_URL   base URL inside the developer tools; default http://127.0.0.1:3000
import { cp, mkdir, readdir, rm } from 'node:fs/promises';
import { watch } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { checkCloudName, checkDevBaseUrl } from '../src/services/base-url.ts';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const srcDir = path.join(root, 'src');
const outDir = path.join(root, 'dist');
const isWatch = process.argv.includes('--watch');

const cloudEnv = checkCloudName(process.env.MP_CLOUD_ENV?.trim() || 'family-meal-d5gkkxec7d90fd16f', 'MP_CLOUD_ENV ');
const cloudService = checkCloudName(process.env.MP_CLOUD_SERVICE?.trim() || 'family-meal', 'MP_CLOUD_SERVICE ');
const devApiBaseUrl = checkDevBaseUrl(process.env.MP_DEV_API_BASE_URL?.trim() || 'http://127.0.0.1:3000');

async function listFiles(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
}

const isTypeScript = (file) => file.endsWith('.ts');

/** app.ts, plus every page/component script: a `.ts` with a same-named `.json` beside it. */
function entryPoints(files) {
  const all = new Set(files);
  return files
    .filter((file) => isTypeScript(file) && !file.endsWith('.d.ts'))
    .filter((file) => file === path.join(srcDir, 'app.ts') || all.has(file.replace(/\.ts$/, '.json')))
    .sort();
}

async function copyAssets(files) {
  await Promise.all(
    files
      .filter((file) => !isTypeScript(file))
      .map(async (file) => {
        const target = path.join(outDir, path.relative(srcDir, file));
        await mkdir(path.dirname(target), { recursive: true });
        await cp(file, target);
      }),
  );
}

function buildOptions(entries) {
  return {
    entryPoints: entries,
    outdir: outDir,
    outbase: srcDir,
    bundle: true,
    // Each entry is self-contained; the WeChat runtime loads them as CommonJS modules.
    format: 'cjs',
    platform: 'neutral',
    mainFields: ['module', 'main'],
    target: 'es2017',
    sourcemap: isWatch ? 'inline' : false,
    logLevel: 'info',
    define: {
      __MP_CLOUD_ENV__: JSON.stringify(cloudEnv),
      __MP_CLOUD_SERVICE__: JSON.stringify(cloudService),
      __MP_DEV_API_BASE_URL__: JSON.stringify(devApiBaseUrl),
    },
  };
}

async function buildOnce() {
  await rm(outDir, { recursive: true, force: true });
  const files = await listFiles(srcDir);
  await copyAssets(files);
  await esbuild.build(buildOptions(entryPoints(files)));
}

async function startWatch() {
  let queued = buildOnce().catch((error) => console.error(error));
  let timer;
  watch(srcDir, { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      queued = queued.then(buildOnce).catch((error) => console.error(error));
    }, 100);
  });
  console.log(`watching ${path.relative(process.cwd(), srcDir) || srcDir} → ${path.relative(process.cwd(), outDir) || outDir}`);
}

console.log(`API: develop=${devApiBaseUrl} trial/release=云托管 ${cloudEnv} / ${cloudService}`);
await (isWatch ? startWatch() : buildOnce());
