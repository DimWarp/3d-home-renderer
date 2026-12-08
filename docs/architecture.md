# 家装实时渲染库 · 架构方案

> 状态：**方案已闭合，待开发**
> 版本：v1.4（2026-11-26 修订：three 固定 0.187.0；更正中间缓冲位深结论；骨骼通道推迟到 v2）
> 适用：替换调用者家装三维软件（酷家乐/三维家类）的三维渲染管线
> 本文档只描述"纯渲染库"的契约与边界，不含调用者业务。

---

## 0. 一页速览

| 项 | 决定 |
|---|---|
| 交付形态 | npm 库（ESM + `.d.ts`），`three` 走 **peerDependency 精确版本** |
| three 版本 | **0.187.0**（精确锁定；升级由维护者改库发新版，调用者不跟随） |
| 集成面 | 1 个构造 + **15 个方法** + 3 个只读查询，不 export 任何 three 对象 |
| 光照 | 调用者传**固定灯槽**（数量与 type 在 `setScene` 定死），亮灭用 `intensity:0`，**不增删灯** |
| 灯具发光 | 走 `patch` 的 `emissive` 覆盖（两个 uniform）；逐实例 `aGlow` 尚未做，库不知道"灯具"这个语义 |
| IBL | 全场景一张，**不判断内外**；切 preset 只换纹理 |
| 输入几何 | 只支持 **glTF**，由**调用者**加载，库只吃 `BufferGeometry` + `Texture` |
| 材质 | 只接受**描述符**（纯数据，可 JSON 化），不接受 `THREE.Material` |
| 拾取 | **不做**。调用者用 OBB 解析拾取 |
| 碰撞 | **不做**。调用者用户型多边形解算 |
| 房间/楼层 | **不做**。那是调用者的世界概念 |
| 动画/时间轴 | **不做**。调用者写矩阵，库只画 |
| 视口 | 单视口；多视口不做 |
| 出图/全景 | **不做**。只做实时 |
| raf | **调用者驱动**，库不自驱（保留 `startAuto()` 给纯预览页） |
| 自动降档 | **不做**。调用者给参数集，库只执行并暴露 `stats` |

---

## 1. 定位与三条边界原则

这个库的目标是**尽可能解耦**，只负责"把世界画成像素"。解耦的前提是接受一句话：

> **渲染层永远不知道"编辑模式"这个概念。**
> 编辑模式、拖拽、动画在渲染层看来都是同一件事：*某个 id 的矩阵 / 可见性 / 材质描述符变了*。

三条原则：

| 原则 | 含义 |
|---|---|
| **数据归调用者** | 世界状态、选中态、撤销栈、碰撞规则全在调用者 |
| **表现归库** | 把 id 集合画成高亮，把矩阵画成几何，把场景画成像素 |
| **证据库出、判断调用者做** | 库只提供只读查询（`getBounds` / `stats`），不据此改任何内部状态 |

单向依赖：调用者给库数据，库**绝不回写**世界状态（唯一例外是只读回调）。

---

## 2. 职责划分

### 调用者（12 项）

世界状态与物件表 · 选中态（单件）· 拖动状态机与阈值 · 可动轴掩码 · 碰撞解算与放置合法性 · 撤销栈 · 相机与控制器 · 户型多边形/门洞/踢脚线等**建模语义** · 资源加载与缓存 · raf 节拍 · 面板/标注/gizmo/框选 · 交互配方（点选还是按下即拖）

### 库（8 项）

几何组织与实例化 · 材质编译与缓存 · 光照/阴影/IBL · AO/体积雾/辉光/调色/DOF · 抗锯齿与分辨率策略 · **表现层挂载点**（`overlay`）· 缓存策略（`begin/endInteractive`、`setCachePolicy`）· GPU 资源生命周期与 context lost · 只读查询 · 预热

### 为什么这样切

- **拾取归调用者**：家装物件拾取本质是"射线 vs OBB"，调用者手里有物件表和户型多边形，微秒级，还能故意忽略椅子腿这类细节。归库反而要多一张 ID buffer、一次 `readPixels` 停顿。
- **碰撞归调用者**：判断"椅子能不能放这儿"需要墙的多边形、门洞、可通行区等**语义数据**，库只有三角形。在三角形上做这件事又贵又错。
- **选中态与描边都归调用者**：库不提供 `setSelection` / `setHover`，也不提供 `getSelection()`。选中框、角标、悬停高亮一律由调用者往 `overlay` 挂载点里放对象自己画——库只负责挂载与渲染，不读、不改、不 dispose。理由与"拾取归调用者"同源：库不知道业务上的"选中"是单选、多选还是框选，也不该替调用者决定描边画多粗、什么颜色、要不要遮挡消隐。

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

材质里可以存 `defaultOverlay` 作为**预设**，调用者新建物件时拷到物件上；渲染只认物件上那份。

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
      uv: 'authored',             // 可选：'authored'（缺省，uv 就是米制）| 'box'（GLB 摊平图）
      normalFlipY: false,         // 可选：DirectX 法线绿通道朝下
      lods: []                    // 可选：仅 shadow pass 消费
    },
    'manA': {
      kind: 'skinned',            // v2 才有；v1 只支持 'mesh'
      root: THREE.Object3D,       // 调用者 gltf 子树根（含 SkinnedMesh 与骨骼）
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
        opacity: 1,                           // baseColorFactor[3]；只有 blend 用得上（磨砂灯罩 0.25）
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
| **色彩空间由库强制** | `map`/`emissive` → sRGB；`normal`/`orm`/`ao` → linear。调用者设错会被覆盖 |
| **法线绿通道不做全局假设** | 逐资产 `normalFlipY`，因为 Max/V-Ray 素材常见 DirectX 朝下 |
| **几何可以借 three 的类型** | 输入端接受 `BufferGeometry` / `Texture`；**输出端不 export 任何 three 对象** |
| **材质只接受描述符** | 纯数据，可 `JSON.stringify`、可 diff、可 hash |
| **槽位只有一层** | `geometry.groups` 的索引，它可以是**一个面**、一组面或整个部件。没有"面组 `faceGroup`"概念 |
| **灯槽固定** | 灯的数量与 type 在 `setScene` 定死；之后只改数值，**增删灯等于全场景重编译** |
| **骨骼件收养根节点（v2）** | `kind:'skinned'` 的资产，调用者交的是**整棵子树**（含骨骼）；`AnimationMixer` 由调用者驱动，库不碰骨骼。**v1 不支持** |
| **骨骼件不剔视锥（v2）** | `frustumCulled = false`。绑定姿势的包围球装不下动画中的四肢，否则会出现"人突然少半截" |
| **骨骼件的 Object3D 不 dispose（v2）** | 几何/贴图仍按移交规则；但那棵子树要还给调用者，库只从场景移除 |
| **UV 的"米"必须能问到** | glTF 的 UV 是 0~1。`uvMeters` 缺失时用 bbox 推断，推断不可靠就写 warning，不静默猜 |
| **`setScene` 后旧 id 立即失效** | 不给跨 scene 复用 id 的模糊空间 |

### 4.2 为什么没有 `faceGroup`

调用者想"墙的六个面不同材质"→ 自己把 6 个面拆成 6 个 group 传 6 个槽位；椅子想"腿和座不同材质"→ glTF 的 primitive 天然就是两个槽位。

**代价必须写进文档：槽位数 = draw call 数。** 墙上 6 个槽可行，复杂模型几百个面会炸——这条不靠库限制，靠调用者权衡。

> 工具函数（可选，不算特性）：`groupByFace(geometry, predicate)`，帮调用者按面拆组并重排索引（`geometry.groups` 要求同组三角形在索引里连续，这是个容易踩的坑）。

---

## 5. 接口清单（v1.1 冻结：构造 + 15 方法 + 3 查询）

```js
// ── 构造 ─────────────────────────────────────────
new RoomRenderer(target, opts)
//   target: HTMLCanvasElement | { renderer, canvas }
//   opts:   { units, up, quality, cachePolicy }

// ── 输入（三条通道，按频率分层）──────────────────
setScene(ir)                     // 全量快照，替换一切
patch(ops)                       // 低频结构变更：材质槽/材质参数/显隐（立即应用，不重建场景）
setTransforms([{ id, matrix }])  // 高频，只写矩阵，不重建

// ── 编辑态表现 ───────────────────────────────────
setOverrides([{ id, params }])   // 逐实例参数覆盖，不拆组
overlay                          // 已实现：挂在场景里的 Group，调用者往里放线框/标注
                                 // 描边、悬停高亮都在这里自绘；库不再提供 setSelection / setHover
                                 // （原计划里的"库自己画描边"已取消，见 §1 职责划分）

// ── 缓存提示（语义中立，不是"模式"）──────────────
beginInteractive() / endInteractive()   // 拖动期冻结：不重建、不重烘
setCachePolicy('auto' | 'locked')       // 浏览态长期锁定

// ── 运行时 ───────────────────────────────────────
setCamera(camera)                // 调用者拥有相机
setLights({ slots, shadowFocus })   // 固定灯槽只改数值；关灯 = intensity:0（不重编译）
setRender(patch)                 // 唯一的渲染参数入口：管线/画质/成像一把收（按 affects 自动分流）
getRenderState() / setRenderState(s)  // 快照：每次现算、不缓存；坏值/未知键逐项跳过
render(dt)                       // 调用者 raf 调用；dt 单位秒，库内 clamp；dt=0 = 画但不推进内部时间
warmup()                         // 返回 Promise，loading 屏里 await
dispose()

// ── 只读查询 ─────────────────────────────────────
describe()                       // 能力清单，供调用者生成 UI
getBounds(id)                    // 只读包围盒（世界空间）
stats                            // draw call / 帧耗时 / 顶点 / 显存估算 / warnings
```

### 5.1 `describe()` —— 能力清单接口

库主动告诉调用者"我有哪些参数、范围、默认值、改它会发生什么"，调用者据此**自动生成 UI**，而不是两边各写一份硬编码面板。

```js
lib.describe() → {
  version: 1,
  capabilities: { msaa:1, ao:1, fog:1, dof:1, clearcoat:1, sheen:1, triplanar:1 },
  params: [
    { key:'pbr.roughness', label:'粗糙度', group:'基础', type:'float',
      min:0, max:1, step:.01, def:.62,
      section:'ao',         // 归哪个大项（sections[].key）；group 是数据来源，两者不同
      scope:'instance',     // material | instance | overlay | render | scene
      affects:'uniform',    // uniform | regroup | geometry | recompile
      cost:'cheap', requires:[] },

    { key:'overlay.joint', label:'拼缝宽度', group:'叠加层', type:'float',
      min:0, max:.02, step:.0005, unit:'m', def:0,
      scope:'overlay', affects:'uniform', cost:'cheap' },

    { key:'map', label:'贴图', group:'基础', type:'texture',
      scope:'material', affects:'recompile', cost:'medium' }
  ],
  /* 渲染参数的**大项**：面板上一节一个折叠块，标题右侧一个总开关。
     顺序 = 面板顺序（AO → 阴影 → 辉光 → 雾 → 景深 → 调色 → 分辨率）。
     `toggle` 由库定义"哪个参数算这一节的开关、什么值代表关"——调用者不用猜：
     bool 型 off=false，强度型 off=0（AO 强度 0 就是摘掉 pass）。
     阴影没有整节总开关 —— 投不投影是逐灯的 `shadow`（见 §7.6）。
     参数用 `section` 挂到大项上；`group`（管线/画质）仍是**数据来源**，两者不是一回事：
     管线这一筐里同时住着 AO、辉光、雾、景深，按 group 分只会得到两个筐。 */
  sections: [
    { key:'ao',     label:'环境光遮蔽', toggle:{ key:'pipeline.aoStrength', off:0 } },
    { key:'shadow', label:'阴影',       toggle: undefined },  // 逐灯 shadow，没有总开关
    { key:'bloom',  label:'辉光',       toggle:{ key:'pipeline.bloomOn', off:false } },
    { key:'fog',    label:'雾与光轴',   toggle:{ key:'pipeline.fogOn', off:false } },
    { key:'dof',    label:'景深',       toggle:{ key:'pipeline.dofOn', off:false } },
    { key:'grade',  label:'调色',       toggle: undefined },   // 调色没有总开关：五系数归中性就是关
    { key:'res',    label:'分辨率与抗锯齿' },   // 没有"整体关掉"，不给 toggle
  ],

  bases: ['oak','walnut','marble','travertine','limewash','clay','fabric',...,'generic'],

  /* 每个基底属于六大类里的哪一类。UI 用它给下拉加前缀（"木-蜜色橡木"）、分组、配色——
     调用者不必自己抄一张 base→类别 的表，也不会和 materialParams 的裁剪口径漂移。
     `generic` 在这里是 'paint'（声明写的是 generic，但参数面按涂料给）。 */
  baseCategory: { oak:'wood', marble:'stone', metal:'metal', boucle:'fabric',
                  plaster:'paint', glass:'transparent', generic:'paint', ... },

  /* §8.8：每个基底的**可调参数面**，已按类别裁剪（木/石/金属/织物/涂料/透明）。
     调用者的材质面板直接用它生成控件；`baseParams` 里的 params/labels 是内核内部参数，
     不是对外旋钮。 */
  materialParams: {
    oak: [ /* color, roughness, textureScale/Rotation, normalScale,
             unevenness{Scale,Rotate90,Amount}, overlay{Texture,Scale,Strength},
             clearcoat(+Roughness), sheen(+Color/Roughness), specular(+Color) */ ],
    boucle: [ /* 同上，但没有 clearcoat —— 织物不清漆 */ ],
    glass: [ /* transmission/thickness/attenuationColor/ior + specular；没有贴图旋转 */ ],
    ...
  },
  materialParamMatrix: { color: [...六类], metalness: ['metal'], ... }
}
```

**`affects` 是最值钱的字段**：调用者一看就知道哪根滑杆能实时拖，哪根要"松手再提交"。

**`section` + `sections` 负责"面板怎么摆"**：`bucket` 是第一层大桶（成像 / 光照与阴影 / 后处理 /
分辨率），`section` 是第二层折叠块（每个效果一个，带自己的总开关）。参数名不带前缀，
`section` 才是特性归属。示例页据此生成折叠节，标题右侧的总开关直接读 `sections[].toggle`——
关掉就是把那一个参数写成 `off` 值（强度 0 / 预算 0 / bool false），子项禁用但不消失。
`res` 这节没有 `toggle`：画面总得渲，没有"把分辨率关掉"这回事。

### 5.2 接口里**没有**的东西（有意留白）

`getSelection` · `project(point)` · `pick(x,y)` · `renderToImage` · `renderPanorama` · `ray(x,y)`

理由：调用者拥有相机与选中态，投影与拾取都是它自己的事；出图与多视口已明确不做。

---

## 6. 编辑模式交互时序（拖动一把椅子）

| 时机 | 调用者做的事 | 调用库 |
|---|---|---|
| 打开户型 | 解析数据 → IR | `setScene(ir)` → `await warmup()` |
| 空闲每帧 | 自己的 raf，相机交互 | `setCamera(cam)` → `render(dt)` |
| 鼠标悬停 | **自己的** OBB 解析拾取 | `overlay` 里的高亮对象由自己更新（库无 `setHover`） |
| pointerdown | 判定选中、记起始矩阵 | `overlay` 里的描边由自己更新（库无 `setSelection`） |
| pointermove < 3px | 什么都不做 | — |
| pointermove ≥ 3px | 算新矩阵（吸附/约束都在调用者） | `beginInteractive()` → `setTransforms([{id,m}])` |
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

100 件全可拖是调用者明确的业务要求，所以"猜哪些不会动"这条路直接放弃——它带来的复杂度远大于省下的几个 draw call。

> 分区错误的代价不对称：把可拖的归成 static，拖动那一刻要做几何手术（卡顿）；把不可拖的归成 dynamic，只是白花 draw call。所以默认**宁愿多标 dynamic**。

### 7.3 实例化分组

**组键 =（几何 id, 基础材质 hash, 特征位掩码）**

- 特征位（是否有 clearcoat、法线贴图、双面…）取**组内并集**，具体数值逐实例给。否则 A 有清漆、B 没有就得拆成两个 shader 变体，实例化收益全丢。
- **逐实例参数**：颜色走内建 `instanceColor`，粗糙度/金属度/清漆走自定义 attribute（`aSurf` 三个 float），带宽可忽略。
- **透明件不进实例组**：透明必须按距离远→近排序，组内无法单独排序。

> **M3-3 / M3-4 落地情况（v1）**
>
> 1. **逐实例参数按维度判断**，不是"整件一个开关"：只有"这一件各槽都相同、且材质真的用它"的维度
>    才能从中性化里摘出来。颜色要额外排除 `tint:'replace'`（那是有意覆盖）；
>    粗糙度要排除有基底的材质（基底直接写 `roughnessFactor`，材质上的值被丢掉）。
>    不满足的维度，数值进组键 —— 宁可多一个组，也不能让"2 号槽红、5 号槽灰"渲染成一个色。
> 2. **拆组不池化**：`patch` 只影响一件时，把该实例从组里摘出来变成独立 Mesh
>    （组内用最后一个实例补位、只改 `count` 与 `instanceMatrix`），组空了就把 `InstancedMesh` 从场景里摘掉。
>    摘出来时会把逐实例的颜色/粗糙度/金属度**烤回新的独占材质**，摘完的样子和摘之前一模一样。
>    代价是这一件 draw call +1 且不会自己回组（要回去只能 `setScene`）。
>    池化 + 预留 `2N` 容量属于性能优化，等 M4 真的量到抖动再补。
> 3. **`aSurf` 用自有 define（`H3D_INSTANCED`）开关，不用 three 的 `USE_INSTANCING`**。
>    后者只在**顶点**着色器前缀里定义，片元里根本看不到 —— 踩过一次：顶点侧注入生效、
>    片元侧整段被 `#ifdef` 跳过，属性白写，而且画面只是"金属度全变 1"，很难看出是它。
>
> 另外：凑不齐 2 件的组仍用普通 `Mesh`（包一层只多一次间接）；半透明件与不可见件直接独立成 Mesh
> —— 后者是因为组内没法单独隐藏，硬塞进去只能靠零缩放矩阵，会把阴影包围盒带歪。

### 7.4 材质覆盖三档

| 档 | 粒度 | 实现 | 成本 | 场景 |
|---|---|---|---|---|
| 参数级 | 单件，只改数值 | 逐实例 attribute | 微秒，**不拆组** | 拖滑杆：粗糙度、颜色、清漆 |
| 槽位替换 | 单件，换材质描述符 | 拆组，组内 1 实例 | 毫秒 | "这把椅子换成胡桃木" |
| 场景级 | 全局 | 所有引用组重编译 | 视引用数 | 材质库统一改 |

> 拆组必须**池化 + 预留容量 `2N`**：只改 `count` + 搬矩阵，不做 `new InstancedMesh`（后者会重新分配 GPU 缓冲，1~3ms 抖动）。代价是 draw call +1 且永久。

> `aUvOffset`（逐实例 UV 偏移）**在 shader 里预留位置但不启用**。将来若做材质图集，"换木纹"就变成改 UV 偏移，完全不拆组。不预留的话以后要加就得改 shader 变体。

### 7.5 高模 + 低贴图的压力模型

调用者的素材是"高模、贴图较小"，瓶颈在**顶点吞吐 + draw call**，所以：

- 贴图压缩（KTX2）从刚需降为可选；
- **实例化只解 draw call，不解顶点**（同一个 2 万面模型放 6 份，顶点照样跑 6 遍）；
- **阴影默认用原模**。OBB 粗壳会毁掉影子形状（椅子变一个实心方块），所以它只在**低档位**作为可选项，属于降档手段而非默认；
- **LOD 只用于阴影**。调用者给不了低模，所以主视角永远用原模；`asset.lods` 字段预留，一旦提供，**只有 shadow pass 换低模**（影子本来就软，看不出差别，顶点直接减半）。主视角的顶点压力靠 `shadowSize` / 把那几盏灯的 `shadow` 关掉来降，不靠 LOD。

### 7.6 画质参数集（不是档位枚举）

```js
// 管线、画质、成像共用一个入口（键就是 describe().params[].key，不带前缀）
setRender({ msaa, aoScale, aoStrength, fogScale, bloom, dof,
            shadowSize,
            shadowUpdateHz, shadowSoftness, shadowRadius, dprCap,
            exposure, toneMapping, background, environment, environmentIntensity,
            gradeContrast, gradeSaturation, gradeTemperature, gradeLift, gradeVignette })
```

`dprCap` 是**绝对像素比**：`缓冲 = CSS × 这个数`（0.25~2，默认 1）。不跟设备 dpr 取 min，
也没有"0 = 跟随设备"的特例 —— 绝对值下那个取值没有意义，而"面板上的数"与"缓冲多大"必须一一对应。

**投不投影归每盏灯自己**：`IR.lights.slots[i].shadow` / `setLights({slots:[{slot, shadow}]})`。
每盏投影灯 = 一次全场景深度 pass，代价由调用者逐灯权衡；没有全局预算替他截断。
sun / spot / point 支持 —— 点光阴影是 cube map（6 遍，代价高）；area / hemi 在 three 里不投影。
`describe().lights[].fields` 只给可投影的灯放 `shadow` 这一项，UI 不另抄类型表。

`shadowUpdateHz` 是**阴影节流**（默认 0 = 每帧）：动画期间阴影更新频率可以低于渲染帧率（建议 15）。影子本来就软，慢半拍肉眼几乎看不出，成本降到 1/4。

`shadowSoftness` / `shadowRadius` 是**阴影类型**（默认 `0` = PCF 硬边；`1` = VSM + `shadowRadius` 像素半径）。three r187 废弃了 `PCFSoftShadowMap`（用了会退化成 PCF 并告警），VSM 是唯一还能做宽半影的类型。但 VSM 有代价：每盏投影灯多两遍高斯模糊、有 light bleeding（实测 `radius≥2` 时窗框上冒亮线）、且 receiver 也会 cast shadow。默认 PCF 是实测后的选择——**画面"影子硬"的大头往往不是滤波核，而是阴影区太暗**：阴影区亮度由天光（hemi/IBL）决定，主光只照照亮区，两者对比度才是观感的主因。先把天光给足、降低 AO，再考虑 VSM。

不做 `'high'|'low'` 这种黑盒枚举——不同低端设备的瓶颈不一样（有的怕填充，有的怕顶点），枚举档位总有一档不合适。**库不做自动降档**，只暴露 `stats`（draw call / 帧耗时 / 顶点数 / 显存估算）让调用者自己决定何时换档。

> **M4-1 落地情况**：全部收在 `setRender` 一个入口里（`msaa` / `dprCap` / `shadowSize` /
> `shadowDistance` / `castShadowMinHeight` / `shadowUpdateHz` /
> `shadowSoftness` / `shadowRadius`）。调用者不必记哪个键归哪个 setter —— 那三个 setter 已经删了。
>
> 三处与初稿的偏差，都是实测逼出来的：
>
> 1. **`msaa` 走 composer 主缓冲的 `samples`**，不是 `WebGLRenderer({antialias:true})`。
>    后者创建后改不了，而且开了它 three 会绕过 composer 的离屏缓冲 —— 后期链直接失效。
> 2. **投影预算后来改成了逐灯 `shadow`**。初稿的全局 `shadowLights=1` 会把室内主光的
>    影子摘掉（那是改画面，不是降档）；先提到 2，最终取消预算，交给每盏灯自己决定。
> 3. **`shadowSize` 对方向光是目标值、对聚光是上限**，且向下取 2 的幂。
>    第一版写成"一律取 min(基准, 值)"，结果太阳基准 2048 → 调 4096 完全不生效。
>    实测 2048→4096 只在影子边缘一个像素内有差别（0.165% 像素），代价是 4 倍显存。
>
> 一条新加的观察：`stats.drawCalls` 在开了 `shadowUpdateHz` 之后会随帧波动（没跑 shadow pass
> 的那一帧更少）。这仍然是对的（它就是这一帧的数），但"预算判断"要取一段时间最大值。
>
> **`dprCap` 的两个坑（都已修）**：填率是这套管线唯一真正会拖垮帧率的东西（AO/雾/辉光/调色
> 全是全屏 pass），所以 `dprCap` 是降档的第一杠杆，而它曾经**完全无效**：
>
> 1. `HomeRenderer` 原来拿 `canvas.width` 判断"要不要 resize"，而 `setPixelRatio()` 自己就把
>    canvas 改到新尺寸了 —— 改完 dpr 之后那个判断恒为 false，管线收不到 `setSize`。
>    现在按"管线最后一次 setSize 用的 CSS 尺寸 + 像素比"记账（`#pipelineSize`）。
> 2. `EffectComposer` **在构造时把 pixelRatio 抄了一份**（`_pixelRatio`），之后 `setSize` 用的
>    都是抄下来那份。不先对齐它，`composer.setSize()` 仍按旧倍数算尺寸。
>
> 两个坑叠在一起的表现是"画面变糊，但 GPU 一秒没省"（实测 3840²→1920²，scene pass 依旧 13ms）。
> `stats.buffer` 就是为这类问题加的：它就是 composer 主缓冲的像素尺寸，跟 `canvas.width` 分叉
> 即说明 dpr 没传下去。`perf-check` 有一节专门断言"改 dprCap 后 buffer 跟着变"。

### 7.7 动画通道

> **v1 不做骨骼与变形。** 家装场景里基本没有角色，素材侧也一个骨骼样本都没有——没有样本的能力等于无法验证。
> 本节设计保留，`kind:'skinned'` 与"收养整棵子树"的方案留到 v2 启用。
> 顺带解掉一条实现负担：材质不再需要"逐实例 attribute + 逐物件 uniform"双路径。

动画**全部归调用者**，库不持时间轴、不做 `AnimationMixer`。按形态分三类：

| 形态 | 例子 | 通道 | 库的动作 |
|---|---|---|---|
| 刚性变换 | 门（推拉/旋转）、窗（平开/外开）、抽屉 | `setTransforms` | 写矩阵 + 标脏阴影 |
| 材质表现 | 灯亮灭调光、电视画面、UV 滚动 | `setLights` / `patch({materialParams})` | 写 uniform |
| 骨骼 / 变形（v2） | 人物、宠物、布料骨骼 | 收养子树（`kind:'skinned'`） | 只渲染，不碰骨骼 |
| 氛围微动 | 浮尘、雾的漂移 | 库内置 | 由 `render(dt)` 驱动内部时间 |

**刚性变换的枢轴**：门板节点若以自身中心为原点，直接绕轴转会"飞出去"。调用者可给 `item.pivot`（局部枢轴点），库在应用矩阵时补偿 `T(-pivot) · M · T(pivot)`——一次矩阵乘法，成本≈0。

**骨骼通道的代价（v2 预案，v1 不实现）**：

- 每件 **1 draw call / 材质槽**，不实例化、不合批；
- 阴影 pass 同样要渲它（骨骼计算在 GPU，成本可接受）；
- `frustumCulled = false`（见 §4.1）；
- 材质需要两条赋值路径：逐实例 `aSurf` attribute（实例组）与逐物件 uniform（骨骼件）——**这条随骨骼一起推迟到 v2**；
- 槽位编号 = 子树 DFS 遍历遇到的 material 顺序（文档写死，调用者依赖此规则）。

**时间语义**：`render(dt)` 的 `dt` 单位秒，库内 clamp 到 0.1s（切标签页回来会有几秒的大 dt，浮尘会瞬移）；`render(0)` 表示"画这一帧但不推进内部时间"，用于"暂停动画但仍要重画相机"。

**两个禁止**：

1. **动画期间禁止 `beginInteractive()`**——它冻结重建与阴影，会导致"门在动、影子钉在原地"。
2. **`locked` 缓存策略不冻结矩阵与时间**——否则浏览模式里门打不开。

---

## 8. 材质契约

### 8.1 材质分两层：基底（图案）+ 细节（颗粒）

两层是**正交**的，可以单独用也可以叠加，这是 M2 的核心决定：

| 层 | 空间 | 回答什么问题 | IR 字段 |
|---|---|---|---|
| **基底 surface** | **UV 空间**（按"一块料多少米"铺） | 这块料**是什么**：年轮、织纹、石纹、板缝 | `base` + `surface` |
| **细节 detail** | **世界空间**（按"每米多少周期"铺） | 这块料表面**糙不糙**：颗粒、刷痕、绒毛 | `bump` |

分开的理由很实在：

- 图案必须跟着 UV 走，否则同一块料铺到地板和茶几上图案密度会不一致；
- 颗粒必须跟世界走，否则合批之后不同物件之间会断开（几何合并了，UV 不再连续）；
- 调用者只给一张贴图、不给基底时，也应当有表面颗粒——那是 detail 的活，不是 base 的。

```js
// 木地板：年轮（基底）+ 木屑颗粒（细节）
{
  base: 'oak',
  surface: { size: [1.6, 0.4], colors: ['#c99a62', '#93612e', '#6a431f'], params: [14, 0.9, 0.12, 0.46], seed: 16 },
  bump: { scale: 30, amount: 0.16, aspect: [0.2, 1, 1] },
}
// 乳胶漆墙：只有颗粒
{ pbr: { color: '#b9b6ad' }, bump: { scale: 22, amount: 0.13 } }
```

- `bump.scale` 是**每米多少个噪声周期**（涂料 22 / 木 30 / 石 26 / 地毯 85），`amount` 是强度，0 = 不注入（省一次着色器编译）；
- `surface.size` 是**一块料多少米**，`colors` 最多 4 个（水磨石的骨料用第四色）、`params` 最多 4 个，语义由基底定义（写在 README 的材质表里）；
- 内建基底表随**库版本**走，调用者不能注册新基底；
- **必须有 `base:'generic'` 兜底**：只有 PBR 参数 + 细节层，没有图案。否则调用者拿来的每张木纹贴图都得硬塞一个 `'oak'`，反而失真；
- 基底 id 必须**稳定、语义化**——改名会破坏调用者已存的数据。

**实现方式**：`onBeforeCompile` 字符串注入到 `MeshStandardMaterial`，不是自写 ShaderMaterial。
重写等于把 three 的 IBL、区域光、阴影、色调映射全复制一遍还得跟着升级；字符串替换虽然脆，
但它脆在编译期——换版本立刻报错，不会悄悄画错。

**抗锯齿：烘焙成贴图，不靠 `fwidth` 硬扛**（v2 起，见 §8.1.1）。

### 8.1.1 基底烘焙（GPU 离屏 → 贴图）

解析式求值每像素要跑几十次 hash，而且**没有 mipmap**：掠射角下高频（顺纹 40 周期、导管孔
520 周期）残留成摩尔纹/锯齿，MSAA 也管不了片元函数内部的走样。做法改成**烘焙**：

- **用现有的内核 GLSL 离屏渲染**到 render target，读回成贴图。内核代码一行不改，
  逐像素与解析式一致；不把 GLSL 翻译成 JS（16 个内核、上千行，翻译必然漂移）。
- 产出 **2 张贴图**：`color`（RGB，sRGB 编码）与 `aux`（G = 粗糙度）；法线在 CPU 端
  从高度场中心差分得到第三张 `normalMap`。三张都带 mipmap + `anisotropy=8`。
- **绕过带限**：烘焙时整段 shader 的 `fwidth(` 替换成恒 0，否则 512 分辨率下 520 周期的
  导管孔会被判成"采不动"而提前淡掉。
- **坐标口径不变**：颜色/粗糙度在 shader 里用 `vUvM / uSize` 采样（和解析式同一个坐标），
  所以不需要为每件不同的 `uvMeters` 去 clone 贴图改 repeat；法线走 three 的 `normalMap`
  槽，按 `repeat = uvMeters / size` 换算。
- **参数仍然实时**：颜色/粗糙度/清漆/凹凸/缩放全是 uniform 或 `uRoughAdd` 偏移，改了就生效；
  只有"换基底"与"改 `surface.size`"才重烘焙（首次用到某块料时烤一次，按
  `内核|colors|params|seed|bump` 缓存，上限 48 条）。
- **代价**：显存约 4MB/块料；512² 铺 1.6×0.4m 时一像素 3.1mm×0.78mm，导管孔级别的
  细节采不住（会被 mipmap 平均掉）——这是"用细节换抗锯齿"的明确取舍。

没有 `WebGLRenderer` 时（node 单测）自动退回解析式路径，行为与 v1 相同。

**木纹的环距必须由内核自己保证**（`materials/surface/bases.ts` 的 `WOOD`）：年轮是
`fract(相位)`，环距 = `1/(d相位/dy_config)`，所以相位里的任何扰动**只允许沿 x 变**
（只让环上下起伏），沿 y 变就等于在改环距本身。曾经按 `(2,6)` 采样的 fbm 做扭曲，
它在 y 上的相位梯度实测 **4.1~25.3**（年轮频率只有 14），把局部环距推成 **0.55~3.4 倍**
——画面里就是"某两根木纹隔得特别开"，而这组特征逐 tile 相同，放大后直接读成阵列感。
现在扭曲场与那道 `sin` 的噪声都把 y 压成常量、带限只看 x 足迹（`fpX`），环距恒定，
起伏只剩沿板长的缓波。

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

**关着的灯就写成 `intensity: 0`**（声明阶段与运行时都一样）：槽位仍然占着那一路灯，
"开灯"只是把数值改回去，不重编译、不重建场景。**不要**用 `visible:false` 或删槽位表达关灯 ——
那等于"少一盏灯"，shader 的 `NUM_*_LIGHTS` 变了，全场景重编译。

```js
// setScene 时声明：一盏现在关着的落地灯 + 一盏正在用的太阳
// `id` 可选但**强烈建议给**：运行时按 id 寻址，中间插一盏灯也不会漂
lights: { slots: [
  { id:'sun',  type:'sun',  dir:[az, el], color:'#fff2e0', intensity:2.1, shadow:true },
  { id:'floor', type:'spot', color:'#ffd9a8', intensity:0, pos:[x,y,z], rot:[rx,ry], angle:0.62, shadow:true },
  { id:'shade', type:'area', color:'#ffe6c0', intensity:2, pos:[x,y,z], size:[1.2,0.6], rot:[rx,ry,rz] },
], shadowFocus:[0, 0, 1] }                  // Z-up：第三个数是高度

// 运行时只改数值。给 id 就按 id 找，只给 slot 才按下标
setLights({ slots: [
  { id:'floor', intensity: 3.2 },              // 开灯
  { id:'floor', intensity: 0 },                // 关灯（阴影贴图随之冻结）
  { id:'floor', pos:[x,y,z] },                 // 移动灯具：朝向由 rot 决定，内部 target 跟着走
  { id:'floor', rot:[0.2,-0.4] },              // 聚光只有 XY 两轴，局部 -Z 先绕 X 再绕 Y
  { id:'shade', size:[2,1], rot:[rx,ry,rz] },  // 面光的宽长与三轴旋转
  { id:'floor', angle: 0.5, penumbra: 0.35 },  // 锥角 / 半影
], shadowFocus:[0, 0, 1] })                 // 太阳的位置中心（dir 绕它转）
```

**id 与 slot 的关系**：两者都能寻址。都给了却互相矛盾时以 id 为准（id 是"哪一盏灯"，
下标只是它此刻的位置，随时可能变）。**id 找不到就直接失败并告警 `LIGHT_ID_UNKNOWN`，
绝不退回下标** —— 那会改到另一盏灯上，比什么都没发生严重得多（调用者拿的可能是上一轮场景的 id）。
重名不静默改名：后出现的那个降级成"没有 id"并告警 `LIGHT_DUPLICATE_ID`。

**绑定灯具不是库的概念**。一盏灯挂在哪件家具上、家具动了灯怎么跟着动，都由调用者算：
用物件矩阵乘一个相对偏移得到世界位姿，再 `setLights({ id:'shade', pos, rot })` 发进来。
库永远只看见一条扁平的槽位表（`lights.ts` 开头那段话就是这件事）。

| 改动 | 代价 |
|---|---|
| 强度 / 颜色 | uniform，1 帧 |
| 方向 / 位置 / 锥角 | shadow map 脏，重画一遍阴影 pass（几 ms），**不重编译** |
| 强度归零 | 同上，而且这盏灯的阴影贴图会被**冻结**（零强度灯不需要影子，也不该每帧再画） |
| 增 / 删灯、改 `type` | **全场景重编译 → 禁止**，库只给 `LIGHT_FIXED_AT_SCENE` 告警 |
| 改 `shadow`（逐灯投影） | three 在渲染时按 `castShadow` 收集阴影灯，不重编译；要求重画一次该灯的阴影贴图 |
| 换 IBL preset | 换纹理，不重编译（前提：**永远绑着一张 envMap，从不设 null**）。当前只能改 `IR.env` 后 `setScene` |
| 投影灯数量 | 无全局上限，逐灯配置；每盏多一趟深度 pass，建议 ≤2。点光 cube map（6 遍）→ 不支持 |

**画面底子是 `setRender` 的 imaging 那一段**：色调映射、曝光、背景、环境图、环境强度与旋转。同样只写 uniform，
可以每帧跟着滑杆调；`renderer.env` 读回当前值（"现在环境到底是什么样"以它为准，不要从
three 对象反查）。**换 preset 不在这条通道**：要重新数学生成等距柱状图再过一遍 PMREM，
写了只会得到 `ENV_PRESET_NEEDS_SCENE` 告警。

典型用法是"一天里的时间"：`setLights` 把太阳/月亮的方向、颜色、强度一起带过去，
`setRender` 把环境压暗、把曝光抬一点。这两件事必须同时发生 —— 只改灯会出现
"太阳落山了，屋里还是白天"的假夜景。几点钟该是什么样（曲线、色温、室内灯何时亮）
是家装业务语义，属于调用者，库里不写死；示例页把它收在 `pages/mood.js` 一个模块里。

**改方向不改距离**：建场景时太阳摆在 `focus + dir×60`，`setScene` 末尾的 `fitShadowToScene`
会把它收到 `中心 + dir×radius×2` 并按这个距离配阴影相机的 near/far。运行时 `setLights({dir})`
只沿新方向重摆，**距离保持现状** —— 如果按固定距离重摆，灯会被甩到 far 平面之外，
采样落在视锥外按"无遮挡"算，表现为灯亮着、画面正常、**影子整体消失**（有回归测试）。

**投影与亮灭是两件事**：每盏灯自己决定 `shadow`。`shadow:true` 且 `intensity:0` 的灯贴图会被
冻结，不额外花钱；开灯时再解冻并要求重画一次。`shadow` 可以运行时改（不重编译），
所以"先按不投影摆着、以后再打开"也支持。

**强度单位**：three r155+ 是物理光照，`sun`/`point`/`area` 的 intensity 单位互不相同。对外统一成**相对强度**（`1.0` = 基准场景里调好的基准），库内部换算——否则调用者按 three 文档填数，光照会偏 100 倍。

**IBL 不判断内外**：three 的 envMap 是"无限远环境"，只有方向没有位置，不存在"墙内墙外"。单房间场景里"只有室内看得到"是三个巧合叠出来的：相机被限在室内、窗光是朝内的区域光、环境贴图本身是手绘的室内近似。库只提供 `env.preset` 切换，房间/门户/内外全是调用者语义。调用者要做的是：相机加户型约束、按所处房间选 preset、用 `env.rotation` 把 IBL 里的亮斑方向对齐窗户。

**已知限制：光穿墙**。区域光不投影，隔壁房间的灯会照亮本房间。缓解靠"主光用方向光（有阴影、被墙挡）+ 区域光只做近窗补光（小 `distance`/`decay`）"。单房间视角通常不暴露，俯视与全屋漫游会暴露。

### 8.5.1 贴图通道（M2-4 落地）

材质描述符里只出现**贴图 id**，`Texture` 对象装在 `ir.textures` 另一张表里 —— 这样描述符
永远是纯数据，可以 `JSON.stringify` 做 diff / 缓存键（`patch` 的材质缓存就靠它）。

| 槽 | IR 字段 | 说明 |
|---|---|---|
| 颜色 | `material.map` | 乘在 `pbr.color` 上（glTF 语义）；`tint:'replace'` 时整张丢掉 |
| 法线 | `pbr.normal.map` + `scale` / `flipY` | `flipY` 落 `normalScale.y` 取负（three 没有贴图级开关） |
| ORM | `pbr.orm.map`（+`aoStrength`） | 一张图喂 `aoMap.r` / `roughnessMap.g` / `metalnessMap.b`，与 glTF 一致 |
| 独立 AO | `pbr.ao.map` + `strength` | 与 `orm` 同时给时只覆盖 AO 那一槽 |
| 自发光 | `pbr.emissive.map` | 与 `emissive.color/intensity` 相乘 |

**三条不许动的口径**：

1. **`texture.size` 缺省不推算**。缺省 = 一张图铺满 UV 0~1（glTF 语义）。GLB 自带贴图的
   美术就是按 0~1 做的，一旦默认按米平铺，布纹会被重复成 2.1×0.9 次还露接缝。
   给了 `size` 才走 `repeat = uvMeters / size`，此时**克隆** `Texture`（共享 `source`，
   GPU 上仍是同一张图），不动调用者的原对象。
2. **不越权覆盖加载器的成果**。`colorSpace` / `wrap` / `aniso` 只在 IR 显式声明时强制，
   否则保留 `Texture` 原值 —— GLTFLoader 已经设对了，覆盖等于把美术的成果抹掉。
   只有 `channel` 例外：**缺省强制 0**，因为本库几何只保证一套米制 `uv`，
   照搬 glTF 的 TEXCOORD_1 会"挂了但静默不生效"。
3. **不复用**。贴图严格跟随它的物件，引用归零立刻释放；库不维护跨场景贴图池，
   同一张 `Texture` 不能跨 `setScene` 第二次使用（见 §9.1）。

### 8.6.1 玻璃：为什么不用 `transmission`

`transmission` 是 three 现成的通道：把物件从主渲染摘出来，把"不含它"的场景渲到一张
半分辨率纹理，主 pass 里按 IOR 偏移采样。效果真，但代价固定且不归调用者控：

- **只要有一块玻璃就 +1 遍全场景**（与玻璃面积无关）；
- **不投彩色阴影**（阳光穿过玻璃的光斑、彩色投影都没有）；
- **叠层互相看不见**（采样的场景里没有别的玻璃）；
- 与 composer 的配合需要额外验证（它在 `renderer.render` 内部再起一趟）。

而玻璃后面**本来就是场景本身**，`transparent` 混合天然"看得见后面"。所以 v1 走程序化：

| | transmission | 程序化（`base:'glass'`） |
|---|---|---|
| 看得到后面 | 采样背景纹理 | alpha 混合，直接看 |
| 折射位移 | 有 | 无 |
| 代价 | +1 遍全场景 | 该物件自身的填充 |
| 磨砂 | `roughness` + 透射模糊 | `roughness` 糊开 IBL 反射 |

**平窗玻璃看不出折射**，磨砂要的恰恰是"糊"，所以缺的这一项在日常场景里几乎不可见 ——
真需要折射时再单独加通道，不必现在背那笔固定开销。

实现见 roadmap M2-6。两条已知限制必须在调用者文档里说清：
屏幕空间 AO 不区分透明（玻璃下方会轻微压暗）；同深度的两块玻璃没有稳定排序保证。

### 8.6 灯具联动（库不认识"灯具"）

家装里"灯具模型 + 光源 + 开关"是一件业务，但库只看到两件互不相关的东西：

| 表现面 | 走哪条通道 | 代价 |
|---|---|---|
| 灯罩 / 灯泡自发光 | `patch({ op:'materialParams', id, slot, params:{ emissive:{ color, intensity } } })` → 写 `emissive` / `emissiveIntensity` 两个 uniform | 微秒，不重编译；这一件会从实例组摘出（+1 draw call），灯具一般单件 |
| 实际照亮场景 | `setLights({ slots:[{ slot, intensity }] })`，0 ↔ N | uniform；到 0 时阴影贴图冻结 |

调用者的"开灯"就是在同一次操作里发这两条；库不需要知道它们属于同一个灯具，也不需要 `follow:{itemId}` 这种语义耦合。灯的世界坐标由调用者从模型矩阵算出传给 `setLights`（一行矩阵乘法）。

> 逐实例自发光（`aGlow`，一串同款筒灯只拆一次）还没有做：现在 `patch` 会把这件从实例组摘出。
> 灯具基本都是独件或少量，先不为它加一条 attribute 通道；等"一排 8 个筒灯逐个亮"真出现再说。

**HDR 余量：本来就有**（实测更正）。`EffectComposer` 的 `renderTarget1/2` 默认是 **`HalfFloatType`**（r160 与 0.187 实测一致），所以 `emissive > 1` **不会被截断**，bloom 拿得到真实的高光，`emissive` 想开多大就开多大。这一点很容易被误判成"8bit 管线做不了光晕"，结论恰恰相反。

**真正的量化损失在输出端**：最终合成把画面写进画布的 8bit sRGB，大面积渐变（墙、天花板）在掠射角会出现**条纹**。解决靠**输出前 dither**，与中间缓冲的位深无关。

> 两条容易混淆的概念，都跟"用户有没有 HDR 显示器"无关：中间缓冲的位深决定"能不能留住高光"，输出位深决定"渐变更不更平滑"，显示器只决定"最后能亮到多少"。三者是三个环节。

另：薄壳灯罩要允许 `doubleSided`，否则背面不亮。

---

### 8.7 帧耗时分段（M4-4）

`stats.frame` 只有"库这一帧总共多少毫秒"，查不出钱花在哪。`stats.segments` 把它拆开：

| 段 | 是什么 |
|---|---|
| `shadow` | 阴影 pass 提交（CPU 单独包 `shadowMap.render`；GPU 时间计在 `scene`，查询不许嵌套） |
| `scene` / `ao` / `fog` / `composite` / `bloom` / `grade` / `output` | 各 pass |
| `resize` | 真的换画布尺寸那帧才有值 |

每段 `{ last, p50, p95, max, samples }`，同一个 120 帧滚动窗口；`passes` 的键集随当时
pass 链走（关 bloom 就没有 bloom 段）。GPU 列需要 `EXT_disjoint_timer_query_webgl2`
（结果晚 1~2 帧；不支持时恒为 null），**整帧 GPU 不做查询** —— TIME_ELAPSED 不许嵌套，
改为把各段的按帧结果记进台账，一帧全部到账后求和（缺段的帧作废）。

**开关与默认值（M4-5）**：统计**默认关闭**（测量是调用者的选择，库不替他花
CPU/GPU——GPU 查询还有驱动开销），`stats.frame` 读到全零、`stats.segments` 为 null。
`setStats({ enabled, gpu })` 打开：`enabled:true` 开 CPU 全套（窗口从零积累）；
`gpu:false` 只停 GPU 计时查询（驱动开销归零），CPU 分段照常出数。CPU 侧每帧
成本 ~20µs。开关是期望值：管线重建后仍生效。

**三条读数纪律**（最容易读错的地方）：

1. **分段之和 ≠ raf 间隔**。分段之和是库内提交（~3ms）；raf 16.7ms 里剩下的是 GPU
   执行、等 vsync、调用者自己的代码 —— 不是"哪里藏着没统计的时间"。
2. **p50 不能相加**。shadow 节流帧根本不进窗口（各段窗口是不同的帧子集），
   "各段之和 ≈ 总提交"只在 `last`（同一帧的原始值）上成立；验收断言也只写在 last 上。
3. **quad pass 也会进 `shadowMap.render`**。每帧 `renderer.render` 被调用 ~19 次
   （主场景 + 各全屏 pass），全屏 quad 的场景没有投影灯，three 立即早退 ——
   库按 `lights.length` 过滤，否则 18 个 0 会把真实值淹成 p50=0。

### 8.8 内置材质参数（**已实现** —— v1.5 参数面板与 IR 扩展）

> **状态：已实现**（roadmap M5-1）。本节是"每个基底暴露哪些参数"的唯一权威来源：
> UI 参数面板按它生成（`describe().materialParams`），IR 扩展字段按它命名。
> **改动此表要过调用者确认** —— 变量名会进调用者已存档的场景 JSON，改名等于
> 破坏他们的数据（同 §8.1 基底 id 的稳定性要求）。
>
> 落地形态（三条与初稿的对应关系，实现前定死在本节）：
> 1. **材质目录**来自参考场景 `legacy/scene.html` 的 14 套内核（木 1 / 石 5 / 织物 7 /
>    涂料 2）+ 平涂墙、白灰墙、深色木器、金属、玻璃 = **29 个内建材质**（另有若干兼容别名）。
>    每个内核自带的四个工艺参数（年轮数 / 扭曲 / 导管孔 / 基准粗糙……）**不进参数面**，
>    只作为基底内部缺省；对外就是下面这张表。
> 2. **`unevennessNormalTexture*`** = §8.1 的 detail/bump 层，IR 字段名是
>    `material.unevenness.{scale,rotate90,amount}`：`scale` 是频率倍率、`rotate90` 是
>    "绕竖直轴转 90°"勾选（旧字段 `rotation` 度数仍接受，按最近的 90° 折算）、
>    `amount` 是强度倍率；`material.bump` 仍是"每米多少周期"的内部频率，两者是倍数关系，
>    不是两层。
> 3. **`overlayTexture*` = 拼缝/纹样层**（§4 的 `pattern` 通道扩展成五种：板条 / 方砖 /
>    条纹 / 方格 / **人字拼**）。人字拼是长方形板的**真·人字铺**（不是鱼骨的平行四边形）：
>    板长 / 板宽按米给，`长/宽` 必须取**整数比**（人字铺只对整数比的长方形成立，
>    非整数时映射会漏缝），shader 里按四舍五入取整；实现是"转 45° + 按行错一格"，
>    在错位坐标系里就是规整的 A×1 矩形网格，缝/倒角/每块色差全复用矩形四边那套。`overlayTexture` 是下拉值、`overlayStrength` 是 0~100% 的 `uPatAmt`。
>    原来的「纹样缩放」**已删除**（固定 1.0）：格子由 `overlayLength/Width/Band` 按米直接给，
>    再叠一层整体倍率只会和"改板长"互相覆盖。空出来的位置是「旋转 90°」。
>    这一层**在有基底时始终注入**（`uPatAmt=0` 不生效），所以"从无到有"只写 uniform、不重编译。
>    **逐项参数照 legacy 的面板给**（`describe().overlayParams[种类]`）：板条有板长 / 板宽 /
>    缝宽 / 缝深 / 缝色 / 每块色差 / 错位方式（随机或每 N 行循环）/ 错位行数 / 错位距离；
>    方砖只有砖边 + 缝的四个量（齐缝，没有错位）；条纹是条带宽 + 线宽 + 明暗差；
>    方格是边长 + 缝 + 棋盘色差。**按种类各给一份**，不是一张大表 —— 全塞进去的话
>    方砖上会挂着"板长/错位行数"，拖了没反应，和控件坏了长得一样（legacy 的注释也写过这条）。
>    **姿态开关**（照 legacy 面板的「纹 · 旋转 90° / 随机镜像 / 随机转向」，默认全关）：
>    `overlayRotate` 整层转 90°（只转纹样、不转基底，板条换方向用）；
>    `overlayMirror` 每格随机镜像（翻 x / 翻 y / 双轴，板条这种窄条也能用）；
>    **每格姿态 `overlayPose` 是互斥的下拉（缺省 `'none'`）**，不是几个独立开关：
>    `'mirror'` 每格随机镜像（翻 x / 翻 y / 双轴，板条也能用）；
>    `'rotate4'` 每格随机转 0/90/180/270（只对正方形格）；
>    `'tileRotate'` **棋盘格错位旋转**（方砖专属）：按格号 `(cx+ry)` 的奇偶，隔一块把
>    砖面纹理转 90° —— 确定性姿态，不是随机；木纹/石纹一横一竖，铺出来是"方格编织"。
>    `'followRotate'` / `'followRotate90'` **跟随旋转 / 跟随旋转 90°**（人字拼专属）：
>    把基底纹理**按拼条切开**：整张料按纹样自身的 45° 转一次、每块以**板心**定位，
>    两族板之间自然错开 90°；颜色 / 法线 / 整体凹凸一起转。两者差一个 90°
>    （一个木纹沿板长、一个横跨板）。
>    板心必须用**正向** 45° 从 p 空间换回 q（`q = W·R(+45)·p`）：写反了旋转中心
>    落在镜像位置，每块板采到纹理里不同的区域。
>    角度 φ 是**常数**：把基底整张料按纹样自身的 45° 转一次，再绕**每块板自己的
>    板心**定位 —— 两族板之间自然错开 90°。**不要再按族加 45°**：那样等于把
>    已经错开的两族又转回去，两族木纹会同向（不跟板走）。
>    **缝边 3 像素内要把整体凹凸「跟随旋转」收掉**（`poseFade`，见 `pattern.ts`）：
>    绕板心转意味着采样坐标在缝两侧不连续，而整体凹凸的法线吃的是 `dFdx(噪声)`，
>    不连续处导数是尖峰 → 缝边排出一串锯齿（只改光照、不改覆盖率，覆盖率类指标
>    抓不到）。把**结果**按 `smoothstep(0, 3·像素, 缝距)` 收掉即可；改成"把采样
>    位置插值连续"反而更糟 —— 过渡带里 0.8m 的位移压在 2 像素上，导数更大。
>    默认关闭（不勾只叠一层干净的缝）。颜色走位移 `(R−I)(q−板心)`，法线与整体凹凸
>    另给"角度 + 板心"，注入段用缝那套切基把世界坐标转过去 —— 与方砖姿态同一个机制。
>    可选值按纹样种类给（`describe().overlayParams[kind]`）：板条只有 `mirror`，
>    方砖三个，人字拼两个跟随（`followRotate` / `followRotate90`）；条纹/方格没有姿态。越界值静默降级成 `'none'`。
>    缝位置不变（它们都只挪基底纹理在本格内的采样坐标，三张贴图共用同一位移）。
>    实现上它们是"挪基底纹理在本格内的采样坐标"——缝是格边，镜像/转向后仍落在原处，
>    所以动的只有基底纹理；三张贴图（颜色 / 粗糙度 / 法线）共用同一个位移。
>    **工艺量只有一份**：格子 / 缝宽 / 缝深 / 块间色差 / 缝色 全在 `materials/pattern.ts`
>    的 `OVERLAY_DEFAULT` 里，`normalize`（场景 JSON 的 `overlay`）与 `patch`（面板换纹样）
>    都从它取。换纹样**必须整套写**（`uPatP` / `uPatTint` / `uPatColor` 一起）——
>    只写 kind + 格子的话，原本没有纹样的料会沿用"空纹样"的 1mm 缝 + 缝深 0，
>    症状是"选了纹样但画面没反应"，而自带 `pattern` 的地板看着又是好的（踩过）。
>    另：`pattern`（工艺级手写）与 `overlay`（产品级）是同一个渲染层的两种写法，
>    归一化统一折成 `NormalizedMaterial.overlay`（没写 `overlay` 就按 `pattern` 反推）——
>    否则面板会在有板缝的地板上显示"纹样：无"，看起来像关不掉。
>    **抗锯齿照 legacy 的做法，不做"亚像素面积收敛"**：缝的覆盖率只用 `fwidth(dC)`
>    加宽过渡带（下限封到半个缝宽，因为 dC 在缝上是 V 形尖角，导数本身不稳）。
>    早期加过一层"缝小于 N 像素就收敛成整块暗 1.7%"，听着更正确，实际是走样主因——
>    收敛与否逐像素判，过渡区里相邻像素一个走面积、一个还在画线，缝就成了明暗点串。
>    实测（1× 渲染 vs 2× 降采样的逐像素差，纯地板区）：去掉这层后 p99 从 11/12 → 2/2，
>    对照"整层关掉"是 1。验收脚本 `tools/pattern-aa-check.mjs`（`npm run pattern:aa`）。
>    **法线照 legacy 用解析梯度**（`h3dPattern` 的 `gradQ`），不再 `dFdx(height)`：
>    槽只有五六个像素宽，dFdx 的 2×2 差分在相邻 quad 之间行列不同，缝边会出一排
>    2px 周期的亮暗齿（"拉链"）；这个图案解析可导，`dh/dd = πH/(2W)·sin(πt)`，
>    直接求导就是逐像素精确的坡度。注入段再用切基（`dp/dq` 的逆，含镜像行列式
>    符号与退化 UV 收敛）把它换算到世界→视图空间。两个必守的前提：
>    ① **高度公式与梯度公式必须同步改**（改倒角 W/H 就得重推 sin 项）；
>    ② **解析梯度不随距离淡出**（dFdx 是白捡的：高度差除以大足迹自然趋 0），
>    所以要自己按"缝有几个像素宽"收掉（`gLod`），否则远景地板会闪。
>    另外 `vH3dWPos` 必须乘 `instanceMatrix` / `batchingMatrix`（three 到
>    `project_vertex` 才乘）：漏了它，合批实例的世界坐标是错的，切基会集体歪。
> 4. **`textureScale/Rotation` 只作用在"基底与贴图"那条 UV 上**（§8.5.1 的口径不变：
>    没给 size 仍是一张图铺满 0~1）。语义是 legacy 材质面板那根"尺度"滑杆：
>    - **缩放不连累纹样层**：顶点里出两条 uv —— `vUvM`（基底 / 烘焙贴图，乘
>      `uvMeters × scale`）与 `vUvP`（拼缝 / 纹样，只乘 `uvMeters`）。板长 1.9m、
>      砖边 0.6m 是**施工尺寸**，拖一下贴图缩放就把地板拼成 3.8m 的板（或反过来）
>      是错的；花纹想多大是贴图自己的事。
>    - **旋转连纹样一起转**：语义是"整块料在转"（`textureRotation`），缝当然跟着转。
>      两者共用一个旋转矩阵，只是缩放那一项分开乘。
>    - 纹样层镜像/转向产生的"基底采样位移"是纹样 q 空间的，加到吃过缩放的 `vUvM`
>      上要补一次 `× uTexScale`；法线的切基也要用 `vUvP` 反解（`gradQ` 是对纹样 q 求的）。
>    - 调用者自带的贴图（map/normal/orm/ao/emissive）克隆一张 `Texture` 共享 source，
>      改 repeat/rotation；放回 1/0 时还原成原来那张，不重建材质、不重编译。
> 5. **物理属性走 `MeshPhysicalMaterial` 直映射**。内建材质（有基底的）**一律**是 physical：
>    六类里每一类都至少有一项物理参数（木/织物柔光、石/涂料清漆与镜面、金属各向异性、
>    透明透射），用 Standard 会让 `patch(clearcoat/transmission…)` 静默无效。只有"没有基底的
>    纯数据材质"（GLB 原材质那种）才走 `MeshStandardMaterial`。`transmission` 仍按红线 1
>    必须显式 opt-in。跨 0 的项（`USE_CLEARCOAT` / `USE_SHEEN` / `USE_ANISOTROPY` /
>    `USE_TRANSMISSION` / `USE_SPECULAR`）在 `describe()` 里诚实标 `affects:'recompile'`。
> 6. **`generic` 不是"第七类"**：它没有程序化层（库对 `base:'generic'` 不注入任何 shader，
>    实物是一条平色 PBR），所以参数面按**无基底材质**那一份给（颜色 / 金属度 / 粗糙度 /
>    自发光 / 贴图缩放旋转 / 法线强度），不露纹样、整体凹凸与物理属性 ——
>    露出来也点不动，比不露更糟。想要纹样的门 / 墙，把槽位换成真正的基底（涂料 / 木 / 石…）。

**定位**：v1 的材质模型是「基底（程序化图案）+ 细节（世界空间颗粒）」（§8.1）+ 贴图槽（§8.5.1），
参数零散；这一节把它收敛成**按六类基底组织的统一参数面**：`木 / 石 / 金属 / 织物 / 涂料 / 透明`。
「有 / 无」即该类基底的面板暴露此项；未暴露的项不走默认值、**根本不进 IR**（省 patch 体积，
也防止 UI 上摆一个永远不生效的滑杆）。

| 选项 | 白话名 | 说明 | 变量名 | 类型（控件） | 取值 | 木 | 石 | 金属 | 织物 | 涂料 | 透明 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 基础颜色 | | 物体表面基础颜色 | `baseColor` | color（拾色器） | RGB（sRGB） | 有 | 有 | 有 | 有 | 有 | 有 |
| 金属度 | | 控制材质是否为金属。0 为纯非金属（绝缘体），1 为纯金属。渲染中通常只有 0 和 1 是物理正确的，中间值用于过渡或脏旧效果 | `metallic` | float（拖动条） | 0.00–1.00 | | | 有 | | | |
| 粗糙度 | | 控制表面反光的模糊程度。0 为完美镜面（玻璃、抛光金属），1 为完全漫反射（粉笔、未打磨的石头）。值越高高光越散越模糊 | `roughness` | float（拖动条） | 0.00–1.00 | 有 | 有 | 有 | 有 | 有 | 有 |
| 自发光强度 | | 控制材质自发光的亮度，注意并不是光源。0 完全不发光；>1 配合后期产生泛光（Bloom） | `emissive` | float（拖动条） | 0.00–10.00 | | | 有 | | 有 | 有 |
| 自发光色 | | 材质自发光的颜色，通常配合发光强度使用 | `emissiveColor` | color（拾色器） | RGB（sRGB） | | | 有 | | 有 | 有 |
| 贴图缩放 | | 材质贴图缩放比例 | `textureScale` | float（拖动条） | 0.00–4.00 | 有 | 有 | 有 | 有 | 有 | |
| 贴图旋转 | | 与 normalTexture 一同旋转 | `textureRotation` | float（拖动条） | 0.00–360.00 | 有 | 有 | 有 | 有 | 有 | |
| 法线贴图强度 | 细节凹凸强度 | 与贴图绑定的法线贴图（模拟凹凸）强度 | `normalTexture` | float（拖动条） | 0.00–4.00 | 有 | 有 | 有 | 有 | 有 | |
| 凹凸法线贴图叠加层缩放 | 整体凹凸缩放 | 乘在世界空间噪声的频率上；预设按类别给（木 30 周期/米、其它 24 周期/米） | `unevennessNormalTextureScale` | float（拖动条） | 0.00–4.00 | 有 | 有 | 有 | | 有 | |
| 凹凸法线贴图叠加层旋转 | 整体凹凸旋转 90° | 绕竖直轴把噪声体转 90°：木纹的丝状方向随之换向。只给 0° / 90° —— 噪声体转 37° 还是噪声，中间角度没有物理含义（原来那根 0~360° 滑杆已删；旧 IR 的 `rotation` 按最近的 90° 折算） | `unevennessNormalTextureRotation` | bool（勾选） | 开 / 关 | 有 | 有 | 有 | | 有 | |
| 凹凸法线贴图叠加层强度 | 整体凹凸强度 | 倍率：1 = 该类别出厂强度（木 .16 / 其它 .12） | `unevennessNormalTexture` | float（拖动条） | 0.00–4.00 | 有 | 有 | 有 | | 有 | |
| 纹样贴图叠加层 | 纹样 | 再叠加一层贴图和法线，用于模拟织物表面印花（方格、条纹）以及地板拼缝（方形、板条、人字拼） | `overlayTexture` | list（下拉框） | 无 / 条纹 / 方格 / 板条 / 方砖 / 人字拼 | 有 | 有 | 有 | 有 | 有 | 有 |
| 纹样贴图叠加层旋转 | 旋转 90° | 整层转 90°（只转纹样、不转基底）：板条换方向、条纹改竖条 | `overlayTextureRotate` | bool（勾选） | 开 / 关 | 有 | 有 | 有 | 有 | 有 | 有 |
| 纹样每格姿态 | 每格姿态 | **互斥的下拉（缺省"无"）**：随机镜像 / 随机转 0-90-180-270 / 方砖棋盘格隔块转 90° / 人字拼跟随旋转 / 跟随旋转 90°（按拼条切开基底并转 ±90°）。可用值随种类（板条只有镜像，方砖三个，人字拼两个跟随） | `overlayTexturePose` | list（下拉） | 无 / 随机镜像 / 随机旋转 / 棋盘格错位旋转 / 跟随旋转 / 跟随旋转 90° | 有 | 有 | 有 | 有 | 有 | 有 |
| 纹样贴图叠加层强度 | 纹样强度 | | `overlayTextureStrength` | float（拖动条） | 0.00–100.00 | 有 | 有 | 有 | 有 | 有 | 有 |
| 清漆 | | 物体表面覆盖的一层透明涂层 | `clearcoat` | float（拖动条） | 0.00–1.00 | 有 | 有 | 有 | | 有 | |
| 清漆粗糙度 | | 值越低涂层越光滑反射越锐利；越高越模糊，像哑光清漆或磨砂涂层。只影响涂层自身的反射，与物体厚度无关 | `clearcoatRoughness` | float（拖动条） | 0.00–1.00 | 有 | 有 | 有 | | 有 | |
| 透明度 | | 光穿过透明物体时的衰减量 | `transmission` | float（拖动条） | 0.00–1.00 | | | | | | 有 |
| 透明厚度 | | | `thickness` | float（拖动条） | 0.00–10.00 | | | | | | 有 |
| 透光颜色 | | | `attenuationColor` | color（拾色器） | RGB（sRGB） | | | | | | 有 |
| 折射率 | | 光穿过透明物体时的折射率 | `ior` | float（拖动条） | 0.00–2.50 | | | | | | 有 |
| 柔光 | 边缘柔光 | 模拟织物（天鹅绒、丝绸、麂皮）独特的"边缘光"或"逆光泛白"：光线打在表面微小绒毛上产生的背向散射 | `sheen` | float（拖动条） | 0.00–1.00 | 有 | | | 有 | | |
| 柔光颜色 | 边缘柔光颜色 | | `sheenColor` | color（拾色器） | RGB（sRGB） | 有 | | | 有 | | |
| 柔光粗糙度 | 边缘柔光粗糙度 | 控制光晕扩散程度：低（丝绸）光晕集中在很薄的边缘；高（天鹅绒）向表面中心扩散得更开 | `sheenRoughness` | float（拖动条） | 0.00–1.00 | 有 | | | 有 | | |
| 各向异性 | 拉丝反光 | 让高光"拉长"并随方向变化，模拟拉丝金属或丝绸 | `anisotropy` | float（拖动条） | 0.00–1.00 | | | 有 | | | |
| 各向异性旋转 | 拉丝反光旋转 | 各向异性角度 | `anisotropyRotation` | float（拖动条） | 0.00–360.00 | | | 有 | | | |
| 镜面反射 | 基础反光强度 | 控制非金属表面的基础反光强弱。0 完全没有反光，1 极强反光。通常默认 0.5（4% 物理反射率） | `specularIntensity` | float（拖动条） | 0.00–1.00 | 有 | 有 | | 有 | 有 | 有 |
| 镜面反射颜色 | 基础反光颜色 | 控制非金属表面反光的颜色。绝大多数非金属（除宝石外）高光都是白色，改颜色通常是为了艺术化效果 | `specularColor` | color（拾色器） | RGB（sRGB） | 有 | 有 | | 有 | 有 | 有 |

**与现有契约的映射**（落地时按此对齐，不另起一套）：

| 组 | 参数 | 落点 |
|---|---|---|
| 直接映射 `MeshPhysicalMaterial` | `baseColor`→`color`、`metallic`、`roughness`、`clearcoat(+Roughness)`、`sheen(+Color/Roughness)`、`anisotropy(+Rotation)`、`specularIntensity/Color`、`transmission`、`thickness`、`attenuationColor`、`ior` | 就是 three 的同名属性，改值 = uniform |
| 自发光 | `emissive`/`emissiveColor` | 已有（`pbr.emissive.color/intensity`，窗光板在用），注意 >1 只在 bloom 开时有意义 |
| 第一层贴图 | `textureScale/Rotation`、`normalTexture` | §8.5.1 贴图槽的 `repeat/rotation` 与 `normalScale`。**口径要并**：贴图槽现在用 `texture.size`（米制，缺省 0~1 不平铺），此处是直接倍率 —— 落地时 `textureScale` 是在 `size` 语义之上的乘数，还是取代它，实现前必须定死并写进 §8.5.1 |
| 整体凹凸 | `unevennessNormalTexture*` | §8.1 的 **detail/bump 层**（世界空间、低频）——同一层换了个更产品化的名字，IR 里 `bump` 与这组字段是别名关系，不能变成两层。**缺省值按类别给**（`materials/surface/bases.ts` 的 `detailPreset`）：木用 scene 那套拉长的丝状噪声（30/m、.16、aspect `[0.2,1,1]`），石 / 金属 / 涂料共用同一套等向砂粒（24/m、.12）；IR 写了 `bump` 就逐项覆盖，没写的项继续吃预设。**织物与透明没有这一层**：织物的起伏是基底内核自己的高频结构（跟着布纹走，不该跟着世界坐标走），透明要么光要么磨砂（走 roughness）。 |
| 纹样 | `overlayTexture(+Scale/Strength)` | **新增的第三层**：UV 空间叠层（印花/拼缝），与基底 `surface`（程序化图案）正交可叠加。法线随之注入；`Strength` 0–100 是不透明度百分比 |

**三条实现红线**：

1. **透明类的四个参数与 §8.6.1 冲突，必须 opt-in**。v1 玻璃是程序化的（alpha 混合，
   没有 transmission）。`transmission/thickness/attenuationColor/ior` 一旦暴露，等于启用
   three 的 transmission 通道 —— **+1 遍全场景、不投彩色阴影、叠层互不可见**（§8.6.1 的代价表）。
   落地形态：这四项只有在调用者显式声明（或 UI 里单独开"真折射"开关）时才触发管线升级；
   默认玻璃仍走 `base:'glass'`，四个滑杆只在开了开关后出现。
2. **按基底裁剪走 `describe()` 的 schema**，不是硬编码在 UI 里：`materialParams` 已有
   `scope:'material'` 机制，落地时按当前 base 的「有/无」矩阵过滤。矩阵本身进库
   （`describe()` 返回每个材质可用的参数键），调用者的面板只负责渲染。
3. **颜色进 IR 是 sRGB 十六进制，落 uniform 前转 linear**（与现有 `pbr.color` 同口径）；
   所有数值补丁走 `patch({op:'materialParams'})`，是否触发重编译由现有
   `affects:'recompile'` 分类决定。**实测结论**：纹样层的全部项（种类/强度/逐项工艺量/
   旋转与镜像开关）都是 `uniform` —— 这一层在有基底时始终注入，换种类只是把 `uPat*`
   整套重写一遍，不重编译。

**六类基底与 IR `base` id 的对应**（初稿，落地时随基底表一起冻结）：木/石走程序化基底
（`oak` 等 + `generic`）；金属/织物/涂料以 `generic` + 参数为主；透明走 `base:'glass'`。
「有/无」矩阵按**品类**定，不按具体基底 id 定 —— 同是木类，`oak` 和 `walnut` 面板一致。

## 9. 资源生命周期

### 9.1 所有权契约

| 资源 | 谁创建 | 谁释放 |
|---|---|---|
| `BufferGeometry` / `Texture` | 调用者（加载 glTF 产出） | 库（**移交所有权**） |
| GPU buffer / program / render target | 库 | 库 |

> **调用者把 `Texture` / `BufferGeometry` 交给 `setScene` 后，所有权移交，不得再复用或自行 dispose；贴图的 `image` 在库释放前不得 `close()`。**
> 贴图还有一条更严的：**同一个 `Texture` 对象不许跨 `setScene` 复用**（换场景即释放，复用会黑图）。
> 释放时连 KTX2 的 `image.close()` 一起做 —— three 的 `Texture.dispose()` 不管这个。
> 否则会出现"我们 dispose 了、调用者在别处又用同一张图 → 黑图"这种极难查的 bug。

### 9.2 引用计数

一个 asset 被 100 件家具引用 → 最后一个 item 删除时才释放几何；一张贴图被 20 个材质引用 → 减到 0 才 dispose。

### 9.3 context lost

家装软件里发生频率高于预期：切显卡、休眠唤醒、驱动重置、显存压力、标签页后台太久。

- 监听 `webglcontextlost`（**必须** `preventDefault()`）与 `webglcontextrestored`；
- 恢复后重建：renderer 状态、所有几何 buffer、所有纹理、所有 program、所有 RT；
- 前提：原始数据还在（`Texture.image` 未被丢弃）；
- 调用者只收到一个 `on('contextrestored')` 通知，用来重画它的 DOM 层。

### 9.4 预热

`await warmup()` → 上传全部几何、编译全部材质（`compileAsync`），调用者在 loading 屏调用，避免第一帧白屏。

**预热不是持久化**：WebGL 没有跨会话的 program 二进制缓存接口，编译产物存在驱动/GPU 侧，不可控。真正能持久化的只有数据（IR / 描述符 / 贴图）。

---

## 10. 不做清单（写进 README）

房间/楼层概念 · 剖切补面 · 多选与框选 · 拾取 · 碰撞 · 资产内同材质合并 · 主视角 LOD 与自动简化 · 自动降档 · 出图与全景 · 多视口 · 静止跳过重绘 · 折射/透射阴影 · depth prepass · 点光阴影 · 内置动画时间轴 / `AnimationMixer` · **骨骼与变形（留 v2）** · 粒子 · 贴花 · 网络加载 · UI · `project()` · `ray()`

> 骨骼**v1 不做**（留 v2）：调用者驱动、库只渲染，与"内置动画时间轴"是两回事，将来要分清。

> 正交相机不在不做清单里：只要"只用投影矩阵重建射线"，它就自然成立；剖切归调用者（全局 `clippingPlanes`），库只保证不与之打架。

### 已知风险（接受，但记录在案）

| 风险 | 说明 |
|---|---|
| 正交 / 剖切 | 正交靠写法解决（AO/雾/DOF 一律用 `projectionMatrix` 反投影重建射线，不写死透视公式）。**剖切归调用者**：全局 `clippingPlanes` 我们支持，但切口补面、剖切后的可见集不做 |
| 主视角无 LOD | 高模顶点压力大。**LOD 只用于 shadow pass**；调用者给不了低模时，靠 `shadowSize` / `castShadowMinHeight` / 距离剔除降 |
| 阴影与相机无关（更正） | shadow map 从灯的角度渲，**浏览态环绕不重画阴影**。每帧成本只有 AO/雾/DOF/主 pass，不是"阴影每帧都要算" |
| 输出量化 | 中间缓冲本就是 `HalfFloat`（HDR 不受限），真正的损失在**输出到画布的 8bit**：掠射角渐变会出条纹。靠输出前 dither 压住，不追求彻底消除 |
| AO 噪声 | 12 样本 + 半分辨率，浏览态相机移动会"屏幕锁定噪点爬动"。v1 不处理，M4 出画面后按效果再定（双边模糊 +0.3ms / TAA-lite） |
| 光穿墙 | 区域光不投影，隔壁房间的灯会漏进本房间。单房间视角通常不暴露，俯视/全屋漫游会暴露 |
| 多槽位 `InstancedMesh` | three 走材质数组时是否按 group 正确取材质，需 spike（M3 第一天）。不成立则退"一槽一组"，只多 draw call |
| `onBeforeCompile` 耦合 | 锚点自检 + 版本锁定。**three 升级由维护者手动改库并发新版**，调用者不跟随升级 |
| UV 的"米"不可知 | glTF UV 是 0~1，程序化凹凸靠 `asset.uvMeters`；缺失时 bbox 推断可能两轴不一致 → 木纹条状方向/粗细不统一，写 warning |
| 骨骼件包围盒不准 | 动画中绑定姿势的包围球装不下四肢/裙摆 → 只能 `frustumCulled=false` 规避；`getBounds` 也只对绑定姿势有效，调用者别拿它摆 gizmo |
| 骨骼件槽位映射脆弱 | 按子树 DFS 顺序编号，调用者模型层级一变就错位。这是 v1 已知脆弱点，等调用者确有需要再改显式 `slotMap` |

---

## 11. 验收清单

验收**不**追求"全自动像素回归"，而是分成三种方式各自发力。理由见 11.3。

### 11.0 三种验收方式

| 方式 | 谁做 | 判据 | 适合什么 |
|---|---|---|---|
| **自动（硬门槛）** | 脚本，随时可跑 | 数值 / 状态断言，不通过即失败 | 人眼**看不出来**的东西：泄漏、draw call、重建次数、shader 是否还活着 |
| **人审** | 我出材料，**你判断** | 截图 / 录屏 + 一句"看什么" | 没有唯一正确答案的东西：材质像不像、光对不对、有没有闪 |
| **调用者联调** | 双方 | 真实户型 + 真实素材 | 通用性、性能、集成 |

**分工原则**：凡是"人眼看不出、但半年后会爆炸"的，必须机器判；凡是"机器判成本高、误报多"的，交给人。**没有任何一条验收同时依赖两者**，避免出现"机器绿了但人觉得难看"却无人拍板的局面。

| 方式 | 条目 |
|---|---|
| **自动**（25 条） | 1–8、10–12、17–20、22–31 |
| **人审**（8 条） | 13–16、21、32–34 |
| **双轨**（1 条） | 9（数值看 p95，手感看是否"顿一下"） |

### 11.1 人审协议

人审不是"你看行不行"，而是**给材料 + 给问题**。每次请求都长这样：

```
【人审 · M1-4 材质对齐】
材料：overview-a.png（基准场景） / overview-b.png（本库），同机位同尺寸
请看：1) 墙面明暗过渡的层次是否一致  2) 窗棂影子落点是否相同
请判：一致 / 有差异（差在哪张图的哪个位置）
```

三条纪律：

1. **同时给两张**，不给单张——单张图没有参照，判断会漂。
2. **问题必须可回答**，不出现"感觉如何"这类开放性提问。
3. **改前改后也这么给**：任何可能影响画面的改动，我自己先拍"改前/改后"并排图，你只需要看差异是否可接受。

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
| 6 | 回放等价 | 随机 50 步 op 序列回放后，内部状态与直接 `setScene` 一致（比较 `stats` 与 id→矩阵表，不比较像素） |
| 7 | 旧 id 失效 | `setScene` 后用旧 id 发 op → warnings 且无副作用 |

### B. 性能（场景 A）

| # | 项 | 判据 |
|---|---|---|
| 8 | draw call | 主 pass ≤ 200，阴影 pass ≤ 120 |
| 9 | 浏览态 `locked` | 10s 环绕录制：帧时间 p95 ≤ 16.7ms，无 >50ms 尖峰 |
| 10 | 编辑态拖动 | `beginInteractive` 后重建计数 = 0；单帧 `setTransforms` ≤ 0.2ms |
| 11 | 预热后首帧 | ≤ 50ms，无编译尖峰 |
| 12 | 换材质 | 单件换槽位 ≤ 5ms（含拆组 + 重写 buffer） |

### C. 视觉（人审）

全部由我出「并排两图」，你判断。判据是**问题**，不是阈值。

| # | 项 | 请看什么 |
|---|---|---|
| 13 | 迁移对齐 | 基准场景 vs 本库，同机位同尺寸：墙面明暗层次、窗棂影子落点、地面光楔形状是否一致 |
| 14 | 改动局部化 | 改一件的颜色/材质，**只有它变了**，周围的墙、地板、其他家具没有任何变化 |
| 15 | 实例化等价 | 同场景开/关实例化，两图应当分辨不出差别（尤其是朝向与明暗） |
| 16 | 玻璃不回归 | 玻璃不投影、不挡光；相机左右摆动时**没有闪烁、没有排序跳变**（这条看录屏） |

### D. 资源与稳定性

| # | 项 | 判据 |
|---|---|---|
| 17 | 切换不泄漏 | `setScene` 循环 20 个户型，geometries/textures/**programs** 回到基线 ±2 |
| 18 | dispose 干净 | canvas 脱离 DOM、context 释放、无残留 raf |
| 19 | context 恢复 | 人为丢 context 再恢复：画面复原、无黑图、program 数不翻倍 |
| 20 | 纹理移交 | 调用者重复给同一 texture 不崩、不双份 VRAM |

### E. 数据健壮性（场景 B）

| # | 项 | 判据 |
|---|---|---|
| 21 | 单位/轴向（人审） | mm+Z-up 与 m+Y-up 同机位并排：家具尺寸、墙高、缝隙宽度应当一样 |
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
| 30 | 自发光覆盖 | 单件改 `emissive` ≤ 0.05ms、不重编译；会从实例组摘出（+1 draw call，`aGlow` 未做前如此） |
| 31 | env 切换 | 换 preset 不触发重编译，program 数不变 |

### H. 动画（人审 + 一条数值）

| # | 项 | 看/测什么 |
|---|---|---|
| 32 | 刚性开合（人审） | 门绕铰链转、**不绕自身中心飞出去**；门开大时地面影子跟着变 |
| 33 | 骨骼件（v2，v1 不验） | 人物走 10s 录屏：不出视锥消失、不撕裂、不抖 |
| 34 | 动画期开销（数值 + 手感） | 1~2 件同时动 + `shadowUpdateHz:15`：p95 ≤16.7ms；同时看录屏判断有没有"顿一下" |

### 11.2 为什么不做"像素基线门槛"

确实做过一版：固定机位 + 冻结时间 + 软件光栅 + 逐像素比对，能做到连跑两次 `max diff = 0`。但它有三个硬伤：

1. **版本一升就全废**。three 0.160 → 0.187 实测：基础渲染只差 1.6%，但 `UnrealBloomPass` 强了 2.4 倍，所有基线必须重录——而"该不该重录"这一步本身就要人判断，自动化在这里断链。
2. **它答不了"对不对"，只答"和上次一样不一样"**。第一次就做错的话，基线忠实地把错误记成了标准答案。
3. **维护成本与收益不成比例**：2MB 图、每次 30 秒、跨机器一致性、重录流程，换来的是"抓得住回归，抓不住错误"。

所以**基线图不进仓库、不作为验收门槛**。工具保留（`capture` / `compare`），需要严格回归时临时跑一次即可。

### 11.3 替代方案：三件比像素回归更划算的事

| 手段 | 抓什么 | 成本 |
|---|---|---|
| **自证探针** | 改一个开关（材质 / AO / 辉光），画面**必须变化**。变化为 0 就说明 shader 注入静默失效了——这是 three 升级后最危险的失效方式 | 一次截图两帧，秒级；不需要历史基线 |
| **并排人审** | 改前/改后各一张，你只判断"差异是不是我预期的" | 我出图，你 10 秒 |
| **数值硬门槛** | draw call / program 数 / 内存 / 重建次数 / p95 | 纯脚本，CI 可跑 |

**一条底线**：凡是"人眼看不出、但半年后会爆炸"的，绝不交给人。泄漏、program 堆积、重建次数、静默失效、p95 尖峰——这五类必须机器判，因为它们错误时的表现是"看起来一切正常"。


---

## 12. 开发里程碑

| 里程碑 | 内容 | 验收 |
|---|---|---|
| **M1** | 骨架 + IR + `setScene`（静态场景，材质先简化） | 用现有房间当样例，跑出**与参考场景 逐像素一致**（≤0.02） |
| **M2** | 材质系统：`base`/`map`/`overlays`/`pbr` + `describe()` | 场景 A 材质全对；参数面板能由 schema 自动生成 |
| **M3** | 实例化 + 非实例化通道 + `patch`/`setOverrides`/`setTransforms` + 交互提示 | 拖动零重建、draw call ≤200 |
> **M3-1 落地情况**：`setTransforms` / `beginInteractive` / `endInteractive` 已实现，
> 并新增 `overlay` 挂载点 —— 选中框这类必须和场景一起过相机的 UI，由调用者
> 自己往 overlay 里放对象，库不判断「什么被选中」。
> **`setSelection` / `setHover` 已取消（v1 不做，后续也不做）**：描边与高亮完全归调用者，
> 示例侧用 overlay + 自定义着色器自绘（像素恒定粗细的三维角标、槽位示意框）。
| **M4** | 管线：AO/雾/辉光/调色/抗锯齿 + 渲染参数收敛（`setRender`）+ 光照（灯槽/IBL） | 浏览态 p95 ≤16.7ms |
| **M5** | 生命周期 + context lost + `warmup` + `setCachePolicy` | 切换 20 次不涨、恢复不黑 |
| **M6** | 契约测试套件（34 条） | 全绿 |

> **关键约束**：M1 的视觉基准是配套仓库里的 `baseline/legacy/*.png`，由冻结场景 `legacy/scene.html` 生成。M1 的唯一目标就是"抽象之后画面不变"。这一步过了，后面才有意义。

---

## 13. 术语表

| 代码名 | 中文 | 说明 |
|---|---|---|
| `describe()` | 能力清单接口 | 库自报参数与代价，调用者生成 UI |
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
| `setLights` | 光照输入 | 按槽位增量改数值；关灯 = `intensity:0`，不重编译 |
| `setRender` / `getRenderState` | 渲染参数 | 管线 + 画质 + 成像；`imaging` 读回环境与背景，快照不缓存 |
| 灯槽 `slot` / `id` | light slot | 数量与 type 在 `setScene` 定死；空槽 `null`。`id` 是稳定寻址键（`setLights` 优先认它） |
| `aGlow` | 逐实例自发光 | vec4 = rgb + 强度，灯具亮灭用，不拆组 |
| IBL | 环境光照 | 全场景一张，只有方向没有位置，**不判断内外** |
| `uvMeters` | UV 物理尺度 | 一个 UV 单位等于多少米；缺省由 bbox 推断 |
| `uv:'box'` | 内建材质不吃资产 UV | 按顶点法线做**米制**盒式投影写进 `uv1`；资产自己的 uv 只留给文件贴图 |
| `describe().lights` | 光源编辑器 | `id` / 槽位 / 类型 / 可编辑字段（`LIGHT_FIELDS`）/ 范围（`LIGHT_RANGES`）/ **当前值**；增删灯不在其中 |
| `kind:'skinned'` | 骨骼件 | 收养整棵子树，不实例化、不剔视锥、不 dispose 子树 |
| `pivot` | 枢轴 | 局部点，矩阵绕它生效；门/窗铰链用 |
| `shadowUpdateHz` | 阴影节流 | 阴影更新频率可低于渲染帧率，动画期建议 15 |
