import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const q = await import(pathToFileURL(path.join(ROOT, 'dist/core/quality.js')).href);
const describeMod = await import(pathToFileURL(path.join(ROOT, 'dist/query/describe.js')).href);
const pipeMod = await import(pathToFileURL(path.join(ROOT, 'dist/pipeline/createPipeline.js')).href);

test('默认值本身必须落在合法范围内', () => {
  for (const [k, v] of Object.entries(q.DEFAULT_QUALITY)) {
    const [lo, hi] = q.QUALITY_RANGES[k];
    assert.ok(typeof v === 'number', `${k} 应该是数字`);
    assert.ok(v >= lo && v <= hi, `${k} 默认值 ${v} 不在 ${lo}~${hi}`);
  }
});

test('画质键进 quality、管线键进 pipeline', () => {
  const { pipeline, quality, warnings } = q.splitQuality({
    dprCap: 1.5, shadowSize: 1024, shadowUpdateHz: 15,
    aoScale: 0.25, dofOn: true, msaa: 4,
  });
  assert.deepEqual(quality, { dprCap: 1.5, shadowSize: 1024, shadowUpdateHz: 15 });
  /* msaa 虽属"画质"，但它是 composer RT 的属性，走 setPipeline 那条路 */
  assert.deepEqual(pipeline, { aoScale: 0.25, dofOn: true, msaa: 4 });
  assert.deepEqual(warnings, []);
});

test('未知键要告警，不静默吞掉', () => {
  const { pipeline, quality, warnings } = q.splitQuality({ bloomRadius: 2, dprCap: 1 });
  assert.deepEqual(pipeline, {});
  assert.deepEqual(quality, { dprCap: 1 });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'QUALITY_UNKNOWN_KEY');
  assert.match(warnings[0].message, /bloomRadius/);
});

test('超范围会被 clamp，并如实告警', () => {
  const { quality, warnings } = q.splitQuality({
    dprCap: 99, shadowLights: 9, shadowUpdateHz: -1, castShadowMinHeight: 50,
  });
  assert.equal(quality.dprCap, 4);
  assert.equal(quality.shadowLights, 2, '投影灯硬上限是 2');
  assert.equal(quality.shadowUpdateHz, 0);
  assert.equal(quality.castShadowMinHeight, 5);
  assert.equal(warnings.filter((w) => w.code === 'QUALITY_CLAMPED').length, 4);
});

test('阴影贴图向下取 2 的幂（它是上限，不是目标值）', () => {
  assert.equal(q.splitQuality({ shadowSize: 300 }).quality.shadowSize, 256);
  assert.equal(q.splitQuality({ shadowSize: 1000 }).quality.shadowSize, 512);
  assert.equal(q.splitQuality({ shadowSize: 1500 }).quality.shadowSize, 1024);
  assert.equal(q.splitQuality({ shadowSize: 3000 }).quality.shadowSize, 2048);
  assert.equal(q.splitQuality({ shadowSize: 512 }).quality.shadowSize, 512);
  assert.equal(q.splitQuality({ shadowSize: 4096 }).quality.shadowSize, 4096);
  const w = q.splitQuality({ shadowSize: 1000 }).warnings;
  assert.ok(w.some((x) => x.code === 'QUALITY_SNAPPED'), '取整应该留下痕迹');
  /* 1000 本来就在范围内，取整之后不能再报"超出范围"（假告警比不告警更糟） */
  assert.equal(w.filter((x) => x.code === 'QUALITY_CLAMPED').length, 0);
});

test('非数字直接拒绝，不会变成 NaN 流进渲染器', () => {
  const { quality, warnings } = q.splitQuality({ dprCap: 'high' });
  assert.equal(quality.dprCap, undefined, '坏值不能进 quality');
  assert.ok(warnings.some((w) => w.code === 'QUALITY_BAD_VALUE'));
});

test('undefined 当作"没传"，不动当前值', () => {
  const { pipeline, quality, warnings } = q.splitQuality({ dprCap: undefined, aoScale: undefined });
  assert.deepEqual(pipeline, {});
  assert.deepEqual(quality, {});
  assert.deepEqual(warnings, []);
});

test('describe() 把画质档位也报出来（调用者别自己抄一份滑杆表）', () => {
  const d = describeMod.describeRenderer();
  const keys = d.params.filter((p) => p.key.startsWith('quality.')).map((p) => p.key);
  assert.deepEqual(keys.sort(), [
    'quality.castShadowMinHeight', 'quality.dprCap', 'quality.shadowDistance',
    'quality.shadowLights', 'quality.shadowSize', 'quality.shadowUpdateHz',
  ]);
  for (const p of d.params.filter((x) => x.key.startsWith('quality.'))) {
    assert.equal(p.scope, 'render', `${p.key} 的作用域应该是 render`);
    assert.equal(p.affects, 'uniform', `${p.key} 不该标成要重建 composer`);
    assert.ok(p.note, `${p.key} 缺 note：这些参数光看名字不知道代价`);
  }
  assert.equal(d.capabilities.quality, 1);
  assert.equal(d.capabilities.msaa, 1);
});

test('describe() 的默认值跟随传入的档位', () => {
  const d = describeMod.describeRenderer(undefined, { ...q.DEFAULT_QUALITY, dprCap: 1.25, shadowLights: 0 });
  const by = Object.fromEntries(d.params.map((p) => [p.key, p]));
  assert.equal(by['quality.dprCap'].def, 1.25);
  assert.equal(by['quality.shadowLights'].def, 0);
});

test('msaa 是管线拓扑键：改它必然重建 composer', () => {
  assert.ok(pipeMod.PIPELINE_TOPOLOGY_KEYS.includes('msaa'));
  const d = describeMod.describeRenderer();
  const msaa = d.params.find((p) => p.key === 'pipeline.msaa');
  assert.equal(msaa.affects, 'regroup');
  assert.deepEqual(msaa.options, ['0', '2', '4']);
});
