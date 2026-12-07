/**
 * 雾/光轴的窗口遮罩：分量必须取对。
 *
 * 这只测一件事，但它是个真踩过的坑：`aperture.rect` 是 `[uMin, vMin, uMax, vMax]`，
 * 塞进 Vector4 之后是 `.x/.y/.z/.w`。u 的上下界是 `.x` / `.z`，v 的是 `.y` / `.w`。
 * 曾经把 u 的上界写成 `.y`、v 的下界写成 `.z`，遮罩就从 2.44m×1.34m 变成
 * 4.3m×3.2m —— 光柱比窗户还宽，还把窗右边的墙照亮了。
 *
 * 为什么不渲染出来比像素：那要固定相机、太阳、雾参数，测的是"某一帧长什么样"，
 * 换个场景就失效。这里锁的是**映射关系**本身，跟场景无关。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SRC = fs.readFileSync(path.join(ROOT, 'dist/pipeline/fogShader.js'), 'utf8');

/** 抠出 windowMask 的函数体 */
function windowMaskBody() {
  const i = SRC.indexOf('float windowMask(');
  assert.ok(i > 0, '找不到 windowMask');
  const j = SRC.indexOf('float roomBox(', i);
  return SRC.slice(i, j);
}

test('雾的窗口遮罩：u 用 .x/.z，v 用 .y/.w', () => {
  const body = windowMaskBody();
  /* 两个 smoothstep 合成一条边；按出现顺序，前两个是 u、后两个是 v */
  const bounds = [...body.matchAll(/smoothstep\(\s*uWinRect\.([xyzw])(?:\s*-\s*uWinSoft)?/g)]
    .map((m) => m[1]);
  assert.deepEqual(bounds, ['x', 'z', 'y', 'w'],
    `窗口遮罩的分量取错了（应为 x/z 管 u、y/w 管 v，实际 ${bounds.join('')}）`);
});

test('雾的窗口遮罩和浮尘用同一套分量', () => {
  const dust = fs.readFileSync(
    path.join(ROOT, '../3d-home-renderer-example/pages/dust.js'), 'utf8',
  );
  const i = dust.indexOf('float windowMask(');
  assert.ok(i > 0, '浮尘里找不到 windowMask');
  const body = dust.slice(i, dust.indexOf('void main()', i));
  const bounds = [...body.matchAll(/smoothstep\(\s*uWinRect\.([xyzw])(?:\s*-\s*uWinSoft)?/g)]
    .map((m) => m[1]);
  assert.deepEqual(bounds, ['x', 'z', 'y', 'w'], '浮尘和雾的窗口口径不一致，光柱会错位');
});
