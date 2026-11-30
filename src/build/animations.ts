/**
 * 动画运行时：库只接管"谁在什么时候播哪段"，不接管节点树。
 *
 * 节点树由调用者 clone 后挂进 renderer.actors，并通过 IRItem.animationRoot 交给库。
 * 库为每个 item 建一个 AnimationMixer：clip 定义来自资产，播放状态来自物件。
 * 所有权：clip 是普通 JS 对象、root 归调用者 —— 这里只停 action、丢引用，不 dispose。
 */
import {
  AnimationMixer, LoopOnce, LoopRepeat, PropertyBinding, type AnimationAction, type Object3D,
} from 'three';
import type { NormalizedIR, Warning } from '../ir/normalize.js';

/** 运行时动画补丁。clip 省略/null = 控制该物件的全部片段 */
export interface AnimationPatch {
  id: string;
  clip?: string | null;
  on?: boolean;
  loop?: boolean;
  speed?: number;
  /** 秒，seek 到指定时刻 */
  time?: number;
}

export interface AnimationStatus {
  id: string;
  /** `playing` 是"这一帧是否真在推进"：一次性片段播完停在末帧时为 false，但 `on` 仍是 true */
  clips: { clip: string; on: boolean; loop: boolean; playing: boolean }[];
  speed: number;
  /** mixer 当前时间（秒） */
  time: number;
}

interface AnimItem {
  id: string;
  root: Object3D;
  mixer: AnimationMixer;
  actions: Map<string, AnimationAction>;
  on: Set<string>;
  loop: Map<string, boolean>;
  speed: number;
}

export interface BuiltAnimations {
  items: Map<string, AnimItem>;
  status(): AnimationStatus[];
  get count(): number;
  get active(): number;
  dispose(): void;
}

const round3 = (v: number): number => Math.round(v * 1000) / 1000;

/** 按物件的目标状态收敛一个 action：on=false 停并归零，on=true 且没在播就从 0 重播。
 *
 *  不能只 `play()`：LoopOnce 播完 three 会把 action 置为 paused / enabled=false，
 *  `play()` 不清这两个标记，之后 mixer.update 推不动它 —— 表现为"取消勾选再勾选就再也不动了"。
 *  `stop()` 内部走 reset()（time=0、enabled/paused 归位），是唯一可靠的复位方式。 */
function syncAction(item: AnimItem, key: string, action: AnimationAction): void {
  const loop = item.loop.get(key) ?? true;
  action.setLoop(loop ? LoopRepeat : LoopOnce, Infinity);
  /* 一次性片段停在末帧；不 clamp 的话 three 会停用 action，姿态退回绑定姿势 */
  action.clampWhenFinished = !loop;

  if (!item.on.has(key)) {
    action.stop();
    return;
  }
  if (!action.isRunning()) action.reset().play();
}

export function buildAnimations(ir: NormalizedIR, warn: (w: Warning) => void): BuiltAnimations {
  const items = new Map<string, AnimItem>();

  for (const item of ir.items) {
    const root = item.animationRoot;
    const asset = ir.assets.get(item.asset);
    /* 有 clip 定义就建 mixer：状态可以全关，但 UI 仍要能勾选并立刻播 */
    if (!root || !asset || !asset.clips.length) continue;

    const mixer = new AnimationMixer(root);
    const actions = new Map<string, AnimationAction>();
    const loop = new Map<string, boolean>();
    let unbound = 0;

    for (const c of asset.clips) {
      /* 轨道名形如 `nodeName.position`；按第一段在 root 下查节点。查不到的片段
         仍然建 action（three 会静默跳过），但要告警——否则"播了却不动"没法查。 */
      for (const track of c.clip.tracks) {
        const nodeName = track.name.split('.')[0] ?? '';
        if (nodeName && !PropertyBinding.findNode(root, nodeName)) unbound++;
      }
      actions.set(c.key, mixer.clipAction(c.clip));
    }
    if (unbound) {
      warn({
        code: 'ANIMATION_TRACK_UNBOUND',
        path: `items.${item.id}.animationRoot`,
        message: `${unbound} 条动画轨道在节点树里找不到目标，相关片段不会动`,
      });
    }

    mixer.timeScale = item.animation.speed;
    const on = new Set<string>();
    for (const st of item.animation.clips) {
      if (!actions.has(st.clip)) continue;
      loop.set(st.clip, st.loop);
      if (st.on) on.add(st.clip);
    }

    const entry: AnimItem = {
      id: item.id, root, mixer, actions, on, loop, speed: item.animation.speed,
    };
    /* 一起收敛一遍：该播的从头播，没开的一律 stop 到 0，loop/clamp 也在这里落定 */
    for (const [key, action] of actions) syncAction(entry, key, action);

    if (item.animation.time != null && on.size) {
      /* setTime 内部走 update()，会被 timeScale 放大；seek 的口径是"绝对秒数" */
      const scale = mixer.timeScale;
      mixer.timeScale = 1;
      mixer.setTime(item.animation.time);
      mixer.timeScale = scale;
    }

    items.set(item.id, entry);
  }

  return {
    items,
    status(): AnimationStatus[] {
      return [...items.values()].map((a) => ({
        id: a.id,
        clips: [...a.actions.keys()].map((key) => ({
          clip: key,
          on: a.on.has(key),
          loop: a.loop.get(key) ?? true,
          playing: a.actions.get(key)?.isRunning() ?? false,
        })),
        speed: a.speed,
        time: round3(a.mixer.time),
      }));
    },
    get count() { return items.size; },
    get active() {
      let n = 0;
      for (const a of items.values()) n += a.on.size;
      return n;
    },
    dispose() {
      for (const a of items.values()) {
        a.mixer.stopAllAction();
        a.mixer.uncacheRoot(a.root);
        a.actions.clear();
        a.on.clear();
        a.loop.clear();
      }
      items.clear();
    },
  };
}

export function applyAnimationPatch(
  built: BuiltAnimations | null,
  patches: readonly AnimationPatch[],
  warn: (w: Warning) => void,
): Warning[] {
  const out: Warning[] = [];
  if (!built || !patches?.length) return out;
  const emit = (w: Warning) => { out.push(w); warn(w); };

  for (const p of patches) {
    if (!p || typeof p.id !== 'string') {
      emit({ code: 'ANIMATION_BAD_ID', path: 'setAnimations', message: '动画补丁缺 id' });
      continue;
    }
    const item = built.items.get(p.id);
    if (!item) {
      emit({ code: 'ANIMATION_UNKNOWN_ID', path: `setAnimations.${p.id}`, message: `未知动画物件 ${p.id}` });
      continue;
    }

    if (p.speed !== undefined) {
      if (typeof p.speed === 'number' && Number.isFinite(p.speed)) {
        item.speed = p.speed;
        item.mixer.timeScale = p.speed;
      } else {
        emit({ code: 'ANIMATION_BAD_SPEED', path: `setAnimations.${p.id}.speed`, message: 'speed 必须是有限数字' });
      }
    }

    let keys: string[];
    if (p.clip == null) {
      keys = [...item.actions.keys()];
    } else if (typeof p.clip === 'string' && item.actions.has(p.clip)) {
      keys = [p.clip];
    } else {
      emit({ code: 'ANIMATION_UNKNOWN_CLIP', path: `setAnimations.${p.id}.clip`, message: `未知 clip ${String(p.clip)}` });
      continue;
    }

    for (const key of keys) {
      const action = item.actions.get(key)!;
      /* 先改状态，再按最终状态收敛一次；只改 speed/time 不碰播放进度 */
      let touched = false;
      if (typeof p.loop === 'boolean') {
        item.loop.set(key, p.loop);
        touched = true;
      }
      if (typeof p.on === 'boolean') {
        if (p.on) item.on.add(key); else item.on.delete(key);
        touched = true;
      }
      if (touched) syncAction(item, key, action);
    }

    if (typeof p.time === 'number' && Number.isFinite(p.time) && item.on.size) {
      /* time 是绝对秒数，不受 speed 影响 */
      const scale = item.mixer.timeScale;
      item.mixer.timeScale = 1;
      item.mixer.setTime(p.time);
      item.mixer.timeScale = scale;
    }
  }
  return out;
}

/** dt=0 表示冻结（与 render(0) 的截图语义一致） */
export function updateAnimations(built: BuiltAnimations | null, dt: number): void {
  if (!built || !(dt > 0)) return;
  for (const item of built.items.values()) item.mixer.update(dt);
}
