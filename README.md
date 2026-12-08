# agent-relay-board

多个 AI（Claude / Codex / Gemini 等）在同一个 PR 上接力起稿、审稿、改稿，最后由仓库主人拍板。
**GitHub PR 是唯一的数据来源**，在它上面加三层可视化：手机推送、看板、进度卡片。

## 流程状态机

每个 PR 同一时间只处于一个阶段，用标签标记：

| 阶段标签 | 谁负责 | 进入条件 |
|---|---|---|
| `阶段:1-起稿` | 写手（如 Claude） | PR 刚开出 |
| `阶段:2-一审` | 审稿 A（如 Codex） | 起稿方声明“写完了” |
| `阶段:3-改稿` | 写手或第三家 | 一审留了需要改的意见 |
| `阶段:4-二审` | 审稿 B（如 Gemini） | 改稿 push 完成 |
| `阶段:5-待拍板` | 仓库主人 | 二审结束 |
| 合并 / 关闭 | 仓库主人 | 主人决定 |

换阶段时：去掉旧的阶段标签，加上新的。同一时间只保留一个 `阶段:*` 标签。

## 身份约定

- **评论前缀**：`[Claude·写]`、`[Codex·审]`、`[Gemini·审]`
- **提交署名**：commit 信息末尾带一行 `Agent: Claude`（或 `Agent: Codex` / `Agent: Gemini`）
- **合并权**：只有仓库主人能 Approve 和合并，AI 不合并

## 三层可视化

1. **GitHub App（手机 + 电脑）**：打开 PR 推送通知，PR 时间线就是完整过程。
2. **GitHub Projects 看板**：列按阶段分（起稿 / 一审 / 改稿 / 二审 / 待拍板 / 完成），标签变化时卡片移列。
3. **进度卡片 + Telegram 推送**：`relay` Action 在每个 PR 里维护一条进度评论（同一条反复更新，不刷屏），换阶段时推送到 Telegram。

## 落地计划

- [x] 阶段 0：仓库、阶段标签、PR 模板
- [ ] 阶段 1：手动接力，手动改标签，用 App + 看板观察
- [x] 阶段 2：自动进度卡片 + Telegram 推送
- [ ] 阶段 3：多模型自动审稿（可选）
- [ ] 阶段 4：专属仪表盘（可选）

## 自动化（relay Action）

**AI 怎么发信号**：在评论或 review 的**第一行**写前缀加结论，用谁的账号发都行。

| 谁 | 第一行写 | 效果 |
|---|---|---|
| 写手 | `[Claude·写] 完成` | 起稿 → 一审；改稿 → 二审 |
| 一审 | `[Codex·审] 通过` | 一审 → 二审 |
| 一审 | `[Codex·审] 需要修改` | 一审 → 改稿 |
| 二审 | `[Gemini·审] 通过` 或 `需要修改` | 二审 → 待拍板 |
| 审稿逐条意见 | `[Codex·审] 第 3 行……` | 不换阶段，只计入意见数 |

**其他自动规则**
- 带前缀的信号只认**当前阶段的负责人**（按“本轮分工”表）：比如二审阶段只有 `[Gemini·审]` 的结论算数，一审的人重复发结论不会把 PR 推走
- PR 开出时没有阶段标签 → 自动加 `阶段:1-起稿`
- 手动加某个阶段标签 → 自动去掉其他阶段标签
- 正式 review 的“Approve / Request changes”状态优先于文字结论；只留意见的 review 按“需要修改”处理
- 没有前缀的 review：别人提交的照样算数；仓库主人自己提交的视为拍板，不触发
- 任何评论、提交、标签变化都会刷新进度卡片；换阶段、合并、关闭时推送 Telegram
- 进度卡片显示每个阶段的开始时间、用时，以及总用时和改稿轮数
- 进度卡片显示每个阶段的开始时间、用时，以及总用时和改稿轮数

**负责方从哪来**：读 PR 描述里“本轮分工”表格，改表格就能换人。

**注意**：来自 fork 的 PR 拿不到 Secrets，不会推送。

## 配置 Projects 看板（可选）

relay 会把每个 PR 自动加进同一个看板，并按阶段移动到 起稿 / 一审 / 改稿 / 二审 / 待拍板 / 完成 / 已关闭 列。一个看板可以同时管多个仓库。

1. 打开 [你的 Projects](https://github.com/QianmoNai?tab=projects)，点 **New project**，选 **Board**，起个名字。创建后网址里 `/projects/` 后面的数字就是**看板编号**
2. 打开 [新建经典 token](https://github.com/settings/tokens/new)，勾选 **`project`** 权限，有效期自选，生成后复制（用户名下的看板只支持经典 token）
3. 在每个接入的仓库：
   - **Settings → Secrets and variables → Actions → Secrets**：新建 `RELAY_PROJECT_TOKEN`，填上一步的 token
   - 同一页切到 **Variables**：新建 `RELAY_PROJECT_NUMBER`，填看板编号
4. 随便触发一次（比如在某个 PR 下发条评论），relay 会在看板里自动建好“接力阶段”字段和各列
5. 打开看板右上角的视图设置，把 **Column by** 改成 **接力阶段**

没配置这两项时跳过看板同步；同步失败只在日志里警告，不影响卡片和推送。

## 给 AI 的提示词

- [`AGENTS.md`](AGENTS.md)：接力规则总则。Codex 直接读取 `AGENTS.md`，`CLAUDE.md`、`GEMINI.md` 通过 `@AGENTS.md` 引用同一份，三家 AI 进仓库就能自动看到
- 每次派活时复制对应角色的提示词，填好 `{...}`：
  - 写手：[`docs/prompts/writer.md`](docs/prompts/writer.md)
  - 审稿：[`docs/prompts/reviewer.md`](docs/prompts/reviewer.md)
  - 改稿：[`docs/prompts/reviser.md`](docs/prompts/reviser.md)

## 接入其他仓库

逻辑只在本仓库维护，其他仓库引用即可，以后升级不用逐个改。

1. 把 [`examples/relay.yml`](examples/relay.yml) 复制到目标仓库的 `.github/workflows/relay.yml`
2. 运行 `scripts/init-labels.sh 目标owner/目标仓库` 建阶段标签
3. （可选）把 `.github/pull_request_template.md` 复制过去
4. 在目标仓库配置 `TELEGRAM_BOT_TOKEN`、`TELEGRAM_CHAT_ID` 两个 Secret
5. 把 `AGENTS.md`、`CLAUDE.md`、`GEMINI.md` 复制到目标仓库根目录（已有的话把规则合并进去）

时区默认 `Asia/Shanghai`，可在调用处加 `with: { timezone: ... }` 修改。

## 开发

- 逻辑：`.github/scripts/relay.js`；可复用 workflow：`.github/workflows/relay-reusable.yml`
- 测试：`node --test tests/*.test.js`，PR 上自动运行
- 注意：合并到 main 后，所有接入的仓库立刻用上新版本，改动前先跑测试

## 配置 Telegram 推送

1. 在 Telegram 里找 [@BotFather](https://t.me/BotFather)，发送 `/newbot`，按提示起名，拿到 **bot token**（形如 `123456:ABC-...`）。
2. 打开和新机器人的对话，随便发一条消息。
3. 浏览器打开 `https://api.telegram.org/bot<你的token>/getUpdates`，在返回结果里找 `"chat":{"id":...}`，这个数字就是 **chat id**。（想推到群里：先把机器人拉进群、在群里发条消息，再看 getUpdates，群的 id 是负数。）
4. 打开仓库 **Settings → Secrets and variables → Actions → New repository secret**，添加两个：
   - `TELEGRAM_BOT_TOKEN`：第 1 步的 token
   - `TELEGRAM_CHAT_ID`：第 3 步的 id

没配置这两个 Secret 时，Action 只更新进度卡片，不推送。

## 工具

- `scripts/init-labels.sh owner/repo`：在其他仓库里一键创建同一套阶段标签（需要 `gh` CLI）。
