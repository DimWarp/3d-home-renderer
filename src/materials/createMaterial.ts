/** 材质描述符 → three 材质。M1 只做 PBR 平色，程序化质感留到 M2 */
import { Color, DoubleSide, FrontSide, MeshStandardMaterial, type Material } from 'three';
import type { NormalizedMaterial } from '../ir/normalize.js';

export function createMaterial(m: NormalizedMaterial): Material {
  const mat = new MeshStandardMaterial({
    color: new Color(m.color),
    roughness: m.roughness,
    metalness: m.metalness,
    side: m.doubleSided ? DoubleSide : FrontSide,
    transparent: m.alpha === 'blend',
    alphaTest: m.alpha === 'mask' ? m.alphaCutoff : 0,
    name: m.id,
  });
  if (m.emissive.intensity > 0) {
    mat.emissive = new Color(m.emissive.color);
    mat.emissiveIntensity = m.emissive.intensity;
  }
  return mat;
}
