# 路线图

## 当前状态

- 架构方案 **v1.2 已闭合**（见 [`architecture.md`](architecture.md)）
- 代码：**尚未开始**
- 下一步：**M1**

## 里程碑总览

| 里程碑 | 内容 | 验收 |
|---|---|---|
| **M1** | 骨架 + IR + `setScene`（只做静态场景，材质先简化） | 用现有房间当样例，跑出**与 demo 逐像素一致**（mean diff ≤ 0.02） |
| **M2** | 材质系统：`base` / `map` / `overlays` / `pbr` + `describe()` | 场景 A 材质全对；参数面板能由 schema 自动生成 |
| **M3** | 实例化 + 非实例化通道（含骨骼件收养）+ `patch` / `setOverrides` / `setTransforms` + 交互提示 | 拖动零重建、draw call ≤200、人物动画正常 |
| **M4** | 管线：AO / 雾 / 辉光 / 调色 / 抗锯齿 + `setQuality` + 光照（灯槽 / IBL） | 浏览态 p95 ≤ 16.7ms |
| **M5** | 生命周期 + context lost + `warmup` + `setCachePolicy` | 切换 20 个户型不涨、context 恢复不黑 |
| **M6** | 契约测试套件（34 条） | 全绿 |

> M1 是整条链的地基：它唯一的目标是**证明抽象没走歪**。这一步不通过，后面所有工作都建在流沙上。

---

## M1 拆解

### M1-0 基准固化

把"对齐"变成可重复执行的命令，先于一切代码。

- 用现有 demo 导出固定视角截图：隐藏 UI、固定相机位置/朝向、固定画布尺寸与 DPR、固定时间（浮尘相位要可控）
- 写一个像素比对脚本（puppeteer 截图 + 逐像素均值/最大值），输出 diff 图
- 产出：`dev/baseline/*.png`、`dev/compare.mjs`

**验收**：同一份代码连跑两次，diff = 0（证明截图本身是确定的）。

### M1-1 工程骨架

- `package.json`：`"type":"module"`、`sideEffects:false`、`exports`、`peerDependencies.three` **精确版本**
- TS + Vite lib 构建（同时出 ESM 与 `.d.ts`）
- `src/index.ts` 只做一件事：导出 `HomeRenderer`

**验收**：`import` 之后不建 renderer、不读 DOM、不写全局（对应验收 #1）。

### M1-2 IR 定义与校验

- 类型定义（`assets` / `materials` / `textures` / `items` / `lights` / `env`）
- `normalize(ir)`：`units:'mm'` ×0.001、`up:'z'` 转 Y-up、矩阵归一、缺省字段补默认
- 校验失败一律写 `warnings`，不抛异常（对应验收 #5）

**验收**：mm + Z-up 的 IR 与 m + Y-up 的 IR 得到相同内部表示（验收 #21 的前置）。

### M1-3 把 demo 房间转成 IR

**M1 里最费人工的一步。** demo 的房间是硬编码的 `box(...)` / `boxWall(...)` 调用，要一次性转成 JSON。

- 壳体（墙/地/顶/窗洞/窗框）→ `items`，`dynamic:false`
- 家具（13 件）→ `items`，`dynamic:true`
- 材质 → 描述符（M1 只映射 PBR 部分，程序化 `base` 先填 `'generic'`）
- 灯 → 五个固定槽位：`hemi` / `sun` / `spot(落地灯)` / `area(窗)` / `point(补光)`
- env → 沿用 demo 那张 canvas 等距柱状图，先原样搬过来

**产出**：`dev/examples/room-study.ir.json`

> 注意：**不要把这五盏灯压成"一盏太阳 + 环境"**。像素对齐对光照非常敏感，压扁了会差得莫名。

### M1-4 静态壳构建与合批

- IR → 几何、按「材质 + 4m 空间块」合批
- 家具 M1 先每件一个 mesh（实例化留到 M3）
- 单位/轴向在入口转一次，内部只用米 + Y-up

**验收**：draw call 与 demo 同量级（±20%）；隐藏 UI 同视角，几何轮廓与 demo 重合。

### M1-5 材质（简化版）

- 只做 glTF PBR 一对一映射：color / roughness / metalness / normal / emissive / alpha / doubleSided
- 程序化 `base`、`overlays`、`bump`、`macro` **M1 不做**，全部走 `base:'generic'`
- 色彩空间由库强制（base/emissive → sRGB，normal/orm → linear）

**验收**：光照方向、强度、色彩倾向与 demo 一致；允许"没有程序化细节"的差异。

### M1-6 管线照搬

- `EffectComposer` + RenderPass，AO（半分辨率）、体积雾（1/4）、辉光、调色、DOF、MSAA
- 参数从 demo 原样抄，`setQuality` 先只做内部默认值（不做 UI）
- 阴影：方向光 2048，按焦点拟合

**验收**：画面结构（明暗分布、雾的浓度、辉光范围）与 demo 一致。

### M1-7 对齐与归因

- 跑像素比对，mean diff ≤ 0.02
- 差异超过阈值的区域要**逐个归因**：材质差异 / 管线参数 / 浮尘时序 / 合批顺序
- 归因结果写进 `docs/alignment-report.md`

**验收**：34 条里的 #13（迁移对齐）通过。

### M1 明确不做

实例化、程序化材质、叠加层、骨骼、拾取、选中描边、`patch`、`setOverrides`、`setCachePolicy`、`warmup`。

范围一旦蔓延，M1 就永远做不完。

---

## 仓库结构约定

```
src/
  index.ts        # 唯一出口，零副作用
  core/           # HomeRenderer 主体、帧循环、dispose
  ir/             # 类型、校验、normalize（units / up）
  build/          # IR → 场景：几何、合批、实例组、骨骼收养
  materials/      # 材质工厂、描述符 hash、注入、锚点自检
  pipeline/       # composer、AO/雾/辉光/调色/DOF、MSAA、阴影
  query/          # getBounds / stats / describe
  util/           # 数学、噪声（零 three 依赖）
dev/              # 只在本仓库存在，不进发布产物
  baseline/       # 基准截图
  examples/       # 示例 IR
docs/
```

**硬约束**：`src/` 里除 `import * as THREE from 'three'` 外，不得出现 `document` / `window` / DOM 查询。UI 与调试面板只能出现在 `dev/`。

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

## 需要宿主提供的（M1 不需要，M2 起逐渐需要）

1. 一个**真实户型 + 真实素材**样例（glb）：现在只有 demo 那个房间，用它做基准够，但验证不了 UV / 材质 / 尺寸的通用性
2. 宿主当前的 **three 版本号**（决定 peerDependency 锁哪个版本、chunk 锚点清单）
3. 他们的**材质描述符形态**（是 glTF 直读，还是自有"材质库 ID + 参数覆盖"体系）
4. 动画素材（人物 / 窗帘）能否提供一份，用来验 M3 的骨骼通道

## 风险登记

见 [`architecture.md`](architecture.md) 第 10 章（9 条已接受的风险 + 2 条脆弱点）。
