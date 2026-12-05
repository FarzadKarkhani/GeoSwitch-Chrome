// Builds dist/geoswitch-chrome-<version>.zip (+ .sha256) from the files Chrome needs.
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeZip } from './zip.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));

function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const paths = [join(root, 'manifest.json'), join(root, 'LICENSE'), ...walk(join(root, 'src')), ...walk(join(root, 'icons'))];
const files = paths.map((p) => ({ name: relative(root, p).split(sep).join('/'), data: readFileSync(p) }));

const name = `geoswitch-chrome-${manifest.version}.zip`;
const zip = makeZip(files);
const sha = createHash('sha256').update(zip).digest('hex');
mkdirSync(join(root, 'dist'), { recursive: true });
writeFileSync(join(root, 'dist', name), zip);
writeFileSync(join(root, 'dist', `${name}.sha256`), `${sha}  ${name}\n`);

for (const f of files) console.log(`  ${f.name} (${f.data.length} B)`);
console.log(`\nBuilt dist/${name}: ${files.length} files, ${zip.length} bytes\nsha256 ${sha}`);
