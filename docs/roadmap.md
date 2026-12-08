# 路线图

## 当前状态（2026-11-27）

- 架构方案 **v1.2 已闭合**（见 [`architecture.md`](architecture.md)）
- 代码：**M1 / M2 / M3 完成，M4 完成**（库 99 条测试全绿；示例 drag / material / perf 三脚本全绿）
- 下一步：**M5 生命周期（warmup / context lost / 不泄漏）→ M2 材质补遗 → M6 验收套件**
- 34 条验收里已有脚本覆盖的：#1 #2 #3 #4 #5 #8 #9 #10 #12 #15 #20 #24 #25 #27 #28(部分)；
  待做的集中在 D 组（资源与稳定性）、G 组（光照）、E 组（数据健壮性）

## 里程碑总览

| 里程碑 | 内容 | 验收 |
|---|---|---|
| **M1** ✅ | 骨架 + IR + `setScene` | 人审并排图无可见差异 |
| **M2** 主体 ✅ | 材质系统：`base` / `map` / `overlays` / `pbr` + `describe()` + **玻璃** | 缺：剩余基底、石材、三平面 |
| **M3** ✅ | 实例化 + 非实例化通道 + `patch` / `setOverrides` / `setTransforms` | 拖动零重建、draw call 61（≤200） |
| **M4** ✅ | 管线 + `setQuality` + 帧统计 + **灯通道**（关灯=`intensity:0`）+ emissive 覆盖 | p95 已达标（16.9ms） |
| **M5** | 生命周期 + context lost + `warmup` + `setCachePolicy` | 切换 20 个户型不涨、context 恢复不黑 |
| **M6** | 验收套件：25 条自动脚本 + 8 条人审清单 + 1 条双轨 | 自动全绿，人审全部签字 |

> M1 是整条链的地基：它唯一的目标是**证明抽象没走歪**。这一步不通过，后面所有工作都建在流沙上。

---

## M1 拆解

### M1-0 自检与人审装置 ✅ 已完成

**产出在配套仓库** `3d-home-renderer-example`（库本身不可视化，测试装置必须独立成仓）：

- `legacy/scene.html`：**冻结的参考场景**，`SCENE.json` 记 sha256 指纹（改动即报警）
- `baseline/views.json`：三个固定机位（`overview` / `material` / `window`）
- `tools/`：`capture`（截图）/ `compare`（并排比对）/ `freeze-scene`（指纹）/ `verify`（可选严格模式）

**验收方式已调整为「人审为主、数值为辅」**，不做像素基线门槛（理由见 architecture.md §11.2）：

- **基准图不入库**：需要时现场用 `capture` 从参考场景拍，比完即弃；仓库只保留场景与机位定义。
- **人审**：我拍「参考场景 vs 本库」并排图，给一句"看什么"，你判断。
- **数值**：draw call / program / 内存 / 重建次数走脚本断言。

连跑两次 `max diff = 0` 的能力**仍然可用**（`verify` 保留为可选的严格模式），只是不再作为默认门槛。

> 升级到 0.187.0 时实测到：**基础渲染几乎没变（+1.6%），差异全部来自 `UnrealBloomPass` 强了约 2.4 倍**（同参数）。这正是"像素基线答不了对不对"的例证——基线只会忠实地把新观感记成标准答案。

### M1-1 工程骨架 ✅ 已完成

- `package.json`：`type:module`、`sideEffects:false`、`exports`、`peerDependencies.three: "0.187.0"`（**精确版本**）
- 构建：**纯 `tsc`**，输出 ESM + `.d.ts`（+ sourcemap）。不引入打包器——库没有需要 bundle 的东西，
  `three` 是外部依赖，少一层工具就少一类问题
- 类型：three 从 0.187 起**不自带 .d.ts**，用 `@types/three@0.187.0` 精确对齐
- `src/index.ts` 只导出 `HomeRenderer`；`src/core/HomeRenderer.ts` 目前只保存构造参数
- `test/import-safety.mjs` 四条断言：import 零副作用、源码不碰 DOM、包元信息、构造与幂等 dispose

**验收**：`npm test` 4/4 通过（对应验收 #1）。

### M1-2 IR 定义与归一化 ✅ 已完成

- `src/ir/types.ts`：`IR` 全字段类型（assets / materials / textures / items / lights / env），
  纹理与几何借用 three 的**类型**（`import type`，运行时不引入 three——产物里 three 引用数为 0）
- `src/ir/normalize.ts`：`normalizeIR(ir) → { ir, warnings }`
  - `units`：`m | mm | cm`，**逐资产可覆盖**（`asset.units`），换算写进 `asset.fix` 局部矩阵
  - `up`：`y | z`，Z-up 用绕 X 轴 -90° 的矩阵转成 Y-up，同样进 `fix`
  - 材质补 glTF 默认值：`roughness 1 / metalness 0 / alpha opaque / doubleSided false`
  - 物件与灯槽的缺省值、重复 id、未知引用、坏矩阵全部降级 + 写 `warnings`，**不抛异常**
  - 点光阴影直接关掉；投影灯超过 2 盏告警（预算）
- `test/ir-normalize.mjs` 9 条：默认值、单位换算、资产级覆盖、Z-up 矩阵、坏数据不抛、
  灯槽预算、幂等、空场景

**验收**：`npm test` 13/13 通过。Z-up 的 `(0,0,1)` 经 `fix` 后为 `(0,1,0)`；
mm 场景的 `fix[0] = 0.001` 且平移分量保持 1（验收 #21 的前置）。

> 两个口径（按"最保守"先定，需要可改）：
> ① 单位以 IR 全局为准，**允许资产级覆盖**并告警——因为素材里确实米/毫米/厘米混着；
> ② 材质缺省值一律取 glTF 默认，保持"与 glTF 一致"这条原则。

### M1-3 参考场景 → IR ✅ 已完成

**没走手工转录。** 参考场景的几何是代码拼出来的（`box` / `bevelBox` / `pillowBox`），
手工抄尺寸必然出错，所以写了个导出器从运行时 `__dbg.objects` 取顶点：

`tools/export-scene.mjs`（示例仓库）→ `scenes/room.json`

- 每个逻辑物件合并其 `parts` 成一套 position/normal/uv/index 数组
- 变换走 `mesh.matrixWorld`（地板这类单件几何是局部的，合并件已是世界空间）
- 材质：**有贴图的取平均色**作为 `pbr.color`（M1 不做程序化/贴图，见下），无贴图用本色
- 灯：从运行时读五盏（sun / area / spot / point / hemi），**半球光这次补进了 IR 类型**
- 产物：31 个资产 · 31 个物件（13 件可动）· 13 种材质 · 7646 三角 · 1.27MB

**M1 的材质口径**（重要）：材质一律 `base:'generic'` + PBR 平色，**不带程序化细节与贴图**。
所以 M1 的画面与参考场景**必然有差异**，差异全部集中在表面质感上；几何、光照、后期应当一致。
这正是 M1 与 M2 的分界：M1 证明"骨架对"，M2 才补"质感像"。

### M1-4 场景构建与首帧 ✅ 已完成

`src/build/buildScene.ts`：IR → three 场景
- 一个物件一个 Mesh（**先不合批**，合批单独做并用"开/关两图一致"验证）
- 世界矩阵 = `item.matrix × asset.fix`；投影/可见性按 `renderState`
- 灯：sun（方位角/仰角→方向）、spot、point、area（RectAreaLight + LTC 初始化）、hemi
- `fitShadowToScene`：阴影相机贴合场景包围盒

`src/materials/createMaterial.ts`：描述符 → `MeshStandardMaterial`（平色，无程序化）
`src/env/preset.ts`：**用 DataTexture 纯数学生成等距柱状图**，不碰 canvas，保住零 DOM 约束

示例侧：`pages/interior.html` + `vite`（裸模块解析、`dedupe: three`），从 `scenes/room.json`
还原 BufferGeometry 并交给库；带 `?lights=` / `?noenv` / `?noshadow` 三个诊断开关。

**踩到的坑（值得记住）**：`fitShadowToScene` 里先 `position.copy(center)` 再取
`position - target` 求方向，得到的是**零向量**——灯停在场景中心，表现为"整个房间全黑、
只有自发光可见"。方向必须在改 target 之前取出来。

**验收**：同机位与参考场景并排（人审）——窗形光斑、窗棂影子、落地灯光晕、墙面明暗层次对齐；
整体亮度 0.390 vs 参考 0.401。差异集中在材质质感（无贴图/程序化）与后期（无 AO/雾/辉光，M1-6）。

### M1-5 材质（简化版）—— 平色部分已完成

- ✅ `color` / `roughness` / `metalness` / `emissive` / `alpha` / `doubleSided` 已映射（`createMaterial.ts`）
- ✅ 色彩空间由库强制：`renderer.outputColorSpace = sRGB`，环境贴图按 sRGB 编码
- ⬜ 贴图槽位（`map` / `normal` / `ao`）未接：M1 的 IR 不带贴图，等 M2 的 textures 表
- 程序化 `base`、`overlays`、`bump`、`macro` **M1 不做**，全部走 `base:'generic'`

**验收**：光照方向、强度、色彩倾向与参考场景一致；允许"没有程序化细节"的差异 —— 已通过人审。

### M1-6 管线照搬 ✅ 已完成

`src/pipeline/`：主渲染 → AO(½) → 雾/光轴(¼) → 合成(AO×雾×景深) → 辉光(½) → 调色 → 输出

- `aoShader.ts`：屏幕空间 AO，12 抽样 + 逐像素抖动，深度重建法线与世界坐标
- `fogShader.ts`：体积雾 + 窗口光轴，16 步光线步进，HG 相位 + 解析窗口遮挡
- `compositeShader.ts`：AO 相乘 → 雾混合 → 景深（16 抽样黄金角螺旋）
- `passes.ts`：`ScaledPass`（低分辨率 pass）与 `DepthAwarePass`（跟着 readBuffer 取深度）
- 三张缓冲的分辨率与 texel 全部按实际尺寸算，不写死

**IR 新增**：`atmosphere.fog`（密度 / 光轴增益 / 均匀度 / 雾色 / 体积盒 / 窗口矩形）与
`env.background`（底色）。窗口矩形是"光从哪进来"——库不能假设户型，所以必须随场景给；
参考场景里这一坨是写死在 shader 里的常数，示例的导出器现在从窗框几何算出来。

**四个踩出来的坑（都值得记）**：

1. **清屏色会过一遍色调映射**。`#0a0c11` 经 ACES + 抬阴影之后输出成 `#2f343f`，比预期亮 3 倍，
   整张图像蒙了一层灰。改用 `#000000`，输出 `#0e0e0f`——正好是参考场景那个"近乎黑"的背景
   （它那边其实是 CSS 底色，没过色调映射）。
2. **r187 删掉了 `PCFSoftShadowMap`**，传入会静默退化成 `PCFShadowMap` 并打一条警告。
   直接指定 `PCFShadowMap`。
3. **`renderer.info` 一帧要 reset 一次**。composer 每趟 pass 都是一次 `render()`，
   自动重置会让 `stats.drawCalls` 只反映最后一趟（一直是 1 左右）。改成 `autoReset = false`
   并在帧首 reset，现在报的是整帧真实值（示例里 103）。
4. **雾缺省关闭**。它是可选气氛，也是最贵的一趟；不给"什么都没说就替他开雾"这种默认。
   同理，只有显式写了 `atmosphere.fog` 才按 0.012 的缺省密度开。

**实测贡献**（1280×720，overview 机位，逐个开关量平均亮度）：

| 环节 | 关掉后 | 贡献 |
|---|---|---|
| AO | 0.4493 | −0.007（1.6%） |
| 雾 / 光轴 | 0.4417 | +0.001（弱，只在光锥里） |
| 景深 | 0.4406 | +0.002 |
| 辉光 | 0.3844 | **+0.055（13%）** |
| 调色 | 0.4328 | +0.010 |

**当前差距**：本库 0.4325 vs 参考 0.4011（+8%）。分区看：底色 13/14、墙角 194/189、
地板 189/191——结构和光照已经对齐；差在后墙 174/157、沙发 183/156、窗 178/144，
都是**材质质感**（木地板板缝、石灰洗、织物纹理）与**窗面自发光过亮**，属 M2 范围。

### M1-7 对齐与归因（人审）

- 拍「参考场景 vs 本库」三组并排图，交给你判断
- 你指出差异后，我**逐条归因**：材质差异 / 管线参数 / 浮尘时序 / 合批顺序
- 归因与结论写进 `docs/alignment-report.md`

**验收**：34 条里的 #13（迁移对齐）在人审下通过——你确认"看不出差别或差别可解释"。

### M1 明确不做

实例化、程序化材质、叠加层、骨骼、拾取、选中描边、`patch`、`setOverrides`、`setCachePolicy`、`warmup`。

范围一旦蔓延，M1 就永远做不完。

---

## M2 材质 ✅

### M2-1 基底机制 + 木材 + 世界空间细节层 ✅ 已完成

`src/materials/surface/`：

- `noise.ts`：可平铺的值噪声 / fbm / 3D 噪声 / 足迹淡出。三条硬要求——按整数周期取模才
  接得上缝、不用 `sin(dot())` 那种会随数值退化出斜条纹的 hash、octave 循环用常量上界
- `bases.ts`：基底表。目前 `generic`（只有颗粒）+ `oak`（年轮 + 导管孔），
  别名 `walnut` / `darkwood` / `whiteoak` 复用 oak 的结构、只换配色
- `inject.ts`：一次 `onBeforeCompile` 注入两层（基底图案 + 世界空间颗粒），
  同一套代码共用编译产物，参数走 uniform，改参数不重编译

**IR**：`material.base` + `material.surface{size, colors, params, seed}` + `material.bump{scale, amount, aspect}`

**程序化材质必须自己抗锯齿**：解析式求值没有 mipmap，远处的年轮会退化成噪声（实测直接是
摩尔纹）。做法是每个频段按 `fwidth(st)` 淡出到**平均值**而不是 0，远处收敛成"这块料平均是什么颜色"。

**第二个真 bug：环境贴图做了两次 gamma。** `createEnvTexture` 里颜色字符串本来就是 sRGB，
存字节时又乘了一次 `pow(1/2.2)`，整张环境贴图亮 60% → 全场景均匀偏亮 11%。
（修正后环境贴图均值 99/93/92，参考 100/95/94。）

**第三个真 bug：着色器编译失败是静默的。** 细节层用的 `uSeed` 只在有基底时声明，纯细节层的
材质编译失败，three 只在控制台打一行，材质渲染成黑色——看起来像"灯没开"。
现在 `renderer.debug.onShaderError` 会把它变成 `SHADER_COMPILE` 告警，进 `warnings` 与告警数。

**实测（1280×720 overview）**：全图 0.4253 vs 参考 0.4011（+6%）。分区：
后墙 163/157、左墙 138/143、地板 120/123、沙发 168/168、窗 163/144。
沙发与地板基本重合，剩下的差主要在窗面（自发光 + 辉光）。

### M2-2 材质补齐 ✅ 已完成

- **pattern 层**：板缝 / 方砖，按米算、与基底分离。缝宽本身单独带限，
  否则掠射角下线宽亚像素会碎成点线
- **plaster / limewash 基底**：墙面不再是白板
- **boucle / rug 基底**：沙发圈绒与地毯短绒；用 Worley + 专用带限 `h3dFadeW`
- 石材专用结构仍用 generic 颗粒顶着，等真正需要时再加

### M2-3 describe() 能力清单 ✅ 已完成

- `HomeRenderer.describe()` 自报能力、参数默认值、范围、scope 与 `affects`
- 参数代价分类直接引用 `createPipeline` 的常量：标 `uniform` 的绝不重建 composer；
  `aoStrength` 跨 0 会摘 AO pass，诚实标 `regroup`
- 修掉 `aoRadius`：schema 标它 uniform，但原来只有重建管线才生效
- 示例仓的参数面板完全由 describe() 生成，页面不写滑杆表；验收 #24 有独立测试

### M2-4 贴图通道 ✅ 已完成

四路贴图接通：`map`（颜色）/ `pbr.normal` / `pbr.orm`（AO+粗糙+金属合一）/ `pbr.emissive.map`，
外加 `pbr.ao`（独立 AO）。描述符仍然只有 id 字符串，`Texture` 对象装在 `ir.textures` 里。

**口径（拍板拍下来的，改之前先读）**：

- **`texture.size` 缺省不推算**：缺省 = 一张图铺满 UV 0~1（glTF 语义）。GLB 自带贴图的美术
  就是按 0~1 做的，一旦默认按米平铺，沙发上的布纹会被重复成 2.1×0.9 次、还会露接缝。
- 给了 `size` 才走 **`repeat = uvMeters / size`**，与 `surface.size` 同一套米制口径。
  此时**克隆** `Texture`（`clone()` 共享 `source`，GPU 上还是同一张图），不改调用者的原对象 ——
  否则同一张图铺在两个 uvMeters 不同的物件上会互相打架。
- **不越权覆盖加载器的成果**：`colorSpace` / `wrap` / `aniso` 只在 IR 显式声明时强制，
  未声明就保留原值（GLTFLoader 已经设对）；`flipY` 一律不碰。
- **`channel` 缺省强制 0**：本库的几何只保证一套米制 `uv`。glTF 的 occlusion 常挂 TEXCOORD_1，
  照搬加载器的 channel 会"挂了但静默不生效"。要第二套 UV 的调用者显式写 `channel: 1`。
- `pbr.tint: 'replace'` = **纯色压平**：连 `map` 一起丢掉，但 **不动** `normal` / `orm` ——
  "刷成纯色"不该把表面的凹凸也刷没。`multiply`（默认）则把颜色乘在贴图上。
- `orm` 一张图喂三个槽（three 正好按 R/G/B 读 `aoMap.r` / `roughnessMap.g` / `metalnessMap.b`），
  此时 `roughness` / `metalness` 退化成乘数，与 glTF 一致。
- `normal.flipY` 落到 `normalScale.y` 取负（three 没有贴图级 flipY 开关）。

**所有权**：`setScene` 即移交。库不维护跨场景贴图池，同一张 `Texture` 不能给第二个
`setScene` 用（会黑图）。`dispose()` / 换场景时连克隆带原图一起释放，含 KTX2 的
`image.close()`（three 的 `Texture.dispose` 不负责这个）。`stats.textures` 报当前持有几张。

**实现**：`materials/texturePool.ts`（解析 / 克隆 / 释放）、`createMaterial.ts`（四个槽 +
tint 分支）、`normalize.ts`（贴图字段校验 + 材质引用查表，未知 id 降级成 `TEX_MISSING`）。
`buildScene.counts.textures`、`stats.textures`、`describe().capabilities.textures` 一并接上。
测试 `test/textures.mjs` 9 条，每条对应上面一条口径。

**示例侧**：`loadGlb` 把 GLB 的贴图登记成 `ir.textures`（只给 `source`，一个属性都不覆盖），
并把每个 primitive 的材质原样转成 IR 描述符；沙发的 6 个槽用 `materials: ['file']` 直接吃原贴图。
四机位重拍后人审：布纹、缝线、框体明暗都对。

### M3-1 高频变换通道 ✅ 已完成

- `HomeRenderer.setTransforms([{id, matrix}])`：只写已有 Mesh 的 matrix，
  不增删对象、不重编译材质；`beginInteractive()` / `endInteractive()` 包住拖动过程，
  结束时重新贴合阴影相机
- `BuiltScene` 保存 id→Mesh 与 id→fix，坏 id / 坏矩阵只写 warning，不抛异常
- `stats.rebuilds` 计数；拖动测试断言前后不变（验收 #10）
- 示例页自己用隐形盒拾取并算平面拖动，库不知道谁在拖——符合"调用者拥有交互"的边界
- `overlay` 挂载点：库把 Group 挂在渲染场景里，调用者往里放自己的对象
  （选中线框、标注）。库只负责挂载与渲染，不读不改不 dispose；
  不进 stats.meshes，但会计入 draw call；不参与包围盒与阴影拟合
- 剩余：`setSelection`（已取消，见 M3-1 说明）；`overrides` 见 M3-4。
- **`setSelection` / `setHover` 不做**（用户 2026-11-27 拍板，长期有效）：描边、悬停高亮
  全部由调用者经 `overlay` 自绘。库只提供挂载点与渲染，不判断"什么被选中"，也不提供
  描边形状/粗细/颜色的配置面 —— 一旦做了，就要跟着业务语义（单选/多选/框选）一起长

### M2-6 程序化玻璃 ✅ 已完成

`base: 'glass'`（别名 `pane`，不用 `window` —— 会撞 import-safety 里"源码不许出现宿主标识"那条）。

**不是** three 的 `transmission`，两条路的区别写在架构 §8.6.1：

| | transmission | 程序化（本库） |
|---|---|---|
| 实现 | three 把整个场景再渲一遍到半分辨率纹理，按 IOR 偏移采样 | `transparent` 混合 + 菲涅耳 alpha + IBL 反射 |
| 代价 | 固定 +1 遍全场景，只要有一块玻璃就付 | 只有该物件自身的填充 |
| 折射位移 | 有 | 无（平窗玻璃看不出；磨砂反而要"糊"） |
| 彩色阴影 / 叠层 | 不支持 / 互相看不见 | 同样不支持（玻璃不投影） |

四个参数走基底通道（`patch({op:'materialParams'})` 与换 colors 一样生效）：
**反射强度 / 磨砂 / 边缘青绿 / 正面不透**。

实现要点：

- 材质：`transparent` + `depthWrite:false` + `DoubleSide` + `envMapIntensity 1.6`。
  这是"基底决定材质类"的**唯一一处**，其余基底都只在 shader 里做文章。
- shader：在 `normal_fragment_maps` 之后按 Schlick 算菲涅耳，且**带 F0 = 0.04**
  （真实玻璃正面的反射率；少了这 4%，正视角下玻璃会彻底"消失"）；
  背面 alpha 减半（双面不该把两个界面叠两次）；漫反射压到 0.55
  （不压的话 IBL 环境漫反射会把它糊成一块白塑料）。
- **不投影**：材质打 `userData.h3dNoShadow`，buildScene 与 patch 都会把 castShadow 关掉；
  同时把"IR 意愿"（`h3dCastShadow`）与"材质否决"（`h3dMatNoShadow`）分开记，
  换回木头能恢复投影。
- **不进实例组**：transparent 必须按距离排序，组内排不了。

已知限制（写进调用者文档）：屏幕空间 AO 不区分透明，玻璃下方会轻微压暗；
两块同深度的玻璃之间没有稳定排序保证。

### M2-5 管线默认值调整 ✅ 已完成

- **景深（`dofOn`）默认关闭**（2026-11-27 拍板）：和雾同理，它是最贵的几项之一、
  也是纯气氛项，不该"调用者什么都没说就替他开"。想要的人在 `setPipeline` 里显式打开。
- 顺带核对：`describe()` 里 `pipeline.dofOn` 的 `def` 读的是运行时值，所以面板上的
  勾选状态会自动跟着变，不用改 schema。

### M3-3 实例化通道 ✅ 已完成

同一套几何 + 同一整套槽位材质 + 同样的阴影标志 → 合进一个 `InstancedMesh`，
draw call 从 N 降到 1（多槽几何是"每组一次"，不是每物件一次）。

**规则**：

- 分组在 `buildScene` 里先算完再建对象：凑不齐 2 件的组仍用普通 `Mesh`（包一层只多一次间接）；
- **半透明件不进组**（必须按距离排序）、**不可见件不进组**（组内没法单独隐藏）；
- `setTransforms` 写实例：`setMatrixAt(index)` + `instanceMatrix.needsUpdate`，不动场景拓扑；
- `patch` 只影响一件时**拆组**：组内用最后一个实例补位（只改 `count` 与 `instanceMatrix`），
  该件变成独立 Mesh；组空了就把 `InstancedMesh` 从场景摘掉；
- 实例的包围盒不随矩阵自动更新 → `frustumCulled = false`，并在建好后算一次
  `computeBoundingBox()` 供阴影相机贴合；
- `stats` 新增 `items` / `instances` / `groups`；`counts` 改成 live getter，
  拆组之后数字立刻是新的（快照式的 counts 会一直报拆组前的数，那是最容易骗到调用者的谎报）。

**示例实测（showroom 四机位，1280×720）**：物件 33 → mesh 17（实例组 3 个、17 件进组），
draw call 81 → 61，**四机位与实例化前逐像素几乎一致**（mean ≤ 0.0002，最大差 1~2 LSB）。

**没做（留到 M3-4 / M4）**：组键含颜色与粗糙度，所以逐实例覆盖还没走 `instanceColor` / `aSurf`；
拆组不池化（不预留 `2N` 容量），量到抖动再补。

### M3-4 setOverrides 逐实例参数 ✅ 已完成

`setOverrides([{ id, params: { color?, roughness?, metalness? } }])`：写 `instanceColor` 与
自定义 `aSurf` 属性，**不拆组、不重建、不重编译**。语义是"整件"——一个实例只有一个颜色。

**组键按维度瘦身**：能不能走属性，是逐维度判断的：

| 维度 | 从组键里摘出的条件 |
|---|---|
| 颜色 | 这一件各槽颜色相同，且不是 `tint:'replace'` |
| 粗糙度 | 各槽相同，且材质**没有**程序化基底/拼缝/细节（有基底时 `roughnessFactor` 由基底直接写，材质上的值不参与） |
| 金属度 | 各槽相同 |

摘出的维度：材质里那项中性化（白 / 1 / 1），真实值逐实例给；没摘出的维度：数值写进组键。
材质按中性化组合缓存（`ic-m:` 这类前缀），同一个描述符在不同用法下是不同的材质实例。

**两个连带影响**：

- `patch({op:'materialParams'})` 只改这三项、且对应维度可走属性时，**不再拆组**（滑杆实时拖的前提），
  否则照旧拆组；
- 拆组时把逐实例值烤回新的独占材质，摘完的样子和摘之前一致（测试覆盖）。
- `makePrivateMaterials()`：拆组 / 独立化时按物件自己的槽位描述符重建材质。
  这条同时修掉上一个版本的一个真 bug —— 拆出来的 Mesh 还在用**组里那个共享材质**，
  于是"调一件的参数"会顺着它把同组其他件一起改掉。

**踩到的坑（值得单列）**：`aSurf` 一开始用 three 的 `USE_INSTANCING` 作开关，结果
**顶点侧生效、片元侧整段被跳过** —— 那个 define 只在顶点着色器前缀里定义。
表现是"金属度全变 1"，墙和金属件整体变暗，很不容易联想到是宏没定义。改用自有 `H3D_INSTANCED`。
（定位靠四机位像素比对：0.036 的均值差、20% 像素超阈值，肉眼却只像"暗了一点"。）

**实测**：showroom 四机位与 M3-3 版本**逐像素一致**（mean 0，max 1 LSB）；
逐实例覆盖不改变 `stats.meshes`／`groups`（不拆组）。

**示例侧用法**：卡片顶部「整件」区（颜色 / 粗糙度 / 金属度 + 还原）。落这一块时踩到两条边界，
都直接反映在 UI 上而不是藏在注释里：①有程序化基底的件不开放粗糙度（基底自己写 `roughnessFactor`）；
②库没有"撤销覆盖"（写的是实例属性，清不掉），所以「还原」是"把改动前的原值再覆盖回去"。

### M3-2 patch 通道 ✅ 已完成

- `patch([{op:'materials', id, slots}])`：按槽位换材质，`undefined` = 不动，
  `null` = 默认中性材质。描述符走 `normalizeMaterial`，与 setScene 同一套校验。
  按 (物件#槽位#描述符) 缓存，来回切不重复建；旧材质不立即释放（共享），
  统一在 setScene/dispose 清。
- `patch([{op:'materialParams', id, slot, params}])`：**只写 uniform**，不换材质、
  不重编译 —— 材质滑杆能实时拖的前提。
- `patch([{op:'visible', id, visible}])`。
- `describe()` 补 `baseParams`：每个基底的默认尺寸/配色/参数/凹凸、参数中文名、
  建议范围。调用者据此生成材质编辑器，不用自己抄一份表。
- 测试 38/38。示例侧对应 `tools/material-check.mjs`。

## M4 管线与画质档位（进行中）

### M4-1 setQuality 能力化参数集 ✅ 已完成

> **后续收敛**：三个入口（`setPipeline` / `setQuality` / `setEnv`）已经合并成一个
> `setRender(patch)`，参数名不再带 `pipeline.` / `quality.` 前缀；本节里的旧名字只作历史记录。
> **`shadowLights` 也已废弃**：投影改成逐灯 `shadow`（`setLights` / 光源详情卡），
> 本节里关于"全局预算"的记录仅作历史。现行契约见 [render-params.md](./render-params.md)。

```ts
setQuality({
  // 画质预算（不碰 composer）
  dprCap, shadowSize, shadowLights, shadowDistance, castShadowMinHeight, shadowUpdateHz,
  // 管线键（转交 setPipeline，uniform 即时 / 开关与缓冲尺寸重建）
  aoScale, aoStrength, fogScale, bloom, bloomOn, fogOn, dof*, msaa, gradeOn,
})
```

**明确不做 `'high' | 'low'` 枚举**：不同低端设备的瓶颈不一样（有的怕填充率、有的怕顶点、
有的怕后期 pass），枚举总有一头不合适。库只暴露"能省什么、省到多少"，换不换由调用者按实测决定，
库**永不自动降档**。

七条参数的落点：

| 键 | 落到哪 | 代价 |
|---|---|---|
| `msaa` | composer 主缓冲的 `samples`（0/2/4） | 重建 render target（归 pipeline 拓扑键） |
| `dprCap` | `renderer.setPixelRatio(min(dpr, cap))` | 一次缓冲重分配；高分屏上这是填充率第一杀手 |
| `shadowSize` | **方向光用这个值**（升降都生效），聚光只做上限 `min(1024, 值)`；向下取 2 的幂 | 重建阴影贴图 |
| `shadowLights` | 按 IR 顺序保留前 N 盏投影灯（上限 2） | 每盏 = 一趟全场景 pass |
| `shadowDistance` | 逐帧按相机距离关 `castShadow` | O(物件数)，一次矩阵平移读取 |
| `castShadowMinHeight` | 低于该高度的物件不投影 | 一次 traverse |
| `shadowUpdateHz` | `shadowMap.autoUpdate=false` + 累积 dt 触发 | 影子慢半拍，成本 1/4 |

**几个必须记住的点**：

- `msaa` 不走 `WebGLRenderer({antialias:true})`：那个创建后改不了，而且开了它 three 会**绕过**
  composer 的离屏缓冲，后期链白做。走 composer 的 `samples` 才能既抗锯齿又保住 AO/雾/景深。
- `shadowSize` 对**方向光**是目标值（升也生效），对聚光只是上限。早先写成"一律取
  `min(基准, 值)`"，而太阳基准就是 2048 —— 调 4096 完全不生效，面板给了选项却没反应。
  另外仍向下取 2 的幂（写 3000 的人要的是"别超过 3000"，round 会抬到 4096）。
  实测 2048 → 4096 只有影子边缘一个像素内的过渡变化（0.165% 像素可见），代价是 4 倍显存：
  2048 已接近这个尺度的性价比拐点，4096 主要给大户型（阴影相机覆盖 > 25m）。
- `shadowLights` 默认 **2**（不是架构初稿写的 1）：参考场景是 sun + spot 各一盏，
  默认 1 会直接把室内主光的影子摘掉 —— 那是改画面，不是降档。
- 值一律 clamp 并**如实告警**（`QUALITY_CLAMPED` / `QUALITY_SNAPPED` / `QUALITY_BAD_VALUE` /
  `QUALITY_UNKNOWN_KEY`）。假告警也算 bug：范围内但非 2 的幂时只报 `SNAPPED`，不报 `CLAMPED`。
- 换场景（`setScene`）后重落一遍档位，否则"换个户型就悄悄回到默认画质"。

### M4-2 帧时间统计（半个）✅ 已完成

`stats.frame = { last, p50, p95, max, samples }`：`render()` 的壁钟耗时，窗口 120 帧。

**它只量库自己那一段**（JS 提交，不含 vsync 等待与 GPU 真正画完）—— 库没有 raf，也不该假装有。
端到端帧率要调用者量自己 raf 的间隔，示例页两者都显示（HUD 里"帧 p95"是 raf 间隔，
"库内"是 `stats.frame.p95`）。

`stats.drawCalls` 是**这一帧**的实际数量：开了 `shadowUpdateHz` 之后它会随帧波动
（没跑 shadow pass 的那帧更少）。这是诚实的行为，但拿它做预算判断要取一段时间的最大值。

### M4-3 灯通道：`{ type:'spot', intensity:0 }` 就是"现在关着的灯" ✅ 已完成

三条口径（用户拍板）：

1. **关灯写强度 0，不写可见性**。`{ type:'spot', intensity:0 }` 在 IR 里就是"这盏灯现在关着"：
   槽位仍占着那一路灯，开灯只改一个 uniform。`visible:false` / 删槽位等于"少一盏灯"，
   `NUM_*_LIGHTS` 变了要全场景重编译（200ms+），表现成"点一下开灯卡一下"。
2. **类型 / 投影 / 数量在 `setScene` 定死**，运行时只改数值。`setLights` 里出现 `type` / `shadow`
   不静默忽略，报 `LIGHT_FIXED_AT_SCENE` 并说清"关灯请用 intensity:0"。
3. **零强度的灯把阴影贴图冻住**（`light.shadow.autoUpdate = false`）：它不投影，
   也不该在每次 shadow pass 里再画一遍。开灯时解冻并 `needsUpdate = true` 补画一次。
   这一手只在单盏灯上生效，不动 `castShadow`，所以**不改 define、不重编译**。

接口：`setLights({ slots:[{ id?, slot?, intensity?, color?, dir?, pos?, rot?, size?, distance?, decay?, angle?, penumbra?, shadow? }], shadowFocus? })`，
按 `id` 或槽位下标寻址（不走"场景里第几盏灯"，那会被 three 自己的 target 对象错位）。
**推荐给 `id`**：增删灯、往中间插物件都会让下标漂移；id 找不到时库直接告警失败，不会退回下标改错灯。`rot` 是弧度：
spot 给 `[rx,ry]`（无 Z 滚转，局部 -Z 先绕 X 再绕 Y），area 给 `[rx,ry,rz]`（三轴 YXZ）；
`size` 只有面光有（宽高，米）。聚光的 `target` 现在只是由 `rot` 派生的内部对象，不再是控制手柄。太阳改了会同步管线里的
雾色与光轴（`Pipeline.setSun`，几个 uniform）。

**emissive 覆盖也补上了**（灯具的另一半）：`patch({ op:'materialParams', params:{ emissive:{ color, intensity } } })`
写 `emissive` / `emissiveIntensity`，不重编译，强度可以 > 1（中间缓冲是 HalfFloat）。
逐实例 `aGlow`（一排同款筒灯逐个亮、不拆组）仍没做：灯具基本都是独件，先不背那条 attribute 通道。

**测试**：`test/lights.mjs` 9 条 + `test/patch.mjs` 补 2 条（自发光开关、坏值不流进 uniform）。

### M4 验收实测（showroom，1280×720，真 GPU）

| 档位 | raf p50 / p95 | 库内 p95 | draw call |
|---|---|---|---|
| 默认 | 16.7 / 16.9 ms | 3.4 ms | 61 |
| `?q=low`（dprCap 1 / aoScale .35 / shadow 1024 / 15Hz） | 16.7 / 17.1 ms | 2.5 ms | 35~61（多数帧不跑 shadow pass） |

两档都贴住 60Hz 的 vsync 周期（max 17.9 / 19.4ms，**没有一帧掉到 33ms**），
即"浏览态 p95 ≤ 16.7ms"这条达标。低档在这台机器上没换来帧率（本来就满帧），
换来的是 draw call 与显存 —— 这正是"档位不是给这台机器用的"。

### M4-4 帧耗时分段 + FPS ✅ 已完成

`stats.segments`：库内提交按 pass 分段（shadow/scene/ao/fog/composite/bloom/grade/output/resize），
每段 last/p50/p95/max/samples；GPU 列走 `EXT_disjoint_timer_query_webgl2`（能力探测），
整帧 GPU 由"按帧台账"求和（查询不许嵌套）。示例页 HUD 加 fps（即时/均值/p95/掉帧），
左面板加「性能分段」占比条；`perf:check` 加**同帧守恒**断言（last 上各段之和 ≈ 外框）。

三个实测教训（都进了 architecture.md §8.7）：分段之和 ≠ raf 间隔；p50 不能相加（帧子集不同）；
quad pass 会进 shadowMap.render，必须按 `lights.length` 过滤，否则 18 个 0 淹掉真实值。

**开关**：`setStats({ enabled, gpu })` —— **统计默认关闭**（enabled 开 CPU 全套；
gpu=false 只停 GPU 查询）；期望值活过管线重建。

## M5 内置材质参数 ✅（2026-11-30 落地）

### M5-1 按六类基底组织的参数面板 + IR 扩展 ✅ 已完成

**已实现**，唯一权威来源：[`architecture.md` §8.8](architecture.md)。
落地内容：
- **材质目录迁移**：`legacy/scene.html` 的 14 套程序化内核（木 1 / 石 5 / 织物 7 / 涂料 2）
  全部搬进库的 GPU 实现（`materials/surface/bases.ts`），带限策略与既有基底一致；
  加上平涂墙 / 白灰墙 / 深色木器 / 金属 / 玻璃，共 29 个内建材质 + 兼容别名。
  内核自带的工艺参数（年轮数等）收进基底内部，**不进**对外参数面。
- **参数面**：`materials/params.ts` 把 §8.8 的 27 项 × 六类「有/无」矩阵搬成数据，
  `describe().materialParams` 按基底类别裁剪，`materialParamMatrix` 给矩阵本体。
- **IR**：`pbr.{clearcoat,clearcoatRoughness,sheen,sheenColor,sheenRoughness,anisotropy,
  anisotropyRotation,specularIntensity,specularColor,transmission,thickness,attenuationColor,
  ior,textureScale,textureRotation}`、`material.unevenness`、`material.overlay`。
  物理属性只声明了才升级成 `MeshPhysicalMaterial`。
- **运行时**：`patch({op:'materialParams'})` 支持全部新参数 —— uniform / 材质属性，
  不重建场景；跨 0 的宏（clearcoat/sheen/anisotropy/transmission/specular）标 `recompile`。
- **纹样层**：`pattern` 扩成 plank/tile/stripe/checker，并在有基底时常驻
  （`uPatAmt=0` 不生效），换纹样只写 uniform。
- **示例**：showroom 的材质编辑器改成**完全由 `describe().materialParams` 驱动**，
  不再暴露内核工艺参数；`npm run material:check` 通过。
- **测试**：`test/material-params.mjs`（矩阵、IR 落点、物理类升级、patch 不重建）。

原始规划（保留作对照）：

- 六类基底 `木 / 石 / 金属 / 织物 / 涂料 / 透明`，27 项参数按「有/无」矩阵暴露；
  变量名（`baseColor` / `metallic` / `unevennessNormalTexture*` / `overlayTexture*` /
  `clearcoat` / `sheen` / `anisotropy` / `transmission`…）会进调用者的场景 JSON，
  **冻结前过调用者确认，冻结后不改名**。
- 直接映射 `MeshPhysicalMaterial` 的项 = uniform 即时生效；换 `overlayTexture` 触发重编译
  （走现有 `affects:'recompile'` 分类）。
- `transmission/thickness/attenuationColor/ior` 必须显式 opt-in：启用即接受 §8.6.1 的
  代价（+1 遍全场景、无彩色阴影、叠层互不可见）；默认玻璃仍走程序化 `base:'glass'`。
- `unevennessNormalTexture*` 就是 §8.1 的 detail/bump 层的产品化命名（别名，不是新层）；
  `overlayTexture*` 是新增的第三层（UV 空间纹样叠层）。
- 按基底裁剪走 `describe().materialParams` 的 schema 过滤，矩阵进库不进 UI。

## 仓库结构约定

```
src/
  index.ts        # 唯一出口，零副作用
  core/           # HomeRenderer 主体、帧循环、dispose
  ir/             # 类型、校验、normalize（units / up）
  build/          # IR → 场景：几何、合批、实例组
  materials/      # 材质工厂、描述符 hash、注入、锚点自检
  pipeline/       # composer、AO/雾/辉光/调色/DOF、MSAA、阴影
  query/          # getBounds / stats / describe
  util/           # 数学、噪声（零 three 依赖）
docs/
```

> **基线、示例页面、截图工具都在配套仓库** `3d-home-renderer-example`（同目录）。
> 本仓库不放 `dev/`：库本身不产生界面，测试装置必须能独立运行、独立回归。

**硬约束**：`src/` 里除 `import * as THREE from 'three'` 外，不得出现 `document` / `window` / DOM 查询。UI 与调试面板只能出现在示例仓库。

---

## 验收清单索引

34 条验收在 [`architecture.md`](architecture.md) 第 11 章，分 8 组：

| 组 | 范围 | 在哪 |
|---|---|---|
| A | 契约与接口（7 条） | M1–M3 |
| B | 性能（5 条） | M3–M4 |
| C | 视觉（4 条） | M1–M3 |
| D | 资源与稳定性（4 条） | M5 |
| E | 数据健壮性（4 条） | M1–M2 |
| F | 版本与依赖（3 条） | M1 |
| G | 光照（4 条） | M4 |
| H | 动画（3 条） | M3 |

---

## 需要调用者提供的（M1 不需要，M2 起逐渐需要）

1. 一个**真实户型 + 真实素材**样例（glb）：现在只有基准场景那一个房间，用它做对齐够，但验证不了 UV / 材质 / 尺寸的通用性
2. 他们的**材质描述符形态**（是 glTF 直读，还是自有"材质库 ID + 参数覆盖"体系）
3. 动画素材（窗帘布褶一类）能否提供一份；**人物/骨骼不做**（v1 无角色，留 v2）

> three 版本已定：**0.187.0**（不再等调用者确认；他们要跟随就自己升，库不跟着动）。

## 风险登记

见 [`architecture.md`](architecture.md) 第 10 章（9 条已接受的风险 + 2 条脆弱点）。
