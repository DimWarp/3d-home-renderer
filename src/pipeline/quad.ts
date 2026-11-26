/** 全屏三角/四边形的通用顶点着色器：只把 uv 传给片元，不碰任何变换 */
export const QUAD_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;
