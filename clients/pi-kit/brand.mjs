// Package the official Gorombo favicon at Pi Kit's native icon sizes.
import { finishBrand } from './preview/finish-brand.mjs';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';

const root = resolve(process.argv[2]);
const sharp = createRequire(join(root, 'package.json'))('sharp');
const source = readFileSync(new URL('./brand/gorombo.svg', import.meta.url));
if (
  createHash('sha256').update(source).digest('hex') !==
  '8009a3f8583b4ffb5ea727593a04658e6c678fdceaa3c23bf5115b8b5712f02d'
)
  throw Error('Unexpected Gorombo logo source');
const png = Buffer.from(
  source.toString().split('data:image/png;base64,')[1].split('"')[0].replaceAll('&#10;', ''),
  'base64',
);
const output = join(root, 'apps/renderer/public');
for (const [file, size] of [
  [join(root, 'apps/desktop/build/icon.png'), 512],
  ...[16, 32, 48, 64, 128, 256, 512].map((size) => [join(root, 'apps/desktop/build/icons', size + '.png'), size]),
  [join(output, 'gorombo.png'), 256],
  ...['apple-touch-icon', 'icon-192', 'icon-512', 'icon-maskable-512'].map((name, i) => [
    join(output, 'icons', name + '.png'),
    [180, 192, 512, 512][i],
  ]),
]) {
  await sharp(png).resize(size, size, { fit: 'contain', background: '#00000000' }).png().toFile(file);
}

finishBrand(root);
