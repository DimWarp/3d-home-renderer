/**
 * `asset.uv:'box'`：内建材质不吃资产自己的 UV，改吃米制盒式投影。
 *
 * 事故背景：柜子换成内建"橡木"之后是一块纯色。原因不在材质，在 UV ——
 * GLB 的 `uv` 是美术给**文件贴图**摊的图（atlas 岛、任意尺度与朝向），
 * 同一块"1.6×0.4m 橡木"铺在柜门上和在茶几上会变成两种大小；没有 UV 的 GLB 更是
 * 被填成 0，整面取同一个点，怎么换料都是纯色。
 *
 * 规矩：
 *   · `uv:'box'` → 构建期写 `uv1`（单位是**米**，已过资产单位/轴向修正），
 *     内建材质的材质上打 `H3D_UV_BOX`，文件材质（generic + 贴图）不打；
 *   · `uv:'authored'`（缺省）→ 不生成 `uv1`，一切照旧。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BufferGeometry, Float32BufferAttribute, MeshStandardMaterial, Texture } from 'three';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const { normalizeIR } = await import(pathToFileURL(path.join(ROOT, 'dist/ir/normalize.js')).href);
const { buildScene } = await import(pathToFileURL(path.join(ROOT, 'dist/build/buildScene.js')).href);
const { normalizeMaterial } = await import(pathToFileURL(path.join(ROOT, 'dist/ir/normalize.js')).href);
const { createMaterial } = await import(pathToFileURL(path.join(ROOT, 'dist/materials/createMaterial.js')).href);
const { createTexturePool } = await import(pathToFileURL(path.join(ROOT, 'dist/materials/texturePool.js')).href);

const identity = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/**
 * 一个 2.4(X) × 1.8(Y) × 0.6(Z) 的"柜子"：六个面各两个三角形，法线朝外。
 * 顶点是**资产坐标**（米），uv 故意做成 atlas 摊平图（0~1 挤在一起），
 * 和内建材质要的米制坐标完全对不上。
 */
function cabinet() {
  const faces = [
    // [原点, u轴, v轴] 三轴朝外
    [[-1.2, 0, 0.3], [2.4, 0, 0], [0, 1.8, 0]],   // 前
    [[1.2, 0, -0.3], [-2.4, 0, 0], [0, 1.8, 0]],  // 后
    [[-1.2, 0, -0.3], [0, 0, 0.6], [0, 1.8, 0]],  // 右
    [[1.2, 0, 0.3], [0, 0, -0.6], [0, 1.8, 0]],   // 左
    [[-1.2, 1.8, -0.3], [2.4, 0, 0], [0, 0, 0.6]], // 顶
    [[-1.2, 0, 0.3], [2.4, 0, 0], [0, 0, -0.6]],  // 底
  ];
  const pos = [];
  const nor = [];
  const uv = [];
  /* 法线按面的三个点叉积算，省得手写出错 */
  const verts = [];
  for (const [o, u, v] of faces) {
    const p = (a, b) => [o[0] + u[0] * a + v[0] * b, o[1] + u[1] * a + v[1] * b, o[2] + u[2] * a + v[2] * b];
    verts.push([p(0, 0), p(1, 0), p(1, 1), p(0, 0), p(1, 1), p(0, 1)]);
  }
  for (const tri of verts) {
    const [a, b, c] = tri;
    const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const n = [
      e1[1] * e2[2] - e1[2] * e2[1],
      e1[2] * e2[0] - e1[0] * e2[2],
      e1[0] * e2[1] - e1[1] * e2[0],
    ];
    const len = Math.hypot(...n) || 1;
    for (const p of tri) {
      pos.push(...p);
      nor.push(n[0] / len, n[1] / len, n[2] / len);
      /* atlas 摊平图：所有顶点挤在 0~1 的一小块里（和米制尺寸对不上） */
      uv.push(0.12 + 0.0001 * (pos.length / 3), 0.34);
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new Float32BufferAttribute(uv, 2));
  g.addGroup(0, pos.length / 3, 0);
  return g;
}

const norm = (uv) => normalizeIR({
  version: 1,
  assets: {
    cab: { geometry: cabinet(), slots: 2, uv, up: 'y' },
  },
  materials: {
    oak: {
      base: 'oak',
      surface: { size: [1.6, 0.4], colors: ['#c99a62', '#93612e', '#6a431f'], params: [14, 0.9, 0.12, 0.46], seed: 16 },
      pattern: { kind: 'plank', cell: [1.9, 0.4], offset: 0, jitter: 1, seam: 0.0055, depth: 0.58, tint: 0.17, color: '#2a1a0e' },
    },
    /* 文件材质：generic + 贴图（这里不给真贴图，只看它有没有被套上盒式投影） */
    fileMat: { pbr: { color: '#ffffff', roughness: 0.5 } },
  },
  textures: {},
  items: [{ id: 'c', asset: 'cab', matrix: identity(), materials: ['oak', 'fileMat'] }],
});

const mats = (mesh) => (Array.isArray(mesh.material) ? mesh.material : [mesh.material]);
const scene = (uv) => buildScene(norm(uv).ir);

test('uv:box → 生成米制 uv1，长度等于投影的那两个轴', () => {
  const built = scene('box');
  const mesh = built.objects.get('c');
  assert.ok(mesh, '物件没建出来');
  const uv1 = mesh.geometry.getAttribute('uv1');
  assert.ok(uv1, 'uv:box 没有生成 uv1 —— 内建材质会退回资产 UV（画面就是纯色/乱铺）');

  let uMin = Infinity; let uMax = -Infinity; let vMin = Infinity; let vMax = -Infinity;
  for (let i = 0; i < uv1.count; i++) {
    uMin = Math.min(uMin, uv1.getX(i)); uMax = Math.max(uMax, uv1.getX(i));
    vMin = Math.min(vMin, uv1.getY(i)); vMax = Math.max(vMax, uv1.getY(i));
  }
  /* 柜子按 glTF 的 Y-up 建模（2.4×1.8×0.6），声明 up:'y' 后进 Z-up 世界：
     X∈[-1.2,1.2]、Y∈[-0.3,0.3]（进深）、Z∈[0,1.8]（高度）。
     盒式投影的 uv 分量必然落在这些米制范围里（不是 0~1） */
  assert.ok(Math.abs(uMax - uMin) > 1.5, `uv1 的 u 跨度只有 ${(uMax - uMin).toFixed(3)}，不像米制`);
  assert.ok(Math.abs(vMax - vMin) > 1.5, `uv1 的 v 跨度只有 ${(vMax - vMin).toFixed(3)}，不像米制`);
  assert.ok(uMin > -2 && uMax < 2 && vMin > -1 && vMax < 2,
    `uv1 范围不像米制：u[${uMin.toFixed(2)},${uMax.toFixed(2)}] v[${vMin.toFixed(2)},${vMax.toFixed(2)}]`);
});

test('uv:box → 内建材质打 H3D_UV_BOX，文件材质不打', () => {
  const built = scene('box');
  const [oak, file] = mats(built.objects.get('c'));
  assert.ok(oak instanceof MeshStandardMaterial);
  assert.equal(oak.defines?.H3D_UV_BOX, '', '内建材质没有切到盒式投影');
  assert.equal(file.defines?.H3D_UV_BOX, undefined, '文件材质不该走盒式投影（它的贴图要用资产 UV）');
});

test('uv:authored（缺省）→ 不生成 uv1，材质照旧吃资产 UV', () => {
  const built = scene('authored');
  const mesh = built.objects.get('c');
  assert.equal(mesh.geometry.getAttribute('uv1'), undefined, 'authored 资产不该被塞 uv1');
  const [oak] = mats(mesh);
  assert.equal(oak.defines?.H3D_UV_BOX, undefined, 'authored 资产的内建材质不该走盒式投影');
});

test('uv 只认 box/authored：别的值告警后按 authored', () => {
  const { warnings } = norm('atlas');
  const hit = warnings.find((w) => w.code === 'ASSET_BAD_UV');
  assert.ok(hit, `没有对未知 uv 报 ASSET_BAD_UV：${JSON.stringify(warnings.map((w) => w.code))}`);
  assert.match(hit.path, /^assets\.cab\.uv$/);
  const built = buildScene(norm('atlas').ir);
  assert.equal(built.objects.get('c').geometry.getAttribute('uv1'), undefined);
});

test('逐材质判断：文件材质的贴图仍挂 channel 0，内建的才挂 1', () => {
  /* 上一版的真实 bug：`uv:'box'` 是**资产级**声明，被无差别套到每个材质上，
     连文件材质的贴图也被改成 channel 1 —— 沙发的 atlas 布料图被投影坐标采样，当场散架。
     判定必须是"这份材质自己有没有吃 UV 的程序化层"。 */
  const tex = new Texture();
  tex.channel = 0;
  const pool = createTexturePool(new Map([['img', { source: tex, size: [1, 1] }]]));
  const build = (desc) => createMaterial(
    normalizeMaterial(desc, 't', () => {}), [1, 1], pool, false, undefined, /* uvBox */ true,
  );

  const file = build({ id: 'f', pbr: { color: '#ffffff', roughness: 0.8 }, map: 'img' });
  assert.equal(file.defines?.H3D_UV_BOX, undefined, '文件材质不该换坐标系');
  assert.equal(file.map?.channel, 0, `文件贴图被挂到了 uv${file.map?.channel}：它必须用资产自己的 uv`);

  const oak = build({ id: 'o', base: 'oak', map: 'img' });
  assert.equal(oak.defines?.H3D_UV_BOX, '', '内建材质要换到盒式投影');
  assert.equal(oak.map?.channel, 1, `内建材质的贴图要跟着挂 uv1，实际 uv${oak.map?.channel}`);
});
