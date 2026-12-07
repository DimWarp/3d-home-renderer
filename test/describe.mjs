import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const describeMod = await import(pathToFileURL(path.join(ROOT, 'dist/query/describe.js')).href);
const pipeMod = await import(pathToFileURL(path.join(ROOT, 'dist/pipeline/createPipeline.js')).href);

/* 参数名不再带 setter 前缀：describe 的 key、setRender 的键、快照的键是同一套 */
const noPrefix = k => k;

test('describe() 版本与唯一键', () => {
  const d = describeMod.describeRenderer();
  assert.equal(d.version, 1);
  const keys = d.params.map(p => p.key);
  assert.equal(new Set(keys).size, keys.length, 'schema key 不能重复');
  for (const p of d.params) {
    assert.ok(p.label && p.group, `${p.key} 缺 label/group`);
    assert.ok(p.scope && p.affects && p.cost, `${p.key} 缺 scope/affects/cost`);
    assert.notEqual(p.def, undefined, `${p.key} 缺默认值`);
  }
});

test('验收 #24：标 uniform 的参数就是实现里不重建的那些', () => {
  const d = describeMod.describeRenderer();
  const pipeKeys = new Set(Object.keys(pipeMod.DEFAULT_PIPELINE));
  const uniform = new Set(d.params
    .filter(p => p.affects === 'uniform' && pipeKeys.has(p.key))
    .map(p => noPrefix(p.key)));
  assert.deepEqual(uniform, new Set(pipeMod.PIPELINE_UNIFORM_KEYS));

  const regroup = new Set(d.params
    .filter(p => p.affects === 'regroup' && pipeKeys.has(p.key))
    .map(p => noPrefix(p.key)));
  assert.deepEqual(regroup, new Set([
    ...pipeMod.PIPELINE_TOPOLOGY_KEYS,
    ...pipeMod.PIPELINE_MIXED_KEYS,
  ]));
});

test('describe()：value 跟随当前值，def 恒为出厂默认', () => {
  const d = describeMod.describeRenderer({
    ...pipeMod.DEFAULT_PIPELINE,
    aoRadius: 0.8,
    dofAperture: 2.5,
  });
  const byKey = Object.fromEntries(d.params.map(p => [p.key, p]));
  assert.equal(byKey.aoRadius.value, 0.8);
  assert.equal(byKey.dofAperture.value, 2.5);
  /* def 是"恢复默认"用的出厂值：两者混成一个字段就再也回不到默认了 */
  assert.equal(byKey.aoRadius.def, pipeMod.DEFAULT_PIPELINE.aoRadius);
  assert.equal(byKey.dofAperture.def, pipeMod.DEFAULT_PIPELINE.dofAperture);

  /* 每个渲染参数都要有 value / persist；派生参数要显式标出来（快照靠它跳过） */
  for (const p of d.params.filter(x => x.scope === 'render')) {
    assert.notEqual(p.value, undefined, `${p.key} 缺 value`);
    assert.ok(['view', 'content'].includes(p.persist), `${p.key} 的 persist 不合法：${p.persist}`);
  }
  assert.equal(byKey.dofFocus.derived, true, 'dofFocus 是派生参数，快照不该收它');
});

test('describe() 自报的能力与已有基底一致', () => {
  const d = describeMod.describeRenderer();
  assert.equal(d.capabilities.ao, 1);
  assert.equal(d.capabilities.dof, 1);
  assert.equal(d.capabilities.transforms, 1);
  assert.equal(d.capabilities.patch, 1, 'M3-2 已落地 patch');
  assert.equal(d.capabilities.overrides, 1, 'M3-4 已落地 setOverrides');
  assert.equal(d.capabilities.textures, 1, 'M2-4 已落地贴图通道');
  assert.equal(d.capabilities.selection, 0, '选中/描边归调用者，库永远报 0');
  assert.equal(d.capabilities.overlay, 1);
  assert.equal(d.capabilities.instancing, 1, 'M3-3 已落地实例化');
  for (const name of ['oak', 'plaster', 'boucle', 'rug']) {
    assert.ok(d.bases.includes(name), `缺基底 ${name}`);
  }
  /* baseParams：调用者据此生成材质编辑器，不能只有名字没有默认值和语义 */
  const oak = d.baseParams.oak;
  assert.ok(oak, 'baseParams 缺 oak');
  assert.equal(oak.params.length, 4);
  assert.equal(oak.labels.length, 4, '参数名要和参数一一对应');
  assert.equal(oak.ranges.length, 4, '每个参数都要有建议范围');
  assert.deepEqual(oak.colors.length, 3);
  assert.ok(d.baseParams.walnut, '别名也要有 baseParams，否则下拉里出现空白项');

  /* baseCategory：UI 靠它给下拉加前缀（"木-蜜色橡木"）。必须覆盖每一个可写的名字，
     否则那一项在界面上没有分类前缀；兜底基底归到 paint（和参数面裁剪同一口径）。 */
  const SIX = new Set(['wood', 'stone', 'metal', 'fabric', 'paint', 'transparent']);
  for (const name of d.bases) {
    assert.ok(SIX.has(d.baseCategory[name]), `${name} 缺分类（或不是六类之一：${d.baseCategory[name]}）`);
  }
  assert.equal(d.baseCategory.oak, 'wood');
  assert.equal(d.baseCategory.terrazzo, 'stone');
  assert.equal(d.baseCategory.plaster, 'paint');
  assert.equal(d.baseCategory.generic, 'paint', 'generic 的声明是 generic，但对外的类别口径是 paint');
});

test('describe() 给出纹样出厂参数（调用者不该自己抄一张表）', () => {
  const d = describeMod.describeRenderer();
  assert.deepEqual(Object.keys(d.overlayDefault).sort(), ['checker', 'herringbone', 'plank', 'stripe', 'tile']);
  for (const [kind, v] of Object.entries(d.overlayDefault)) {
    assert.ok(v.cell[0] > 0 && v.cell[1] > 0, `${kind} 没有格子`);
    assert.ok(v.seam > 0, `${kind} 没有缝宽（0 的缝等于不画）`);
    assert.ok(v.depth > 0, `${kind} 没有缝深（缝色混不进去）`);
    assert.match(String(v.color), /^#[0-9a-f]{6}$/i, `${kind} 缝色不是十六进制`);
  }
  /* 地板（scenes 里手写的板条）与出厂格子一致 → 面板上"缩放 1 倍"不是谎报 */
  assert.deepEqual(d.overlayDefault.plank.cell, [1.9, 0.4]);
});

/* ── 渲染参数的大项（面板折叠节 + 总开关）──────────────────────────── */

test('sections：每个 render 参数都归到某个大项，大项顺序 = 面板顺序', () => {
  const d = describeMod.describeRenderer();
  assert.deepEqual(d.sections.map(s => s.label),
    ['影调', '环境光', '背景', '阴影', '环境光遮蔽', '辉光', '雾与光轴', '景深', '分辨率']);
  /* 桶和节不能同名：面板上会连出两行一样的字，看着像 bug */
  for (const sec of d.sections) {
    const bucket = d.buckets.find((b) => b.key === sec.bucket);
    assert.notEqual(bucket?.label, sec.label, `桶和节都叫「${sec.label}」`);
  }

  /* 大项必须挂到四个大桶之一，桶的顺序即面板一级分组顺序。
     曝光 / 色调映射 / 影调系数合成"调色"一桶：它们是同一件事的三个层次。 */
  assert.deepEqual(d.buckets.map(b => b.label),
    ['调色', '环境&光影', '后处理', '分辨率与抗锯齿']);
  const buckets = new Set(d.buckets.map(b => b.key));
  for (const s of d.sections) {
    assert.ok(buckets.has(s.bucket), `${s.label} 的 bucket ${s.bucket} 不在 buckets 里`);
  }

  const keys = new Set(d.sections.map(s => s.key));
  const known = new Set(d.params.filter(p => p.scope === 'render').map(p => p.key));
  for (const p of d.params.filter(x => x.scope === 'render')) {
    assert.ok(p.section, `${p.key} 没归到任何大项`);
    assert.ok(keys.has(p.section), `${p.key} 的 section ${p.section} 不在 sections 里`);
  }
  /* 反方向：不能有挂空的大项（声明了却一个参数都没有 → 面板上是个空壳） */
  for (const s of d.sections) {
    assert.ok(d.params.some(p => p.section === s.key), `大项 ${s.label} 没有参数`);
  }
  assert.equal(known.size, d.params.filter(p => p.scope === 'render').length);
});

test('sections：总开关必须指向本节里的参数，off 值要能真的关掉它', () => {
  const d = describeMod.describeRenderer();
  const byKey = Object.fromEntries(d.params.map(p => [p.key, p]));
  for (const s of d.sections) {
    if (!s.toggle) continue;
    const t = byKey[s.toggle.key];
    assert.ok(t, `${s.label} 的开关指向了不存在的参数 ${s.toggle.key}`);
    assert.equal(t.section, s.key, `${s.label} 的开关 ${t.key} 不在本节里`);
    if (typeof s.toggle.off === 'boolean') {
      assert.equal(t.type, 'bool', `${s.label} 用布尔开关，但 ${t.key} 是 ${t.type}`);
    } else {
      assert.ok(t.min !== undefined && s.toggle.off >= t.min && s.toggle.off <= t.max,
        `${s.label} 的 off=${s.toggle.off} 不在 ${t.key} 的 [${t.min}, ${t.max}] 里`);
    }
  }
  /* 分辨率、成像、调色、环境光没有"整体关掉"：
     分辨率是画面总得渲；调色这一趟永远在链上，关掉省不到东西；成像/环境光是取值不是 pass */
  for (const k of ['res', 'grade', 'env', 'background']) {
    assert.equal(d.sections.find(s => s.key === k)?.toggle, undefined, `${k} 不该有总开关`);
  }
});

test('sections：开关落地 —— 关 AO 写强度 0、关辉光写 bloomOn；阴影没有总开关', () => {
  const d = describeMod.describeRenderer();
  const get = (k) => d.params.find(p => p.key === k).def;
  const off = (secKey) => d.sections.find(s => s.key === secKey).toggle;
  const set = (secKey) => get(off(secKey).key);

  /* 用默认值确认"开"的判据：不是 off 就是开 */
  assert.notEqual(set('ao'), off('ao').off);
  assert.equal(typeof set('bloom'), 'boolean');
  /* 关掉后的值本身必须是"真的关"：AO 强度 0 摘 pass */
  assert.equal(off('ao').off, 0);
  /* 阴影改成逐灯开关后，渲染参数里不再有全局预算，也没有整节总开关 */
  assert.equal(off('shadow'), undefined);
  assert.equal(d.params.some((p) => p.key === 'shadowLights'), false);
});
