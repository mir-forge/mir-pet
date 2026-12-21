# mir-pet · MIR 桌宠插件

一只住在屏幕右下角的「MIR 小精灵」：透明、置顶、**不抢焦点**、默认**点击穿透**，实时反映 MIR Harness /
ACP Agent 当前的运行状态（等待批准 / 干活 / 思考 / 出错 / 完成 …）。

- 纯 SVG + CSS 动画，**零外部图片资源、零第三方库、零构建**（clone 下来就能被 MIR 直接加载）。
- 只监听 MIR 的**只读广播**与**只读 invoke**，不写 MIR 的任何文件，不调用任何有副作用的通道。

---

## 安装

**方式一（插件管理界面）**：MIR → 插件 → 从目录安装，选择本仓库目录即可。

**方式二（手动）**：

```bash
git clone https://github.com/lihaiyang/mir-pet.git \
  "$HOME/Library/Application Support/mir/plugins/mir-pet"
```

然后在 MIR 插件管理里启用 `Pet`（或重启 MIR）。首次启用后右下角会出现小精灵（**没有菜单栏图标**，所有设置项都在宠物身上的右键菜单里）。

> 本仓库 `package.json` 没有 `dependencies`、也没有 `scripts.build`，因此 MIR 的
> `prepareInstalledPlugin()` 既不会 `npm install` 也不会触发构建。
> 主进程入口是仓库根目录的 `main-main.js`（`mainMain`），渲染层入口是 `src/renderer.js`
> （`plugin.json` 的 `main`，纯 DOM、零依赖、不 import Vue/Pinia）。源码即产物，**不在 .gitignore 里**。

---

## 状态映射表

判定严格按优先级从上到下，命中即停（实现见 `src/state.js` 的 `derivePetState`，纯函数）。

| 优先级 | 状态 | 触发条件 | 视觉 | 气泡文案 |
| --- | --- | --- | --- | --- |
| 1 | `waiting_permission` | `acp:get-permissions` 挂起请求 > 0；或任一 monitor `runState==='waiting_permission'`；或任一 task `status==='blocked'` 且（`waitingOn==='user'` 或 `attention != null`） | 琥珀色光晕 + 举小牌子「批准?」+ 轻微跳动 | 提问内容 / 权限工具标题 |
| 2 | `error` | 任一 monitor `runState==='error'`；或 task `status==='failed'`；或**新增**发件失败（`outbox.failed` 比首次快照记下的基线更多，仅短时 4s） | 红色光晕 + 抖动 + 红叉眼 | 失败信息 / 「发件失败 N」 |
| 3 | `retrying` | 任一 monitor `runState==='retrying'` | 琥珀色抖动 + 齿轮慢转 | `标题 2/5`（`retryInfo.attempt/maxAttempts`） |
| 4 | `working` | 有 task `status==='working'`；或有 `role==='worker'` 的 entry `runState==='running'` | 蓝色 + 旋转小齿轮 + 忙碌起伏 | 任务 goal 前 40 字 / Worker 标题 |
| 5 | `thinking` | `role==='assistant-main'` 的 entry `runState==='running'` | 靛色呼吸 + 思考泡泡 | 会话标题 / 当前工具 |
| 6 | `done` | 收到 `prompt-end`，或 tasks 快照 diff 出现 `working → done`；持续 4s 后自动回落 | 绿色光晕 + 开心跳 3 下 + 星星 | 任务 goal 前 40 字 |
| 7 | `idle` | 以上都不成立 | 柔和待机（缓慢漂浮 + 偶尔眨眼） | 状态标签 |
| 8 | `drowsy` | idle 且 `max(lastActivityAt)` 距今 > 10 分钟 | 闭眼 + zZ | — |

补充：

- `acp:unread` 只保存进模型，不参与状态判定。
- **`outbox.failed` 是累计值**（MIR 的 `outbox.summary()` 统计所有历史 failed 条目，`prune()` 只清 delivered，数字永不回落）：所以首次快照只把它记作基线（`model.outboxFailedBaseline`），只有相对基线**新增**失败才在 4s 窗口内（`model.outboxErrorUntil`）闪一下 error，避免历史失败把宠物永久钉在红叉眼。
- `assistant:toast` 的 `text` 会**自动**把气泡顶出来 4 秒（优先级高于状态文案）；过期后气泡自动收回。
- 气泡无边框、轻量纯文字：短提示（切换形象 1.8s / 双击动作气泡 1.5s）与 toast 共用一个入口 `setTip()`，到点自动收回，不再有“点一下常驻”的气泡。

---

## 交互

| 操作 | 效果 |
| --- | --- |
| 直接对着透明区域点 | 完全穿透到下面的窗口（`setIgnoreMouseEvents(true, { forward: true })`） |
| 鼠标移到宠物身体上 | 页面 `elementFromPoint` 命中 `data-hit` 图元 → IPC 关掉穿透，可以点它 |
| 按住宠物拖动 | 主进程按 `screen.getCursorScreenPoint()` 手动 `setPosition`（比 `-webkit-app-region: drag` 更适合穿透场景），松手后位置存 `ctx.store('pos')` |
| **左键单击宠物** | 延迟 280ms 判定窗口后播放一个**轻量随机动作**（300~500ms）：轻跳一下 / 左右摇摆 / 眨眼闪一下 |
| **左键双击宠物** | 窗口内第二次点击 → 取消单击动作，改播**明显动作** + 短气泡（1.5s 自动收回）：原地转一圈 / 连跳两下 |
| 右键点击宠物 | 弹出**原生右键菜单**（`Menu.popup({ window: 宠物窗口 })`），菜单项见下表 |
| 菜单 → 切换形象 | 在「棱镜术士 / 提灯道童」两套形象间单选（radio 子菜单），存 `ctx.store('skin')`，气泡短提示 1.8s 收回。旧存档里的已删形象（cloud / cat / fox / bot）自动回落 `prism` |
| 菜单 → 置顶（勾选） | `setAlwaysOnTop(checked, 'screen-saver')` |
| 菜单 → 点击穿透（勾选，默认开） | 关掉后整窗可点（调试/命中异常时兜底）；透明区右键不会弹菜单（`hitsPet` 守门） |
| 菜单 → 吸附到输入框（勾选，默认关） | 宠物脚底一直吸附在 MIR 消息输入框（`.composer-box`）右上角外侧；界面上没有输入框 / 主窗口失焦时隐藏。开启期间忽略拖拽、不覆盖用户自由位置；关闭后挪回保存的自由位置并恢复原显隐逻辑。开启时「回到默认位置」置灰。dock 期间右键菜单照常可用 |
| 菜单 → 回到默认位置 | 回主屏右下角（24px 边距）；dock 开启时置灰 |
| 菜单 → 打开 MIR | 把 MIR 主窗口 `show() + focus()` |
| 菜单 → 退出宠物 | **本次会话退出**：只销毁窗口，不写 `ctx.store('enabled')`；MIR 下次启动 / 插件重新激活时宠物回来（旧版落盘的 `enabled=false` 会在下次 activate 时被忽略并一次性清理） |

> 菜单打开期间主进程不会打开点击穿透、也不会执行 dock 的显隐去抖（`rt.menuOpen` 守门）：指针移到菜单项上时页面会说「不在宠物身上」，macOS 的菜单追踪也可能让主窗口 blur，两者都不能把宠物和菜单一起藏了。

启动时位置校验：存档坐标必须落在**某个**显示器 `workArea` 内（至少 32px 可见），否则（例如外接屏被拔掉）
回到主屏默认位置。

### 点击动作清单

| 意图 | 动作 id | 视觉 | 时长 | 气泡 |
| --- | --- | --- | --- | --- |
| 单击 | `hop` | 轻跳一下（translateY 弹起再落回 + 轻微挤压） | 420ms | — |
| 单击 | `wiggle` | 左右摇摆（rotate ±8° 衰减） | 460ms | — |
| 单击 | `blink` | 眨眼闪一下（`.eyes-open` 快速闭合 + 整体轻挤压） | 340ms | — |
| 双击 | `spin` | 原地转一圈（rotate 360° + 轻微放大） | 620ms | `转一圈～` |
| 双击 | `double-hop` | 连跳两下（两次 translateY 弹起） | 600ms | `嘿咻～` |

- 判定逻辑是纯函数（`src/interaction.js`）：`resolveClickIntent(state, now)` → `pending | double`，
  单击定时器到点后 `settleClickIntent(state)` → `single | null`；双击会把挂起的单击状态清空，
  **所以一次双击只会跑双击动作，不会先跑一次单击**。`dblclick` 仅 `preventDefault()`，不另跑一套。
- 动作 class 统一挂在 **`#pet`（2 套形象的共用容器）** 上（`pet-act-*`），由 `createActionRunner()`
  加上后按动作时长自动摘除；连点时先清掉上一个动作再挂新的，**不叠加**。
- 所有动作只是页面内的 CSS transform 动画：**不改窗口位置 / 尺寸，不调 focus / show，不抢焦点**。

---

## 工程结构

```
mir-pet/
├── plugin.json         清单：id/name/version/main/mainMain/engines
├── package.json        仅 scripts（check / test），无依赖、无 build
├── main-main.js        主进程入口 shim：带 ?t= 动态 import src/main.js（破缓存，切版本立刻生效）
├── src/
│   ├── main.js         activate(ctx)：建窗 / 右键菜单 / 拖拽 / 吸附输入框 / 生命周期；含可单测的纯函数构造器
│   ├── renderer.js     渲染层入口 shim：带 ?t= 动态 import src/renderer-app.js（破缓存）
│   ├── renderer-app.js 渲染层纯 DOM：找输入框 / 观察 / 上报 composer-rect / 监听 dock-enabled
│   ├── composer.js     纯函数：输入框可见性判定 / 多候选挑选 / 上报载荷与变化判定
│   ├── state.js        纯函数状态机（无 electron 依赖）
│   ├── interaction.js  纯函数：单击/双击判定 + 动作池 + 动作播放器（#pet 加/摘 class）
│   ├── geometry.js     纯函数：默认位置 / 越界校验 / 命中检测 / 拖拽换算 / 吸附定位换算
│   ├── preload.mjs     ESM preload：白名单订阅广播 + 只读 invoke + 跑状态机 + 上报指针 + 暴露点击交互
│   └── pet.html        宠物页面（内联 SVG + CSS keyframes + 点击交互接线）
├── test/pet.test.mjs   node:test（87 个用例）
├── README.md
└── .gitignore
```

```bash
npm run check   # node --check 所有 js（含 main-main.js / renderer.js / preload.mjs / test）
npm test        # node --test，87 用例
```

---

## 用到的 MIR 接口

**订阅（只读，preload 白名单）**

- `acp:agent-monitor` → `AgentMonitorEntry[]`
- `acp:event` → `prompt-start` / `prompt-end` / `permission-request` / `permission-resolved` / `agent-status` / `session-*`
- `acp:unread` → 未读快照
- `assistant:tasks-updated` → `{ tasks, archivedCount, knownSessionIds, outbox, updatedAt }`
- `assistant:toast` → `{ text, level }`

**首帧只读 invoke**

- `acp:agent-monitor-list`、`acp:get-permissions`、`assistant:tasks-list`

> 明确**不**调用 `acp:mark-read`、`acp:cancel-prompt`、`assistant:task-action` 等任何有副作用的通道（测试里有断言守着）。

**插件主进程侧**

- `ctx.ipc.registerOn / registerHandler`、`ctx.store.get/set`、`ctx.paths.pluginDir`、`ctx.onDispose`、`ctx.require('electron')`
- 窗口：`BrowserWindow`（默认 session，`loadFile` 加载插件目录里的 `src/pet.html`）
- 右键菜单：`Menu.buildFromTemplate` + `menu.popup({ window: petWindow, callback })`（**必须显式传 window**，宠物窗口从不聚焦）

> 不再使用 `Tray` / `nativeImage`：菜单栏托盘图标已彻底移除（迁移到宠物右键菜单）。

---

## 踩坑记录（实测，勿改）

1. **preload 必须叫 `.mjs`**：本插件 `package.json` 是 `type: module`（`main-main.js` 需要 ESM）。
   Electron 会按 `.js` 扩展名 + 最近的 `package.json` 把 preload 当 ESM 加载，却仍用 CJS 装载 →
   `ReferenceError: require is not defined in ES module scope`。改成 `.mjs` 后可以用 ESM 写法，
   从而**直接 `import './state.js'` 复用同一份状态机**（同一语义只有一处实现）。
   代价：`webPreferences.sandbox` 必须为 `false`（ESM preload 不支持沙箱）。
2. **不要用 `type: 'panel'`**：`focusable:false` 时会刷 AppKit 噪音日志。用普通 `frame:false` 窗口。
3. **不能用 `ctx.getWindow()`**：它返回「焦点窗口 ?? 第一个窗口」，宠物窗口建好后可能返回宠物自己；
   而且 MIR 的 `initMainPlugins()` 早于 `createWindow()`，`activate()` 时窗口数为 0。
   → 自己从 `BrowserWindow.getAllWindows()` 里筛（排除宠物窗口），并监听 `app.on('browser-window-created')`。
4. **宠物窗口必须跟随主窗口生死**：主窗口 `closed` 时立刻 `destroy()` 宠物窗口，否则常驻的宠物窗口会破坏
   MIR 的 `window-all-closed` 与 `app.on('activate', () => if (getAllWindows().length === 0) createWindow())`。
   实测：主窗口关闭后窗口总数归零（MIR 语义完整保留），下一次主窗口被创建时宠物会自动重建。
5. **`ctx.onDispose` 必须销毁窗口 + 清定时器**：MIR 运行时禁用插件是立即生效的。
6. **不抢焦点**：`focusable:false` + `showInactive()`。实测显示后 `BrowserWindow.getFocusedWindow()` 仍为 `null`。
7. **点击穿透的失败兜底**：`forward:true` 让页面在穿透状态仍能收到 `mousemove` 做命中检测；
   主进程另有一个 400ms 的轮询，只负责「鼠标已经不在宠物身上了 → 强制恢复穿透」（只开不回关，
   避免与页面的命中检测争抢状态所有权）。**右键菜单打开期间（`rt.menuOpen`）该轮询直接跳过**。
8. **`Menu.popup` 必须显式传 `window: petWindow`**：Electron 的 `window` 缺省是「focused window」，
   而宠物窗口 `focusable:false` **从不聚焦** → 不传会弹到别的窗口或干脆弹不出来；也不能用 `ctx.getWindow()`。
   同时不要为了「帮菜单弹出来」去 `show()/focus()/app.focus()/setFocusable(true)`（用户明确反感抢焦点）。

---

## 已知限制

- 只支持 macOS（`setVisibleOnAllWorkspaces(..., { skipTransformProcessType: true })`、
  `setAlwaysOnTop(true, 'screen-saver')` 都是 macOS 语义；原生右键菜单的交互也只在本机 macOS 上验证过；Windows/Linux 未测试）。
- 宠物窗口尺寸固定 168×184（不可缩放），位置、穿透、置顶由主进程驱动；窗口内 **zoom 必须为 1**
  （页面坐标 = DIP，命中检测依赖这一点）。
- `drowsy` 依赖 10 分钟无活动，实机不易快速验证 → 由单测覆盖。
- 多显示器：落点只做「是否还在某块屏内」校验（越界回主屏），不做跨屏吸附。
- 吸附到输入框：依赖 MIR 渲染层存在 `.composer-box`（或 `[data-mir-composer-box]` 等候选选择器）；
  MIR 改版改了 class 名时需要同步更新 `src/composer.js` 的 `COMPOSER_SELECTORS`。
  吸附期间主窗口必须处于聚焦状态（失焦 120ms 后隐藏），拖拽被忽略。
- 拖拽期间鼠标必须保持在宠物上（窗口跟着光标走，抓取偏移不变，因此始终成立）；
  若在拖拽中被系统夺走鼠标（如 Mission Control），主进程的 `dragTimer` 会在下一拍发现窗口已失焦并停止拖拽。
- `main-main.js` / `src/renderer.js` 用动态 import 给 `src/main.js` / `src/renderer-app.js` 破了缓存，
  但它们的静态依赖（`src/state.js` / `src/geometry.js` / `src/composer.js`）仍会命中模块缓存；
  **切换历史版本后如需彻底生效，请禁用再启用一次插件**（或重启 MIR）。
- `assistant:toast` 只在 4 秒内占据气泡；气泡没有历史消息列表，切换形象提示 / 双击动作气泡也共用同一个入口并到点自动收回。

---

## 许可

MIT
