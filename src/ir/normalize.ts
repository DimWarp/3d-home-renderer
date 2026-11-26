/**
 * IR 归一化：把调用者给的原始数据变成库内部可以信任的形状。
 *
 * 三条纪律：
 *   1. **不抛异常**。生产环境里调用者的数据脏是常态，坏数据降级 + 写 warnings，
 *      绝不让整个场景白屏。
 *   2. **只做一次换算**。单位与轴向在这里转掉，之后全库只见"米 + Y-up"。
 *   3. **幂等**。同一份 IR 归一化两次结果相同，方便调用者反复 setScene。
 */
import type {
  IR, IRAsset, IRItem, IRLight, IRLights, IRMaterial, LengthUnit, UpAxis,
} from './types.js';

export interface Warning {
  code: string;
  path: string;
  message: string;
}

export interface NormalizedAsset {
  geometry: IRAsset['geometry'];
  /** 几何 → 米 + Y-up 的局部修正矩阵（列主序），构建时乘在 item 矩阵右侧 */
  fix: number[];
  unitScale: number;
  up: UpAxis;
  slots: number;
  bounds: [number[], number[]] | null;
  uvMeters: [number, number] | null;
  normalFlipY: boolean;
  lods: IRAsset['lods'];
  /** 构建期统计用 */
  triangles: number;
}

export interface NormalizedMaterial {
  id: string;
  base: string;
  bump: { scale: number; amount: number };
  map: string | null;
  color: string | number;
  tint: 'multiply' | 'replace';
  roughness: number;
  metalness: number;
  normal: { map: string; scale: number; flipY: boolean } | null;
  ao: { map: string; strength: number } | null;
  emissive: { color: string | number; map: string | null; intensity: number };
  alpha: 'opaque' | 'mask' | 'blend';
  alphaCutoff: number;
  doubleSided: boolean;
  defaultOverlay: IRMaterial['defaultOverlay'];
}

export interface NormalizedItem {
  id: string;
  asset: string;
  matrix: number[];
  pivot: [number, number, number] | null;
  materials: (string | null)[];
  overlays: NonNullable<IRItem['overlays']>;
  visible: boolean;
  castShadow: boolean;
  receiveShadow: boolean;
  dynamic: boolean;
}

export interface NormalizedLight {
  type: IRLight['type'];
  color: string | number;
  intensity: number;
  dir: [number, number] | null;
  matrix: number[] | null;
  size: [number, number] | null;
  pos: [number, number, number] | null;
  target: [number, number, number] | null;
  distance: number;
  decay: number;
  angle: number;
  penumbra: number;
  shadow: boolean;
  skyColor: string | number;
  groundColor: string | number;
}

export interface NormalizedIR {
  version: 1;
  units: LengthUnit;
  up: UpAxis;
  assets: Map<string, NormalizedAsset>;
  materials: Map<string, NormalizedMaterial>;
  textures: Map<string, NonNullable<IR['textures']>[string]>;
  items: NormalizedItem[];
  lights: { slots: (NormalizedLight | null)[]; shadowFocus: [number, number, number] | null };
  env: { preset: string; intensity: number; rotation: number; exposure: number };
  /** 用于 stats 与验收 */
  counts: { assets: number; items: number; materials: number; textures: number; triangles: number };
}

const UNIT_SCALE: Record<LengthUnit, number> = { m: 1, mm: 0.001, cm: 0.01 };
const LIGHT_TYPES = new Set(['sun', 'area', 'point', 'spot', 'hemi']);
/** 只有这些类型能投影；点光阴影是 cube map，不支持 */
const SHADOWABLE = new Set(['sun', 'spot']);

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown, d: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : d;
const num3 = (v: unknown): [number, number, number] | null => {
  if (!Array.isArray(v) || v.length !== 3) return null;
  return v.every(n => typeof n === 'number' && Number.isFinite(n)) ? (v as [number, number, number]) : null;
};
const num2 = (v: unknown): [number, number] | null => {
  if (!Array.isArray(v) || v.length !== 2) return null;
  return v.every(n => typeof n === 'number' && Number.isFinite(n)) ? (v as [number, number]) : null;
};

/** 单位 + 上方向 → 局部修正矩阵（列主序，与 three 的 Matrix4.elements 一致） */
export function localFixMatrix(unitScale: number, up: UpAxis): number[] {
  const s = unitScale;
  // Z-up → Y-up：绕 X 轴 -90°，使 (0,0,1) → (0,1,0)
  if (up === 'z') {
    return [
      s, 0, 0, 0,
      0, 0, -s, 0,
      0, s, 0, 0,
      0, 0, 0, 1,
    ];
  }
  return [s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, 0, 0, 0, 1];
}

function countTriangles(geometry: IRAsset['geometry'], fallbackSlots: number): { tris: number; slots: number } {
  const g = geometry as unknown as {
    index?: { count: number } | null;
    attributes?: Record<string, { count: number }>;
    groups?: { start: number; count: number }[];
  };
  const pos = g?.attributes?.POSITION;
  const count = g?.index?.count ?? pos?.count ?? 0;
  return { tris: Math.floor(count / 3), slots: Math.max(1, g?.groups?.length ?? fallbackSlots) };
}

const DEFAULT_MATERIAL = (id: string): NormalizedMaterial => ({
  id,
  base: 'generic',
  bump: { scale: 1, amount: 0.8 },
  map: null,
  color: '#ffffff',
  tint: 'multiply',
  roughness: 1,
  metalness: 0,
  normal: null,
  ao: null,
  emissive: { color: '#000000', map: null, intensity: 0 },
  alpha: 'opaque',
  alphaCutoff: 0.5,
  doubleSided: false,
  defaultOverlay: null,
});

export function normalizeIR(ir: IR): { ir: NormalizedIR; warnings: Warning[] } {
  const warnings: Warning[] = [];
  const warn = (code: string, path: string, message: string) => warnings.push({ code, path, message });

  if (!isObj(ir)) throw new TypeError('normalizeIR: ir 必须是一个对象');

  const units: LengthUnit = ir.units === 'mm' || ir.units === 'cm' ? ir.units : 'm';
  const up: UpAxis = ir.up === 'z' ? 'z' : 'y';
  if (ir.units && !(ir.units in UNIT_SCALE)) warn('IR_UNITS_UNKNOWN', 'units', `未知单位 ${String(ir.units)}，按米处理`);
  if (ir.up && ir.up !== 'y' && ir.up !== 'z') warn('IR_UP_UNKNOWN', 'up', `未知上方向 ${String(ir.up)}，按 Y-up 处理`);

  /* ── 材质 ───────────────────────────────────────────── */
  const materials = new Map<string, NormalizedMaterial>();
  for (const [id, raw] of Object.entries(ir.materials ?? {})) {
    if (!isObj(raw)) { warn('MAT_BAD', `materials.${id}`, '材质不是对象，已跳过'); continue; }
    const p = isObj(raw.pbr) ? raw.pbr : {};
    const m = DEFAULT_MATERIAL(id);
    m.base = typeof raw.base === 'string' ? raw.base : 'generic';
    if (isObj(raw.bump)) {
      m.bump = { scale: num(raw.bump.scale, 1), amount: num(raw.bump.amount, 0.8) };
    }
    if (typeof raw.map === 'string') m.map = raw.map;
    if (typeof p.color === 'string' || typeof p.color === 'number') m.color = p.color;
    if (p.tint === 'replace') m.tint = 'replace';
    m.roughness = Math.min(1, Math.max(0, num(p.roughness, 1)));
    m.metalness = Math.min(1, Math.max(0, num(p.metalness, 0)));
    if (isObj(p.normal) && typeof p.normal.map === 'string') {
      m.normal = {
        map: p.normal.map,
        scale: num(p.normal.scale, 1),
        flipY: p.normal.flipY === true,
      };
    }
    if (isObj(p.ao) && typeof p.ao.map === 'string') {
      m.ao = { map: p.ao.map, strength: num(p.ao.strength, 1) };
    }
    if (isObj(p.emissive)) {
      m.emissive = {
        color: typeof p.emissive.color === 'string' || typeof p.emissive.color === 'number' ? p.emissive.color : '#000000',
        map: typeof p.emissive.map === 'string' ? p.emissive.map : null,
        intensity: num(p.emissive.intensity, 0),
      };
    }
    if (p.alpha === 'mask' || p.alpha === 'blend') m.alpha = p.alpha;
    m.alphaCutoff = Math.min(1, Math.max(0, num(p.alphaCutoff, 0.5)));
    m.doubleSided = p.doubleSided === true;
    if (isObj(raw.defaultOverlay) && typeof raw.defaultOverlay.kind === 'string') {
      m.defaultOverlay = raw.defaultOverlay as unknown as NormalizedMaterial['defaultOverlay'];
    }
    materials.set(id, m);
  }

  /* ── 贴图（原样托管，所有权在 setScene 时移交） ───────── */
  const textures = new Map<string, NonNullable<IR['textures']>[string]>();
  for (const [id, tex] of Object.entries(ir.textures ?? {})) {
    if (!isObj(tex) || tex.source == null) { warn('TEX_BAD', `textures.${id}`, '贴图缺少 source，已跳过'); continue; }
    textures.set(id, tex as NonNullable<IR['textures']>[string]);
  }

  /* ── 资产 ───────────────────────────────────────────── */
  const assets = new Map<string, NormalizedAsset>();
  let totalTris = 0;
  for (const [id, raw] of Object.entries(ir.assets ?? {})) {
    if (!isObj(raw) || raw.geometry == null) {
      warn('ASSET_BAD', `assets.${id}`, '资产缺少 geometry，已跳过');
      continue;
    }
    const aUnits = raw.units === 'mm' || raw.units === 'cm' ? raw.units : (raw.units === 'm' ? 'm' : units);
    const aUp: UpAxis = raw.up === 'z' ? 'z' : (raw.up === 'y' ? 'y' : up);
    const unitScale = UNIT_SCALE[aUnits];
    if (aUnits !== units) {
      warn('ASSET_UNIT_OVERRIDE', `assets.${id}.units`,
        `资产单位 ${aUnits} 与场景 ${units} 不一致，已按资产声明换算（×${unitScale}）`);
    }
    const { tris, slots } = countTriangles(raw.geometry, num(raw.slots, 1));
    totalTris += tris;

    const b = Array.isArray(raw.bounds) && raw.bounds.length === 2 ? raw.bounds : null;
    assets.set(id, {
      geometry: raw.geometry,
      fix: localFixMatrix(unitScale, aUp),
      unitScale,
      up: aUp,
      slots: Math.max(1, Math.round(num(raw.slots, slots))),
      bounds: b && Array.isArray(b[0]) && Array.isArray(b[1])
        ? [b[0] as number[], b[1] as number[]]
        : null,
      uvMeters: num2(raw.uvMeters),
      normalFlipY: raw.normalFlipY === true,
      lods: Array.isArray(raw.lods) ? raw.lods : undefined,
      triangles: tris,
    });
  }

  /* ── 物件 ───────────────────────────────────────────── */
  const items: NormalizedItem[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < (ir.items?.length ?? 0); i++) {
    const raw = ir.items[i];
    const path = `items[${i}]`;
    if (!isObj(raw)) { warn('ITEM_BAD', path, '物件不是对象，已跳过'); continue; }
    if (typeof raw.id !== 'string' || raw.id === '') { warn('ITEM_NO_ID', path, '物件缺少 id，已跳过'); continue; }
    if (seen.has(raw.id)) { warn('ITEM_DUP_ID', `${path}.id`, `重复 id ${raw.id}，保留先出现的那个`); continue; }
    if (typeof raw.asset !== 'string' || !assets.has(raw.asset)) {
      warn('ITEM_NO_ASSET', `${path}.asset`, `引用了不存在的资产 ${String(raw.asset)}，已跳过`);
      continue;
    }
    const m = raw.matrix as ArrayLike<number> | undefined;
    if (!m || m.length !== 16 || !Array.from(m).every(n => Number.isFinite(n))) {
      warn('ITEM_BAD_MATRIX', `${path}.matrix`, '矩阵必须是 16 个有限数字，已跳过');
      continue;
    }
    seen.add(raw.id);

    const mats: (string | null)[] = [];
    for (const [si, mid] of (raw.materials ?? []).entries()) {
      if (mid === null || mid === undefined) { mats[si] = null; continue; }
      if (typeof mid !== 'string' || !materials.has(mid)) {
        warn('ITEM_MAT_MISSING', `${path}.materials[${si}]`, `引用了不存在的材质 ${String(mid)}，该槽回退默认`);
        mats[si] = null;
        continue;
      }
      mats[si] = mid;
    }

    const rs = isObj(raw.renderState) ? raw.renderState : {};
    items.push({
      id: raw.id,
      asset: raw.asset,
      matrix: Array.from(m),
      pivot: num3(raw.pivot),
      materials: mats,
      overlays: Array.isArray(raw.overlays) ? raw.overlays : [],
      visible: rs.visible !== false,
      castShadow: rs.castShadow !== false,
      receiveShadow: rs.receiveShadow !== false,
      dynamic: raw.dynamic !== false,
    });
  }

  /* ── 灯槽 ───────────────────────────────────────────── */
  const slots: (NormalizedLight | null)[] = [];
  let shadowCount = 0;
  const rawSlots = Array.isArray(ir.lights?.slots) ? ir.lights!.slots : [];
  if (!rawSlots.length) warn('LIGHTS_EMPTY', 'lights.slots', '没有灯槽，场景将只有环境光');
  for (let i = 0; i < rawSlots.length; i++) {
    const raw = rawSlots[i];
    if (raw == null) { slots.push(null); continue; }
    if (!isObj(raw) || !LIGHT_TYPES.has(String(raw.type))) {
      warn('LIGHT_BAD', `lights.slots[${i}]`, '灯的类型无效，槽位留空');
      slots.push(null);
      continue;
    }
    const t = raw.type as IRLight['type'];
    let shadow = raw.shadow === true;
    if (shadow && !SHADOWABLE.has(t)) {
      warn('LIGHT_SHADOW_UNSUPPORTED', `lights.slots[${i}].shadow`, `${t} 不支持投影，已关闭`);
      shadow = false;
    }
    if (shadow) shadowCount++;
    slots.push({
      type: t,
      color: typeof raw.color === 'string' || typeof raw.color === 'number' ? raw.color : '#ffffff',
      intensity: Math.max(0, num(raw.intensity, 1)),
      dir: num2(raw.dir),
      matrix: Array.isArray(raw.matrix) || ArrayBuffer.isView(raw.matrix) ? Array.from(raw.matrix as ArrayLike<number>) : null,
      size: num2(raw.size),
      pos: num3(raw.pos),
      target: num3(raw.target),
      distance: num(raw.distance, 0),
      decay: num(raw.decay, 2),
      angle: num(raw.angle, Math.PI / 3),
      penumbra: Math.min(1, Math.max(0, num(raw.penumbra, 0))),
      shadow,
      skyColor: typeof raw.skyColor === 'string' || typeof raw.skyColor === 'number' ? raw.skyColor : '#ffffff',
      groundColor: typeof raw.groundColor === 'string' || typeof raw.groundColor === 'number' ? raw.groundColor : '#444444',
    });
  }
  if (shadowCount > 2) warn('LIGHTS_SHADOW_BUDGET', 'lights.slots', `投影灯 ${shadowCount} 盏，预算上限 2`);
  if (slots.length > 8) warn('LIGHTS_TOO_MANY', 'lights.slots', `灯槽 ${slots.length} 个，建议不超过 8`);

  const env = isObj(ir.env) ? ir.env : {};
  const out: NormalizedIR = {
    version: 1,
    units,
    up,
    assets,
    materials,
    textures,
    items,
    lights: {
      slots,
      shadowFocus: num3(ir.lights?.shadowFocus),
    },
    env: {
      preset: typeof env.preset === 'string' ? env.preset : 'interior-day',
      intensity: num(env.intensity, 1),
      rotation: num(env.rotation, 0),
      exposure: num(env.exposure, 1),
    },
    counts: {
      assets: assets.size,
      items: items.length,
      materials: materials.size,
      textures: textures.size,
      triangles: totalTris,
    },
  };

  return { ir: out, warnings };
}
