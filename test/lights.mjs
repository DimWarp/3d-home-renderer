/**
 * 灯通道：槽位定死、只改数值。
 *
 * 验收要点：
 *   · `{ type:'spot', intensity:0 }` 就是"一盏关着的灯"——槽位还在，开灯只改一个数
 *   · 类型 / 投影不可运行时改（改它等于全场景重编译），要告警而不是静默生效
 *   · 关着的灯阴影贴图被冻结；开灯要求重画一次影子
 *   · 改灯不碰材质，不触发重编译
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BufferGeometry, Float32BufferAttribute } from 'three';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const { normalizeIR } = await import(pathToFileURL(path.join(ROOT, 'dist/ir/normalize.js')).href);
const { buildScene } = await import(pathToFileURL(path.join(ROOT, 'dist/build/buildScene.js')).href);
const { applyLights } = await import(pathToFileURL(path.join(ROOT, 'dist/build/lights.js')).href);
const { fitShadowToScene } = await import(pathToFileURL(path.join(ROOT, 'dist/build/buildScene.js')).href);

const geo = () => {
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(new Float32Array(9), 3));
  g.setIndex([0, 1, 2]);
  return g;
};

const scene = (slots) => normalizeIR({
  version: 1,
  assets: { box: { geometry: geo(), slots: 1, uvMeters: [1, 1] } },
  materials: { plain: { pbr: { color: '#cccccc', roughness: 0.8 } } },
  items: [{ id: 'box', asset: 'box', matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], materials: ['plain'] }],
  lights: { slots, shadowFocus: [0, 1, 0] },
}).ir;

const LAMP_OFF = { type: 'spot', color: '#ffd9a8', intensity: 0, pos: [1, 1.6, 0], target: [1, 0, 0], angle: 0.6, shadow: true };
const SUN = { type: 'sun', color: '#fff1dc', intensity: 2.1, dir: [0, 45], shadow: true };
const HEMI = { type: 'hemi', skyColor: '#aabbcc', groundColor: '#332211', intensity: 0.6 };

const run = (ir) => {
  const built = buildScene(ir);
  const warnings = [];
  const apply = (patch) => {
    warnings.length = 0;
    const out = applyLights(built, patch, (w) => warnings.push(w));
    return out;
  };
  return { built, apply, warnings, light: (i) => built.lights[i].light };
};

test('intensity: 0 是"现在关着的灯"：槽位还在，阴影冻结', () => {
  const { built, light } = run(scene([SUN, LAMP_OFF, HEMI]));
  assert.equal(built.lights.length, 3, '槽位数量与 IR 一致');
  assert.equal(built.lights[1].type, 'spot');
  const lamp = light(1);
  assert.equal(lamp.intensity, 0);
  assert.equal(lamp.castShadow, true, '投影意愿仍然保留（开灯时要用）');
  assert.equal(lamp.shadow.autoUpdate, false, '关着的灯不该每帧再画一遍影子');
  assert.equal(lamp.shadow.needsUpdate, false);
});

test('开灯：只改数值，阴影解冻并要求重画一次', () => {
  const { built, apply, light } = run(scene([SUN, LAMP_OFF]));
  const lamp = light(1);
  const w = apply({ slots: [{ slot: 1, intensity: 3.2, color: '#ffcf9a' }] });
  assert.deepEqual(w, [], '合法补丁不该有告警');
  assert.equal(lamp.intensity, 3.2);
  assert.equal(lamp.color.getHexString(), 'ffcf9a');
  assert.equal(lamp.shadow.autoUpdate, true);
  assert.equal(lamp.shadow.needsUpdate, true, '关着的时候没人更新影子，开灯要重画');
  assert.equal(built.shadowDirty, true, '由 HomeRenderer 消费一次，触发 shadow pass');
});

test('再关灯：回到 0 并重新冻结，不拆场景', () => {
  const { built, apply, light } = run(scene([SUN, LAMP_OFF]));
  const lamp = light(1);
  apply({ slots: [{ slot: 1, intensity: 2 }] });
  const root = built.root;
  apply({ slots: [{ slot: 1, intensity: 0 }] });
  assert.equal(lamp.intensity, 0);
  assert.equal(lamp.shadow.autoUpdate, false);
  assert.equal(built.root, root, '改灯不该重建根节点');
});

test('类型 / 投影不可运行时改，要告警（改它=全场景重编译）', () => {
  const { apply, light, warnings } = run(scene([SUN, LAMP_OFF]));
  const lamp = light(1);
  const out = apply({ slots: [{ slot: 1, type: 'point', shadow: false, intensity: 1 }] });
  assert.equal(lamp.isSpotLight, true, '类型没被改掉');
  assert.equal(lamp.castShadow, true, '投影没被关掉');
  assert.equal(lamp.intensity, 1, '同一批里合法的项照旧生效');
  const codes = out.map((x) => x.code);
  assert.equal(codes.filter((c) => c === 'LIGHT_FIXED_AT_SCENE').length, 2);
  assert.ok(out.every((x) => /intensity: 0/.test(x.message) || /setScene/.test(x.message)));
  assert.equal(warnings.length, out.length, '告警要同时进渲染器的 warnings 列表');
});

test('坏槽位 / 空槽 / 类型不支持的字段都只说，不抛', () => {
  const { built, apply, light } = run(scene([SUN, null, HEMI]));
  assert.equal(built.lights[1], null, '空槽留着 null');
  const out = apply({
    slots: [
      { slot: 9, intensity: 1 },
      { slot: 1, intensity: 1 },
      { slot: 2, pos: [0, 0, 0] },
      { slot: 'a', intensity: 1 },
    ],
  });
  const codes = out.map((x) => x.code);
  assert.ok(codes.includes('LIGHT_SLOT_EMPTY'));
  assert.ok(codes.includes('LIGHT_FIELD_UNSUPPORTED'), 'hemi 没有位置');
  assert.ok(codes.includes('LIGHT_BAD_SLOT'));
  assert.equal(light(2).intensity, 0.6, '坏补丁不能顺手把灯改掉');
});

test('spot 的位置 / 目标 / 锥角 / 半影可以改，超限会 clamp 并告警', () => {
  const { apply, light } = run(scene([LAMP_OFF]));
  const lamp = light(0);
  apply({ slots: [{ slot: 0, pos: [2, 1.5, -1], target: [2, 0, -1], angle: 0.4, penumbra: 0.3, distance: 4, decay: 2 }] });
  assert.deepEqual(lamp.position.toArray(), [2, 1.5, -1]);
  assert.deepEqual(lamp.target.position.toArray(), [2, 0, -1]);
  assert.equal(lamp.angle, 0.4);
  assert.equal(lamp.penumbra, 0.3);
  assert.equal(lamp.distance, 4);

  const out = apply({ slots: [{ slot: 0, angle: 3, penumbra: 2, intensity: -1 }] });
  assert.equal(lamp.angle, Math.PI / 2);
  assert.equal(lamp.penumbra, 1);
  assert.equal(lamp.intensity, 0, '负强度按 0 处理');
  const codes = out.map((x) => x.code);
  assert.ok(codes.includes('LIGHT_CLAMPED'));
});

test('太阳改方向：沿新方向重摆但**距离保持现状**，快照跟着走', () => {
  const { built, apply, light } = run(scene([SUN]));
  const sun = light(0);
  /* 建场景把灯放在 focus + dir×60；fitShadowToScene（HomeRenderer.setScene 里调）
     会把它收到 radius×2 并按这个距离配 near/far。这里手动模拟 fit 之后的状态。 */
  sun.position.set(0, 12, 3);
  sun.target.position.set(0, 2, 3);
  sun.shadow.camera.left = -6; sun.shadow.camera.right = 6;
  sun.shadow.camera.top = 6; sun.shadow.camera.bottom = -6;
  sun.shadow.camera.near = 0.5; sun.shadow.camera.far = 24;
  sun.shadow.camera.updateProjectionMatrix();
  const distBefore = sun.position.distanceTo(sun.target.position);

  apply({ slots: [{ slot: 0, dir: [0, 90] }], shadowFocus: [0, 2, 3] });
  /* 距离不变（10），方向朝上 → 新位置 = focus + up×10 = (0, 12, 3)。
     固定 60 会把灯甩到 far=24 之外 —— 场景落到阴影相机视锥外，影子整体消失
     （环境时间滑轨第一次拖动踩中的 bug）。 */
  assert.ok(Math.abs(sun.position.distanceTo(sun.target.position) - distBefore) < 1e-6,
    `改方向后距离必须保持 ${distBefore}，实际 ${sun.position.distanceTo(sun.target.position)}`);
  assert.ok(Math.abs(sun.position.y - 12) < 1e-6, `期望 y=12，实际 ${sun.position.y}`);
  assert.deepEqual(sun.target.position.toArray(), [0, 2, 3]);
  assert.ok(Math.abs(built.sun.dir.y - 1) < 1e-6, '雾/光轴用的方向要同步');
  assert.equal(built.shadowDirty, true);
});

test('fitShadowToScene 之后改方向，灯仍在阴影相机的视锥内', () => {
  const { built, apply, light } = run(scene([SUN]));
  const sun = light(0);
  fitShadowToScene(built.root);
  const cam = sun.shadow.camera;
  apply({ slots: [{ slot: 0, dir: [35, 20] }] });
  /* 阴影相机挂在灯上、看向 target：场景中心到灯的距离必须落在 [near, far] 内，
     否则整段深度被裁掉 —— 表现就是"灯亮着、画面正常、但没有影子"。 */
  const center = sun.target.position;
  const dist = sun.position.distanceTo(center);
  assert.ok(dist > cam.near && dist < cam.far,
    `灯到目标距离 ${dist.toFixed(1)} 必须在 near=${cam.near} far=${cam.far} 之内`);
});

test('改灯不碰材质：不产生任何 needsUpdate', () => {
  const { built, apply } = run(scene([SUN, LAMP_OFF]));
  const mats = [];
  built.root.traverse((o) => {
    if (!o.material) return;
    for (const m of Array.isArray(o.material) ? o.material : [o.material]) mats.push([m, m.version]);
  });
  assert.ok(mats.length > 0);
  apply({ slots: [{ slot: 0, intensity: 1 }, { slot: 1, intensity: 2 }] });
  for (const [m, v] of mats) assert.equal(m.version, v, '材质版本变了=可能触发重编译');
});

test('setLights 不认识的顶层键要告警（别让人以为 env 能在这儿改）', () => {
  const { apply } = run(scene([SUN]));
  const out = apply({ env: { preset: 'night' }, slots: [] });
  assert.equal(out.length, 1);
  assert.equal(out[0].code, 'LIGHTS_UNKNOWN_KEY');
});

/* ── describe().lights：光源编辑器的唯一数据源 ───────────────────────────
 *
 * UI 不能自己抄一份"哪种灯能调什么"的表（抄了就会和 setLights 的白名单漂移）。
 * 这里钉三件事：字段按类型给、范围来自 LIGHT_RANGES、值是**当前值**不是 IR 初值。
 */
const { describeLights } = await import(pathToFileURL(path.join(ROOT, 'dist/query/describe.js')).href);
const { LIGHT_RANGES } = await import(pathToFileURL(path.join(ROOT, 'dist/build/lights.js')).href);

test('describe().lights：字段按类型给，范围与 setLights 同口径', () => {
  const { built } = run(scene([SUN, LAMP_OFF, HEMI]));
  const list = describeLights(built.lights.map((e) => e && {
    slot: e.slot,
    type: e.type,
    castShadow: e.shadow,
    value: {
      intensity: e.light.intensity,
      color: `#${e.light.color.getHexString()}`,
      ...(e.type === 'spot' ? {
        pos: e.light.position.toArray(),
        target: e.light.target.position.toArray(),
        distance: e.light.distance,
        decay: e.light.decay,
        angle: e.light.angle,
        penumbra: e.light.penumbra,
      } : {}),
    },
  }));
  const keys = (slot) => list.find((l) => l.slot === slot).fields.map((f) => f.key);
  assert.deepEqual(keys(0), ['intensity', 'color', 'dir'], '太阳只有强度/颜色/方向');
  assert.deepEqual(keys(1), ['intensity', 'color', 'pos', 'target', 'distance', 'decay', 'angle', 'penumbra'],
    '锥光要有位置/靶点/距离/衰减/锥角/半影');
  assert.deepEqual(keys(2), ['intensity', 'color'], '半球光只有强度/颜色');

  const angleField = list.find((l) => l.slot === 1).fields.find((f) => f.key === 'angle');
  assert.equal(angleField.unit, 'rad', '锥角按弧度给，面板自己换算成度数');
  assert.equal(angleField.min, LIGHT_RANGES.angle[0]);
  assert.equal(angleField.max, LIGHT_RANGES.angle[1]);
});

test('describe().lights：给的是当前值（setLights 之后立刻变）', () => {
  const { built, apply } = run(scene([SUN, LAMP_OFF]));
  apply({ slots: [{ slot: 1, intensity: 3.5, angle: 0.9, pos: [2, 2, 1] }] });
  const live = built.lights[1].light;
  assert.equal(live.intensity, 3.5, 'setLights 没落到灯上');
  assert.ok(Math.abs(live.angle - 0.9) < 1e-6);
  assert.deepEqual(live.position.toArray(), [2, 2, 1]);
  const list = describeLights(built.lights.map((e) => e && {
    slot: e.slot, type: e.type, castShadow: e.shadow,
    value: { intensity: e.light.intensity, color: `#${e.light.color.getHexString()}` },
  }));
  assert.equal(list.find((l) => l.slot === 1).value.intensity, 3.5);
  assert.equal(list.find((l) => l.slot === 1).off, false);
  assert.equal(list.find((l) => l.slot === 0).off, false);
});
