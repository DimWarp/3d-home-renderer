# 家装实时渲染库 · 架构方案

> 状态：**方案已闭合，待开发**
> 版本：v1.2（2026-11-26 修订：动画与骨骼通道、枢轴、阴影节流）
> 适用：替换宿主家装三维软件（酷家乐/三维家类）的三维渲染管线
> 本文档只描述"纯渲染库"的契约与边界，不含宿主业务。

---

## 0. 一页速览

| 项 | 决定 |
|---|---|
| 交付形态 | npm 库（ESM + `.d.ts`），`three` 走 **peerDependency 精确版本** |
| 集成面 | 1 个构造 + **15 个方法** + 3 个只读查询，不 export 任何 three 对象 |
| 光照 | 宿主传**固定灯槽**（数量与 type 在 `setScene` 定死），亮灭用 `intensity:0`，**不增删灯** |
| 灯具发光 | 走逐实例 `emissive` 覆盖；库不知道"灯具"这个语义 |
| IBL | 全场景一张，**不判断内外**；切 preset 只换纹理 |
| 输入几何 | 只支持 **glTF**，由**宿主**加载，库只吃 `BufferGeometry` + `Texture` |
| 材质 | 只接受**描述符**（纯数据，可 JSON 化），不接受 `THREE.Material` |
| 拾取 | **不做**。宿主用 OBB 解析拾取 |
| 碰撞 | **不做**。宿主用户型多边形解算 |
| 房间/楼层 | **不做**。那是宿主的世界概念 |
| 动画/时间轴 | **不做**。宿主写矩阵，库只画 |
| 视口 | 单视口；多视口不做 |
| 出图/全景 | **不做**。只做实时 |
| raf | **宿主驱动**，库不自驱（保留 `startAuto()` 给纯预览页） |
| 自动降档 | **不做**。宿主给参数集，库只执行并暴露 `stats` |

---

## 1. 定位与三条边界原则

这个库的目标是**尽可能解耦**，只负责"把世界画成像素"。解耦的前提是接受一句话：

> **渲染层永远不知道"编辑模式"这个概念。**
> 编辑模式、拖拽、动画在渲染层看来都是同一件事：*某个 id 的矩阵 / 可见性 / 材质描述符变了*。

三条原则：

| 原则 | 含义 |
|---|---|
| **数据归宿主** | 世界状态、选中态、撤销栈、碰撞规则全在宿主 |
| **表现归库** | 把 id 集合画成高亮，把矩阵画成几何，把场景画成像素 |
| **证据库出、判断宿主做** | 库只提供只读查询（`getBounds` / `stats`），不据此改任何内部状态 |

单向依赖：宿主给库数据，库**绝不回写**世界状态（唯一例外是只读回调）。

---

## 2. 职责划分

### 宿主（12 项）

世界状态与物件表 · 选中态（单件）· 拖动状态机与阈值 · 可动轴掩码 · 碰撞解算与放置合法性 · 撤销栈 · 相机与控制器 · 户型多边形/门洞/踢脚线等**建模语义** · 资源加载与缓存 · raf 节拍 · 面板/标注/gizmo/框选 · 交互配方（点选还是按下即拖）

### 库（8 项）

几何组织与实例化 · 材质编译与缓存 · 光照/阴影/IBL · AO/体积雾/辉光/调色/DOF · 抗锯齿与分辨率策略 · **表现层**（选中描边、悬停高亮）· 缓存策略（`begin/endInteractive`、`setCachePolicy`）· GPU 资源生命周期与 context lost · 只读查询 · 预热

### 为什么这样切

- **拾取归宿主**：家装物件拾取本质是"射线 vs OBB"，宿主手里有物件表和户型多边形，微秒级，还能故意忽略椅子腿这类细节。归库反而要多一张 ID buffer、一次 `readPixels` 停顿。
- **碰撞归宿主**：判断"椅子能不能放这儿"需要墙的多边形、门洞、可通行区等**语义数据**，库只有三角形。在三角形上做这件事又贵又错。
- **选中态归宿主**：库只接受 `setSelection(ids)` 这种**表现指令**，不提供 `getSelection()`。

---

## 3. 分层模型

| 层 | 名称 | 内容 | 挂在哪 |
|---|---|---|---|
| L1 | **材质 Material** | 内建质感（整体凹凸 + 宏观变化）、颜色贴图、PBR 参数 | 材质描述符 |
| L2 | **叠加层 Overlay** | 分格、接缝、纹样、走边——额外叠的一层或多层图案 | **物件** |
| L3 | **渲染态 RenderState** | 透明、双面、投影、可见 | 物件 |
| L4 | **场景 Scene** | 光照、阴影、AO、雾、辉光、调色、抗锯齿 | 全局 |

一句话记忆：

> **`base` 管质感，`map` 管颜色细节，`overlays` 管图案。**

### 3.1 为什么叠加层挂在物件上，而不是材质上

同一块"人字拼木地板"材质，铺在 11m 的客厅地面和 1.5m 的茶几台面上，块尺寸和缝宽必须不同。若存在材质里，一个材质只能有一套绝对尺寸。

> **材质是布料的花型和织法，物件是这件衣服的尺寸。**

材质里可以存 `defaultOverlay` 作为**预设**，宿主新建物件时拷到物件上；渲染只认物件上那份。

### 3.2 命名对照

| 代码名 | 中文 | 说明 |
|---|---|---|
| `overlays[]` | 叠加层 | 分格/接缝/纹样/走边，用数组支持多层 |
| `overlay.kind` | 类型参数 | `joint \| grid \| stripe \| motif \| ...`，**是参数值，不建类型层次** |
| `base` | 内建质感 | 决定整体凹凸与宏观变化的**形态** |
| `surface.bump` | 整体凹凸 | 对外只暴露 `scale`（尺度）与 `amount`（强度） |
| `surface.macro` | 宏观变化 | 0.8~2m 尺度的低频明暗，用于打破平铺重复感 |

> 注：早期草稿里叫过"纹理层""铺装层""排布层""细节层"，均已废弃。`纹理` 一词专指**贴图图像**，不再复用。

---

## 4. IR（中间表示）规范

`setScene(ir)` 接收**全量快照**，不是 merge。增量一律走 `patch(ops)`。

```js
{
  version: 1,
  units: 'm',            // 'm' | 'mm'
  up: 'y',               // 'y' | 'z'

  assets: {
    'chairA': {
      kind: 'mesh',               // 默认；库自己建几何、自己实例化
      geometry: BufferGeometry,   // 必须带 normal；uv 可选
      bounds: [min, max],         // 局部包围盒（用于 getBounds 与 OBB）
      slots: 3,                   // = geometry.groups 的数量
      uvMeters: [1.2, 1.2],       // 可选：一个 UV 单位等于多少米；缺省用 bbox 推断
      normalFlipY: false,         // 可选：DirectX 法线绿通道朝下
      lods: []                    // 可选：仅 shadow pass 消费
    },
    'manA': {
      kind: 'skinned',            // 骨骼件：收养整棵子树，不实例化、不合批
      root: THREE.Object3D,       // 宿主 gltf 子树根（含 SkinnedMesh 与骨骼）
      bounds: [min, max],         // 绑定姿势包围盒；动画中不准
      slots: 2                    // 按 DFS 遍历子树遇到的 material 顺序编号
    }
  },

  materials: {
    'oak-02': {
      base: 'oak',                       // 内建材质 id（封闭列表）
      bump: { scale: 1.0, amount: 0.8 }, // 只有两项
      map: 'tex-17',                     // 颜色贴图（可选）
      pbr: {
        color: '#ffffff', tint: 'multiply',   // multiply | replace
        roughness: 0.62, metalness: 0,
        normal: { map: 'tex-19', scale: 0.8, flipY: false },
        emissive: { color: '#000', map: null, intensity: 0 },
        alpha: 'opaque',                      // opaque | mask | blend
        doubleSided: false
      },
      defaultOverlay: { kind:'herringbone', block:0.9, joint:0.002 }  // 仅预设
    }
  },

  textures: {
    'tex-17': { source: Texture, colorSpace: 'srgb', wrap: 'repeat', aniso: 8 }
  },

  items: [{
    id: 'chair-17',
    asset: 'chairA',
    matrix: [ /* 16 floats, 世界矩阵 */ ],
    pivot: null,                                 // 可选：局部枢轴点，矩阵绕它生效（门/窗铰链）
    materials: ['oak-02', null, 'fabric-01'],   // 按槽位覆写，null = 用资产默认
    overlays: [],                                // 物件级叠加层
    renderState: { visible:true, castShadow:true, receiveShadow:true },
    dynamic: true                                // true = 永不进合批
  }],

  // 固定灯槽：数量与 type 在这里定死，之后只改数值
  lights: {
    slots: [
      { type:'sun',  dir:[az, el], color:'#fff2e0', intensity:3.0, shadow:true },
      { type:'area', matrix, size:[1.6, 1.4], color:'#dfe8ff', intensity:2.2 },
      null                                   // 空槽
    ],
    shadowFocus: null                        // 可选：阴影拟合中心
  },
  env: { preset:'interior-day', intensity:1, rotation:0, exposure:1 }
}
```

### 4.1 硬规则

| 规则 | 说明 |
|---|---|
| **单位与轴向只在入口转一次** | 内部统一 **米 + Y 上**，中途绝不混用。`units:'mm'` 时入口 ×0.001 |
| **色彩空间由库强制** | `map`/`emissive` → sRGB；`normal`/`orm`/`ao` → linear。宿主设错会被覆盖 |
| **法线绿通道不做全局假设** | 逐资产 `normalFlipY`，因为 Max/V-Ray 素材常见 DirectX 朝下 |
| **几何可以借 three 的类型** | 输入端接受 `BufferGeometry` / `Texture`；**输出端不 export 任何 three 对象** |
| **材质只接受描述符** | 纯数据，可 `JSON.stringify`、可 diff、可 hash |
| **槽位只有一层** | `geometry.groups` 的索引，它可以是**一个面**、一组面或整个部件。没有"面组 `faceGroup`"概念 |
| **灯槽固定** | 灯的数量与 type 在 `setScene` 定死；之后只改数值，**增删灯等于全场景重编译** |
| **骨骼件收养根节点** | `kind:'skinned'` 的资产，宿主交的是**整棵子树**（含骨骼），库加进自己的场景；`AnimationMixer` 仍由宿主驱动，库不碰骨骼 |
| **骨骼件不剔视锥** | `frustumCulled = false`。绑定姿势的包围球装不下动画中的四肢，否则会出现"人突然少半截" |
| **骨骼件的 Object3D 不 dispose** | 几何/贴图仍按移交规则；但那棵子树要还给宿主（它可能复用），库只从场景移除 |
| **UV 的"米"必须能问到** | glTF 的 UV 是 0~1。`uvMeters` 缺失时用 bbox 推断，推断不可靠就写 warning，不静默猜 |
| **`setScene` 后旧 id 立即失效** | 不给跨 scene 复用 id 的模糊空间 |

### 4.2 为什么没有 `faceGroup`

宿主想"墙的六个面不同材质"→ 自己把 6 个面拆成 6 个 group 传 6 个槽位；椅子想"腿和座不同材质"→ glTF 的 primitive 天然就是两个槽位。

**代价必须写进文档：槽位数 = draw call 数。** 墙上 6 个槽可行，复杂模型几百个面会炸——这条不靠库限制，靠宿主权衡。

> 工具函数（可选，不算特性）：`groupByFace(geometry, predicate)`，帮宿主按面拆组并重排索引（`geometry.groups` 要求同组三角形在索引里连续，这是个容易踩的坑）。

---

## 5. 接口清单（v1.1 冻结：构造 + 15 方法 + 3 查询）

```js
// ── 构造 ─────────────────────────────────────────
new RoomRenderer(target, opts)
//   target: HTMLCanvasElement | { renderer, canvas }
//   opts:   { units, up, quality, cachePolicy }

// ── 输入（三条通道，按频率分层）──────────────────
setScene(ir)                     // 全量快照，替换一切
patch(ops)                       // 低频结构变更，帧末合并应用
setTransforms([{ id, matrix }])  // 高频，只写矩阵，不重建

// ── 编辑态表现 ───────────────────────────────────
setOverrides([{ id, params }])   // 逐实例参数覆盖，不拆组
setSelection(ids)                // 只负责画（描边）
setHover(id | null)              // 只负责画（高亮）

// ── 缓存提示（语义中立，不是"模式"）──────────────
beginInteractive() / endInteractive()   // 拖动期冻结：不重建、不重烘
setCachePolicy('auto' | 'locked')       // 浏览态长期锁定

// ── 运行时 ───────────────────────────────────────
setCamera(camera)                // 宿主拥有相机
setLights({ env, slots, shadowFocus })   // 固定灯槽 + 环境；亮灭用 intensity:0
setQuality(params)               // 能力化参数集，不是 'high'|'low'
render(dt)                       // 宿主 raf 调用；dt 单位秒，库内 clamp；dt=0 = 画但不推进内部时间
warmup()                         // 返回 Promise，loading 屏里 await
dispose()

// ── 只读查询 ─────────────────────────────────────
describe()                       // 能力清单，供宿主生成 UI
getBounds(id)                    // 只读包围盒（世界空间）
stats                            // draw call / 帧耗时 / 顶点 / 显存估算 / warnings
```

### 5.1 `describe()` —— 能力清单接口

库主动告诉宿主"我有哪些参数、范围、默认值、改它会发生什么"，宿主据此**自动生成 UI**，而不是两边各写一份硬编码面板。

```js
lib.describe() → {
  version: 1,
  capabilities: { msaa:1, ao:1, fog:1, dof:1, clearcoat:1, sheen:1, triplanar:1 },
  params: [
    { key:'pbr.roughness', label:'粗糙度', group:'基础', type:'float',
      min:0, max:1, step:.01, def:.62,
      scope:'instance',     // material | instance | overlay | render | scene
      affects:'uniform',    // uniform | regroup | geometry | recompile
      cost:'cheap', requires:[] },

    { key:'overlay.joint', label:'拼缝宽度', group:'叠加层', type:'float',
      min:0, max:.02, step:.0005, unit:'m', def:0,
      scope:'overlay', affects:'uniform', cost:'cheap' },

    { key:'map', label:'贴图', group:'基础', type:'texture',
      scope:'material', affects:'recompile', cost:'medium' }
  ],
  bases: ['oak','walnut','marble','travertine','limewash','clay','fabric',...,'generic']
}
```

**`affects` 是最值钱的字段**：宿主一看就知道哪根滑杆能实时拖，哪根要"松手再提交"。

### 5.2 接口里**没有**的东西（有意留白）

`getSelection` · `project(point)` · `pick(x,y)` · `renderToImage` · `renderPanorama` · `ray(x,y)`

理由：宿主拥有相机与选中态，投影与拾取都是它自己的事；出图与多视口已明确不做。

---

## 6. 编辑模式交互时序（拖动一把椅子）

| 时机 | 宿主做的事 | 调用库 |
|---|---|---|
| 打开户型 | 解析数据 → IR | `setScene(ir)` → `await warmup()` |
| 空闲每帧 | 自己的 raf，相机交互 | `setCamera(cam)` → `render(dt)` |
| 鼠标悬停 | **自己的** OBB 解析拾取 | `setHover(id ?? null)` |
| pointerdown | 判定选中、记起始矩阵 | `setSelection([id])`（**不**冻结缓存） |
| pointermove < 3px | 什么都不做 | — |
| pointermove ≥ 3px | 算新矩阵（吸附/约束都在宿主） | `beginInteractive()` → `setTransforms([{id,m}])` |
| pointerup | 落地判定、提交撤销栈 | `endInteractive()`（内部补算一次） |
| Esc 取消 | 取回原矩阵 | `setTransforms([{id, 原矩阵}])` → `endInteractive()` |
| 删除 | 从自己的数据里删 | `patch([{op:'remove', id}])` |
| 撤销/重做 | 重放自己的历史 | 按记录回放 `setTransforms` / `patch` |
| 换户型 | 清空 | `setScene(新 ir)`（内部先释放旧的） |
| 进浏览模式 | 用户只看 | `setCachePolicy('locked')` |
| 回编辑模式 | — | `setCachePolicy('auto')` |

**关键点**：整个拖动过程，库只收到两类东西——"这些 id 现在这样画"和"这些 id 的矩阵变成这样"，外加两个缓存提示。它不知道谁在拖、拖到哪、有没有吸附、是不是在撤销。

### 6.1 为什么"拖动时降档"不那么反直觉

真正贵的不是采样数，是**三笔缓存重算**：

1. **合批/实例组重建**：几何重新 merge + 重新上传（CPU 尖峰）
2. **阴影图刷新**：每个带阴影的灯把整个场景再提交一遍
3. **烘焙图失效**：一旦做了烘焙，物件一动就得重烘——不能每帧做

所以 `beginInteractive()` 做的事是**冻结这三笔**，不是"降低画质"。它**减少状态**：连续变化的中间态全部推给"松手后重算"，中间态从来不需要正确。

> 必备的是"拖动期不重建、不重烘"；"降档"只是顺带的好处。

---

## 7. 性能架构

### 7.1 验收场景的账（120㎡ 三室两厅，100 件家具软装）

| 项 | 数 |
|---|---|
| 动态件 primitive | 200（100 件 × 均 2 槽） |
| 按（几何 + 材质 hash + 特征位）实例化后 | ≈ 130 组 |
| 壳合批（按材质 + 4m 网格块） | ≈ 10 |
| **主 pass 合计** | **≈ 140** |
| 阴影 pass（只让 >0.25m 的投影） | ≈ 80~100 |

预算线：**主 pass ≤ 200，阴影 pass ≤ 120**。

### 7.2 分区的唯一硬规则

> **壳体 static（可合批），其余全部 dynamic（永不进合批）。**

100 件全可拖是宿主明确的业务要求，所以"猜哪些不会动"这条路直接放弃——它带来的复杂度远大于省下的几个 draw call。

> 分区错误的代价不对称：把可拖的归成 static，拖动那一刻要做几何手术（卡顿）；把不可拖的归成 dynamic，只是白花 draw call。所以默认**宁愿多标 dynamic**。

### 7.3 实例化分组

**组键 =（几何 id, 基础材质 hash, 特征位掩码）**

- 特征位（是否有 clearcoat、法线贴图、双面…）取**组内并集**，具体数值逐实例给。否则 A 有清漆、B 没有就得拆成两个 shader 变体，实例化收益全丢。
- **逐实例参数**：颜色走内建 `instanceColor`，粗糙度/金属度/清漆走自定义 attribute（`aSurf` 三个 float），带宽可忽略。
- **透明件不进实例组**：透明必须按距离远→近排序，组内无法单独排序。

### 7.4 材质覆盖三档

| 档 | 粒度 | 实现 | 成本 | 场景 |
|---|---|---|---|---|
| 参数级 | 单件，只改数值 | 逐实例 attribute | 微秒，**不拆组** | 拖滑杆：粗糙度、颜色、清漆 |
| 槽位替换 | 单件，换材质描述符 | 拆组，组内 1 实例 | 毫秒 | "这把椅子换成胡桃木" |
| 场景级 | 全局 | 所有引用组重编译 | 视引用数 | 材质库统一改 |

> 拆组必须**池化 + 预留容量 `2N`**：只改 `count` + 搬矩阵，不做 `new InstancedMesh`（后者会重新分配 GPU 缓冲，1~3ms 抖动）。代价是 draw call +1 且永久。

> `aUvOffset`（逐实例 UV 偏移）**在 shader 里预留位置但不启用**。将来若做材质图集，"换木纹"就变成改 UV 偏移，完全不拆组。不预留的话以后要加就得改 shader 变体。

### 7.5 高模 + 低贴图的压力模型

宿主的素材是"高模、贴图较小"，瓶颈在**顶点吞吐 + draw call**，所以：

- 贴图压缩（KTX2）从刚需降为可选；
- **实例化只解 draw call，不解顶点**（同一个 2 万面模型放 6 份，顶点照样跑 6 遍）；
- **阴影默认用原模**。OBB 粗壳会毁掉影子形状（椅子变一个实心方块），所以它只在**低档位**作为可选项，属于降档手段而非默认；
- **LOD 只用于阴影**。宿主给不了低模，所以主视角永远用原模；`asset.lods` 字段预留，一旦提供，**只有 shadow pass 换低模**（影子本来就软，看不出差别，顶点直接减半）。主视角的顶点压力靠 `shadowSize` / `castShadowMinHeight` / 距离剔除降，不靠 LOD。

### 7.6 画质参数集（不是档位枚举）

```js
setQuality({ msaa, aoScale, aoStrength, fogScale, bloom, dof,
             shadowSize, shadowDistance, castShadowMinHeight, shadowLights,
             shadowUpdateHz, dprCap })
```

`shadowLights` 是硬预算（默认 1，上限 2）：每盏投影灯 = 一次全场景 pass。点光阴影是 cube map（6 遍），直接不支持。

`shadowUpdateHz` 是**阴影节流**（默认 0 = 每帧）：动画期间阴影更新频率可以低于渲染帧率（建议 15）。影子本来就软，慢半拍肉眼几乎看不出，成本降到 1/4。

不做 `'high'|'low'` 这种黑盒枚举——不同低端设备的瓶颈不一样（有的怕填充，有的怕顶点），枚举档位总有一档不合适。**库不做自动降档**，只暴露 `stats`（draw call / 帧耗时 / 顶点数 / 显存估算）让宿主自己决定何时换档。

### 7.7 动画与骨骼通道

动画**全部归宿主**，库不持时间轴、不做 `AnimationMixer`。按形态分四类，只有最后一类需要新通道：

| 形态 | 例子 | 通道 | 库的动作 |
|---|---|---|---|
| 刚性变换 | 门（推拉/旋转）、窗（平开/外开）、抽屉 | `setTransforms` | 写矩阵 + 标脏阴影 |
| 材质表现 | 灯亮灭调光、电视画面、UV 滚动 | `setLights` / `setOverrides` | 写 uniform / 逐实例 attribute |
| 骨骼 / 变形 | 人物、宠物、布艺窗帘 | **收养子树**（`kind:'skinned'`） | 只渲染，不碰骨骼 |
| 氛围微动 | 浮尘、雾的漂移 | 库内置 | 由 `render(dt)` 驱动内部时间 |

**刚性变换的枢轴**：门板节点若以自身中心为原点，直接绕轴转会"飞出去"。宿主可给 `item.pivot`（局部枢轴点），库在应用矩阵时补偿 `T(-pivot) · M · T(pivot)`——一次矩阵乘法，成本≈0。

**骨骼通道的代价**（每个房间 1~2 件，全屋 5~10 件）：

- 每件 **1 draw call / 材质槽**，不实例化、不合批；
- 阴影 pass 同样要渲它（骨骼计算在 GPU，成本可接受）；
- `frustumCulled = false`（见 §4.1）；
- **材质必须有两条赋值路径**：逐实例 `aSurf` attribute（实例组）与逐物件 uniform（骨骼件），靠 define 区分——这条是骨骼支持带来的额外实现要求；
- 槽位编号 = 子树 DFS 遍历遇到的 material 顺序（文档写死，宿主依赖此规则）。

**时间语义**：`render(dt)` 的 `dt` 单位秒，库内 clamp 到 0.1s（切标签页回来会有几秒的大 dt，浮尘会瞬移）；`render(0)` 表示"画这一帧但不推进内部时间"，用于"暂停动画但仍要重画相机"。

**两个禁止**：

1. **动画期间禁止 `beginInteractive()`**——它冻结重建与阴影，会导致"门在动、影子钉在原地"。
2. **`locked` 缓存策略不冻结矩阵与时间**——否则浏览模式里门打不开。

---

## 8. 材质契约

### 8.1 内建材质 `base` 是封闭列表

凹凸形态是**材质身份**的一部分：雪花白和洞石都是石，但颗粒完全不同。所以样式按**材质 id** 定义，不按分类。

```js
{ base: 'travertine', bump: { scale: 1.0, amount: 0.8 } }
```

- 对外**只暴露尺度和强度**两个参数（不暴露 amount/scale/stretch/contrast 这类细分参数——对用户太难）；
- 内建材质表随**库版本**走，宿主不能注册新材质；
- **必须有 `base:'generic'` 兜底**（只有 PBR 参数 + 通用凹凸，无专属样式），否则宿主拿来的每张木纹贴图都得硬塞一个 `'oak'` 基底，反而失真；
- 材质 id 必须**稳定、语义化**——以后改名会破坏宿主已存的数据。

### 8.2 颜色覆盖两种语义

- **tint（乘）**：`baseColorFactor × 贴图` → 木纹还在，整体变深/变色。**默认**。
- **replace（替换）**：纯色盖掉贴图 → "把这张椅子刷成纯白"。

UI 上一个"染色 / 纯色"开关，实现是同一段 shader 的两个分支。

### 8.3 透明（v1 简化）

- 一个普通半透明材质：淡青底色 + 低粗糙 + 环境反射 + `alpha ≈ 0.25`，`depthWrite:false`，`castShadow:false`；
- **不引入新 pass、不做折射、不做透射阴影、不做 depth prepass**；
- 已知限制：玻璃后面**没有接触暗部**（AO 看不到它），体积雾会**穿过**玻璃。

### 8.4 名称陷阱（必须写进 UI 文档）

glTF 的 `occlusion` 贴图（材质里的 AO 通道，预烘）和我们的 **GTAO**（后处理，实时接触阴影）**是两回事**，UI 上必须分开叫。

### 8.5 光照契约（灯槽 / 亮灭 / IBL）

**核心约束：灯的数量和类型在 `setScene` 时定死，之后只改数值。**

原因：three 把灯的数量与类型编译进 shader（`NUM_DIR_LIGHTS` 等 define）。增删一盏灯会让**所有材质重编译**（200ms+），表现为"用户点一下开灯，页面卡一下"。所以接口是**固定槽位**，不是"灯列表"。

```js
setLights({
  env: { preset:'interior-day', intensity:1, rotation:0, exposure:1 },
  slots: [                                   // 长度固定，永远传满，空槽 null
    { type:'sun',   dir:[az, el], color:'#fff2e0', intensity:3.0, shadow:true },
    { type:'area',  matrix, size:[1.6,1.4], color:'#dfe8ff', intensity:2.2 },
    { type:'point', pos, distance:6, decay:2, color, intensity, shadow:false },
    null
  ],
  shadowFocus: null                          // 阴影拟合中心，缺省取相机前方 8m
})
```

| 改动 | 代价 |
|---|---|
| 强度 / 颜色 | uniform，1 帧 |
| 方向 / 位置 | shadow map 脏，重画一遍阴影 pass（几 ms），**不重编译** |
| 增 / 删灯、改 `type`、改 `shadow` | **全场景重编译 → 禁止**；熄灭一律 `intensity:0` |
| 换 IBL preset | 换纹理，不重编译（前提：**永远绑着一张 envMap，从不设 null**） |
| 投影灯数量 | 默认 1，上限 2；点光阴影是 cube map（6 遍）→ 不支持 |

**强度单位**：three r155+ 是物理光照，`sun`/`point`/`area` 的 intensity 单位互不相同。对外统一成**相对强度**（`1.0` = demo 里调好的基准），库内部换算——否则宿主按 three 文档填数，光照会偏 100 倍。

**IBL 不判断内外**：three 的 envMap 是"无限远环境"，只有方向没有位置，不存在"墙内墙外"。demo 里"只有室内看得到"是三个巧合叠出来的：相机被限在室内、窗光是朝内的区域光、环境贴图本身是手绘的室内近似。库只提供 `env.preset` 切换，房间/门户/内外全是宿主语义。宿主要做的是：相机加户型约束、按所处房间选 preset、用 `env.rotation` 把 IBL 里的亮斑方向对齐窗户。

**已知限制：光穿墙**。区域光不投影，隔壁房间的灯会照亮本房间。缓解靠"主光用方向光（有阴影、被墙挡）+ 区域光只做近窗补光（小 `distance`/`decay`）"。单房间视角通常不暴露，俯视与全屋漫游会暴露。

### 8.6 灯具联动（库不认识"灯具"）

家装里"灯具模型 + 光源 + 开关"是一件业务，但库只看到两件互不相关的东西：

| 表现面 | 走哪条通道 | 代价 |
|---|---|---|
| 灯罩 / 灯泡自发光 | `setOverrides([{ id, emissive:{ color, scale } }])` → 逐实例 `aGlow`（vec4 = rgb + 强度） | 微秒，不拆组、不重编译 |
| 实际照亮场景 | `setLights` 对应槽位 `intensity` 0 ↔ N | uniform |

宿主的"开灯"就是在同一次操作里发这两条；库不需要知道它们属于同一个灯具，也不需要 `follow:{itemId}` 这种语义耦合。灯的世界坐标由宿主从模型矩阵算出传给 `setLights`（一行矩阵乘法）。

**代价（必须写进文档）**：中间缓冲是 8bit，`emissive > 1` 会被截断到 1 —— 灯罩只能"白到饱和"，bloom 是**阈值近似**而非真 HDR 光晕。暖黄小灯泡没问题，"灯带溢光"这类强光晕会显平。

> **注意别搞混**：这跟"用户有没有 HDR 显示器"**完全无关**。截断发生在管线内部的中间缓冲，与输出端无关，**所有用户都受影响**（中间缓冲是底片，显示器是放映机；底片过曝，放映机再好也没用）。

三个选项（v1 取 A）：

| | 做法 | 结果 | 成本 |
|---|---|---|---|
| **A（v1）** | 保持 8bit，bloom 阈值 ≈0.85 | 轻微泛光；灯罩仍是白块 | 0 |
| **B（预案）** | 把自发光权重写进 RT 的 **alpha 通道**，bloom 读 alpha 而非亮度 | 光晕可控、不误伤墙面；相对亮度可分档 | ≈0，需 spike 验证 MSAA resolve 与透明件冲突 |
| C | 主 RT 换 HalfFloat | 真 HDR | 带宽 ×2 |

B 的原理：主 RT 本就是 RGBA8，alpha 在最终合成时废弃，等于白送一个通道；发光材质写 `min(emissive/ref, 1)`，bloom 用这张"发光遮罩"模糊叠加，绕开亮度被夹掉的问题。透明件不能用（alpha 被占用），但玻璃也不需要光晕。

另：薄壳灯罩要允许 `doubleSided`，否则背面不亮。

---

## 9. 资源生命周期

### 9.1 所有权契约

| 资源 | 谁创建 | 谁释放 |
|---|---|---|
| `BufferGeometry` / `Texture` | 宿主（加载 glTF 产出） | 库（**移交所有权**） |
| GPU buffer / program / render target | 库 | 库 |

> **宿主把 `Texture` / `BufferGeometry` 交给 `setScene` 后，所有权移交，不得再复用或自行 dispose；贴图的 `image` 在库释放前不得 `close()`。**
> 否则会出现"我们 dispose 了、宿主在别处又用同一张图 → 黑图"这种极难查的 bug。

### 9.2 引用计数

一个 asset 被 100 件家具引用 → 最后一个 item 删除时才释放几何；一张贴图被 20 个材质引用 → 减到 0 才 dispose。

### 9.3 context lost

家装软件里发生频率高于预期：切显卡、休眠唤醒、驱动重置、显存压力、标签页后台太久。

- 监听 `webglcontextlost`（**必须** `preventDefault()`）与 `webglcontextrestored`；
- 恢复后重建：renderer 状态、所有几何 buffer、所有纹理、所有 program、所有 RT；
- 前提：原始数据还在（`Texture.image` 未被丢弃）；
- 宿主只收到一个 `on('contextrestored')` 通知，用来重画它的 DOM 层。

### 9.4 预热

`await warmup()` → 上传全部几何、编译全部材质（`compileAsync`），宿主在 loading 屏调用，避免第一帧白屏。

**预热不是持久化**：WebGL 没有跨会话的 program 二进制缓存接口，编译产物存在驱动/GPU 侧，不可控。真正能持久化的只有数据（IR / 描述符 / 贴图）。

---

## 10. 不做清单（写进 README）

房间/楼层概念 · 剖切补面 · 多选与框选 · 拾取 · 碰撞 · 资产内同材质合并 · 主视角 LOD 与自动简化 · 自动降档 · 出图与全景 · 多视口 · 静止跳过重绘 · 折射/透射阴影 · depth prepass · HDR 中间缓冲 · 点光阴影 · 内置动画时间轴 / `AnimationMixer` · 粒子 · 贴花 · 网络加载 · UI · `project()` · `ray()`

> 骨骼**在支持范围内**（宿主驱动、库只渲染），不要和"内置动画时间轴"混为一谈。

> 正交相机不在不做清单里：只要"只用投影矩阵重建射线"，它就自然成立；剖切归宿主（全局 `clippingPlanes`），库只保证不与之打架。

### 已知风险（接受，但记录在案）

| 风险 | 说明 |
|---|---|
| 正交 / 剖切 | 正交靠写法解决（AO/雾/DOF 一律用 `projectionMatrix` 反投影重建射线，不写死透视公式）。**剖切归宿主**：全局 `clippingPlanes` 我们支持，但切口补面、剖切后的可见集不做 |
| 主视角无 LOD | 高模顶点压力大。**LOD 只用于 shadow pass**；宿主给不了低模时，靠 `shadowSize` / `castShadowMinHeight` / 距离剔除降 |
| 阴影与相机无关（更正） | shadow map 从灯的角度渲，**浏览态环绕不重画阴影**。每帧成本只有 AO/雾/DOF/主 pass，不是"阴影每帧都要算" |
| 8bit 中间缓冲 | 只做输出 **dither**：压住 banding 与暗部断层，但**禁止 HDR** —— `emissive>1` 截断，bloom 只能阈值近似 |
| AO 噪声 | 12 样本 + 半分辨率，浏览态相机移动会"屏幕锁定噪点爬动"。v1 不处理，M4 出画面后按效果再定（双边模糊 +0.3ms / TAA-lite） |
| 光穿墙 | 区域光不投影，隔壁房间的灯会漏进本房间。单房间视角通常不暴露，俯视/全屋漫游会暴露 |
| 多槽位 `InstancedMesh` | three 走材质数组时是否按 group 正确取材质，需 spike（M3 第一天）。不成立则退"一槽一组"，只多 draw call |
| `onBeforeCompile` 耦合 | 锚点自检 + 版本锁定。**three 升级由维护者手动改库并发新版**，宿主不跟随升级 |
| UV 的"米"不可知 | glTF UV 是 0~1，程序化凹凸靠 `asset.uvMeters`；缺失时 bbox 推断可能两轴不一致 → 木纹条状方向/粗细不统一，写 warning |
| 骨骼件包围盒不准 | 动画中绑定姿势的包围球装不下四肢/裙摆 → 只能 `frustumCulled=false` 规避；`getBounds` 也只对绑定姿势有效，宿主别拿它摆 gizmo |
| 骨骼件槽位映射脆弱 | 按子树 DFS 顺序编号，宿主模型层级一变就错位。这是 v1 已知脆弱点，等宿主确有需要再改显式 `slotMap` |

---

## 11. 验收清单

### 验收场景

- **场景 A（主场景）**：120㎡ 三室两厅，壳 ~80 个几何体，家具软装 100 件（高模、均 2 槽、同款复用 40%），1 个方向光 + 2 个区域光。
- **场景 B（边界场景）**：mm + Z-up 的 IR、无 UV 的盒体墙、缺法线的 glTF、一面半透明玻璃、若干超小摆件、一张 8K 异常贴图。

### A. 契约与接口

| # | 项 | 判据 |
|---|---|---|
| 1 | import 零副作用 | import 后不建 renderer、不读 DOM、无新增全局 |
| 2 | 集成面收敛 | 公开方法集合 = 白名单（构造 + 15 方法 + 3 查询） |
| 3 | `patch` 帧末生效 | 一次 UI 操作连发 5 个 op，重建计数 = 1 |
| 4 | 幂等 | 同值重复写 100 次，重建计数 = 0 |
| 5 | 失败不抛异常 | 未知 id / 缺 asset / 坏几何 → 写 `warnings`，不白屏 |
| 6 | 回放等价 | 随机 50 步 op 序列回放后，与直接 `setScene` 逐像素一致 |
| 7 | 旧 id 失效 | `setScene` 后用旧 id 发 op → warnings 且无副作用 |

### B. 性能（场景 A）

| # | 项 | 判据 |
|---|---|---|
| 8 | draw call | 主 pass ≤ 200，阴影 pass ≤ 120 |
| 9 | 浏览态 `locked` | 10s 环绕录制：帧时间 p95 ≤ 16.7ms，无 >50ms 尖峰 |
| 10 | 编辑态拖动 | `beginInteractive` 后重建计数 = 0；单帧 `setTransforms` ≤ 0.2ms |
| 11 | 预热后首帧 | ≤ 50ms，无编译尖峰 |
| 12 | 换材质 | 单件换槽位 ≤ 5ms（含拆组 + 重写 buffer） |

### C. 视觉

| # | 项 | 判据 |
|---|---|---|
| 13 | 迁移对齐 | 场景 A 与现有 demo 同视角：mean diff ≤ 0.02 |
| 14 | 改动局部化 | 改一件颜色/材质，其余区域像素差 = 0 |
| 15 | 实例化等价 | 同场景开/关实例化，像素差 ≤ 0.01 |
| 16 | 玻璃不回归 | 不投影、不挡光、排序稳定（相机摆动 100 帧无闪烁） |

### D. 资源与稳定性

| # | 项 | 判据 |
|---|---|---|
| 17 | 切换不泄漏 | `setScene` 循环 20 个户型，geometries/textures/**programs** 回到基线 ±2 |
| 18 | dispose 干净 | canvas 脱离 DOM、context 释放、无残留 raf |
| 19 | context 恢复 | 人为丢 context 再恢复：画面复原、无黑图、program 数不翻倍 |
| 20 | 纹理移交 | 宿主重复给同一 texture 不崩、不双份 VRAM |

### E. 数据健壮性（场景 B）

| # | 项 | 判据 |
|---|---|---|
| 21 | 单位/轴向 | mm+Z-up 与 m+Y-up 同视角像素一致 |
| 22 | 缺 UV | 走三平面投影，不崩，写 warning |
| 23 | 缺法线 | 自动重算 + warning，光照正常 |
| 24 | `describe()` 可信 | 标 `uniform` 的参数改动绝不触发重建 |

### F. 版本与依赖

| # | 项 | 判据 |
|---|---|---|
| 25 | three 版本锁定 | peerDependency 精确版本；升级跑 chunk 锚点冒烟测试 |
| 26 | 能力探测 | 无 WebGL2 时明确报错，不静默降级 |
| 27 | 锚点自检 | patch 前校验 chunk 锚点存在；缺锚点 → dev 抛错、生产 warning + 降级，**不静默变平** |

### G. 光照

| # | 项 | 判据 |
|---|---|---|
| 28 | 灯槽固定 | 全程调光/亮灭，program 数不变（0 次重编译） |
| 29 | 阴影与相机无关 | 10s 环绕录制，shadow pass 只跑 1 次 |
| 30 | 自发光覆盖 | 单件改 `emissive` ≤ 0.05ms，不拆组、不重编译 |
| 31 | env 切换 | 换 preset 不触发重编译，program 数不变 |

### H. 动画

| # | 项 | 判据 |
|---|---|---|
| 32 | 刚性开合 | 门/窗绕 `pivot` 旋转，不"飞出去"；动画期阴影随之变化 |
| 33 | 骨骼件 | 人物行走 10s：不出视锥消失、不撕裂、`AnimationMixer` 与材质注入共存无报错 |
| 34 | 动画期开销 | 1~2 件同时动 + `shadowUpdateHz:15`：p95 ≤16.7ms，拖动期不得误调 `beginInteractive` |

---

## 12. 开发里程碑

| 里程碑 | 内容 | 验收 |
|---|---|---|
| **M1** | 骨架 + IR + `setScene`（静态场景，材质先简化） | 用现有房间当样例，跑出**与 demo 逐像素一致**（≤0.02） |
| **M2** | 材质系统：`base`/`map`/`overlays`/`pbr` + `describe()` | 场景 A 材质全对；参数面板能由 schema 自动生成 |
| **M3** | 实例化 + 非实例化通道（含骨骼件收养）+ `patch`/`setOverrides`/`setTransforms` + 交互提示 | 拖动零重建、draw call ≤200、人物动画播放正常 |
| **M4** | 管线：AO/雾/辉光/调色/抗锯齿 + `setQuality` + 光照（灯槽/IBL） | 浏览态 p95 ≤16.7ms |
| **M5** | 生命周期 + context lost + `warmup` + `setCachePolicy` | 切换 20 次不涨、恢复不黑 |
| **M6** | 契约测试套件（34 条） | 全绿 |

> **关键约束**：`threejs-room-study.html`（现有 demo）作为 M1 的视觉基准，**不要删、不要改坏**。M1 的唯一目标就是"抽象之后画面不变"。这一步过了，后面才有意义。

---

## 13. 术语表

| 代码名 | 中文 | 说明 |
|---|---|---|
| `describe()` | 能力清单接口 | 库自报参数与代价，宿主生成 UI |
| `setScene / patch / setTransforms` | 建场景 / 变更批次 / 写变换 | 三条输入通道 |
| `setCachePolicy` | 缓存策略 | `auto` / `locked`，语义中立，不是"模式" |
| `begin/endInteractive` | 交互缓存提示 | 拖动期冻结重建 |
| `slot` | 材质槽 | `geometry.groups` 的索引，可对应一个面 |
| `overlay` | 叠加层 | 分格/接缝/纹样/走边，一个或多个 |
| `base` | 内建质感 | 决定整体凹凸与宏观变化形态 |
| `bump` | 整体凹凸 | 只暴露 `scale` / `amount` |
| `macro` | 宏观变化 | 低频明暗，破平铺重复 |
| `atlas` / `aUvOffset` | 图集 / 逐实例 UV 偏移 | 免拆组换贴图（v1 只预留） |
| `warmup()` | 预热 | loading 屏里编译与上传，不是持久化 |
| `dynamic` | 可动标记 | `true` = 永不进合批 |
| `setLights` | 光照输入 | 快照替换：固定灯槽 + env |
| 灯槽 `slot` | light slot | 数量与 type 在 `setScene` 定死；空槽 `null` |
| `aGlow` | 逐实例自发光 | vec4 = rgb + 强度，灯具亮灭用，不拆组 |
| IBL | 环境光照 | 全场景一张，只有方向没有位置，**不判断内外** |
| `uvMeters` | UV 物理尺度 | 一个 UV 单位等于多少米；缺省由 bbox 推断 |
| `kind:'skinned'` | 骨骼件 | 收养整棵子树，不实例化、不剔视锥、不 dispose 子树 |
| `pivot` | 枢轴 | 局部点，矩阵绕它生效；门/窗铰链用 |
| `shadowUpdateHz` | 阴影节流 | 阴影更新频率可低于渲染帧率，动画期建议 15 |
