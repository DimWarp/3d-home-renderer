/**
 * 程序化玻璃（base: 'glass'）。
 *
 * 它**不是** three 的 `transmission`：
 *   · transmission 会把整个场景再渲一遍到半分辨率纹理（一开就翻倍），
 *     而且玻璃不投彩色阴影、叠层互相看不见；
 *   · 玻璃后面本来就是场景本身，`transparent` 混合天然"看得见后面"。
 * 代价是画面里没有折射位移 —— 家装窗玻璃是平的，看不出；磨砂反而要"糊"。
 *
 * 每条断言对应一条必须守住的规矩：
 *   · 玻璃**必须**透明混合 + 双面 + 不写深度（基底决定材质类的唯一一处）
 *   · 玻璃件**不进实例组**（要按距离排序，组内排不了）
 *   · 玻璃**不投影**（薄玻璃会在地板上压出一块实心黑影）
 *   · 参数全走基底通道（uP/uC0/uC1），于是 patch 的 materialParams 与换 colors 一样生效
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BufferGeometry, DoubleSide, Float32BufferAttribute, MeshStandardMaterial } from 'three';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const { normalizeIR } = await import(pathToFileURL(path.join(ROOT, 'dist/ir/normalize.js')).href);
const { buildScene } = await import(pathToFileURL(path.join(ROOT, 'dist/build/buildScene.js')).href);
const { applyPatch } = await import(pathToFileURL(path.join(ROOT, 'dist/build/patch.js')).href);
const describeMod = await import(pathToFileURL(path.join(ROOT, 'dist/query/describe.js')).href);

const at = (x = 0) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1];

const geo = () => {
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(new Float32Array(90), 3));
  g.setIndex(Array.from({ length: 30 }, (_, i) => i));
  g.addGroup(0, 30, 0);
  return g;
};

const paneMat = () => ({
  base: 'glass',
  surface: { size: [1, 1], colors: ['#eef7f4', '#8fb6ab', '#ffffff'], params: [1, 0.05, 0.35, 0.06], seed: 1 },
  bump: { scale: 1, amount: 0 },
});

test('glass 基底注册在 BASES，四参数与语义齐全（面板据此生成滑杆）', () => {
  const d = describeMod.describeRenderer();
  assert.equal(d.capabilities.glass, 1, '能力位没打开，调用者不会知道有玻璃');
  assert.ok(d.bases.includes('glass'));
  assert.ok(d.bases.includes('pane'), '别名 pane 也要能用（window 会撞 import-safety 的规矩）');
  const g = d.baseParams.glass;
  assert.ok(g, 'baseParams 缺 glass —— 示例的槽下拉会拿不到默认值');
  assert.equal(g.params.length, 4);
  assert.equal(g.labels.length, 4, '每个参数都要有中文名');
  assert.deepEqual(g.labels, ['反射强度', '磨砂', '边缘青绿', '正面不透']);
  assert.equal(g.ranges.length, 4);
  assert.equal(g.colors.length, 3);
});

test('玻璃材质：透明混合 + 双面 + 不写深度 + 不投影', () => {
  const { ir } = normalizeIR({
    version: 1,
    assets: { pane: { geometry: geo(), slots: 1, uvMeters: [1, 1] } },
    materials: { glass: paneMat() },
    items: [{ id: 'p1', asset: 'pane', matrix: at(), materials: ['glass'] }],
  });
  const built = buildScene(ir);
  const mesh = built.items.get('p1').mesh;
  const mat = mesh.material;

  assert.ok(mat instanceof MeshStandardMaterial);
  assert.equal(mat.transparent, true, '玻璃不透明就不是玻璃');
  assert.equal(mat.depthWrite, false, '写深度会让两块玻璃互相切掉像素');
  assert.equal(mat.side, DoubleSide, '窗玻璃两面都得看得见');
  assert.equal(mat.defines?.H3D_GLASS, '', '菲涅耳段靠自有 define 打开');

  assert.equal(mat.userData.h3dNoShadow, true, '材质要否决投影');
  assert.equal(mesh.userData.h3dMatNoShadow, true);
  assert.equal(mesh.castShadow, false, '玻璃不该在地板上压出实心黑影');
  /* IR 的意愿仍然记着：把材质换回木头后应该能恢复投影 */
  assert.equal(mesh.userData.h3dCastShadow, true);
  built.dispose();
});

test('同几何的玻璃件不进实例组（要按距离排序）', () => {
  const { ir } = normalizeIR({
    version: 1,
    assets: { pane: { geometry: geo(), slots: 1, uvMeters: [1, 1] } },
    materials: { glass: paneMat(), wood: { base: 'oak', surface: { size: [1, 1] } } },
    items: [
      { id: 'g1', asset: 'pane', matrix: at(0), materials: ['glass'] },
      { id: 'g2', asset: 'pane', matrix: at(2), materials: ['glass'] },
      { id: 'w1', asset: 'pane', matrix: at(4), materials: ['wood'] },
      { id: 'w2', asset: 'pane', matrix: at(6), materials: ['wood'] },
    ],
  });
  const built = buildScene(ir);
  assert.equal(built.counts.groups, 1, '只有木头那两件该成组');
  assert.equal(built.counts.instances, 2);
  assert.equal(built.items.get('g1').group, null, '玻璃进了组就排不了序');
  assert.equal(built.items.get('g2').group, null);
  assert.notEqual(built.items.get('w1').group, null);
  built.dispose();
});

test('运行时把木头换成玻璃：投影立刻关掉，换回木头能恢复', () => {
  const { ir } = normalizeIR({
    version: 1,
    assets: { box: { geometry: geo(), slots: 1, uvMeters: [1, 1] } },
    materials: { wood: { base: 'oak', surface: { size: [1, 1] } } },
    items: [{ id: 'top', asset: 'box', matrix: at(), materials: ['wood'] }],
  });
  const built = buildScene(ir);
  assert.equal(built.items.get('top').mesh.castShadow, true, '木头台面本来就投影');

  applyPatch(built, [{ op: 'materials', id: 'top', slots: [paneMat()] }], () => {});
  const glassy = built.items.get('top').mesh;
  assert.equal(glassy.userData.h3dMatNoShadow, true);
  assert.equal(glassy.castShadow, false, '换玻璃后必须把投影关掉（否则地板上留一块旧影子）');

  applyPatch(built, [{ op: 'materials', id: 'top', slots: [{ base: 'oak', surface: { size: [1, 1] } }] }], () => {});
  const woody = built.items.get('top').mesh;
  assert.equal(woody.userData.h3dMatNoShadow, false, '换回木头要撤销否决');
  assert.equal(woody.userData.h3dCastShadow, true, 'IR 的投影意愿不该被玻璃改坏');
  built.dispose();
});

test('玻璃的参数走基底通道：patch 的 params / colors 都能改', () => {
  const { ir } = normalizeIR({
    version: 1,
    assets: { pane: { geometry: geo(), slots: 1, uvMeters: [1, 1] } },
    materials: { glass: paneMat() },
    items: [{ id: 'p1', asset: 'pane', matrix: at(), materials: ['glass'] }],
  });
  const built = buildScene(ir);
  const mat = built.items.get('p1').mesh.material;
  const u = mat.userData.h3d?.uniforms;
  assert.ok(u?.uP, '玻璃没有独立通道，参数必须在 uP 里');
  assert.equal(u.uP.value.y, 0.05, '磨砂默认很小');

  applyPatch(built, [{ op: 'materialParams', id: 'p1', slot: 0, params: { params: [1.4, 0.6, 0.8, 0.2] } }], () => {});
  assert.ok(Math.abs(u.uP.value.y - 0.6) < 1e-6, '磨砂改了要立刻生效（不重编译）');
  assert.ok(Math.abs(u.uP.value.w - 0.2) < 1e-6);
  built.dispose();
});

test('「阻挡光源」：勾上玻璃就投影（实心黑影），取消又不投影；非玻璃拒绝', () => {
  const { ir } = normalizeIR({
    version: 1,
    assets: {
      pane: { geometry: geo(), slots: 1, uvMeters: [1, 1] },
      box: { geometry: geo(), slots: 1, uvMeters: [1, 1] },
    },
    materials: { glass: paneMat(), wood: { base: 'oak', surface: { size: [1, 1] } } },
    items: [
      { id: 'p1', asset: 'pane', matrix: at(), materials: ['glass'] },
      { id: 'w1', asset: 'box', matrix: at(2), materials: ['wood'] },
    ],
  });
  const built = buildScene(ir);
  const pane = built.items.get('p1').mesh;
  assert.equal(pane.castShadow, false, '出厂不投影（验收 #16）');
  assert.equal(built.shadowDirty, false);

  applyPatch(built, [{ op: 'materialParams', id: 'p1', slot: 0, params: { blockLight: true } }], () => {});
  assert.equal(pane.userData.h3dMatNoShadow, false, '否决标记要撤掉，setRender 换档才不会翻回去');
  assert.equal(pane.castShadow, true, '勾上阻挡光源 → 玻璃进阴影贴图');
  assert.equal(built.shadowDirty, true, '阴影贴图要重画（hz 节流下不会自己更新）');

  applyPatch(built, [{ op: 'materialParams', id: 'p1', slot: 0, params: { blockLight: false } }], () => {});
  assert.equal(pane.castShadow, false, '取消勾选 → 又不投影');

  /* 场景文件里直接写 blockLight 也要走同一条路 */
  const direct = normalizeIR({
    version: 1,
    assets: { pane: { geometry: geo(), slots: 1, uvMeters: [1, 1] } },
    materials: { glass: { ...paneMat(), pbr: { ...(paneMat().pbr ?? {}), blockLight: true } } },
    items: [{ id: 'p1', asset: 'pane', matrix: at(), materials: ['glass'] }],
  }).ir;
  const b2 = buildScene(direct);
  assert.equal(b2.items.get('p1').mesh.castShadow, true, 'IR 里写了 blockLight 也要投影');
  b2.dispose();

  /* 只有玻璃有这一项：木头写了给 warning，投影照旧 */
  const warns = [];
  applyPatch(built, [{ op: 'materialParams', id: 'w1', slot: 0, params: { blockLight: true } }], (w) => warns.push(w));
  assert.ok(warns.some((w) => w.code === 'PATCH_PARAM_UNSUPPORTED'), `非玻璃该报 PATCH_PARAM_UNSUPPORTED，实际 ${JSON.stringify(warns.map((w) => w.code))}`);
  assert.equal(built.items.get('w1').mesh.castShadow, true, '木头照旧投影');
  built.dispose();
});
