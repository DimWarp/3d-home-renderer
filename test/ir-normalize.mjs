import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const mod = await import(pathToFileURL(path.join(ROOT, 'dist/ir/normalize.js')).href);
const { normalizeIR, localFixMatrix } = mod;

/** 最小可用几何：30 个顶点、30 个索引（10 个三角）、1 个 group */
const geo = () => ({
  attributes: { POSITION: { count: 30 } },
  index: { count: 30 },
  groups: [{ start: 0, count: 30 }],
});

const identity = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

const baseIR = () => ({
  version: 1,
  assets: { chair: { geometry: geo() } },
  materials: {},
  items: [{ id: 'c1', asset: 'chair', matrix: identity() }],
  lights: { slots: [{ type: 'sun', dir: [30, 45], intensity: 3, shadow: true }] },
});

const codes = r => r.warnings.map(w => w.code);

test('最小合法 IR：无告警，默认值齐全', () => {
  const { ir, warnings } = normalizeIR(baseIR());

  assert.deepEqual(warnings, []);
  assert.equal(ir.units, 'm');
  assert.equal(ir.up, 'z');
  assert.equal(ir.items.length, 1);
  assert.equal(ir.items[0].dynamic, true);
  assert.deepEqual(
    [ir.items[0].visible, ir.items[0].castShadow, ir.items[0].receiveShadow],
    [true, true, true],
  );
  assert.equal(ir.lights.slots[0].type, 'sun');
  assert.equal(ir.env.preset, 'interior-day');
  assert.equal(ir.env.exposure, 0.93, '缺省曝光 0.93 = 旧环境曝光 1 × 旧调色里的 0.93');
  assert.equal(ir.counts.triangles, 10);
  assert.equal(ir.counts.assets, 1);
});

test('材质缺省值与 glTF 对齐：roughness 1 / metalness 0 / opaque', () => {
  const ir0 = baseIR();
  ir0.materials = { blank: {} };
  ir0.items[0].materials = ['blank'];

  const { ir, warnings } = normalizeIR(ir0);
  assert.deepEqual(warnings, []);
  const m = ir.materials.get('blank');
  assert.equal(m.roughness, 1);
  assert.equal(m.metalness, 0);
  assert.equal(m.alpha, 'opaque');
  assert.equal(m.base, 'generic');
  assert.equal(m.doubleSided, false);
  assert.equal(m.emissive.intensity, 0);
});

test('单位换算：mm / cm 折算成米，并写进固定矩阵', () => {
  const ir0 = baseIR();
  ir0.units = 'mm';

  const { ir } = normalizeIR(ir0);
  const a = ir.assets.get('chair');
  assert.equal(a.unitScale, 0.001);
  assert.equal(a.fix[0], 0.001);
  assert.equal(a.fix[5], 0.001);
  assert.equal(a.fix[15], 1, '平移分量不能被缩放');
});

test('资产级单位覆盖：与场景不一致时换算并告警', () => {
  const ir0 = baseIR();
  ir0.assets.chair.units = 'cm';

  const { ir, warnings } = normalizeIR(ir0);
  assert.equal(ir.assets.get('chair').unitScale, 0.01);
  assert.ok(codes({ warnings }).includes('ASSET_UNIT_OVERRIDE'));
});

test('Y-up → Z-up：局部修正矩阵把 (0,1,0) 转到 (0,0,1)', () => {
  const f = localFixMatrix(1, 'y');
  const apply = (m, v) => [0, 1, 2].map(i => m[i] * v[0] + m[4 + i] * v[1] + m[8 + i] * v[2]);

  assert.deepEqual(apply(f, [0, 1, 0]), [0, 0, 1], 'glTF 的 +Y 是高度，要变成世界的 +Z');
  assert.deepEqual(apply(f, [0, 0, 1]), [0, -1, 0], 'glTF 的 +Z 朝观众，变成世界的 -Y（进深）');
  /* Z-up 源文件不换轴，只缩放 */
  assert.deepEqual(localFixMatrix(2, 'z').slice(0, 3), [2, 0, 0]);
  assert.deepEqual(localFixMatrix(2, 'z'), [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1]);
});

test('坏数据不抛异常：缺矩阵 / 未知资产 / 未知材质 / 重复 id', () => {
  const ir0 = baseIR();
  ir0.items = [
    { id: 'ok', asset: 'chair', matrix: identity(), materials: ['nope'] },
    { id: 'noMatrix', asset: 'chair' },
    { id: 'badAsset', asset: 'ghost', matrix: identity() },
    { id: 'ok', asset: 'chair', matrix: identity() },
    { asset: 'chair', matrix: identity() },
    { id: 'shortMatrix', asset: 'chair', matrix: [1, 2, 3] },
  ];

  const { ir, warnings } = normalizeIR(ir0);
  const c = codes({ warnings });

  assert.equal(ir.items.length, 1, '只有第一个 item 合法');
  assert.equal(ir.items[0].materials[0], null, '未知材质回退 null');
  for (const code of ['ITEM_BAD_MATRIX', 'ITEM_NO_ASSET', 'ITEM_DUP_ID', 'ITEM_NO_ID', 'ITEM_MAT_MISSING']) {
    assert.ok(c.includes(code), `缺少告警 ${code}，实际 ${c.join(',')}`);
  }
});

test('灯槽：点光可以投影，area/hemi 不行；投影灯太多只提醒不截断', () => {
  const ir0 = baseIR();
  ir0.lights.slots = [
    { type: 'sun', shadow: true },
    { type: 'spot', shadow: true },
    { type: 'spot', shadow: true },
    { type: 'point', shadow: true },
    { type: 'area', shadow: true },
    { type: 'nope' },
    null,
  ];

  const { ir, warnings } = normalizeIR(ir0);
  const c = codes({ warnings });

  assert.equal(ir.lights.slots.length, 7);
  assert.equal(ir.lights.slots[3].shadow, true, '点光阴影应保留（cube map，代价由用户权衡）');
  assert.equal(ir.lights.slots[4].shadow, false, '面光在 three 里不投影');
  assert.equal(ir.lights.slots[5], null, '非法类型留空槽');
  assert.ok(c.includes('LIGHT_SHADOW_UNSUPPORTED'), '面光的 shadow 要告警');
  assert.ok(c.includes('LIGHTS_SHADOW_BUDGET'), '超过 2 盏只提醒，不关掉任何一盏');
});

test('同一输入归一化两次结果相同（无隐藏状态）', () => {
  const ir0 = baseIR();
  ir0.materials = { oak: { base: 'oak', pbr: { roughness: 0.6 } } };
  ir0.items[0].materials = ['oak'];

  const a = normalizeIR(ir0);
  const b = normalizeIR(ir0);

  assert.deepEqual(a.warnings, b.warnings);
  assert.equal(a.ir.counts.triangles, b.ir.counts.triangles);
  assert.deepEqual([...a.ir.materials.keys()], [...b.ir.materials.keys()]);
  assert.deepEqual(a.ir.items[0].matrix, b.ir.items[0].matrix);
});

test('空场景也不炸：没有资产、没有物件、没有灯', () => {
  const { ir, warnings } = normalizeIR({ version: 1, assets: {}, items: [] });
  assert.equal(ir.items.length, 0);
  assert.equal(ir.lights.slots.length, 0);
  assert.ok(codes({ warnings }).includes('LIGHTS_EMPTY'));
});

test('空气：没写 atmosphere 就不开雾（不缺省替调用者花钱）', () => {
  const { ir, warnings } = normalizeIR(baseIR());
  assert.equal(ir.atmosphere.fog.density, 0, '缺省不开雾');
  assert.equal(codes({ warnings }).includes('FOG_NO_APERTURE'), false);
});

test('空气：写了 fog 就按缺省值开，缺窗口矩形要告警', () => {
  const ir0 = baseIR();
  ir0.atmosphere = { fog: {} };
  const { ir, warnings } = normalizeIR(ir0);

  assert.equal(ir.atmosphere.fog.density, 0.012);
  assert.equal(ir.atmosphere.fog.shaftGain, 0.16);
  assert.equal(ir.atmosphere.fog.uniform, 0.45);
  assert.equal(ir.atmosphere.fog.aperture, null);
  assert.ok(codes({ warnings }).includes('FOG_NO_APERTURE'));
});

test('空气：窗口矩形与体积盒按原样收下', () => {
  const ir0 = baseIR();
  ir0.atmosphere = {
    fog: {
      density: 0.02,
      box: [[-6, 0, -5], [6, 3.6, 5]],
      aperture: { axis: 'z', at: -4.7, rect: [-4, 0.8, 0.67, 3.23], softness: 0.2 },
    },
  };
  const { ir, warnings } = normalizeIR(ir0);

  assert.deepEqual(ir.atmosphere.fog.box, [[-6, 0, -5], [6, 3.6, 5]]);
  assert.deepEqual(ir.atmosphere.fog.aperture, {
    axis: 'z', at: -4.7, rect: [-4, 0.8, 0.67, 3.23], softness: 0.2,
  });
  assert.equal(codes({ warnings }).includes('FOG_BAD_BOX'), false);
  assert.equal(codes({ warnings }).includes('FOG_NO_APERTURE'), false);
});

test('空气：坏的体积盒与坏的矩形只告警，降级处理', () => {
  const ir0 = baseIR();
  ir0.atmosphere = { fog: { box: [[0, 0, 0], [0, 0, 0]], aperture: { rect: [1, 2] } } };
  const { ir, warnings } = normalizeIR(ir0);
  const c = codes({ warnings });

  assert.equal(ir.atmosphere.fog.box, null, '退化盒子当作没给');
  assert.equal(ir.atmosphere.fog.aperture, null);
  assert.ok(c.includes('FOG_BAD_BOX'));
  assert.ok(c.includes('FOG_BAD_APERTURE'));
});

test('底色缺省为黑，可被 env.background 覆盖', () => {
  const a = normalizeIR(baseIR());
  assert.equal(a.ir.env.background, '#000000');

  const ir0 = baseIR();
  ir0.env = { background: '#101418' };
  assert.equal(normalizeIR(ir0).ir.env.background, '#101418');
});

test('材质：程序化基底的 surface 数据按上限收下', () => {
  const ir0 = baseIR();
  ir0.materials = {
    oak: {
      base: 'oak',
      surface: {
        size: [1.6, 0.4],
        colors: ['#c99a62', '#93612e', '#6a431f', '#ffffff'],
        params: [14, 0.9, 0.12, 0.46, 99],
        seed: 16,
      },
      bump: { scale: 30, amount: 0.16, aspect: [0.2, 1, 1] },
    },
  };
  const { ir } = normalizeIR(ir0);
  const m = ir.materials.get('oak');

  assert.deepEqual(m.surface.size, [1.6, 0.4]);
  assert.equal(m.surface.colors.length, 4, '配色最多收 4 个（水磨石用第四色当骨料）');
  assert.equal(m.surface.params.length, 4, '参数最多收 4 个');
  assert.equal(m.surface.seed, 16);
  assert.deepEqual(m.bump, { scale: 30, amount: 0.16, aspect: [0.2, 1, 1] });
});

test('材质：缺省是纯色（generic、无基底、细节层关闭）', () => {
  const ir0 = baseIR();
  ir0.materials = { plain: {} };
  const { ir } = normalizeIR(ir0);
  const m = ir.materials.get('plain');

  assert.equal(m.base, 'generic');
  assert.equal(m.surface, null);
  assert.equal(m.bump.amount, 0, '没声明细节层就不注入，省一次编译');
});

test('材质：坏 surface 只降级不抛异常', () => {
  const ir0 = baseIR();
  ir0.materials = { bad: { base: 'oak', surface: { size: [0, -1], colors: 'nope', params: [1, 'x', 3] } } };
  const { ir, warnings } = normalizeIR(ir0);
  const m = ir.materials.get('bad');

  assert.equal(m.surface.size, null, '退化尺寸当作没给');
  assert.deepEqual(m.surface.colors, []);
  assert.deepEqual(m.surface.params, [1, 3]);
  assert.equal(warnings.length, 0, 'surface 缺失不算错误');
});

test('三角计数兼容 three 的小写 position 属性', () => {
  const ir0 = baseIR();
  ir0.assets.chair.geometry = {
    attributes: { position: { count: 60 } },
    groups: [{ start: 0, count: 60 }],
  };
  const { ir, warnings } = normalizeIR(ir0);
  assert.deepEqual(warnings, []);
  assert.equal(ir.counts.triangles, 20);
});
