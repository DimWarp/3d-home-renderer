# 3D Home Renderer

> **把世界画成像素，其余的都归你。**

家装三维软件的**纯渲染库**。调用者负责世界状态、交互、动画资源与节点树；库负责按 `render(dt)` 推进已声明的播放状态，并把「一份场景快照 + 一串变更」画成像素。

| 项 | 值 |
|---|---|
| 状态 | 方案闭合（v1.4）；**M1 已完成，M2 材质进行中**（基底 + 木材 + 世界空间颗粒已落地） |
| 技术栈 | three.js **0.187.0**（精确锁定，`peerDependency`） |
| 交付形态 | ESM + `.d.ts`，import 零副作用，不 export 任何 three 对象 |
| 集成面 | 1 个构造 + 一组通道方法（`setScene` / `setTransforms` / `setLights` / `setRender` / `setAnimations` / `patch` / `setOverrides` …）+ 只读查询 |
| 输入 | 只支持 glTF（调用者加载后传 `BufferGeometry` / `Texture`） |

## 三条边界原则

| 原则 | 含义 |
|---|---|
| **数据归调用者** | 世界状态、选中态、撤销栈、碰撞规则全在调用者 |
| **表现归库** | 把 id 集合画成高亮，把矩阵画成几何，把场景画成像素 |
| **证据库出、判断调用者做** | 只提供 `getBounds` / `stats` 这类只读查询，不据此改内部状态 |

一句话：**渲染层永远不知道"编辑模式"这个概念。**

## 文档

| 文件 | 内容 |
|---|---|
| [`docs/architecture.md`](docs/architecture.md) | 架构方案 v1.2：边界、IR、接口、材质（含 §8.8 内置材质参数·v2 规格已定）、光照、性能、生命周期、**34 条验收清单** |
| [`docs/roadmap.md`](docs/roadmap.md) | 里程碑 M1–M6、当前进度、M1 拆解、M5 内置材质参数（规划）、仓库结构约定 |
| 配套仓库 `3d-home-renderer-example` | 示例工程 + 人审材料来源：固定机位截图、并排比对、集成示范 |

## 动画接入

- `IRAsset.clips: { key, clip, name? }[]`：资产级 clip 定义，`key` 是稳定 id，`clip` 是 three 的 `AnimationClip`；库不解析 GLB。
- `IRItem.animationRoot: Object3D`：**每件独立**的节点树根（调用者 clone 后挂到 `renderer.actors`）。库只借引用推进，不读结构、不 dispose。
- `IRItem.animation: { clips: [{ clip, on, loop }], speed?, time? }`：播放状态；只存引用，不存采样矩阵。
- 运行时用 `setAnimations([...])` 改状态；`render(dt)` 统一推进 mixer；`describe().animations` 给 UI 列片段；`renderer.animations` 读回状态。
- `on` 是**目标状态**，对应界面上的「播放 / 停止」：`on:true` 时没在播就从 0 起播、正在播则保持进度；`on:false` 停止并归零，再播从头来。`loop:false` 的片段播完停在末帧（clamp），仍保持 `on`，`status().clips[].playing` 会变成 false；播放同物件的另一条片段前，调用者应把其它条置 false（它们通常驱动同一棵节点树）。
- clip 集合在 `setScene` 时定死（与灯同理）；`render(0)` 冻结时间轴，用于出图与回归。

## 渲染参数（`describe().sections`）

管线与画质参数**不只报值和代价，也报"面板该怎么摆"**：

```js
renderer.describe().sections
// → [{ key:'ao', label:'环境光遮蔽', toggle:{ key:'pipeline.aoStrength', off:0 } }, … ]
renderer.describe().params.find(p => p.key === 'pipeline.aoRadius').section  // → 'ao'
```

- `bucket` 是第一层大桶（成像 / 光照与阴影 / 后处理 / 分辨率），`section` 是第二层折叠块；
  参数名**不带前缀**，就是 `setRender` 的键。按 `group`
  分只能得到"管线 / 画质"两个筐，AO 半径会和阴影预算挤在一起。
- `toggle` 由库定义"哪个参数算这一节的总开关、什么值代表关"：bool 型 `off:false`，
  强度型 `off:0`（AO 强度 0 = 摘掉 pass，投影灯预算 0 = 所有灯不投影）。
  「分辨率与抗锯齿」没有 toggle —— 画面总得渲，没有"把分辨率关掉"这回事。
- 七节顺序即面板顺序：环境光遮蔽 → 阴影 → 辉光 → 雾与光轴 → 景深 → 调色 → 分辨率与抗锯齿。

## 内置材质与可调参数

材质目录**从参考场景 `legacy/scene.html` 迁入**（2026-11-30），共 29 个内建材质：

| 类 | 材质 |
|---|---|
| 木 | `oak` 蜜色橡木 · `whiteoak` 白橡木 · `walnut` 胡桃木 · `smoked` 烟熏橡木 · `ash` 黑梣木 · `darkwood` 深色木器 |
| 石 | `concrete` 混凝土 · `terrazzo` 水磨石 · `travertine` 洞石 · `marble` 大理石 · `slate` 板岩 |
| 织物 | `linen` 亚麻 · `wool` 灰羊毛 · `boucle` 圈绒 · `rust` 锈红羊毛 · `knit` 燕麦针织 · `velvet` 藏青丝绒 · `ochre` 赭黄丝绒 · `leather` 干邑皮革 · `felt` 炭灰毛毡 · `rug` 短绒地毯 |
| 涂料 | `paint` 乳胶漆 · `chalk` 白灰墙 · `limewash` 石灰洗 · `clay` 陶土 · `plaster` 石膏灰泥 |
| 金属 / 透明 | `metal` · `glass` |
| 兜底 | `generic`（只有颗粒，给"调用者自己带贴图/纯色"用） |

每个内置材质**能调什么**由 [`docs/architecture.md` §8.8](docs/architecture.md) 的六类 × 29 项
「有/无」矩阵决定，由库自己报出来（调用者不要抄表）：

```js
renderer.describe().materialParams.oak   // → [{ key:'material.clearcoat', label:'清漆', … }, …]
renderer.describe().materialParams.boucle // → 没有 clearcoat（织物不清漆）
```

- 参数面按类别裁剪：木有柔光/清漆、金属有金属度与各向异性、透明只有透射四项（没有贴图旋转）。
- `patch({ op:'materialParams', params:{ clearcoat:0.4, overlayTexture:'stripe' } })` 只写
  uniform / 材质属性；`affects:'recompile'` 的项（清漆、柔光、各向异性、透射跨 0）才重编译。
- `describe().baseParams` 里的 `params/labels/ranges` 是**内核内部**工艺参数
  （年轮数、扭曲、导管孔……），不是对外旋钮。
- **基底是烘焙成贴图的**（GPU 离屏渲染，512² + mipmap + aniso 8）：远处不再有摩尔纹/锯齿，
  每像素成本从"几十次 hash"降到"两次采样"；颜色/粗糙度/清漆/凹凸/缩放仍是 uniform，
  改了就生效。首次用到某块料时烤一次并缓存（`内核|colors|params|seed|bump`），
  换基底或改 `surface.size` 才重烤。没有 `WebGLRenderer`（node 单测）时退回解析式。
  细节口径见 `docs/architecture.md` §8.1.1。

## 环境与时间

- `setLights({ slots })` 改灯：太阳/月亮的 `dir`（方位角/仰角）、`color`、`intensity`；灯的数量与类型在 `setScene` 定死。
- `setRender({ exposure, toneMapping, background, environment, ... })` 改"画面底子"：色调映射曲线、曝光、背景（纯色 / 跟随环境图 / 贴图 / 程序化天空）、环境图与其强度。同样只写 uniform，可每帧调。- `getRenderState()` / `setRenderState(s)` 是同一批参数的快照：每次现算（不缓存），坏值与未知键逐项跳过并告警。完整清单见 `docs/render-params.md`。
- 两条要一起用：只压灯不压环境，会得到"太阳落山了屋里还是白天"的假夜景。`renderer.env` 读回当前底子。
- 换环境图（`setRender({ environment })`）会重烘一次环境贴图（几十毫秒，只一次）；背景天空不烘，所以可以随时刻随便重算。
- "几点钟该是什么颜色/多亮"是业务语义，库里不写死；示例页的曲线在 `pages/mood.js`。

## 叠加层（overlay）

`renderer.overlay` 不是场景子节点：主链输出到画布之后，库清掉深度再单独画一遍。
所以里面的东西**不被场景几何遮挡**，也不吃 AO / 雾 / 辉光 / 调色。

- 要"只被自身遮挡"（选中框的常见诉求）：自己放一个 `colorWrite:false` 的同几何深度代理，
  `renderOrder` 比线框小；不要用 AABB 顶替，会和框共面产生 z-fighting。
- 换场景不用挪：它不属于任何场景，`setScene` 碰不到它，旧内容要调用者自己清。
- 不参与包围盒与阴影相机拟合，会计进 `stats.drawCalls`（`renderer.info` 是全局计数）。

## 命名与约定

包名必须以 3d-home 开头，但**标识符不能以数字开头**，所以代码里另有前缀：

| 用途 | 名字 |
|---|---|
| npm 包 | `3d-home-renderer` |
| 默认导出类 | `HomeRenderer` |
| UMD 全局 / `window` 调试挂载 | `Home3D` |
| DOM / CSS 前缀 | `h3d-`（`#3d-home` 在 CSS 里非法，需转义） |
| 事件名 / storage key | `3dhome:` |
| 源码内变量前缀 | `h3d` |

## 不做什么

房间/楼层概念 · 剖切补面 · 多选与框选 · 拾取 · 碰撞 · 资产内同材质合并 · 主视角 LOD · 自动降档 · 出图与全景 · 多视口 · 静止跳过重绘 · 折射/透射阴影 · depth prepass · 点光阴影 · GLB 解析与动画制作（库只推进已声明的 clip） · 粒子 · 贴花 · 网络加载 · UI

## 视觉验收

**人审为主、数值为辅**，不做像素基线门槛（理由见 [`docs/architecture.md`](docs/architecture.md) §11.2）。

M1 的目标是「抽象之后画面不变」：由我从配套仓库的冻结参考场景拍一张、再从本库拍一张，**并排交给你判断**——看墙面明暗层次、影子落点、地面光楔是否一致。

数值类验收（draw call、program 数、内存、重建次数）走脚本断言，不劳人眼。
