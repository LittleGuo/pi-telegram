# pi-telegram

用 Telegram 跟**正在开着的 pi 会话**双向对话。一个扩展文件，没有 Python、没有后台常驻进程、没有计划任务。

- **入站**：Telegram 里发的文字投进目标 pi 会话（等同你在键盘上敲，走 `pi.sendUserMessage()`）。
- **出站**：这一轮结束（`agent_settled`）后，把该轮助手文本按 3900 字符分片回推；在终端里自己敲的轮次也会回推（`/pitg echo off` 可关）。
- **多窗口**：机器上开多个 pi，只有**一个**窗口轮询 Telegram，其余是 standby；poller 关掉后 standby 自动接任。

## 目标 / 非目标 / 验收标准

**目标**：`pi install` 一个包就能双向对话；多窗口不乱投；每一步都有明确反馈；pi 退出、扩展崩溃都不拖累对话。

**非目标**（明确不做）：图片 / 文件 / 编辑消息 / 群组；跨机器的会话同步；用 keep-alive 连接池替掉 curl；从会话 jsonl 抽"部分文本"的超时降级。

**验收标准（都有对应实测）**

| # | 断言 | 证据 |
|---|---|---|
| 1 | 端到端：收到消息 → 注入 → 本轮结束 → 回推 | 假 Telegram + 真 pi，回复 `pong` 到位 |
| 2 | 分片：10000 字回推切成 3900 / 3900 / 2200（每片带头部） | `node test/protocol.cjs` |
| 2b | 回推头部：有 name 用 name，没有用 session id 后四位 | `node test/routing.cjs` |
| 2c | 回复某条消息 → 投给它头部那个会话；头部不存在 → 报错不乱投；不回复 → 投给最近通讯的 | `node test/routing.cjs`、真实链路实测 |
| 2e | 回推时记下 `message_id` → 会话；回复一条来自已退出窗口的消息 → 明确说「已经关闭」、不投给任何在线 pi | `node test/reply-closed.cjs` |
| 2d | `/pitg off` 后不再投递（仅回执），`/pitg on` 恢复 | `node test/routing.cjs` |
| 3 | 多实例：只有一个 poller，standby 只记一行日志 | `node test/protocol.cjs`、手工双开 |
| 4 | poller 退出后 standby ≤5 秒接任 | 手工双开 + `SIGKILL` poller |
| 5 | 退出不拖慢 pi：有在途长轮询时 <100ms 退出 | 实测 18–82ms；`test/protocol.cjs` 断言 <500ms |
| 6 | 陈旧积压（>10 分钟）启动时丢弃、不注入 | `node test/guards.cjs` |
| 7 | 非 owner chat 忽略；缺 `notify.json` 只记日志、不抢轮询、不崩 | `node test/guards.cjs` |
| 8 | 每个 pi 窗口退出时都发一条通知（最后一个额外说明「桥离线」） | `node test/exit.cjs` |
| 9 | 回推正文里的 markdown 转成 Telegram HTML（含表格对齐）；转不动的 / 超长的那一片退回纯文本 | `node test/markdown.mjs` |

## 组成

| 文件 | 作用 |
|---|---|
| `pi-telegram.ts` | 全部逻辑：轮询、单实例选举、会话登记、文件握手、分片回推、`/pitg` 指令 |
| `settings.ts` | `/pitg setting` 设置界面（模型 + TUI） |
| `package.json` | pi 包声明，`pi.extensions` 指向 `pi-telegram.ts`，装了就从这个目录加载（不复制副本） |
| `notify.example.json` | 配置样板：token / chatId / proxy |
| `test/` | 自检脚本（假 Telegram + 隔离目录，不碰真 Telegram、不调模型） |

运行期状态都在 `%USERPROFILE%\.pi\agent\` 和 `%TEMP%\pi-telegram-bridge\`，不进仓库：

- `pi-telegram.log`（1MB 自动清空）
- `pi-telegram-state.json`（offset / echo / 固定的目标会话）
- `pi-telegram-pushed.json`（最近 50 条回推的 `message_id` → 会话，供「回复」精确定位）
- `%TEMP%\pi-telegram-bridge\<sid>.alive|.req|.settled`（跨窗口握手文件）

## 安装（新机器）

1. 依赖：Windows、Node（pi 自带要求）、一个 Telegram bot（`@BotFather` 建，拿 token）、你的 chat id。
2. 仓库放哪都行，在仓库目录里：

   ```powershell
   pi install .
   ```

   扩展直接从本目录加载，改完 `git pull` 后 pi 里 `/reload` 即可。
3. 配置 `%USERPROFILE%\.pi\agent\notify.json`：

   ```json
   { "telegram": { "token": "<bot token>", "chatId": "<你的 chat id>", "proxy": "http://127.0.0.1:7897" } }
   ```

   `proxy` 不需要就留 `""`。Token 是凭据，别提交。
4. 重启 pi（或 `/reload`）。
5. 验证：给 bot 发一条消息，手机应收到「已投递，等待回复…」然后是本轮回复；`~\.pi\agent\pi-telegram.log` 里能看到 `收到` → `投递` → `已注入` → `本轮结束`。

## 用法

终端里 `/pitg`：本窗口状态、开关、poller 归属、在线会话列表、日志路径。

终端里 `/pitg setting`：设置界面。↑/↓ 选行，Enter/空格 修改，Esc 关闭。

- **Bot Token / Chat ID / 代理**：Enter 打开输入框（留空 = 不修改；代理留空 = 直连），token 只显示头尾。
  这三项写进 `notify.json`，改完 `/reload`（或重启 pi）才生效。
- **桥开关 / 终端回推**：Enter 直接切换，跟 `/pitg on|off`、`/pitg echo on|off` 是同一份状态，立刻生效。

Telegram 里：

| 指令 | 作用 |
|---|---|
| 普通文字 | 投给目标会话（见下面的路由规则） |
| 回复某条回推消息 | 投给这条消息对应的会话（按 `message_id` 精确定位；那个会话已退出就明确报错、不投递） |
| `/pitg` | 状态 + 在线会话列表（头部 + sid + 忙闲） |
| `/pitg on` / `/pitg off` | 开启 / 关闭桥（见下） |
| `/pitg use 2` | 固定目标为第 2 个会话 |
| `/pitg auto` | 目标回到"最近通讯 / 最近活跃" |
| `/pitg echo on\|off` | 终端里敲的轮次是否回推 |

`/pitg off` 的含义：**不投递、不回推、不花钱**，但**仍保持长轮询**——否则你在手机上就再也开不回来了。关闭期间发消息会收到"桥已关闭，这条没有投递"，发 `/pitg on` 立刻恢复。终端里 `/pitg` 也能看到当前开关状态，开关存在 `~/.pi/agent/pi-telegram-state.json`，所有窗口共用。

其他 `/` 开头的消息会被提示"请直接在终端里输入"，不会注入会话。

## 手机上的头部与路由

**每条回推都带头部**（每个分片都带，回复第 2 片也能定位）：

```
[make-class] 改完了，测试全绿…
[6924] 这个会话没有设名字，所以用 session id 后四位
```

头部规则：**会话 name；没有 name 就用 session id 后四位**。名字里的 `[` `]` 会被去掉。

发消息的路由优先级：

1. **你点了「回复」** → 先看这条消息是不是我们推过的：是就按 `message_id` 直接找到那个会话（名字重复也不会投错）；**那个会话已经退出就明确说「已经关闭」，不投给任何还活着的 pi**。
   找不到记录（比如很早以前的消息）才退回按头部匹配；头部也找不到在线会话时**明确报错、不乱投**。
2. 没点回复、且设过 `/pitg use N` → 投给那个固定会话。
3. 没点回复 → 投给**最近一个跟 Telegram 通讯过的会话**（上次投递或回推的那个）。
4. 一个都没通讯过（刚开机）→ 投给最近活跃的窗口。

所以日常用法就是：看着哪条会话的消息就点「回复」回它；懒点就直发，会进你上次聊的那个。

## 手机上的格式

回推正文会先转成 Telegram HTML 再发（`parse_mode=HTML`），所以手机上看到的是**粗体**、`等宽`、带语言的代码块和可点的链接，而不是满屏 `**` 和反引号。

- 认的写法：`**粗体**` / `__粗体__`、`~~删除线~~`、单反引号的行内代码、三反引号的代码块（带语言就着色）、`[文字](url)`、`# 标题`（转粗体）、`> 引用`、`- 列表`（转 •）。
- 代码块里的字符一律转义、不参与格式转换；长回复按行分片，代码围栏会在片尾闭合、下一片重新打开并带上语言。
- 表格（表头 + `|---|` 分隔行）会对齐列宽后塞进 `<pre>`，手机上是一块等宽文本表，列多时横向滚动；中日韩字符和常见 emoji 按 2 格算。表头下那行 `---` 变成分隔线，单元格里的 `**` / 反引号会被抹掉（`<pre>` 里放不了标签），链接变成 `文字 (地址)`。
- 单片被 Telegram 拒（400，比如模型吐出怪嵌套）时，**只有这一片**退回纯文本重发，其余照旧；日志里有「HTML 被拒」可查。

## 多窗口怎么工作

1. 每个 pi 窗口启动时写 `<sid>.alive`（含 pid、cwd、名字、忙闲），退出时删掉；崩溃留下的残留靠 pid 存活校验清掉。
2. 启动时抢 `127.0.0.1` 上一个由「token + agent 目录」派生的端口 —— 抢到的窗口成为 **poller**，独占 Telegram 长轮询；抢不到的每 5 秒重试一次，等 poller 退出就接任。同一台机器同一个 agent 目录下只有一个 poller。
3. poller 收到消息后按上面的路由规则选一个窗口，写 `<sid>.req`；目标窗口读完即删（= 投递成功），再 `pi.sendUserMessage()`。
4. 目标窗口这一轮结束时写 `<sid>.settled`（含该轮助手文本），poller 读出来带头部分片回推。
5. 投递、回推都会把该窗口记成"最近通讯"，供下一次直发使用。
6. 每个窗口退出前都给 Telegram 发一条通知：还有别的窗口在跑就说明还剩几个，最后一个就说明“桥离线”。尽力而为：`taskkill /F`、断电、窗口被硬杀都没有机会跑这一步。

## 故障排查

| 手机上的反馈 | 含义 / 怎么办 |
|---|---|
| 已投递，等待回复… 然后没有下文 | 目标窗口的 pi 卡在这一轮；超过 15 分钟会明确报超时 |
| pi 正在忙，这条已排队 | 目标窗口在跑，消息按 `followUp` 排在这一轮之后 |
| 45 秒目标窗口没有取走请求 | 目标窗口的 pi 已经不在跑了，或刚装好扩展没 `/reload`；`/pitg` 看在线列表 |
| 找不到正在运行的 pi 会话 | 没有窗口在跑，或 `notify.json` 没配好（看日志） |
| 找不到会话 [xxx] | 你回复的那条消息我们没记到（很早以前发的），而头部也对不上在线的窗口；直发会走最近通讯的那个 |
| 会话 [xxx] 的 pi 已经关闭（不在线） | 你回复的那条推送来自一个已经退出的窗口：**这条没投递**，也不会转给别的 pi。要发给活着的窗口就直发（不点回复） |
| 桥已关闭，这条没有投递 | 之前发过 `/pitg off`；发 `/pitg on` 恢复 |
| 注入失败：… | `sendUserMessage` 报错，原因在日志里 |

日志里 `getUpdates 失败（409）` 表示**同一个 bot 有第二个进程在长轮询**：要么另一个窗口的旧版扩展还在（删掉旧副本后 `/reload`），要么另一台机器上也开着桥，同时只能有一边。

## 自检

```powershell
node test/protocol.cjs   # 选目标、文件握手、分片、/pitg、退出耗时
node test/routing.cjs    # 头部格式、回复路由、最近通讯、头部失效报错、/pitg on|off
node test/guards.cjs     # 陈旧积压、非 owner chat、缺配置
node test/settings.mjs   # /pitg setting 的模型：掩码、空值规则、开关轮换
node test/markdown.mjs   # markdown → Telegram HTML：标签、转义、代码块、分片
node test/exit.cjs       # 每个窗口退出时的通知（还剩几个 / 桥离线）
node test/reply-closed.cjs  # 回复已退出会话的推送：明确报错、不投递
```

五个 `.cjs` 会建沙箱目录（复制 `notify.json` / `auth.json` / `models.json` / `settings.json`），起一个假 Telegram 并让扩展指过去，**不接触真实 Telegram，也不调模型**。要求本机已经配好 `notify.json`（脚本要从里面读 chatId）。`settings.mjs` 只跑设置界面的纯数据部分，不开终端。

## 从旧版本迁移

旧版本有两种形态，升级时都要清掉，否则同一个 bot 会被两个进程长轮询（409、消息随机丢失）：

1. 删掉扩展副本 `%USERPROFILE%\.pi\agent\extensions\telegram-bridge.ts`（如果你之前手拷过）。
2. 删掉旧的 `pi-telegram-tui-bridge.ts` 副本（如果有）。
3. 停掉 Python 侧车并取消计划任务（旧版用 `pythonw telegram-tui-bridge.py` + `ensure-bridge.ps1`）：

   ```powershell
   Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*telegram-tui-bridge.py*' } |
       ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
   Get-ScheduledTask | Where-Object { $_.TaskName -like '*telegram*' } | Disable-ScheduledTask
   ```

4. `pi remove <旧包路径>`（如果装过），然后 `pi install .` + `/reload`。

## 换机器

新机器按「安装」四步走。同一时刻**只能有一台机器**在跑桥，旧机器上把 pi 关掉（或删掉扩展）再切。
