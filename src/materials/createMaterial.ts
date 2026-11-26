/**
 * 材质描述符 → three 材质。
 *
 * 基底是 `generic` 时就是一条平色 PBR，不注入任何 shader（零成本）。
 * 有基底时把程序化表面注入进去：颜色乘在 diffuse 上（调用者的 tint 仍然生效），
 * 粗糙度与法线由基底给。
 */
import { Color, DoubleSide, FrontSide, MeshStandardMaterial, type Material } from 'three';
import type { NormalizedMaterial } from '../ir/normalize.js';
import { applyExtensions } from './surface/inject.js';

export function createMaterial(m: NormalizedMaterial, uvMeters: [number, number]): Material {
  const mat = new MeshStandardMaterial({
    color: new Color(m.color),
    roughness: m.roughness,
    metalness: m.metalness,
    side: m.doubleSided ? DoubleSide : FrontSide,
    transparent: m.alpha === 'blend',
    alphaTest: m.alpha === 'mask' ? m.alphaCutoff : 0,
    name: m.id,
    // 画面走 composer：材质输出线性，色调映射交给末尾的 OutputPass，
    // 否则会映射两次（实测整体亮度 +13%）
    toneMapped: false,
  });
  if (m.emissive.intensity > 0) {
    mat.emissive = new Color(m.emissive.color);
    mat.emissiveIntensity = m.emissive.intensity;
  }

  /* 三层注入：
     - surface：UV 空间图案（只有声明了基底才有）
     - pattern：米制拼缝（板条 / 方砖），叠在基底上面
     - detail：世界空间微起伏（bump.amount > 0 就有，纯色材质也吃得到） */
  const sf = m.surface;
  const wantsSurface = m.base !== 'generic' || sf !== null;
  applyExtensions(mat, {
    uvMeters,
    surface: wantsSurface
      ? {
          base: m.base,
          size: sf?.size ?? [1, 1],
          colors: sf?.colors?.length ? sf.colors : [],
          params: sf?.params?.length ? sf.params : [],
          seed: sf?.seed ?? 0,
          bump: m.bump.amount,
          uvMeters,
        }
      : null,
    pattern: m.pattern,
    detail: m.bump.amount > 0
      ? { scale: m.bump.scale, amount: m.bump.amount, aspect: m.bump.aspect }
      : null,
  });
  return mat;
  return mat;
}
