/**
 * 分段计时（M4-4）的纯逻辑部分：滚动窗口分位数、快照形状、GPU 查询的收发纪律。
 *
 * node 里没有 WebGL2 上下文，GPU 路径用**假 GL** 驱动 —— 假对象按 WebGL2 的语义
 * 返回值（结果延迟 N 次 poll 才可用、disjoint 作废全部在途查询）。
 * 真实 GL 的行为差异（驱动早退、精度截断）不在覆盖范围，那要真机验收。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const { RollWindow, FrameTiming } = await import(pathToFileURL(path.join(ROOT, 'dist/pipeline/timing.js')).href);

test('RollWindow：p50/p95/max/last 与样本上限', () => {
  const w = new RollWindow(120);
  for (let i = 1; i <= 120; i++) w.push(i);
  const s = w.snapshot();
  assert.equal(s.samples, 120);
  assert.equal(s.last, 120);
  assert.equal(s.p50, 61);   // round(0.5 × 119) = 60 → 第 61 个数
  assert.equal(s.max, 120);
  assert.ok(s.p95 >= 114 && s.p95 <= 115, `p95 ≈ 114~115，实际 ${s.p95}`);

  /* 覆盖最旧的：环形窗口，不是无限增长 */
  w.push(1000);
  const s2 = w.snapshot();
  assert.equal(s2.samples, 120);
  assert.equal(s2.last, 1000);
  assert.equal(s2.max, 1000, '最旧的 1 应该已经被覆盖');
});

test('RollWindow：NaN 不进窗口（一个坏样本会污染全部分位数）', () => {
  const w = new RollWindow(10);
  w.push(1);
  w.push(Number.NaN);
  w.push(3);
  assert.equal(w.snapshot().samples, 2);
});

/** 假 WebGL2：TIME_ELAPSED 查询在第 `delay` 次 poll 后返回可用结果 */
function fakeGl({ delay = 1, disjoint = false } = {}) {
  let seq = 0;
  const created = [];
  let pendingAvailability = new Map();
  const gl = {
    beginQuery: (_t, q) => { q.__begin = ++seq; },
    endQuery: () => {},
    createQuery: () => { const q = { id: ++seq }; created.push(q); return q; },
    deleteQuery: (q) => { q.__deleted = true; },
    getQueryParameter: (q, pname) => {
      if (pname === 0x8867) {                       // QUERY_RESULT_AVAILABLE
        const birth = pendingAvailability.get(q) ?? delay;
        return (q.__polls ??= 0) >= birth;
      }
      return 3_200_000;                             // QUERY_RESULT：3.2ms（纳秒）
    },
    getParameter: (pname) => (pname === 0x8fbd ? disjoint : 0),
    getExtension: (name) => (name === 'EXT_disjoint_timer_query_webgl2'
      ? { TIME_ELAPSED_EXT: 0x8864, GPU_DISJOINT_EXT: 0x8fbd } : null),
  };
  /* 每次调用 poll 时给所有在途查询计数 +1 */
  return { gl, created, tick: () => { for (const q of created) q.__polls = (q.__polls ?? 0) + 1; } };
}

test('无 WebGL2 / 无扩展：gpu=false，CPU 照常工作', () => {
  const t = new FrameTiming(null);
  assert.equal(t.gpu, false);
  t.cpuBegin('ao');
  t.cpuEnd('ao');
  const snap = t.snapshot(['ao']);
  assert.equal(snap.gpu, false);
  assert.ok(snap.passes.ao.cpu.samples === 1 && snap.passes.ao.cpu.last >= 0);
  assert.equal(snap.passes.ao.gpu, null);
  assert.equal(snap.frame, null);
});

test('GPU 查询：结果延迟到账、进对的段；台账结清后整帧求和', () => {
  const { gl, tick } = fakeGl({ delay: 1 });
  const t = new FrameTiming(gl);
  assert.equal(t.gpu, true);

  t.gpuFrameBegin();
  t.cpuBegin('scene'); t.cpuEnd('scene');          // 排下查询，CPU 值立即进窗口
  t.gpuFrameEnd();
  let snap = t.snapshot(['scene']);
  assert.equal(snap.frame?.samples ?? 0, 0, '结果还没到账，台账没结清');

  tick();
  t.poll();
  snap = t.snapshot(['scene']);
  assert.equal(snap.passes.scene.gpu?.samples, 1, 'scene 的段查询到账');
  assert.ok(Math.abs(snap.passes.scene.gpu.last - 3.2) < 1e-6, `ns→ms 换算错了：${snap.passes.scene.gpu.last}`);
  assert.equal(snap.frame?.samples, 1, '段到齐后台账结清，整帧 = 各段之和');
  assert.ok(Math.abs(snap.frame.last - 3.2) < 1e-6);
  assert.ok(snap.passes.scene.cpu.samples === 1);
});

test('在途超过上限就跳过：不丢 CPU 数据，不把驱动堆爆', () => {
  const { gl } = fakeGl({ delay: 999 });           // 结果永远不来
  const t = new FrameTiming(gl);
  for (let i = 0; i < 20; i++) { t.cpuBegin('scene'); t.cpuEnd('scene'); }
  const snap = t.snapshot(['scene']);
  assert.equal(snap.passes.scene.cpu.samples, 20, 'CPU 窗口不该被 GPU 上限拖累');
  assert.equal(snap.passes.scene.gpu.samples, 0);
});

test('disjoint：在途查询全部作废，不给窗口喂脏数据', () => {
  const { gl, tick } = fakeGl({ delay: 1, disjoint: true });
  const t = new FrameTiming(gl);
  t.cpuBegin('scene'); t.cpuEnd('scene');
  tick();
  t.poll();
  const snap = t.snapshot(['scene']);
  assert.equal(snap.passes.scene.gpu.samples, 0, 'disjoint 后的结果必须丢掉');
  assert.ok(snap.passes.scene.cpu.samples === 1);
});

test('pushCpu：shadow / resize 这类外部段进同一张快照', () => {
  const t = new FrameTiming(null);
  t.pushCpu('shadow', 0.5);
  const snap = t.snapshot([]);
  assert.ok(!('shadow' in snap.passes), '键集由调用者的 passNames 决定');
  assert.equal(t.snapshot(['shadow']).passes.shadow.cpu.p50, 0.5);
});

test('统计开关：enabled=false 全停，重开后窗口从零积累', () => {
  const { gl } = fakeGl({ delay: 1 });
  const t = new FrameTiming(gl);
  for (let i = 0; i < 5; i++) { t.cpuBegin('scene'); t.cpuEnd('scene'); }
  assert.equal(t.snapshot(['scene']).passes.scene.cpu.samples, 5);

  t.clear();   // HomeRenderer 关开关时做的事
  t.cpuOn = false;
  for (let i = 0; i < 5; i++) { t.cpuBegin('scene'); t.cpuEnd('scene'); }
  const off = t.snapshot(['scene']);
  assert.equal(off.passes.scene.cpu.samples, 0, '关着时不许进新样本');
  assert.equal(off.last.segments.scene, undefined, 'last 也不能留值');

  t.cpuOn = true;
  t.cpuBegin('scene'); t.cpuEnd('scene');
  assert.equal(t.snapshot(['scene']).passes.scene.cpu.samples, 1, '重开后从零积累');
});

test('统计开关：gpu=false 停查询但 CPU 照常，快照 gpu 位翻 false', () => {
  const { gl, tick } = fakeGl({ delay: 1 });
  const t = new FrameTiming(gl);
  t.gpuOn = false;
  t.cpuBegin('scene'); t.cpuEnd('scene');
  const snap = t.snapshot(['scene']);
  assert.equal(snap.gpu, false, '快照的 gpu 位要反映开关');
  assert.equal(snap.passes.scene.gpu, null);
  assert.equal(snap.passes.scene.cpu.samples, 1, 'CPU 侧不受影响');
});

test('RollWindow.reset：清空后分位数干净', () => {
  const w = new RollWindow(8);
  w.push(100);
  w.reset();
  w.push(1);
  const s = w.snapshot();
  assert.equal(s.samples, 1);
  assert.equal(s.p50, 1, '旧样本不许复活');
});
