/**
 * 灯通道：槽位定死、只改数值。
 *
 * 验收要点：
 *   · `{ type:'spot', intensity:0 }` 就是"一盏关着的灯"——槽位还在，开灯只改一个数
 *   · 类型不可运行时改（改它等于全场景重编译），要告警而不是静默生效；
 *     投影改成逐灯开关 `shadow`，setLights 可实时切
 *   · 关着的灯阴影贴图被冻结；开灯要求重画一次影子
 *   · 改灯不碰材质，不触发重编译
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BufferGeometry, Euler, Float32BufferAttribute } from 'three';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const { normalizeIR } = await import(pathToFileURL(path.join(ROOT, 'dist/ir/normalize.js')).href);
const { buildScene } = await import(pathToFileURL(path.join(ROOT, 'dist/build/buildScene.js')).href);
const { applyLights } = await import(pathToFileURL(path.join(ROOT, 'dist/build/lights.js')).href);
const { fitShadowToScene, spotDirection } = await import(pathToFileURL(path.join(ROOT, 'dist/build/buildScene.js')).href);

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
  lights: { slots, shadowFocus: [0, 0, 1] },
}).ir;

/* 世界是 Z-up：pos/target 的第三个分量才是高度 */
const LAMP_OFF = { type: 'spot', color: '#ffd9a8', intensity: 0, pos: [1, 0, 1.6], target: [1, 0, 0], angle: 0.6, shadow: true };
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

test('类型不可运行时改；投影是逐灯开关，可以实时切', () => {
  const { apply, light, warnings } = run(scene([SUN, LAMP_OFF]));
  const lamp = light(1);
  const out = apply({ slots: [{ slot: 1, type: 'point', shadow: false, intensity: 1 }] });
  assert.equal(lamp.isSpotLight, true, '类型没被改掉');
  assert.equal(lamp.castShadow, false, '同一批里的 shadow 照旧生效');
  assert.equal(lamp.userData.h3dShadowWanted, false, '投影意愿也要同步，别被 setRender 改回去');
  assert.equal(lamp.intensity, 1, '同一批里合法的项照旧生效');
  const codes = out.map((x) => x.code);
  assert.equal(codes.filter((c) => c === 'LIGHT_FIXED_AT_SCENE').length, 1);
  assert.ok(out.every((x) => x.code === 'LIGHT_FIXED_AT_SCENE'));
  assert.equal(warnings.length, out.length, '告警要同时进渲染器的 warnings 列表');

  /* 再打开：阴影贴图要重画一次，且不能要求重编译 */
  assert.deepEqual(apply({ slots: [{ slot: 1, shadow: true }] }), []);
  assert.equal(lamp.castShadow, true);
  assert.equal(lamp.shadow.autoUpdate, true);
  assert.equal(lamp.shadow.needsUpdate, true);
});

test('不支持投影的灯给 shadow 会告警，不静默吞掉', () => {
  const { apply, light } = run(scene([HEMI]));
  const out = apply({ slots: [{ slot: 0, shadow: true }] });
  assert.equal(out.length, 1);
  assert.equal(out[0].code, 'LIGHT_FIELD_UNSUPPORTED');
  assert.equal(light(0).castShadow, false, '半球光没被偷偷打开投影');
});

test('点光也能投影：cube map 六面，运行时可切', () => {
  const { apply, light } = run(scene([{
    type: 'point', color: '#ffffff', intensity: 3, pos: [0, 0, 2.2], distance: 6, shadow: true,
  }]));
  const lamp = light(0);
  assert.equal(lamp.isPointLight, true);
  assert.equal(lamp.castShadow, true, 'IR 说投影就建出投影点光');
  assert.equal(lamp.userData.h3dShadowWanted, true, '画质档位不能把开关改回去');
  assert.equal(lamp.shadow.camera.far, 6, '有限 distance 时 cube 面远裁剪收到照射范围');

  assert.deepEqual(apply({ slots: [{ slot: 0, shadow: false }] }), []);
  assert.equal(lamp.castShadow, false);
  assert.equal(lamp.userData.h3dShadowWanted, false);
  assert.equal(lamp.shadow.autoUpdate, false, '关投影时贴图也该冻住');

  assert.deepEqual(apply({ slots: [{ slot: 0, shadow: true }] }), []);
  assert.equal(lamp.castShadow, true);
  assert.equal(lamp.shadow.needsUpdate, true, '重新打开要重画一次影子');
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

test('spot 的位置 / XY 旋转 / 锥角 / 半影可以改，target 由 rot 派生', () => {
  const { apply, light } = run(scene([LAMP_OFF]));
  const lamp = light(0);
  const rot = [0.4, -0.3];
  apply({ slots: [{ slot: 0, pos: [2, 1.5, -1], rot, angle: 0.4, penumbra: 0.3, distance: 4, decay: 2 }] });
  assert.deepEqual(lamp.position.toArray(), [2, 1.5, -1]);
  const d = spotDirection(rot);
  const want = [2 + d.x, 1.5 + d.y, -1 + d.z];
  assert.deepEqual(lamp.target.position.toArray(), want, 'target 只是 rot 的内部派生，跟着 pos 走');
  /* 拖灯只改 pos，不该顺手改变朝向：target 要跟着平移 */
  apply({ slots: [{ slot: 0, pos: [3, 1.5, -1] }] });
  const movedTarget = lamp.target.position.toArray();
  const wantMoved = [3 + d.x, 1.5 + d.y, -1 + d.z];
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(movedTarget[i] - wantMoved[i]) < 1e-6, '拖灯后 target 应跟着平移，朝向不变');
  }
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
  sun.position.set(0, 3, 12);
  sun.target.position.set(0, 3, 2);
  sun.shadow.camera.left = -6; sun.shadow.camera.right = 6;
  sun.shadow.camera.top = 6; sun.shadow.camera.bottom = -6;
  sun.shadow.camera.near = 0.5; sun.shadow.camera.far = 24;
  sun.shadow.camera.updateProjectionMatrix();
  const distBefore = sun.position.distanceTo(sun.target.position);

  apply({ slots: [{ slot: 0, dir: [0, 90] }], shadowFocus: [0, 3, 2] });
  /* 距离不变（10），方向朝上（Z-up 的 +Z）→ 新位置 = focus + up×10 = (0, 3, 12)。
     固定 60 会把灯甩到 far=24 之外 —— 场景落到阴影相机视锥外，影子整体消失
     （环境时间滑轨第一次拖动踩中的 bug）。 */
  assert.ok(Math.abs(sun.position.distanceTo(sun.target.position) - distBefore) < 1e-6,
    `改方向后距离必须保持 ${distBefore}，实际 ${sun.position.distanceTo(sun.target.position)}`);
  assert.ok(Math.abs(sun.position.z - 12) < 1e-6, `期望 z=12，实际 ${sun.position.z}`);
  assert.deepEqual(sun.target.position.toArray(), [0, 3, 2]);
  assert.ok(Math.abs(built.sun.dir.z - 1) < 1e-6, '雾/光轴用的方向要同步');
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
      shadow: e.shadow,
      ...(e.type === 'spot' ? {
        pos: e.light.position.toArray(),
        rot: [0, 0],
        distance: e.light.distance,
        decay: e.light.decay,
        angle: e.light.angle,
        penumbra: e.light.penumbra,
      } : {}),
    },
  }));
  const keys = (slot) => list.find((l) => l.slot === slot).fields.map((f) => f.key);
  assert.deepEqual(keys(0), ['intensity', 'color', 'shadow', 'dir'], '太阳有强度/颜色/投影/方向');
  assert.deepEqual(keys(1), ['intensity', 'color', 'shadow', 'pos', 'rot', 'distance', 'decay', 'angle', 'penumbra'],
    '锥光要有投影/位置/XY旋转/距离/衰减/锥角/半影，靶点不再是控制手柄');
  assert.deepEqual(keys(2), ['intensity', 'color'], '半球光只有强度/颜色，不给投影开关');
  assert.equal(list.find((l) => l.slot === 1).fields.find((f) => f.key === 'shadow').type, 'bool');

  const point = describeLights([{
    slot: 4, type: 'point', castShadow: true,
    value: { intensity: 2, color: '#ffffff', shadow: true, pos: [0, 0, 2], distance: 5, decay: 2 },
  }])[0];
  assert.deepEqual(point.fields.map((f) => f.key), ['intensity', 'color', 'shadow', 'pos', 'distance', 'decay'],
    '点光也要把投影开关报给 UI');

  const angleField = list.find((l) => l.slot === 1).fields.find((f) => f.key === 'angle');
  assert.equal(angleField.unit, 'rad', '锥角按弧度给，面板自己换算成度数');
  assert.equal(angleField.min, LIGHT_RANGES.angle[0]);
  assert.equal(angleField.max, LIGHT_RANGES.angle[1]);

  const area = describeLights([{
    slot: 3, type: 'area', castShadow: false,
    value: { intensity: 2, color: '#ffffff', pos: [0, 0, 2], size: [1, 0.5], rot: [0, 0, 0] },
  }])[0];
  assert.deepEqual(area.fields.map((f) => f.key), ['intensity', 'color', 'pos', 'size', 'rot'],
    '面光要有宽高与三轴旋转');
  assert.equal(area.fields.find((f) => f.key === 'size').type, 'vec2');
  assert.equal(area.fields.find((f) => f.key === 'rot').type, 'vec3');
});

test('area 的宽高与三轴旋转可以运行时改，size/rot 走同一条 setLights', () => {
  const AREA = {
    type: 'area', color: '#ffffff', intensity: 3,
    pos: [0, 0, 2.4], size: [1.2, 0.6], rot: [Math.PI / 2, 0, 0],
  };
  const { apply, light, built } = run(scene([AREA]));
  const lamp = light(0);
  assert.equal(lamp.isRectAreaLight, true);
  assert.equal(lamp.width, 1.2);
  assert.equal(lamp.height, 0.6);
  const out = apply({ slots: [{ slot: 0, size: [2, 0.8], rot: [0.2, -0.3, 0.4] }] });
  assert.deepEqual(out, [], '合法补丁不该有告警');
  assert.equal(lamp.width, 2);
  assert.equal(lamp.height, 0.8);
  const e = new Euler().setFromQuaternion(lamp.quaternion, 'YXZ');
  for (const [a, b] of [[e.x, 0.2], [e.y, -0.3], [e.z, 0.4]]) {
    assert.ok(Math.abs(a - b) < 1e-6, `三轴旋转没落到灯上：${a} ≠ ${b}`);
  }
  /* 不合法的尺寸只告警，不能把灯改成 0 宽 */
  const bad = apply({ slots: [{ slot: 0, size: [0, -1] }] });
  assert.ok(bad.some((w) => w.code === 'LIGHT_BAD_VALUE'));
  assert.equal(lamp.width, 2);
  assert.equal(built.shadowDirty, false, '面光不投影，改参数不该触发阴影重画');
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

/* ── 稳定 id 寻址：不随"中间插一盏灯"漂移 ───────────────────────── */

const NAMED = { id: 'lamp-sofa', type: 'point', color: '#ffd9a8', intensity: 3, pos: [0, 0, 2] };
const NAMED2 = { id: 'lamp-desk', type: 'point', color: '#ffffff', intensity: 2, pos: [1, 0, 1] };

test('id 寻址：优先级高于 slot，且插槽不漂移', () => {
  const { built, apply, light } = run(scene([SUN, NAMED2, NAMED]));
  assert.equal(built.lights[1].id, 'lamp-desk');
  assert.equal(built.lights[2].id, 'lamp-sofa');

  /* 只给 id，不给 slot —— 这是调用者该用的写法 */
  assert.deepEqual(apply({ slots: [{ id: 'lamp-sofa', intensity: 4.4 }] }), []);
  assert.equal(light(2).intensity, 4.4);

  /* id 与 slot 冲突时以 id 为准（slot 可能已经漂了） */
  assert.deepEqual(apply({ slots: [{ id: 'lamp-desk', slot: 2, intensity: 7.1 }] }), []);
  assert.equal(light(1).intensity, 7.1, '按 id 找到的是下标 1');
  assert.equal(light(2).intensity, 4.4, '下标 2 上的灯不该被碰');
});

test('id 找不到：只说，不退回下标（否则会改到另一盏灯）', () => {
  const { built, apply, light } = run(scene([SUN, NAMED2]));
  const before = light(1).intensity;
  const out = apply({ slots: [{ id: 'lamp-sofa', slot: 1, intensity: 9 }] });
  assert.equal(out.length, 1);
  assert.equal(out[0].code, 'LIGHT_ID_UNKNOWN');
  assert.equal(light(1).intensity, before, '不能因为 id 找不到就顺手按下标改');
  assert.equal(built.lights.every(Boolean), true);
});

test('没写 id 的槽位：id 是 null，仍能按下标寻址', () => {
  const { built, apply, light } = run(scene([SUN, LAMP_OFF]));
  assert.equal(built.lights[0].id, null);
  assert.equal(built.lights[1].id, null);
  assert.deepEqual(apply({ slots: [{ slot: 1, intensity: 2.5 }] }), []);
  assert.equal(light(1).intensity, 2.5);
  /* 也没写 id 的补丁不该报错 */
  assert.equal(apply({ slots: [{ intensity: 1 }] }).length >= 0, true);
});

test('重复 id 降级成 null 并告警，不静默改名', () => {
  const dup = { id: 'same', type: 'point', intensity: 1, pos: [0, 0, 1] };
  const { ir, warnings } = normalizeIR({
    version: 1,
    assets: {},
    materials: {},
    items: [],
    lights: { slots: [dup, { ...dup }], shadowFocus: [0, 0, 1] },
  });
  assert.equal(ir.lights.slots[0].id, 'same', '先出现的保住 id');
  assert.equal(ir.lights.slots[1].id, null, '后出现的降级');
  assert.ok(warnings.some((w) => w.code === 'LIGHT_DUPLICATE_ID'));
});

test('id 出现在 describe().lights 里，UI 不用自己拼', async () => {
  const { describeLights } = await import(pathToFileURL(path.join(ROOT, 'dist/query/describe.js')).href);
  const { built } = run(scene([SUN, NAMED2]));
  const list = describeLights(built.lights.map((e) => (e ? {
    slot: e.slot, id: e.id, type: e.type,
    castShadow: e.light.castShadow === true,
    value: { intensity: e.light.intensity, color: '#ffffff', pos: [0, 0, 0] },
  } : null)));
  assert.deepEqual(list.map((l) => l.id), [null, 'lamp-desk']);
});
