# 3D Home Renderer · 示例工程

主库 [`3d-home-renderer`](https://gitee.com/tcsn59/3d-home-renderer) 的配套工程，**给调用者看效果、也给调用者的工程师当接入参考**。

库只产出像素、不产出界面，所以库能做什么只能在这里看。

**坐标约定**：`scenes/showroom.json` 是 **Z-up**——X/Y 是地面、Z 是房间高度
（`up:'z'`，物件的 `pos[2]` 就是高度，旋转绕场景 Z 是水平转向）。库内部固定 Y-up，
示例在 `matrixOf()` 一处把它转成库坐标（场景 (x,y,z) → 库 (x,z,-y)），
面板与场景文件口径一致，拾取/拖动/灯光按库口径换算。`npm run zup:check` 验收。

| 页面 | 装什么 |
|---|---|
| `index.html` | 仪表盘：能力清单 + 指向各用例 + 当前状态 |
| `interior.html` | 主用例：材质、光照、后期、玻璃、骨骼人物、门窗开合、拖动 |
| `edge-cases.html` | 坏数据：mm+Z-up、缺 UV/法线、8K 贴图 |
| `perf.html` | 压力与过程：100 件、切 20 户型、context lost、帧时间 |

要覆盖哪些能力、每项怎么判，见 [`docs/coverage.md`](docs/coverage.md)。

## 快速开始

**一行启动**（装依赖 → 构建库 → 起 dev server）：

```bash
./start.sh            # macOS / Linux / Git Bash
start.bat             # Windows cmd
```

起好后打开 `http://localhost:5178/pages/interior.html`（参考场景复刻）或
`http://localhost:5178/pages/showroom.html`（自建双房间：客厅 + 书房，按需加载 `assets/` 里的 GLB）。

`start.sh --no-build` 跳过库构建（库没改过时更快）；`--rebuild` 强制重装依赖。
**改了库的源码必须重新构建**——示例消费的是库的 `dist/`，不是源码；
想在另一个终端开 watch：`cd ../3d-home-renderer && npm run dev:lib`。

## 手动跑工具

```bash
npm install
npm run scene:check                              # 校验参考场景未被改动
node tools/capture.mjs --views baseline/views.json --outdir .cache/ref   # 拍参考场景
node tools/capture.mjs --url pages/interior.html --views baseline/views.json --outdir .cache/lib
node tools/capture.mjs --url pages/showroom.html --views scenes/showroom-views.json --outdir .cache/showroom
node tools/compare.mjs .cache/ref/overview.png .cache/lib/overview.png --out .cache/diff.png
```

需要本机有 Chrome 或 Edge；要指定别的：`BROWSER_PATH=/path/to/chrome`。

## 场景编辑器（showroom 页）

场景与模型**都是仓库文件**：`scenes/showroom.json` + `assets/` 下的 GLB。
场景里模型只写**相对 `assets/` 的路径**（`furniture/sofa.glb`），不写磁盘绝对路径、也不写 blob: URL
—— assets 提交进仓库后，别人 clone 下来直接能跑，模型不会缺。

编辑入口在左面板顶部「场景文件」块（`npm run dev` 下才有写接口）：

| 操作 | 做什么 |
|---|---|
| **导入 GLB** | 选本机 `.glb` → dev server 写进 `assets/imported/`（或下拉选的子目录）→ 场景里新增一件（落在相机目标点），自动选中。场景里新增的是相对路径条目 |
| **保存场景**（Ctrl/Cmd+S） | 把当前编辑写回 `scenes/showroom.json`：2 空格缩进、带行尾换行，直接进 git diff |
| 静态预览（无写接口） | 降级：保存=下载 JSON 手动替换；导入=提示手动把文件放进对应目录 |

会被保存下来的编辑：拖动（只写 pos，手工写的 `rot`/`scale` 原样保留）、槽位材质
（内建基底写成具名条目 `<item>-s<slot>`）、整件覆盖（`items[].overrides`）、
文件材质的颜色/粗糙度乘数（`glb[id].slotTint`，只存乘数 —— 贴图 id 是每次装配现场发的号，不能进 JSON）。
保存是**幂等**的：什么都不改再存一次，字节不变（`npm run editor:check` 断言，
它还会把"导入→保存→重载→新物件还在"整条链走一遍，结束时自动恢复仓库文件）。

注意：保存以**页面运行时状态**为准。手改了场景文件之后刷新页面再编辑，才是同一份真相。

## 验收方式：人审为主，数值为辅

**不做像素基线门槛**（原因见 [`docs/design.md`](docs/design.md) §8）。视觉类验收由我出「并排两图 + 一句看什么」，你判断；数值类（draw call、program、内存、重建次数）走脚本断言。

截图默认用真 GPU（约 5 秒一张）；需要"两次逐字节相同"时加 `--swiftshader`（约 15 秒一张）。

## 现状

- ✅ **M1-0 完成**：固定机位截图工具链、参考场景冻结、数值自检路径打通
- ✅ 场景与库同版本：**three 0.187.0**
- ✅ `pages/interior.html` 已能出图：库的 M1-4（几何/材质/灯）与 M1-6（AO/雾/景深/辉光/调色）都已接上
- ✅ `pages/showroom.html` 可拖动物件：**按下直接拖**（位移 >3px 才算拖，不改选中、不弹卡片），
  松手没动才算单击 → 选中；选中态是**三维角标**（放进库的 `renderer.overlay`，跟场景一起过相机）。
  角标是 8 个角各三段短棱，用 addons 的 fat line（`LineSegments2`）画，**2px 单线**——早先用"细方条按像素外偏"求恒定粗细，侧面会裂成两条平行棱，看着像重影
  + 右侧卡片（尺寸/位置/三角 + **每个材质槽选材质**：文件 / 无 / 内建基底，选中槽位后可实时调参数，走 `patch` 不重建场景）；
  选中某个槽位时，画面上会在该槽部件的位置画**黄色角标**（八个角各三段短棱、和整体框同一种形状；按合并几何的 `groups` 求局部包围盒。拾取粒度仍是整件，槽位只能从面板点）。
  + 卡片顶部 dl 下方是**变换控件**三段，共用一套「X/Y/Z 输入框 + 框内左右拖动实时调 + 直接输入」
  （2px 起步才算拖）。**缩放**：1px=0.01，「等比」默认勾选（勾着时改一个轴三轴一起变）；
  **平移**：1px=0.01m，**三轴全开放**——画面里拖动仍锁在水平面（Y 不变），但面板里 Y 也能改；
  **旋转**：1px=0.5°，绕 XYZ 三轴，角度以「人写的」形式显示（`[0,170,0]` 不会显示成等价的 `[-180,10,-180]`）。
  三段各有一个「**重置**」按钮（没动过就禁用），回到**装配时**场景文件里记的值——保存改写过的值不算原值。
  全部走 `setTransforms`（只写矩阵，不重建、不重编译）；`npm run transform:check` 验收。
  应用走 `setTransforms`（只写矩阵）：实例组里的物件缩放其中一件也不重建、不重编译；
  保存时 `syncSpec` 从代理矩阵取回 scale，手工写的 rot 原样保留（`npm run scale:check` 断言）
  **点开某一行的下拉时就算选中该槽**（在 `pointerdown` 上切，走轻量更新不重建节点，所以下拉照常展开）
  **选中物件时不默认选任何槽位**：卡片每次展开都是「未选槽位」，参数区空着，点了哪一行才编辑哪个槽
  + 卡片顶部是**整件**控制（颜色/粗糙度/金属度）：走库的 `setOverrides`，写 `instanceColor` 与 `aSurf`，
  拖滑杆不重建、不重编译。它是"整件"粒度（一个实例只有一份值），多槽会统一成同一个值；
  有程序化基底的件不开放粗糙度（基底自己写 `roughnessFactor`，覆盖无效）。「还原」把第一次改动前
  记下的原值再覆盖回去 —— 库没有"撤销覆盖"，属性清不掉
  左侧是可折叠的**场景级渲染参数**面板，内容由 `renderer.describe()` 生成（`npm run material:check` 断言面板项数与 schema 一致、换材质不重建）。
  19 项分两段：「即时生效」走 uniform，「需要重建 pass」松手才提交；`MSAA`、`阴影贴图上限` 这类"几选一"用下拉
  （滑杆会拖出 1536 这种不在 2 的幂上的值，库还得回头 snap）。
  **性能分段常驻在左下角 HUD 卡片里**（库 M4-4 的 `stats.segments`）：每段一行
  「中文名 提交p50 / GPU p50」，没有样本的段不显示，底部是「统计 / GPU」两个开关
  （**库内统计默认关闭**：勾「统计」才开始计时，取消 = `stats.segments` 回 null、frame 归零；
  「GPU」只停计时查询，CPU 分段照常）
  **HUD 第三行加 fps**：`fps 60 · 均 59.8 · 掉帧 2/120`（掉帧预算 = p50 × 1.5，自适应刷新率）
  **`?q=low` 是一档降档演示**：`setQuality({ dprCap:1, aoScale:.35, shadowSize:1024, shadowUpdateHz:15, msaa:0 })` —— 库只暴露能省什么，换不换由调用者按实测决定
- ✅ **帧时间**：HUD 第三行是 `帧 p50 / p95（库内 …）`。前者是 **raf 间隔**（端到端，验收看这个），
  后者是 `renderer.stats.frame.p95`（库自己的提交耗时，不含 vsync 与 GPU 完成 —— 库没有 raf，不假装有）
  地板/墙/窗/门洞是有厚度的固定壳体，不参与拾取；调用者拾取，库只收 `setTransforms`，`npm run drag:check` 断言重建计数不变、卡片跟随更新、**拖动后拾取盒跟着走**（代理不在场景图里，得自己 `updateMatrixWorld`）
- ✅ **实例化通道**：同几何 + 同套材质的家具并成一个 `InstancedMesh`（HUD 里能看到"物件 33 → mesh 17"），
  拖动只写对应那一行矩阵；`patch` 只改一件时库会把该件从组里摘出来，不会污染同组其他件
- ✅ **玻璃（程序化）**：`base: 'glass'`，茶几台面用的就是它。**不是** three 的 `transmission`
  （那个一开就要把整个场景再渲一遍）；走透明混合 + 菲涅耳 alpha + IBL 反射。
  槽位下拉里直接选「玻璃」就能换，四个参数（反射强度/磨砂/边缘青绿/正面不透）走 `patch` 实时生效。
  代价是没有折射位移（平窗玻璃看不出）、玻璃不投影、屏幕空间 AO 会在它下方轻微压暗
- ✅ **槽位用文件命名**：GLB 材质名（其次网格名）显示在槽位列表与选中标题里
  （`20 · Crystal_Clear_bump`）——"20 号槽"从此找得到是灯罩还是灯臂；程序化资产没有名字就只显示序号
- ✅ **glTF 透明度保真**：`baseColorFactor[3]`（磨砂灯罩的 0.25）随 `pbr.opacity` 落进描述符
  （库 2713b78 起）。之前 blend 只有开关没有强度，透明灯罩会渲染成不透明白色
- ✅ **贴图通道**：GLB 的 baseColor / normal / ORM(metallicRoughness+occlusion) / emissive 都接上了，
  沙发与单椅的每个槽默认就用**文件原材质**（`materials: ['file']`）。贴图登记在 `ir.textures`，
  只给 `source`，色彩空间/包裹不覆盖加载器的结果；所有权随 `setScene` 交给库，换场景即释放。
  地毯与绿植仍走内建基底/平色 —— 留着对照"程序化"和"贴图"两条路都通

页面上有四个诊断参数，用来二分"这块亮/暗是谁造成的"：

```
?lights=sun      只看太阳        ?noenv=1     关环境光
?noshadow=1      关阴影          ?lights=sun&noenv=1   最干净的窗棂影子
```

## 固定机位

| 机位 | off | 看什么 |
|---|---|---|
| `overview` | — | 整体结构、五盏灯的明暗分布、调色、地面光楔 |
| `material` | `dof` `bloom` | 表面细节、AO 接触暗部、木地板与地毯的材质差异 |
| `window` | — | 窗面、体积雾光楔、浮尘、辉光范围 |

## 目录

```
pages/     四个页面（一页一用例）
scenes/    IR 数据（M1-3 起）
baseline/  views.json（机位契约）；*.png 为临时基线，不入库
legacy/    冻结的参考场景 + sha256 指纹
tools/     capture / compare / verify / freeze-scene / editor-check / scale-check / transform-check / zup-check /
           msaa-check（MSAA 档位有效性：中间过渡像素定量断言）/ vite-editor-fs（编辑器落盘接口）
docs/      coverage.md（覆盖矩阵）/ design.md（怎么拍、怎么判）
```

## 两条纪律

1. **不给单张图**。任何视觉判断都给「参考 vs 本库」或「改前 vs 改后」两张，并说明看什么。
2. **页面里不写任何"正在被测试"的判断**。判断在 `tools/` 与人的眼睛，页面只负责渲染和暴露 `__dbg`。

设计细节见 [`docs/design.md`](docs/design.md)。
