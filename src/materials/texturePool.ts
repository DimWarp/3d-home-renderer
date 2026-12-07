/**
 * 贴图池：IRTexture → 可挂到材质上的 `Texture`。
 *
 * 两条硬规矩（口径见 roadmap M2-4）：
 *
 * 1. **缺省不动 `repeat`**。`texture.size` 没写 = 一张图铺满 UV 0~1（glTF 语义）。
 *    GLB 自带贴图的美术就是按 0~1 做的，一旦按米推算，沙发布纹会被重复成 2.1×0.9 次。
 *    只有显式给了 `size` 才走 `repeat = uvMeters / size`。
 * 2. **同一张图在不同 `uvMeters` 下要各自的 `repeat`**，所以给了 `size` 时克隆一份
 *    `Texture`（`clone()` 共享 `source`，GPU 上是同一张图，只有 repeat/offset 不同），
 *    不去改调用者的原对象。
 *
 * 所有权：`setScene` 之后 `Textures` 归库。`dispose()` 释放**原图与克隆**，
 * 含 KTX2 的 `image.close()`（three 的 `Texture.dispose` 不负责这个，得自己关）。
 */
import { RepeatWrapping, type Texture } from 'three';
import type { IRTexture } from '../ir/types.js';

export type TextureMap = Map<string, IRTexture>;

export interface TexturePool {
  /** 按 id 取图；未知 id 返回 null（setScene 时 normalize 已经报过 TEX_MISSING） */
  resolve(
    id: string | null | undefined,
    uvMeters: [number, number],
    /** `channel: 1` = 挂到第二套 UV（盒式投影的米制 uv），见 `IRAsset.uv` */
    transform?: { scale: number; rotation: number; channel?: number },
  ): Texture | null;
  /** 当前持有的贴图数（含克隆） */
  count(): number;
  dispose(): void;
}

/** KTX2 这类容器的 `image` 是压缩纹理对象，`dispose` 之后还得 close 掉解码资源 */
function closeImage(tex: Texture): void {
  const image = tex.source?.data as { close?: () => void } | undefined;
  if (image && typeof image.close === 'function') {
    try { image.close(); } catch { /* 已经关过了，忽略 */ }
  }
}

export function createTexturePool(textures: TextureMap): TexturePool {
  const clones = new Map<string, Texture>();
  const primed = new Set<string>();

  /* 描述符只在**第一次用到某张图**时应用一次：色彩空间/包裹/各向异性/channel。
     没声明的项一律不碰 —— GLTFLoader 已经设对了，改它等于把美术的成果抹掉。 */
  const prime = (id: string, tex: IRTexture): Texture => {
    const source = tex.source;
    if (primed.has(id)) return source;
    primed.add(id);
    if (tex.colorSpace) source.colorSpace = tex.colorSpace === 'srgb' ? 'srgb' : 'srgb-linear';
    if (tex.wrap) {
      const wrap = tex.wrap === 'clamp' ? 1001 /* ClampToEdgeWrapping */ : RepeatWrapping;
      source.wrapS = wrap;
      source.wrapT = wrap;
    }
    if (typeof tex.aniso === 'number' && tex.aniso > 0) source.anisotropy = tex.aniso;
    /* channel 缺省强制成 0：本库的几何只保证一套米制 uv。glTF 的 occlusion 常挂
       TEXCOORD_1，照搬加载器的 channel 会"挂了但静默不生效"。要第二套 UV 的调用者显式写 1。 */
    source.channel = tex.channel === 1 ? 1 : 0;
    return source;
  };

  return {
    resolve(id, uvMeters, transform) {
      if (!id) return null;
      const tex = textures.get(id);
      if (!tex) return null;
      const source = prime(id, tex);
      const size = tex.size;
      const scale = transform?.scale ?? 1;
      const rotation = transform?.rotation ?? 0;
      const channel = transform?.channel === 1 ? 1 : 0;
      const touched = scale !== 1 || rotation !== 0;
      /* 缺省：原图，不碰 repeat；没给 size 也不给变换、而且要的正是它自带的 channel 时，
         直接返回原图（省一次 clone） */
      if (!size && !touched && channel === source.channel) return source;

      /* repeat = 米制（给了 size）× 贴图层倍率（§8.8 textureScale） */
      const rx = Math.max(1e-4, (size ? uvMeters[0] / size[0] : 1) * scale);
      const ry = Math.max(1e-4, (size ? uvMeters[1] / size[1] : 1) * scale);
      if (!Number.isFinite(rx) || !Number.isFinite(ry)) return source;
      const key = `${id}|${rx.toFixed(4)}|${ry.toFixed(4)}|${rotation.toFixed(5)}|c${channel}`;
      let clone = clones.get(key);
      if (!clone) {
        clone = source.clone();
        clone.repeat.set(rx, ry);
        clone.center.set(0.5, 0.5);
        clone.rotation = rotation;
        clone.channel = channel;
        clone.wrapS = RepeatWrapping;
        clone.wrapT = RepeatWrapping;
        clone.needsUpdate = true;
        clones.set(key, clone);
      }
      return clone;
    },

    count: () => primed.size + clones.size,

    dispose() {
      /* 克隆与共享同一份 source，关解码资源放在原图那一轮做，别关两次 */
      for (const c of clones.values()) c.dispose();
      clones.clear();
      /* 原图：所有权已移交，setScene 换场景就该释放掉 */
      for (const id of primed) {
        const tex = textures.get(id);
        if (!tex) continue;
        tex.source.dispose();
        closeImage(tex.source);
      }
      primed.clear();
    },
  };
}
