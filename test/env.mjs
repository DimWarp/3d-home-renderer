/**
 * 环境通道（setEnv）：只写 uniform 级的值。
 *
 * 验收要点：
 *   · 默认状态与 IR 一致；setScene 用 IR 覆盖，setEnv 改的是同一份状态
 *   · 合法补丁一个告警都没有；坏值告警且**不落库**（不能悄悄用 0 顶上）
 *   · 换 preset 是 setScene 的事，写在这里只告警并说明原因
 *   · node 里没有 GL 也能测：`renderer.env` 是状态快照，不依赖真实上下文
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const { applyEnv } = await import(pathToFileURL(path.join(ROOT, 'dist/env/runtime.js')).href);
const { HomeRenderer } = await import(pathToFileURL(path.join(ROOT, 'dist/index.js')).href);

const fresh = () => ({ intensity: 1, exposure: 1, rotation: 0, background: '#000000' });

const run = (patch, state = fresh()) => {
  const warnings = [];
  const out = applyEnv(state, patch, (w) => warnings.push(w));
  return { state, warnings, out };
};

test('合法补丁：四个字段都能改，没有告警', () => {
  const { state, warnings, out } = run({ intensity: 0.2, exposure: 1.1, rotation: 0.5, background: '#101828' });
  assert.deepEqual(warnings, []);
  assert.deepEqual(out, []);
  assert.deepEqual(state, { intensity: 0.2, exposure: 1.1, rotation: 0.5, background: '#101828' });
});

test('缺省字段不动：增量语义，不是整份替换', () => {
  const { state } = run({ intensity: 0 }, { intensity: 1, exposure: 1.2, rotation: 0.3, background: 0x112233 });
  assert.deepEqual(state, { intensity: 0, exposure: 1.2, rotation: 0.3, background: 0x112233 });
});

test('preset 要走 setScene：告警说明原因，不当未知键', () => {
  const { state, warnings } = run({ preset: 'interior-night' });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'ENV_PRESET_NEEDS_SCENE');
  assert.match(warnings[0].path, /setEnv\.preset/);
  assert.deepEqual(state, fresh(), '状态不该被这条改动影响');
});

test('未知键：告警并把可用字段列出来', () => {
  const { warnings } = run({ gamma: 2.2 });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'ENV_UNKNOWN_KEY');
  assert.match(warnings[0].message, /intensity \/ exposure \/ rotation \/ background/);
});

test('坏值不落库：字符串强度 / NaN / 非法底色都拒绝', () => {
  const start = fresh();
  const { state, warnings } = run({ intensity: '0.5', exposure: Number.NaN, background: 'sky' }, start);
  assert.deepEqual(state, start, '坏值不能悄悄改成 0 或默认值');
  assert.deepEqual(warnings.map((w) => w.code), ['ENV_BAD_VALUE', 'ENV_BAD_VALUE', 'ENV_BAD_VALUE']);
});

test('负强度/负曝光：clamp 到 0 并告警（0 是"没有环境光"，不是关通道）', () => {
  const { state, warnings } = run({ intensity: -1, exposure: -0.5 });
  assert.equal(state.intensity, 0);
  assert.equal(state.exposure, 0);
  assert.deepEqual(warnings.map((w) => w.code), ['ENV_CLAMPED', 'ENV_CLAMPED']);
});

test('底色收四种十六进制写法与数值，其余拒绝', () => {
  for (const v of ['#fff', '#ffff', '#ffffff', '#ffffffff', 0x0a0c11]) {
    assert.deepEqual(run({ background: v }).warnings, [], `${v} 应该被接受`);
  }
  for (const v of ['#ff', 'white', '', null]) {
    assert.equal(run({ background: v }).warnings.length, 1, `${String(v)} 应该被拒绝`);
  }
});

test('HomeRenderer.setEnv：没 setScene 时只记状态、可读回、不抛', () => {
  const r = new HomeRenderer({ canvas: {}, renderer: {} });
  assert.deepEqual(r.env, fresh(), '默认状态与 IR 缺省值一致');

  assert.deepEqual(r.setEnv({ intensity: 0.1, exposure: 1.05 }), []);
  assert.deepEqual(r.env, { intensity: 0.1, exposure: 1.05, rotation: 0, background: '#000000' });

  /* 返回的告警同时进 warnings：调用者可以只看最后一个返回值 */
  const w = r.setEnv({ preset: 'x' });
  assert.equal(w.length, 1);
  assert.equal(r.warnings.at(-1).code, 'ENV_PRESET_NEEDS_SCENE');

  r.dispose();
  assert.throws(() => r.setEnv({ intensity: 1 }), /dispose|disposed|已释放|释放/);
});
