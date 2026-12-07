import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  AnimationClip, BufferGeometry, Float32BufferAttribute, Group, VectorKeyframeTrack,
} from 'three';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const load = async (rel) => (await import(pathToFileURL(path.join(ROOT, rel)).href));
const { normalizeIR } = await load('dist/ir/normalize.js');
const { buildAnimations, applyAnimationPatch, updateAnimations } = await load('dist/build/animations.js');
const { describeRenderer } = await load('dist/query/describe.js');

const identity = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const geo = () => {
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(new Float32Array(9), 3));
  return g;
};

/** 一根会绕 Y 抬升的叶片：clip 轨道按名字绑到 root 下的 blade */
const rig = (state = { clips: [{ clip: '0', on: false, loop: true }], speed: 1 }) => {
  const root = new Group();
  const blade = new Group();
  blade.name = 'blade';
  root.add(blade);
  const clip = new AnimationClip('spin', 1, [
    new VectorKeyframeTrack('blade.position', [0, 1], [0, 0, 0, 0, 1, 0]),
  ]);
  const ir = {
    version: 1,
    assets: { fan: { geometry: geo(), clips: [{ key: '0', clip, name: 'spin' }] } },
    materials: {},
    items: [{ id: 'fan-1', asset: 'fan', matrix: identity(), animationRoot: root, animation: state }],
    lights: { slots: [] },
  };
  return { root, blade, clip, ir };
};

test('clip 元数据进 describe，播放状态默认关闭', () => {
  const { ir, clip } = rig();
  const warnings = [];
  const { ir: normalized, warnings: normWarnings } = normalizeIR(ir);
  const built = buildAnimations(normalized, (w) => warnings.push(w));

  assert.deepEqual(normWarnings.filter((w) => w.code.startsWith('ANIM')), []);
  assert.deepEqual(warnings, []);
  assert.equal(normalized.assets.get('fan').clips[0].name, 'spin');
  assert.equal(normalized.assets.get('fan').clips[0].tracks, 1);
  assert.equal(built.status()[0].clips[0].on, false);
  assert.equal(built.active, 0);

  const desc = describeRenderer(undefined, undefined, undefined, {
    fan: [{ key: '0', name: 'spin', duration: clip.duration, tracks: 1 }],
  });
  assert.equal(desc.capabilities.animation, 1);
  assert.deepEqual(desc.animations.fan, [{ key: '0', name: 'spin', duration: 1, tracks: 1 }]);
});

test('setAnimations 播/停/speed/time 都只改 mixer，不重建', () => {
  const { ir, blade } = rig();
  const { ir: normalized } = normalizeIR(ir);
  const built = buildAnimations(normalized, () => {});

  updateAnimations(built, 0.5);
  assert.equal(blade.position.y, 0, '没播时节点不该动');

  applyAnimationPatch(built, [{ id: 'fan-1', clip: '0', on: true }], () => {});
  updateAnimations(built, 0.5);
  assert.ok(blade.position.y > 0, `播放后节点应动，实际 ${blade.position.y}`);

  /* dt=0 冻结：与 render(0) 的截图语义一致 */
  const frozen = blade.position.y;
  updateAnimations(built, 0);
  assert.equal(blade.position.y, frozen);

  const warnings = applyAnimationPatch(built, [
    { id: 'fan-1', speed: 2 }, { id: 'fan-1', time: 0.25 },
  ], () => {});
  assert.deepEqual(warnings, []);
  assert.equal(built.status()[0].speed, 2);
  assert.ok(Math.abs(built.status()[0].time - 0.25) < 1e-6);

  applyAnimationPatch(built, [{ id: 'fan-1', clip: '0', on: false }], () => {});
  assert.equal(built.status()[0].clips[0].on, false);
  assert.equal(built.active, 0);
});

test('LoopOnce 播完停在末帧；停→播能重播，改循环能续播', () => {
  const { ir, blade } = rig({ clips: [{ clip: '0', on: true, loop: false }], speed: 1 });
  const built = buildAnimations(normalizeIR(ir).ir, () => {});

  updateAnimations(built, 1.5);            // clip 只有 1s，一次推完
  assert.ok(Math.abs(blade.position.y - 1) < 1e-6,
    `一次性片段播完应停在末帧，实际 ${blade.position.y}`);
  assert.equal(built.status()[0].clips[0].on, true, '播完仍算"开着"');

  /* 用户报的 bug：播完后取消勾选再勾选就不动了 */
  applyAnimationPatch(built, [{ id: 'fan-1', clip: '0', on: false }], () => {});
  applyAnimationPatch(built, [{ id: 'fan-1', clip: '0', on: true }], () => {});
  updateAnimations(built, 0.2);
  assert.ok(Math.abs(blade.position.y - 0.2) < 1e-6,
    `重新勾选应从头播（0.2s 处应≈0.2），实际 ${blade.position.y}`);

  /* 播完停住后把循环打开：应自己从 0 续上 */
  updateAnimations(built, 1.5);
  applyAnimationPatch(built, [{ id: 'fan-1', clip: '0', loop: true }], () => {});
  updateAnimations(built, 0.5);
  assert.equal(built.status()[0].clips[0].loop, true);
  assert.ok(Math.abs(blade.position.y - 0.5) < 1e-6,
    `改回循环应从 0 续播（0.5s 处应≈0.5），实际 ${blade.position.y}`);

  /* 只改 speed 不该让停掉的片段重新动起来 */
  applyAnimationPatch(built, [{ id: 'fan-1', clip: '0', on: false }], () => {});
  updateAnimations(built, 0.1);
  const frozen = blade.position.y;
  applyAnimationPatch(built, [{ id: 'fan-1', speed: 2 }], () => {});
  updateAnimations(built, 0.1);
  assert.equal(blade.position.y, frozen, '只改 speed 不该把停掉的片段重新激活');
});

test('未知 id / clip、坏 root、轨道找不到都只告警', () => {
  const { ir } = rig();
  const norm = normalizeIR({
    ...ir,
    items: [{ ...ir.items[0], animationRoot: {}, animation: { clips: [{ clip: '0' }, { clip: 'nope' }] } }],
  });
  assert.ok(norm.warnings.some((w) => w.code === 'ANIM_BAD_ROOT'));
  assert.ok(norm.warnings.some((w) => w.code === 'ANIM_UNKNOWN_CLIP'));
  assert.ok(norm.warnings.some((w) => w.code === 'ANIM_NO_ROOT'));

  const built = buildAnimations(normalizeIR(ir).ir, () => {});
  const warnings = applyAnimationPatch(built, [
    { id: 'missing', on: true },
    { id: 'fan-1', clip: 'nope', on: true },
  ], () => {});
  assert.deepEqual(warnings.map((w) => w.code), ['ANIMATION_UNKNOWN_ID', 'ANIMATION_UNKNOWN_CLIP']);

  const root = new Group();
  const orphan = new Group();
  orphan.name = 'other';
  root.add(orphan);
  const bad = normalizeIR({
    version: 1,
    assets: ir.assets,
    materials: {},
    items: [{ ...ir.items[0], animationRoot: root }],
    lights: { slots: [] },
  });
  const trackWarnings = [];
  buildAnimations(bad.ir, (w) => trackWarnings.push(w));
  assert.ok(trackWarnings.some((w) => w.code === 'ANIMATION_TRACK_UNBOUND'));
});
