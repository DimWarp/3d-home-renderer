/**
 * 帧耗时的分段统计（M4-4）。
 *
 * 回答的问题不是"这一帧多少毫秒"（那是 `stats.frame`），而是"库的提交时间都花在哪一段"。
 * 分两层：
 *   · CPU 提交侧：`performance.now()` 包住每个 pass —— 提交只要几百微秒，
 *     它回答的是"谁在占 JS 主线程"；
 *   · GPU 执行侧：`EXT_disjoint_timer_query_webgl2` 的 TIME_ELAPSED 查询 ——
 *     结果比提交晚 1~2 帧才到。扩展不支持时 GPU 值恒为 null，CPU 侧照常工作。
 *
 * 四条必须写进文档的规矩：
 *   · **分段之和 ≠ raf 间隔**。分段之和是库内提交（~3ms），raf 16.7ms 里剩下的
 *     是 GPU 执行 + 等 vsync + 调用者自己的代码 —— 不是"哪里藏着没统计的时间"。
 *   · **p50 不能相加**。shadow 节流帧根本不进窗口，各段的 p50 来自不同的帧子集；
 *     "各段之和 ≈ 总提交"只在 `last`（同一帧的原始值）上成立。
 *   · **TIME_ELAPSED 查询不许嵌套**。所以整帧 GPU **不做查询**，而是把各段的
 *     按帧结果记进台账，一帧的段全部到账后求和（某段被跳过就整帧作废）。
 *     阴影同理不单列 GPU 段（它发生在 renderer.render 内部），GPU 时间计在 `scene`。
 *   · **管线重建后窗口清零**。pass 集合随拓扑变（关 bloom 就没有 bloom 段）。
 */

export interface WindowStats {
  /** 最近一帧的值（毫秒） */
  last: number;
  p50: number;
  p95: number;
  max: number;
  /** 窗口内的样本数（≤ 窗口大小） */
  samples: number;
}

/** 单段的 CPU/GPU 窗口。GPU 计时不可用时为 null */
export interface SegStat {
  cpu: WindowStats;
  gpu: WindowStats | null;
}

export interface TimingSnapshot {
  /** GPU 计时扩展可用且**开关开着**（任一不满足时所有 gpu 字段为 null） */
  gpu: boolean;
  /** 整帧 GPU 耗时（各段按帧求和；某段被跳过的帧不计入） */
  frame: WindowStats | null;
  /** 各段。键集随当时管线的 pass 集合走；shadow/resize 由 HomeRenderer 合并进来 */
  passes: Record<string, SegStat>;
  /**
   * **最近一帧**的原始值。分段守恒只在这里成立：各段的 p50 来自不同的帧子集，
   * p50 相加 ≠ 总提交的 p50。`submit` 是包住 composer.render 的那圈 CPU，
   * 应 ≈ segments 各值之和（± 计时开销）。
   */
  last: { segments: Record<string, number>; submit: number };
}

/** 统计开关：`enabled` 关 CPU 全套（含帧总耗时），`gpu` 只关 GPU 查询（驱动开销） */
export interface StatsOptions {
  enabled?: boolean;
  gpu?: boolean;
}

const PERCENTILE = (sorted: readonly number[], q: number): number =>
  sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))]!;

/** 120 帧滚动窗口，与 stats.frame 同一套口径 */
export class RollWindow {
  readonly #buf: Float32Array;
  #at = 0;
  #count = 0;

  constructor(readonly size = 120) {
    this.#buf = new Float32Array(size);
  }

  push(v: number): void {
    if (!Number.isFinite(v)) return;   // NaN 不进窗口：一个坏样本会污染全部分位数
    this.#buf[this.#at] = v;
    this.#at = (this.#at + 1) % this.size;
    this.#count = Math.min(this.#count + 1, this.size);
  }

  /** 清空（统计开关关掉时调用，重新打开后不给旧样本污染分位数） */
  reset(): void {
    this.#at = 0;
    this.#count = 0;
  }

  snapshot(): WindowStats {
    const n = this.#count;
    if (n === 0) return { last: 0, p50: 0, p95: 0, max: 0, samples: 0 };
    const sorted = Array.from(this.#buf.subarray(0, n)).sort((a, b) => a - b);
    const last = this.#buf[(this.#at - 1 + this.size) % this.size]!;
    return {
      last,
      p50: PERCENTILE(sorted, 0.5),
      p95: PERCENTILE(sorted, 0.95),
      max: sorted[n - 1]!,
      samples: n,
    };
  }
}

/** 每段在途查询上限：结果晚 1~2 帧到，4 个余量足够；超限就跳过这帧的查询（不丢 CPU 数据） */
const GPU_PENDING_CAP = 4;
/** 台账最多留 16 帧没结清的：再老就作废（结果丢了不该把内存拖住） */
const LEDGER_MAX_AGE = 16;

type AnyGl = {
  beginQuery: (target: number, query: object) => void;
  endQuery: (target: number) => void;
  createQuery: () => object | null;
  deleteQuery: (query: object) => void;
  getQueryParameter: (query: object, pname: number) => unknown;
  getParameter: (pname: number) => unknown;
  getExtension: (name: string) => Record<string, number> | null;
};

const QUERY_RESULT = 0x8866;          // gl.QUERY_RESULT
const QUERY_RESULT_AVAILABLE = 0x8867;
const GPU_DISJOINT = 0x8fbd;          // ext.GPU_DISJOINT_EXT

interface PendingQuery { q: object; frame: number }

/**
 * 分段计时器：CPU 即时记，GPU 异步收。
 * 用法（管线里）：
 *   timing.cpuBegin('ao');  pass.render(...);  timing.cpuEnd('ao');
 *   timing.gpuFrameBegin(); composer.render(); timing.gpuFrameEnd();
 *   每帧开头调用一次 timing.poll() 收上一帧的 GPU 结果。
 */
export class FrameTiming {
  readonly gpu: boolean;
  /** CPU 统计总开关（关掉后 begin/end 都空转，窗口保持清空状态） */
  cpuOn = true;
  /** GPU 查询开关（CPU 照常记；关掉后不再 beginQuery，在途查询照常收完） */
  gpuOn = true;
  readonly #gl: AnyGl | null;
  readonly #ext: Record<string, number> | null;
  readonly #cpu = new Map<string, RollWindow>();
  readonly #gpu = new Map<string, RollWindow>();
  readonly #pending = new Map<string, PendingQuery[]>();
  /** 按帧台账：一帧的段结果全部到账后求和，就是那一帧的整帧 GPU 耗时 */
  readonly #ledger = new Map<number, { sum: number; left: number; ok: boolean }>();
  readonly #lastSegs = new Map<string, number>();
  #t0 = 0;
  #submitT0 = 0;
  #lastSubmit = 0;
  #frameSeq = 0;
  #curFrame = 0;
  #active = '';      // 当前 GPU 查询归属的段（begin 被跳过时为 ''，end 不能盲发）

  constructor(gl: unknown) {
    const g = gl as AnyGl | null;
    this.#gl = g && typeof g.beginQuery === 'function' ? g : null;
    this.#ext = this.#gl?.getExtension('EXT_disjoint_timer_query_webgl2') ?? null;
    this.gpu = !!this.#ext;
  }

  cpuBegin(name: string): void {
    if (!this.cpuOn) return;
    this.#t0 = performance.now();
    if (this.gpu && this.gpuOn) this.#gpuBegin(name);
  }

  cpuEnd(name: string): void {
    if (!this.cpuOn) return;
    const dt = performance.now() - this.#t0;
    this.#cpuWin(name).push(dt);
    this.#lastSegs.set(name, dt);
    if (this.gpu && this.gpuOn && this.#active === name) this.#gpuEnd();
  }

  /** 帧边界只记账、不开查询 —— TIME_ELAPSED 不许嵌套，整帧 GPU 由台账求和 */
  gpuFrameBegin(): void {
    if (!this.cpuOn) return;
    this.#curFrame = ++this.#frameSeq;
    this.#ledger.set(this.#curFrame, { sum: 0, left: 0, ok: true });
    this.#gcLedger();
  }

  gpuFrameEnd(): void {
    if (!this.cpuOn) return;
    const entry = this.#ledger.get(this.#curFrame);
    if (entry && entry.left === 0 && entry.ok) {
      this.#gpuWin('__frame').push(entry.sum);
      this.#ledger.delete(this.#curFrame);
    }
    this.#curFrame = 0;
  }

  /** 包住 composer.render 的 CPU 一圈（所有段之和的外框，含 composer 自身开销） */
  submitBegin(): void {
    if (!this.cpuOn) return;
    this.#submitT0 = performance.now();
  }

  submitEnd(): void {
    if (!this.cpuOn) return;
    this.#lastSubmit = performance.now() - this.#submitT0;
  }

  /** shadow / resize 这类"不是 pass"的段：HomeRenderer 在外面量好喂进来 */
  pushCpu(name: string, ms: number): void {
    if (!this.cpuOn) return;
    this.#cpuWin(name).push(ms);
    this.#lastSegs.set(name, ms);
  }

  /** 清空全部窗口与台账（含在途查询）。关掉统计时调，重开后从干净状态起步 */
  clear(): void {
    this.#discardPending();
    for (const w of this.#cpu.values()) w.reset();
    for (const w of this.#gpu.values()) w.reset();
    this.#lastSegs.clear();
    this.#lastSubmit = 0;
  }

  /** 只清 GPU 侧（gpuOn 关掉时调）：CPU 窗口保留 */
  clearGpu(): void {
    this.#discardPending();
    for (const w of this.#gpu.values()) w.reset();
  }

  /** 每帧一次：把到期的 GPU 结果收进窗口与台账 */
  poll(): void {
    if (!this.gpu || !this.#gl || !this.#ext) return;
    const gl = this.#gl;
    /* GPU 被别的进程打断（分辨率切换、驱动重置等）时全部作废，别拿脏数据进窗口 */
    if (gl.getParameter(GPU_DISJOINT)) {
      this.#discardPending();
      return;
    }
    for (const [name, list] of this.#pending) {
      while (list.length) {
        const item = list[0]!;
        if (!gl.getQueryParameter(item.q, QUERY_RESULT_AVAILABLE)) break;
        const ns = Number(gl.getQueryParameter(item.q, QUERY_RESULT));
        const ms = ns / 1e6;
        this.#gpuWin(name).push(ms);
        const entry = this.#ledger.get(item.frame);
        if (entry) {
          entry.sum += ms;
          entry.left -= 1;
          if (entry.left <= 0) {
            if (entry.ok) this.#gpuWin('__frame').push(entry.sum);
            this.#ledger.delete(item.frame);
          }
        }
        gl.deleteQuery(item.q);
        list.shift();
      }
    }
  }

  snapshot(passNames: readonly string[]): TimingSnapshot {
    const passes: Record<string, SegStat> = {};
    for (const name of passNames) {
      passes[name] = {
        cpu: this.#snap(this.#cpu.get(name)),
        gpu: this.gpu && this.gpuOn ? this.#snap(this.#gpu.get(name)) : null,
      };
    }
    return {
      gpu: this.gpu && this.gpuOn,
      frame: this.gpu && this.gpuOn ? this.#snap(this.#gpu.get('__frame')) : null,
      passes,
      last: { segments: Object.fromEntries(this.#lastSegs), submit: this.#lastSubmit },
    };
  }

  dispose(): void {
    this.#discardPending();
    this.#cpu.clear();
    this.#gpu.clear();
    this.#ledger.clear();
  }

  #discardPending(): void {
    if (!this.#gl) return;
    for (const list of this.#pending.values()) {
      for (const item of list) this.#gl.deleteQuery(item.q);
      list.length = 0;
    }
    this.#ledger.clear();
    this.#active = '';
  }

  #gcLedger(): void {
    for (const seq of this.#ledger.keys()) {
      if (this.#frameSeq - seq > LEDGER_MAX_AGE) this.#ledger.delete(seq);
    }
  }

  #cpuWin(name: string): RollWindow {
    let w = this.#cpu.get(name);
    if (!w) { w = new RollWindow(); this.#cpu.set(name, w); }
    return w;
  }

  #gpuWin(name: string): RollWindow {
    let w = this.#gpu.get(name);
    if (!w) { w = new RollWindow(); this.#gpu.set(name, w); }
    return w;
  }

  #gpuBegin(name: string): void {
    const gl = this.#gl!;
    const entry = this.#ledger.get(this.#curFrame);
    let list = this.#pending.get(name);
    if (!list) { list = []; this.#pending.set(name, list); }
    if (list.length >= GPU_PENDING_CAP) {
      if (entry) entry.ok = false;     // 这帧缺一段，整帧求和作废
      return;
    }
    const q = gl.createQuery();
    if (!q) {
      if (entry) entry.ok = false;
      return;
    }
    gl.beginQuery(this.#ext!.TIME_ELAPSED_EXT!, q);
    list.push({ q, frame: this.#curFrame });
    if (entry) entry.left += 1;
    this.#active = name;
  }

  #gpuEnd(): void {
    this.#gl!.endQuery(this.#ext!.TIME_ELAPSED_EXT!);
    this.#active = '';
  }

  #snap(w: RollWindow | undefined): WindowStats {
    return w?.snapshot() ?? { last: 0, p50: 0, p95: 0, max: 0, samples: 0 };
  }
}
