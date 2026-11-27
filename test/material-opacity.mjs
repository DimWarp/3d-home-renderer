/**
 * `pbr.opacity`：glTF `baseColorFactor[3]` 的落点。
 *
 * 背景事故：磨砂灯罩（`alphaMode:'BLEND'`、`baseColorFactor:[1,1,1,0.25]`）
 * 加载后变成**不透明白色** —— 之前描述符只有 `alpha:'blend'` 这个开关，
 * 没有强度，blend 开了 opacity 还是 1。
 *
 * 规矩：
 *   · `alpha:'blend'` 时 `mat.opacity` 必须等于描述符里的 opacity
 *   · opaque / mask 的 opacity 不参与（blend 开关都没开，写了也是没用的数）
 *   · 越界 clamp 进 0~1，缺省 1
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const { normalizeMaterial } = await import(pathToFileURL(path.join(ROOT, 'dist/ir/normalize.js')).href);
const { createMaterial } = await import(pathToFileURL(path.join(ROOT, 'dist/materials/createMaterial.js')).href);
const { createTexturePool } = await import(pathToFileURL(path.join(ROOT, 'dist/materials/texturePool.js')).href);

const pool = createTexturePool({});
const build = (desc) => createMaterial(normalizeMaterial(desc, 'test', () => {}), [1, 1], pool);

test('blend + opacity：灯罩的 0.25 必须落到 mat.opacity', () => {
  const mat = build({
    id: 'shade',
    pbr: { color: '#ffffff', roughness: 0.1, alpha: 'blend', opacity: 0.25, doubleSided: true },
  });
  assert.equal(mat.transparent, true);
  assert.equal(mat.opacity, 0.25, `透明强度丢了：${mat.opacity}`);
  assert.equal(mat.color.getHexString(), 'ffffff');
});

test('opaque/mask：opacity 不参与混合，保持默认 1', () => {
  const opaque = build({ id: 'o', pbr: { color: '#fff', opacity: 0.25 } });
  assert.equal(opaque.transparent, false);
  assert.equal(opaque.opacity, 1);

  const mask = build({ id: 'm', pbr: { alpha: 'mask', alphaCutoff: 0.5, opacity: 0.4 } });
  assert.equal(mask.transparent, false);
  assert.equal(mask.opacity, 1);
});

test('越界 clamp：3 → 1，-1 → 0；缺省 1', () => {
  assert.equal(build({ id: 'a', pbr: { alpha: 'blend', opacity: 3 } }).opacity, 1);
  assert.equal(build({ id: 'b', pbr: { alpha: 'blend', opacity: -1 } }).opacity, 0);
  assert.equal(build({ id: 'c', pbr: { alpha: 'blend' } }).opacity, 1);
});

test('玻璃基底仍走自己的通道，opacity 不干扰', () => {
  const glass = build({
    id: 'g',
    base: 'glass',
    surface: { size: [1, 1], colors: ['#eef7f4', '#8fb6ab', '#ffffff'], params: [1, 0.05, 0.35, 0.06], seed: 1 },
  });
  assert.equal(glass.transparent, true);
  assert.equal(glass.opacity, 1, '玻璃的透明由 shader 给，不吃 opacity');
  assert.equal(glass.depthWrite, false, '玻璃不写深度');
});
