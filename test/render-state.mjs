/**
 * 渲染参数快照：getRenderState / setRenderState / resetRenderState。
 *
 * 验收要点（对应 docs/render-params.md §5）：
 *   · **不缓存**：每次从活状态现算，重复导出逐字节相同
 *   · **缺失 = 不动**：快照里没有的键保持当前值
 *   · **未知 = 忽略 + 告警**：合并成一条，不抛
 *   · 派生值（dofFocus）与贴图不进快照；贴图跳过要告警，不能静默
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const { HomeRenderer } = await import(pathToFileURL(path.join(ROOT, 'dist/index.js')).href);
const THREE = await import('three');

const mk = () => new HomeRenderer({ canvas: {}, renderer: {} });
const keysOf = (s) => Object.keys(s.params).sort();

test('快照键 = setRender 的键：不含派生参数，版本是 1', () => {
  const r = mk();
  const s = r.getRenderState();
  assert.equal(s.version, 1);
  const keys = keysOf(s);
  assert.equal(keys.includes('dofFocus'), false, '派生参数不该进快照');
  /* 三个参数集的并集，一个都不能漏 —— 漏了就是"面板能调、存不下来" */
  for (const k of ['aoStrength', 'bloomStrength', 'msaa', 'dprCap', 'shadowAlgorithm',
    'toneMapping', 'exposure', 'background', 'environment', 'gradeContrast', 'toneA']) {
    assert.ok(keys.includes(k), `快照缺 ${k}`);
  }
  r.dispose();
});

test('不缓存：连调两次逐字节相同', () => {
  const r = mk();
  r.setRender({ exposure: 1.23, gradeContrast: 1.2, environmentIntensity: 0.4 });
  const a = JSON.stringify(r.getRenderState());
  const b = JSON.stringify(r.getRenderState());
  assert.equal(a, b);
  r.dispose();
});

test('往返：导出 → 重置 → 应用 → 再导出，两次逐字节相同', () => {
  const r = mk();
  r.setRender({ exposure: 1.23, gradeContrast: 1.2, shadowSoftness: 1, toneMapping: 'agx' });
  const first = JSON.stringify(r.getRenderState());

  r.resetRenderState();
  assert.equal(r.imaging.exposure, 0.93, '重置要回出厂值');

  r.setRenderState(JSON.parse(first));
  assert.equal(JSON.stringify(r.getRenderState()), first);
  r.dispose();
});

test('缺失 = 不动：快照里没有的键保持当前值', () => {
  const r = mk();
  r.setRender({ exposure: 1.4, gradeVignette: 0.1 });
  r.setRenderState({ version: 1, params: { exposure: 0.8 } });
  assert.equal(r.imaging.exposure, 0.8);
  assert.equal(r.pipeline.gradeVignette, 0.1, '没给的键不该被重置');
  r.dispose();
});

test('未知键：合并成一条告警，其余照常生效', () => {
  const r = mk();
  const w = r.setRenderState({
    version: 1,
    params: { exposure: 1.1, aoRadiusFuture: 3, anotherFuture: true },
  });
  assert.equal(w.filter((x) => x.code === 'STATE_UNKNOWN_KEY').length, 1, '未知键要合并成一条');
  assert.match(w[0].message, /aoRadiusFuture/);
  assert.equal(r.imaging.exposure, 1.1);
  r.dispose();
});

test('派生值出现在快照里：告警并忽略，不会写进 dofFocus 的活值', () => {
  const r = mk();
  const w = r.setRenderState({ version: 1, params: { dofFocus: 2.5 } });
  assert.equal(w.length, 1);
  assert.equal(w[0].code, 'STATE_DERIVED');
  assert.equal(r.pipeline.dofFocus, 'auto');
  r.dispose();
});

test('版本不认识：尽力应用，认得字段照常生效', () => {
  const r = mk();
  const w = r.setRenderState({ version: 99, params: { exposure: 1.5 } });
  assert.equal(w[0].code, 'STATE_BAD_VERSION');
  assert.equal(r.imaging.exposure, 1.5);
  r.dispose();
});

test('贴图不进快照，但要告警（不能静默丢掉）', () => {
  const r = mk();
  r.setRender({ background: new THREE.Texture() });
  const s = r.getRenderState();
  assert.equal('background' in s.params, false, '贴图不能写进 JSON');
  const last = r.warnings.at(-1);
  assert.equal(last.code, 'STATE_UNSERIALIZABLE');
  assert.match(last.message, /background/);
  r.dispose();
});

test('坏输入不抛：null / 空 / 缺 params 都只告警', () => {
  const r = mk();
  for (const bad of [null, undefined, 42, {}, { version: 1 }]) {
    const w = r.setRenderState(bad);
    assert.equal(w.length, 1, `${JSON.stringify(bad)} 应该报一条`);
    assert.equal(w[0].code, 'STATE_BAD_VALUE');
  }
  r.dispose();
});
