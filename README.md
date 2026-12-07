# 3D Home Renderer · 示例工程

主库 [`3d-home-renderer`](https://github.com/DimWarp/3d-home-renderer) 的配套工程，**给调用者看效果、也给调用者的工程师当接入参考**。

库只产出像素、不产出界面，所以库能做什么只能在这里看。

**坐标约定**：`scenes/showroom.json` 是 **Z-up**——X/Y 是地面、Z 是房间高度
（`up:'z'`，物件的 `pos[2]` 就是高度，旋转绕场景 Z 是水平转向）。库内部固定 Y-up，
示例在 `matrixOf()` 一处把它转成库坐标（场景 (x,y,z) → 库 (x,z,-y)），
面板与场景文件口径一致，拾取/拖动/灯光按库口径换算。`npm run zup:check` 验收。

| 页面 | 装什么 |
|---|---|
| `index.html` | 入口索引页（部署后就是站点首页） |
| `pages/showroom.html` | **主演示 / 线上唯一入口**：家装场景 + 由 `describe()` 生成的参数卡片 |
| `pages/interior.html` | **对照页，不部署**：按 `describe()` 全量铺参数，与 legacy 做像素对比。本地 `npm run dev` 可访问，产物里没有（见「构建静态站」） |

要覆盖哪些能力、每项怎么判，见 [`docs/coverage.md`](docs/coverage.md)。

## 快速开始

**一行启动**（装依赖 → 构建库 → 起 dev server）：

```bash
./start.sh            # macOS / Linux / Git Bash
start.bat             # Windows cmd
```

起好后打开 `http://localhost:5178/pages/interior.html`（参考场景复刻）或
`http://localhost:5178/pages/showroom.html`（自建双房间：客厅 5×4 m + 书房 3×4 m，层高 2.6 m，
按需加载 `assets/` 里的 GLB）。

`start.sh --no-build` 跳过库构建（库没改过时更快）；`--rebuild` 强制重装依赖。
**改了库的源码必须重新构建**——示例消费的是库的 `dist/`，不是源码；
想在另一个终端开 watch：`cd ../3d-home-renderer && npm run dev:lib`。

## 构建静态站

```bash
npm run build        # → .cache/dist，可直接 npx serve
```

**`base` 默认是相对路径 `./`，通常不用管。** 这个站可能落在自定义域名根路径
（`https://3dhome.dimwarp.com/`）、GitHub 项目页子路径（`https://<user>.github.io/<repo>/`）、
或本地 `npx serve` 根路径 —— 相对路径在三种下都正确，绝对前缀只能命中其中一种。
（曾经用仓库名推 `/<repo>/`，站点换到自定义域名后 JS 全部 404、页面白屏。）
确实需要绝对前缀时用 `SITE_BASE=/xxx/ npm run build` 覆盖。

`vite.config.js` 里两件事需要知道：

- **入口是显式的**：仓库根有一个页面索引页，`pages/showroom.html` 是另一个入口。
  少列一个入口，那个页面就不在产物里。
  **对照页 `pages/interior.html` 默认不进产物**——它照 `describe()` 全量铺参数、
  与 legacy 做像素对比，是开发期验收页，线上放着只是多一个"看起来很乱"的页面。
  它锁着的 `scenes/room.json`（1.28 MB，几何全内联、不引用任何 GLB）也一并不打包。
  想看全量包：`WITH_INTERIOR=1 npm run build`。`npm run dev` 不受影响，
  本地两页都在，`interior:check` / `verify:vs-legacy` / 截图工具照常。
- **`scenes/` 与 `assets/` 由 `copy-runtime-assets` 插件搬进产物，且只搬用得到的**。
  页面用的是 `fetch('../scenes/showroom.json')` 与 `ASSET_ROOT = '../assets/'`，
  这种运行时字符串 Vite 看不见，不会自动带上。场景只搬有页面 fetch 的那几个
  （`showroom-views.json` 是截图工具机位表，没有页面引用它），资产按「场景 JSON 里
  真被引用的文件名」挑，77 MB 的 `assets/` 只会搬走实际用到的十二个 GLB；
  场景引用了但仓库里没有的文件会在构建时打 warn 列出来（多数是被 `.gitignore`
  挡掉的贴图）。

站点发布在 GitHub Pages（`.github/workflows/deploy-pages.yml`，推 `master` 触发）。
CI 里有个绕不开的前置：库是 `file:../3d-home-renderer` 的同级目录依赖，干净机器上
没有那个目录，所以工作流先把库 clone 进来、装依赖、`npm run build`，再构建示例。

库取自 [`DimWarp/3d-home-renderer`](https://github.com/DimWarp/3d-home-renderer)
（公开仓库，匿名 clone 即可；和示例同源，改完两边一起推）。两个仓库在 workspace 下
并排放，`file:../` 正好命中。手动触发时可以填 `lib_ref` 指定库的分支/标签/SHA，
在示例里试库的未合并改动不用改文件。

**它还会校验库的 `dist` 里有 `describe().sections`**——示例的面板依赖这个字段，
库落后于示例时构建照样会成功，但页面会在运行时崩、白屏上线，所以在这里硬拦。

产物校验也看**资源引用能不能真的解析到文件**，而不只是"前缀字符串写进去了"：
遍历产物里**每一个 html**，按它自己所在的目录解析每个 `src`/`href`，落到产物里
必须存在，且不接受根绝对路径（那是换域名就 404 的源头）。同时反向断言
`pages/interior.html` 与 `scenes/room.json` **不该出现**——按"不该有"来拦，
比只检查"该有的有"更能防住构建配置改错。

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
| **复制 / 删除物件** | 选中后，卡片右上角「复制」在上、「删除」在下。复制直接落在**相机正前方与地面的交点**（场景 z=0），无需粘贴；当前未保存的拖动/缩放/旋转、槽位材质、整件覆盖都会带进拷贝。删除也可按 **Del / Backspace**（输入框内按键不触发） |
| **动画片段** | 每件物件的卡片「动画片段」块列出 clip 名/时长（从 `describe().animations` 读），**每行是 播放 / 停止 / 循环 三个按钮**，没有勾选框。播放 = 从 0 播这一段并停掉同物件其它片段（两条 clip 同时驱动一棵节点树只会互相覆盖）；停止 = 停在当前帧并归零；关掉循环的片段播完停在末帧。动画件走 **B 方案**：调用者把每件的节点树挂到 `renderer.actors` 并通过 `IRItem.animationRoot` 交给库，库内部持有 mixer 并用 `render(dt)` 推进；静态 IR 条目只做拾取代理（`visible:false`） |
| **隔断门** | 门是**一个物件** `door`，三个子部件：**框**（左右两根 + 上框合并）/ **板** / **把手**（两个球合并）。门洞净 0.8 × 2.2 m（框各占 5cm）。门板要单独转，所以走**层级**路径（与带动画 GLB 相同：节点树挂 `renderer.actors`，IR 条目只做拾取代理）。三个材质槽各管一个子部件（颜色 + 粗糙度，直接改调用者的 three 材质，覆盖值存 `items[].door.mats`）。两条真 clip：**开门 / 关门**（各 0.72s，`easeInOutQuad` 采样成关键帧，往书房开 90°），在卡片里和别的物件一样点播放/停止。画面里点门只是选中；拖动是转视角。开合状态不落场景文件，重新装配即关门 |
| **保存场景**（Ctrl/Cmd+S） | 把当前编辑写回 `scenes/showroom.json`：2 空格缩进、带行尾换行，直接进 git diff |
| **环境时间**（顶部中间） | 一根 24 小时滑轨：太阳/月亮的**位置（方位角/仰角）、颜色、强度**，连同环境底子（IBL 强度、曝光、半球光）、窗光板和室内灯，全由同一个时刻推出来。曲线在 `pages/mood.js`，只算数；落地走库的 `setLights` / `setRender` / `patch`（都是 uniform，不重建场景）。「清晨 / 正午 / 黄昏 / 深夜」四个按钮是快捷方式。`npm run mood:check` 验收（曲线连续 + 三时段像素可分 + 拖滑轨不重建）。**阴影柔和度**：白天半球光给到 1.65 + 一盏常驻冷色 fill 补光（抬阴影区亮度），AO 压到 1.2（别把接触处压黑）——这两个才是"影子柔"的大头；阴影类型仍用 PCF，VSM 实测收益抵不过 light bleeding（库支持 `setRender({shadowSoftness:1})`，示例默认不开） |
| **复制相机视角**（右下角） | 把「我看到什么」变成可复现的两行：一行摘要 + 一行 JSON，含机位/朝向/视口/dpr、后期与画质参数、**环境时刻**、选中态、门的开合、正在播的动画。贴给协作方后 `__dbg.setView(json)` 能原样摆回去，截图才对得上。JSON 里 `scene.dirty:true` 表示场景有未保存改动 —— 先保存再复制，否则对方按文件重装配看到的是另一份 |
| 静态预览（无写接口） | 降级：保存=下载 JSON 手动替换；导入=提示手动把文件放进对应目录 |

会被保存下来的编辑：拖动（只写 pos，手工写的 `rot`/`scale` 原样保留）、槽位材质
（内建基底写成具名条目 `<item>-s<slot>`）、整件覆盖（`items[].overrides`）、
文件材质的颜色/粗糙度乘数（`glb[id].slotTint`，只存乘数 —— 贴图 id 是每次装配现场发的号，不能进 JSON），
以及复制/删除物件对 `items[]` 的增删（拷贝的具名槽材质换成新 id 名下的一份，不与原件共用）、
动画播放状态（`items[].animation`：只存 clip 下标、开关、循环，以及可选的 speed/time，不存采样出来的矩阵）、
门的三个槽材质（`items[].door.mats`：框 / 板 / 把手的颜色与粗糙度；门走层级，材质由调用者管，不进 IR）。

动画当前是**最小可跑版**：一个 GLB 的多条 clip 都能列出、各自播放/停止；点一条会把同物件其它片段停掉
（家装场景一次只需要一个动作），所以不做权重混合。speed 在 UI 里固定 1（库接口支持）。
动画件用 GLB 自带材质，暂不接槽位材质面板与整件覆盖；
Actor 不进 `stats.meshes/triangles`（那是 IR 的账），但会进 draw call、阴影和包围盒。
保存是**幂等**的：什么都不改再存一次，字节不变（`npm run editor:check` 断言，
它还会把"导入→保存→重载→新物件还在"整条链走一遍，结束时自动恢复仓库文件）。

注意：保存以**页面运行时状态**为准。手改了场景文件之后刷新页面再编辑，才是同一份真相。

## 素材加载：并发 + 进度

场景里在用的 GLB 合计约 28 MB。**旧实现是串行 `await`，且 HUD 只报当前文件名**：
慢网下（实测 CDN 2~70 KB/s）要跑十几分钟，屏幕上一直停在第一个文件名上——
"正在下"和"卡死"分不出来，看起来就是一张黑屏加一句"加载素材"。

现在（`pages/showroom.js` 的 `fetchGlb` / `mapLimit` / `probeSizes`）：

- **4 路并发**（`GLB_CONCURRENCY`）。不是全开：12 路同抢一条小水管时每个连接
  吞吐都会掉，总时间反而更长。4 路把总时长压到约 1/4，也不至于把链路挤死。
- **HUD 报三样东西**：`加载素材 5/12 · 17.1/28.2 MB (60%) · 约剩 42s`。
  百分比按**字节**算而不是按文件数——一个 10.9 MB 的沙发在小水管下要下很久，
  `0/12` 会一动不动，`1.9/28.2 MB (6%)` 才说明真的在走。
- **分母提前取齐**：开下之前先用 HEAD 并发取一遍 `Content-Length`。边下边收集分母
  会给出 `14.2/14.2 → 20.2/20.2 → 28.2/28.2` 这种自相矛盾的读数。
  HEAD 失败（CORS / chunked / 不支持）就留 0，HUD 退化成只报已下量，不影响功能。
- **1 秒心跳**：`paintLoadHud` 平时只在收到数据时触发，网络彻底停住时就一帧都不刷。
  心跳保证"数字不动"至少还能看到（也说明页面没死）。
- **自己 fetch 再 `loader.parseAsync(buf, base)`**：`GLTFLoader.loadAsync` 只有
  `onProgress`，拿不到"正在下哪个"的全局视图。自己读流才能算总字节。注意
  `parseAsync` 的第二个参数是**外部资源基址**，要传文件所在目录。

最后一个坑：**失败时错误信息会被加载进度盖掉**。某个 worker 抛错后 `Promise.all`
立刻 reject，但其它 worker 还在跑自己的 `finally`，它们会继续调 `paintLoadHud`，
把 `showFatal` 写的错误冲成 `加载素材 12/12 · 82%`。所以收尾时置
`loadStats.settled = true`，之后 `paintLoadHud` 直接早退。同理，渲染循环每 20 帧
会用场景统计覆盖 HUD，失败时由 `hudFrozen` 拦住——否则屏幕上只剩一个"空场景"的
统计，看着像根本没报错。

## 验收方式：人审为主，数值为辅

**不做像素基线门槛**（原因见 [`docs/design.md`](docs/design.md) §8）。视觉类验收由我出「并排两图 + 一句看什么」，你判断；数值类（draw call、program、内存、重建次数）走脚本断言。

截图默认用真 GPU（约 5 秒一张）；需要"两次逐字节相同"时加 `--swiftshader`（约 15 秒一张）。

## 现状

- ✅ **M1-0 完成**：固定机位截图工具链、参考场景冻结、数值自检路径打通
- ✅ 场景与库同版本：**three 0.187.0**
- ✅ `pages/interior.html` 已能出图：库的 M1-4（几何/材质/灯）与 M1-6（AO/雾/景深/辉光/调色）都已接上
- ✅ `pages/showroom.html` 可拖动物件：**只有已选中的物件才拖得动**（位移 >3px 才算拖，不改选中、不弹卡片）。
  按下未选中的物件不动选中：松手没动才算单击 → 选中；按住拖动则是**转视角**（交给 OrbitControls，物件不动）。
  选中态是**三维角标**（放进库的 `renderer.overlay`）。叠加层不在主场景里：库在主链输出到画布之后
  清掉深度再单独画一遍，所以角标**只被物件自身遮挡**——靠一个 `colorWrite:false` 的真实几何深度代理
  （`renderOrder` 比角标小）——不会被墙、隔断或其他家具切断。
  角标是 8 个角各三段短棱，用 addons 的 fat line（`LineSegments2`）画，**2px 单线**——早先用"细方条按像素外偏"求恒定粗细，侧面会裂成两条平行棱，看着像重影
  + 右侧卡片（尺寸/位置/三角 + **每个材质槽选材质**：文件 / 无 / 内建基底，选中槽位后可实时调参数，走 `patch` 不重建场景）；
  内建材质的显示名带**大分类前缀**（`木-蜜色橡木` / `石-水磨石` / `织物-亚麻`），分类取自库的
  `describe().baseCategory`（与参数面裁剪同一口径，页面不自己判），同类挨在一起，隔着几十项也认得出是木还是石。
  选中某个槽位时，画面上会在该槽部件的位置画**黄色角标**（八个角各三段短棱、和整体框同一种形状；按合并几何的 `groups` 求局部包围盒。拾取粒度仍是整件，槽位只能从面板点）。
  + 卡片顶部 dl 下方是**变换控件**三段，共用一套「X/Y/Z 输入框 + 框内左右拖动实时调 + 直接输入」
  （2px 起步才算拖）。**缩放**：1px=0.01，「等比」默认勾选（勾着时改一个轴三轴一起变）；
  **平移**：1px=0.01m，**三轴全开放**——画面里拖动仍锁在水平面（Y 不变），但面板里 Y 也能改；
  **旋转**：1px=0.5°，绕 XYZ 三轴，角度以「人写的」形式显示（`[0,170,0]` 不会显示成等价的 `[-180,10,-180]`）。
  三段的「**重置**」按钮（没动过就禁用）都在分组标题那一行，回到**装配时**场景文件里记的值——保存改写过的值不算原值；
  缩放的「等比」勾选也在标题行。旋转标题行另有「**Z旋转90**」：沿场景 Z 轴（竖直轴）从上方看**顺时针**
  转 90°（左乘世界轴，和物件自身朝向无关，可连点），转完的角度照常回写 `rot`。
  全部走 `setTransforms`（只写矩阵，不重建、不重编译）；`npm run transform:check` 验收。
  卡片顶部右侧是**复制 / 删除**：复制按相机前向与地面求交直接生成拷贝（`npm run object:check`
  断言变换/材质/覆盖原样保留、具名槽材质改挂新 id），删除可按钮或 Del/Backspace。
  + 带动画的 GLB 走 B 方案最小版：**保留节点树**挂到库的 `renderer.actors`，mixer 已内化到库：
  `setAnimations()` 改播放状态、`render(dt)` 推进、`describe().animations` 给片段列表、
  `renderer.animations` 读回状态。卡片「动画片段」默认不播，每行播放/停止按钮，可设循环。一条 IR 条目
  仍然保留给选中/拖动/复制，但 `visible:false` 不画静态副本（`npm run animation:check` 验收）。
  应用走 `setTransforms`（只写矩阵）：实例组里的物件缩放其中一件也不重建、不重编译；
  保存时 `syncSpec` 从代理矩阵取回 scale，手工写的 rot 原样保留（`npm run scale:check` 断言）
  **点开某一行的下拉时就算选中该槽**（在 `pointerdown` 上切，走轻量更新不重建节点，所以下拉照常展开）
  **选中物件时不默认选任何槽位**：卡片每次展开都是「未选槽位」，参数区空着，点了哪一行才编辑哪个槽
  + 卡片顶部是**整件**控制（颜色/粗糙度/金属度）：走库的 `setOverrides`，写 `instanceColor` 与 `aSurf`，
  拖滑杆不重建、不重编译。它是"整件"粒度（一个实例只有一份值），多槽会统一成同一个值；
  有程序化基底的件不开放粗糙度（基底自己写 `roughnessFactor`，覆盖无效）。「还原」把第一次改动前
  记下的原值再覆盖回去 —— 库没有"撤销覆盖"，属性清不掉
  左侧是可折叠的**场景级渲染参数**面板，内容由 `renderer.describe()` 生成（`npm run panel:check` 断言
  大项结构与 `sections` 一致、总开关语义正确；`npm run material:check` 断言换材质不重建）。
  面板按 `describe().sections` 分成 **7 个大项**（环境光遮蔽 / 阴影 / 辉光 / 雾与光轴 / 景深 / 调色 /
  分辨率与抗锯齿），一节 = 一个折叠块：点标题收起、状态记进 localStorage；标题右侧是这一节的
  **整体开关**（`sections[].toggle`：AO 是强度写 0、阴影是预算写 0、其余是 bool 写 false）。
  关掉时子项禁用但不消失，再打开回到**关之前那一档**（不是回出厂值）；只有总开关、没有子项的
  「调色」不画折角。子项里 `MSAA`、`阴影贴图上限` 这类"几选一"用下拉（滑杆会拖出 1536 这种不在
  2 的幂上的值，库还得回头 snap），`AO 强度`/`辉光开关` 这类分组开关只在标题上出现一次。
  **槽位参数**按基底由 `describe().materialParams[基底]` 裁剪（六类 × 29 项）。
  其中「纹样贴图叠加层」是**产品级**的一层（下拉 + 强度 + 逐项工艺量 + 三个姿态开关）：
  **逐项参数按种类给**（`describe().overlayParams[种类]`，照 legacy 的面板）：板条有板长/板宽/
  缝宽/缝深/缝色/每块色差/错位方式（随机 或 每 N 行循环）/错位行数/错位距离/随机镜像；方砖是
  砖边 + 缝 + 色差 + 随机镜像 + 随机旋转；条纹是条带宽 + 线宽 + 明暗差；方格是边长。
  选"随机错位"时行数/距离自动置灰。**原「纹样缩放」已删除**（格子按米直接给，固定 1.0 倍率），
  原位换成「旋转 90°」勾选 —— 只转纹样、不转基底（板条横向 ↔ 纵向）。
  镜像/转向都是"挪基底纹理在本格内的采样坐标"，缝仍落在格边上，所以动的只有木纹/石纹。
  米制滑杆按步长换单位读数：缝宽显示 `5.5 mm`、板宽 `40 cm`、板长 `1.9 m`（不再是 `0.01 m`）。
  换种类会整套写工艺参数
  （格子 / 缝宽 / 缝深 / 色差 / 缝色，厂值在库的 `OVERLAY_DEFAULT`），所以任何内建材质都画得出来；
  老场景只写了 `pattern` 的料（自带板缝的地板）面板按它反推成「板条 · 100%」，
  一动控件就改写成 `overlay`，JSON 里不会留两套打架的参数。
  **没有基底的材质**（门 / 窗框 / 灯罩那种纯 `pbr` 描述）不露这一层：库对它不注入任何程序化层，
  露出来也点不动 —— 想给门加纹样就先把该槽换成内建基底（涂料 / 木 / 石…）。`npm run overlay:check` 验收。
  **「贴图缩放」只管花纹、不管拼缝**：拖它时木纹/石纹变大变小，板长 1.9m、砖边 0.6m 这些施工尺寸
  纹丝不动（库在顶点里出两条 uv：`vUvM` 吃缩放、`vUvP` 不吃）；「贴图旋转」仍然连缝一起转，
  语义是"整块料在转"。
  **整体凹凸按类别给**（库的 `detailPreset`）：木用 scene 那套**拉长**的丝状噪声（30/m、.16、
  沿 x 压到 .2），石 / 金属 / 涂料共用同一套等向砂粒（24/m、.12），织物与透明**没有这一层**
  （面板里也不再出现这三项，写了会得到 `MAT_BUMP_IGNORED` 告警）。示例以前给每个材质都补
  `{ scale: 28, amount: 1 }`（最重的一档）—— 换什么料都是同一套、强度拉高就发脏，已删除；
  现在缺省由库按类别决定，面板上是**两根倍率滑杆**（缩放 / 强度，1 = 该类别出厂值）+ **「旋转 90°」勾选**
  （把丝状方向换向，原来那根 0~360° 滑杆已删）。
  这一层的**缝法线是解析梯度**（照 legacy 的 `patGrid`）：`dh/dd = πH/(2W)·sin(πt)` 直接求导，
  再用 `dp/dq` 的逆换算到世界方向，不走 `dFdx` —— 后者在缝边有一排 2px 周期的"拉链"齿。
  `npm run pattern:aa` 除了量走样（1× vs 2× 降采样），还会抓片元着色器断言这条路径没被退回。
  **性能分段常驻在左下角 HUD 卡片里**（库 M4-4 的 `stats.segments`）：每段一行
  「中文名 提交p50 / GPU p50」，没有样本的段不显示，底部是「统计 / GPU」两个开关
  （**库内统计默认关闭**：勾「统计」才开始计时，取消 = `stats.segments` 回 null、frame 归零；
  「GPU」只停计时查询，CPU 分段照常）
  **HUD 第三行加 fps**：`fps 60 · 均 59.8 · 掉帧 2/120（>25.0ms）`
  ——「120」是**滑动窗口的帧数**，「掉帧」是这 120 帧里间隔超过阈值的帧数；阈值 = **1.5 个刷新间隔**，
  刷新间隔取窗口里最快那 5% 的帧（夹在 6.9~16.7ms）。不用 p50 当基准，是因为 p50 会被慢帧拖高：
  稳定 44fps 的机器 p50=22.7，按 p50×1.5 算门槛就是 34ms，一帧都不算掉 —— 而它其实每帧都错过了 vsync
  **HUD 第四行是缓冲尺寸**：`缓冲 2880×1620 · 像素比 1.50（自适应）`。它才是 GPU 真正画的面积
  （`stats.buffer`），和 `canvas.width` 分叉就说明 dpr 没传下去
  **像素比是自适应的**：窗口拉大 / 高分屏（dpr=2）下填充率翻几倍，AO/雾/辉光/调色全是全屏 pass。
  页面自己按实测 raf 间隔调 `dprCap`（0.75 → 2，步长 0.25）：「慢」看两种形态——p50 > 1.15×刷新间隔
  （整片慢），或 p75 > 1.5×刷新间隔（**混合帧**：GPU 卡在 vsync 边缘，p50 被钉在 16.7 但一半帧在跳票）；
  分位数只统计"正常帧"（>100ms 的截图/GC 假帧滤掉，否则连拍几张截图就误降档）。连续两次慢才降一档；
  连续八次贴着 vsync 才升一档，且**被降掉的档位会记住**（这台机器跑不动过就不再升回去）；降档冷静期翻倍
  （5s→10s→…→60s）防抖。手动拖「像素比上限」或复原视角即停用（显示「手动」）
  **`?q=low` 是一档降档演示**：`setRender({ dprCap:1, aoScale:.35, shadowSize:1024, shadowUpdateHz:15, msaa:0 })` —— 库只暴露能省什么，换不换由调用者按实测决定
- ✅ **帧时间**：HUD 第三行是 `帧 p50 / p95（库内 …）`。前者是 **raf 间隔**（端到端，验收看这个），
  后者是 `renderer.stats.frame.p95`（库自己的提交耗时，不含 vsync 与 GPU 完成 —— 库没有 raf，不假装有）
  地板/墙/窗/门是有厚度的固定壳体（8×4 m 外壳，隔断分成 5×4 的客厅与 3×4 的书房，墙高 2.6 m），
  **能选中但不能拖动**（拖它们就是转视角）；卡片是精简版：只有基本信息、动画片段和材质槽，
  没有复制删除 / 变换 / 整件覆盖。`npm run drag:check` 断言重建计数不变、卡片跟随更新、
  **拖动家具后拾取盒跟着走**（代理不在场景图里，得自己 `updateMatrixWorld`）
- ✅ **实例化通道**：同几何 + 同套材质的家具并成一个 `InstancedMesh`（HUD 里能看到"物件 33 → mesh 18"），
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
index.html 静态站入口（页面索引；dev 下访问根路径也是它）
pages/     四个页面（一页一用例）
scenes/    IR 数据（M1-3 起）
baseline/  views.json（机位契约）；*.png 为临时基线，不入库
legacy/    冻结的参考场景 + sha256 指纹
tools/     capture / compare / verify / freeze-scene / editor-check / scale-check / transform-check / zup-check /
           object-check（删除/复制）/ animation-check（B 方案动画）/ shell-check（壳体选中与精简卡片）/
           view-check（复制相机视角 / setView 复原）/
           mood-check（环境时间滑轨：曲线连续 + 三时段像素可分）/
           asset-check（孤儿 GLB 不阻塞加载 · 缺文件时明确报错）/ 
           uv-check（程序化 box 逐面 UV = 真实米制尺寸，侧边不被压扁）/
           bake-check（基底烘焙生效：512²/mipmap/aniso · 法线 repeat · 参数仍实时）/
           msaa-check（MSAA 档位有效性：中间过渡像素定量断言）/
           vite-editor-fs（编辑器落盘接口）
docs/      coverage.md（覆盖矩阵）/ design.md（怎么拍、怎么判）
```

## 两条纪律

1. **不给单张图**。任何视觉判断都给「参考 vs 本库」或「改前 vs 改后」两张，并说明看什么。
2. **页面里不写任何"正在被测试"的判断**。判断在 `tools/` 与人的眼睛，页面只负责渲染和暴露 `__dbg`。

设计细节见 [`docs/design.md`](docs/design.md)。
