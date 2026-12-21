import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve, dirname, relative, sep } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = resolve(root, 'dist-frontend');
if (dirname(output) !== root || output === root) throw new Error('Invalid publish directory.');
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
// Explicit public files only
// backend, SQL exports and environment files stay out.
for (const name of ['index.html', 'html', 'css', 'js', 'assets']) {
  await cp(resolve(root, name), resolve(output, name), { recursive: true });
}
await cp(resolve(root, 'html/404.html'), resolve(output, '404.html'));
await mkdir(resolve(output, 'data'), { recursive: true });
for (const name of ['pio-duran-barangays.json', 'sample-customers.json', 'sample-service-records.json']) {
  await cp(resolve(root, 'data', name), resolve(output, 'data', name));
}

// Offline support: the service worker saves every page, style, script and image,
// and its version changes whenever any of them changes, so browsers update.
// api-config.js is saved but left out of the version: the VPS keeps its own copy
// (it is excluded from rsync), so the local one says nothing about the live site.
async function listFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = await Promise.all(entries.map((entry) => {
    const path = resolve(dir, entry.name);
    return entry.isDirectory() ? listFiles(path) : [path];
  }));
  return files.flat();
}
const precache = [];
const hash = createHash('sha256');
for (const file of (await listFiles(output)).sort()) {
  const path = relative(output, file).split(sep).join('/');
  if (path.startsWith('data/sample-')) continue;
  precache.push('/' + path);
  if (path !== 'js/shared/api-config.js') hash.update(path).update(await readFile(file));
}
const worker = (await readFile(resolve(root, 'sw.js'), 'utf8'))
  .replace("const VERSION = 'dev';", 'const VERSION = ' + JSON.stringify(hash.digest('hex').slice(0, 12)) + ';')
  .replace('const PRECACHE = [];', 'const PRECACHE = ' + JSON.stringify(precache) + ';');
if (!worker.includes('const PRECACHE = ["')) throw new Error('sw.js placeholders not found.');
await writeFile(resolve(output, 'sw.js'), worker);
console.log('Offline cache: ' + precache.length + ' files');
console.log('Frontend ready: dist-frontend (login: /html/login.html)');
