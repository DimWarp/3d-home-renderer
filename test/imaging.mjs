/**
 * 成像通道（setRender 的 imaging 部分）：色调映射 / 曝光 / 背景 / 环境图 / 环境强度。
 *
 * 验收要点：
 *   · 默认状态与 IR 一致；setScene 用 IR 覆盖，setRender 改的是同一份状态
 *   · 合法补丁一个告警都没有；坏值告警且**不落库**（不能悄悄用默认值顶上）
 *   · 曝光只有一份（写 toneMappingExposure），调色 pass 里不再乘第二遍
 *   · node 里没有 GL 也能测：`renderer.imaging` 是状态快照，不依赖真实上下文
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const IMG = await import(pathToFileURL(path.join(ROOT, 'dist/core/imaging.js')).href);
const { HomeRenderer } = await import(pathToFileURL(path.join(ROOT, 'dist/index.js')).href);
const THREE = await import('three');

const fresh = () => ({ ...IMG.DEFAULT_IMAGING });
const run = (patch, state = fresh()) => {
  const warnings = [];
  const out = IMG.applyImaging(state, patch, (w) => warnings.push(w));
  return { state, warnings, out };
};

test('合法补丁：数值与枚举都能改，没有告警', () => {
  const { state, warnings, out } = run({
    toneMapping: 'agx', exposure: 1.2, environmentIntensity: 0.4, environmentRotation: 0.5,
  });
  assert.deepEqual(warnings, []);
  assert.deepEqual(out, []);
  assert.equal(state.toneMapping, 'agx');
  assert.equal(state.exposure, 1.2);
  assert.equal(state.environmentIntensity, 0.4);
  assert.equal(state.environmentRotation, 0.5);
});

test('缺省字段不动：增量语义，不是整份替换', () => {
  const { state } = run({ exposure: 0.5 }, { ...fresh(), environmentIntensity: 2, toneMapping: 'agx' });
  assert.equal(state.exposure, 0.5);
  assert.equal(state.environmentIntensity, 2);
  assert.equal(state.toneMapping, 'agx');
});

test('负曝光 / 超范围：clamp 到范围内并告警', () => {
  const { state, warnings } = run({ exposure: -1, environmentIntensity: 99 });
  assert.equal(state.exposure, 0);
  assert.equal(state.environmentIntensity, IMG.IMAGING_RANGES.environmentIntensity[1]);
  assert.deepEqual(warnings.map((w) => w.code), ['IMAGING_CLAMPED', 'IMAGING_CLAMPED']);
});

test('坏值不落库：类型错、枚举不认识都保留原值', () => {
  const before = fresh();
  const { state, warnings } = run({ exposure: '亮', toneMapping: 'filmic' }, before);
  assert.equal(state.exposure, before.exposure);
  assert.equal(state.toneMapping, before.toneMapping);
  assert.deepEqual(warnings.map((w) => w.code), ['IMAGING_BAD_VALUE', 'IMAGING_BAD_VALUE']);
});

test('环境图：预设名可用，不认识的名字告警、贴图原样收下', () => {
  assert.deepEqual(run({ environment: 'interior-night' }).warnings, []);
  const bad = run({ environment: 'interior-mars' });
  assert.equal(bad.warnings.length, 1);
  assert.equal(bad.state.environment, IMG.DEFAULT_IMAGING.environment);

  const tex = new THREE.Texture();
  const { state } = run({ environment: tex });
  assert.equal(state.environment, tex);
});

test('背景三种填法都认（颜色 / 贴图 / 程序化天空）', () => {
  for (const v of ['#090b10', '#fff', new THREE.Texture()]) {
    assert.equal(IMG.backgroundKind(v) !== null, true, `${String(v)} 应该认出来`);
    assert.deepEqual(run({ background: v }).warnings, []);
  }
  assert.equal(IMG.backgroundKind({ zenith: '#4a7fc1', horizon: '#c9d9ea' }), 'sky');
  assert.deepEqual(run({ background: { zenith: '#4a7fc1', horizon: '#c9d9ea', band: 0.4 } }).warnings, []);
  /* 'environment' 已经删了：它是"背景跟随环境图"的简写，省两行代码换一个隐式状态 */
  assert.equal(IMG.backgroundKind('environment'), null);
  assert.equal(run({ background: 'environment' }).warnings.length, 1);
  assert.deepEqual(IMG.BACKGROUND_KINDS, ['color', 'texture', 'sky']);
});

test('背景坏值拒绝：颜色不完整、天空缺字段', () => {
  for (const v of ['#ff', 'white', '', { zenith: '#4a7fc1' }, { zenith: 'blue', horizon: '#c9d9ea' }]) {
    assert.equal(run({ background: v }).warnings.length, 1, `${JSON.stringify(v)} 应该被拒绝`);
  }
});

test('resolveSky：band 夹到 0~1，ground 缺省压到 horizon × 0.32', () => {
  assert.equal(IMG.resolveSky({ zenith: '#000000', horizon: '#ffffff', band: 5 }).band, 1);
  assert.equal(IMG.resolveSky({ zenith: '#000000', horizon: '#ffffff', band: -1 }).band, 0);
  /* 俯视看房间时背景露出来的就是地面那一块，缺省必须够暗 */
  assert.equal(IMG.resolveSky({ zenith: '#000000', horizon: '#ffffff' }).ground, '#525252');
});

test('可调色调曲线：custom 的出厂系数 = ACES 的拟合系数', async () => {
  const pipe = await import(pathToFileURL(path.join(ROOT, 'dist/pipeline/createPipeline.js')).href);
  const t = await import(pathToFileURL(path.join(ROOT, 'dist/pipeline/tonemapShader.js')).href);
  for (const [k, v] of Object.entries(t.ACES_CURVE)) {
    assert.equal(pipe.DEFAULT_PIPELINE[`tone${k.toUpperCase()}`], v,
      `custom 的出厂系数 tone${k.toUpperCase()} 应等于 ACES 的 ${v}`);
    assert.equal(IMG.TONE_CURVES.aces.curve[k], v, `describe 里报的 ACES 系数 ${k} 和实际不一致`);
  }
  /* custom 让 OutputPass 什么都不做，否则会二次映射 */
  assert.equal(IMG.TONE_MAPPINGS.custom, 0);
  assert.ok(IMG.TONE_MAPPING_MODES.includes('custom'));
});

test('环境/背景旋转补偿：世界的 +Z 必须采到贴图的天顶', () => {
  /* three 的等距柱状采样写死 `v = asin(dir.y)/π + 0.5`（贴图天顶在 +Y），
     而库的世界天顶在 +Z。writeImaging 靠 environmentRotation / backgroundRotation
     补这一刀。这里按 three 自己的算法复算一遍 uniform，钉住补偿角与 order。 */
  const euler = new THREE.Euler();
  const target = {
    renderer: { toneMapping: 0, toneMappingExposure: 1, setClearColor() {} },
    scene: {
      background: null, backgroundIntensity: 1, backgroundBlurriness: 0, environmentIntensity: 1,
      environmentRotation: { order: 'XYZ', set(x, y, z) { euler.set(x, y, z, this.order); } },
      backgroundRotation: { order: 'XYZ', set(x, y, z) { euler.set(x, y, z, this.order); } },
    },
  };
  /* three：uniform = transpose(makeRotationFromEuler(E))（WebGLMaterials / WebGLBackground） */
  const uniform = () => new THREE.Matrix4().makeRotationFromEuler(euler).transpose();
  const up = (m) => new THREE.Vector3(0, 0, 1).applyMatrix4(m).toArray().map((v) => +v.toFixed(6));

  IMG.writeImaging({ ...fresh(), environmentRotation: 0 }, target, null, new THREE.Color());
  assert.equal(target.scene.environmentRotation.order, 'ZYX', 'order 必须是 ZYX：默认的 XYZ 复合不出这个矩阵');
  assert.deepEqual(up(uniform()), [0, 1, 0], '世界的 +Z 要采到贴图的 +Y（天顶）');

  /* 用户绕竖直轴转 θ：环境图正转 θ，等价于把查表方向先绕世界 Z 反转 θ。
     转完之后世界 +Z 仍然必须落在贴图天顶 —— 补偿角不能被用户旋转带歪。 */
  for (const th of [0.4, -1.3, Math.PI]) {
    IMG.writeImaging({ ...fresh(), environmentRotation: th }, target, null, new THREE.Color());
    assert.deepEqual(up(uniform()), [0, 1, 0], `θ=${th} 时天顶仍然要朝上`);
    const want = new THREE.Matrix4().makeRotationX(-Math.PI / 2)
      .multiply(new THREE.Matrix4().makeRotationZ(-th));
    const got = uniform();
    for (let i = 0; i < 16; i++) {
      assert.ok(Math.abs(got.elements[i] - want.elements[i]) < 1e-6,
        `θ=${th} 时矩阵第 ${i} 项应为 ${want.elements[i]}，实际 ${got.elements[i]}`);
    }
  }
});

test('HomeRenderer.setRender：没 setScene 时只记状态、可读回、不抛', () => {
  const r = new HomeRenderer({ canvas: {}, renderer: {} });
  assert.equal(r.imaging.environment, IMG.DEFAULT_IMAGING.environment, '默认状态与 IR 缺省值一致');
  assert.equal(r.imaging.exposure, 0.93, '曝光只有一份，默认就是旧版等效的 0.93');

  assert.deepEqual(r.setRender({ environmentIntensity: 0.1, exposure: 1.05 }), []);
  assert.equal(r.imaging.environmentIntensity, 0.1);
  assert.equal(r.imaging.exposure, 1.05);

  const w = r.setRender({ toneMapping: 'filmic' });
  assert.equal(w.length, 1);
  assert.equal(w[0].code, 'IMAGING_BAD_VALUE');

  r.dispose();
  assert.throws(() => r.setRender({ exposure: 1 }), /dispose|disposed|已释放|释放/);
});

test('setRender：不认识的键只告警，同批里合法的键照样生效', () => {
  const r = new HomeRenderer({ canvas: {}, renderer: {} });
  const w = r.setRender({ exposure: 1.1, bloomRadiusFuture: 3 });
  assert.equal(w.length, 1);
  assert.equal(w[0].code, 'RENDER_UNKNOWN_KEY');
  assert.match(w[0].message, /bloomRadiusFuture/);
  assert.equal(r.imaging.exposure, 1.1);
  r.dispose();
});
