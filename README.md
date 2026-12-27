# 状态卡与本地副导演

**SillyTavern 单聊用户扩展 · 本地优先的连续性辅助**

> 让云端主笔写得更连贯，让本机模型在幕后做整理、提醒和润色。

[公开思路说明 PDF](docs/公开思路说明.pdf) · [使用指导](docs/使用指导.md) · [公开思路说明（Markdown）](docs/公开思路说明.md)

<p align="center">
  <img src="docs/assets/context-mao.png" alt="示例角色卡『喵喵🐈』的会话" width="760">
</p>

<p align="center">
  <img src="docs/screenshots/panel-state.png" alt="状态卡页" width="250">
  <img src="docs/screenshots/panel-director-draft.png" alt="导演便签候选" width="250">
  <img src="docs/screenshots/panel-polish-diff.png" alt="润色候选与差异" width="250">
</p>

<p align="center"><sub>实拍示例角色卡：喵喵🐈 · 更多截图见 <a href="docs/screenshots/">docs/screenshots</a>，完整展示见 <a href="docs/公开思路说明.pdf">13 页 PDF</a></sub></p>

---

## 这是什么

一个给 **SillyTavern** 用的本地辅助扩展：**云端主笔照常写正文**，本机 Ollama 模型只在幕后做三件事——

1. **整理状态卡**：当前的时间、地点、在场人物、关系、目标约定、状态边界、物品、伏笔……
2. **写导演便签**：下一轮的 3–5 条简短写作方向，不写正文、不新增剧情事实。
3. **提润色候选**：只针对你选中的一小段正文，给出更有画面感的改写。

所有输出都只是**候选**：看过、点了采纳才生效；随时可以撤销。扩展不会自动发送消息，也不会自动替换正文。

## 已实现的功能

- **两层记忆**
  - **当前状态卡**：每个单聊拥有自己的专属世界书条目，只整理最近一段对话；可手动更新、暂停注入、逐步撤销。
  - **长期稳定事实 ★**：第二层记忆。可以手写一行一条，也可以「从当前卡挑选…」置顶；保存在本会话，同一本书里的第二条目，不随最近窗口淡出。清空保存即可移除。
- **导演便签**
  - 本地模型先想再写，给出 3–5 条短句：节奏、人物主动性、语气、连续性、避雷。
  - 人工采纳后**只在下一轮正常生成生效一次**；发送前可撤销。
  - 采纳后可看**完整原文**；用过后保留在「最近用过的导演便签」（最近 8 条），刷新、重开仍在。
  - 每个会话可写「副导演偏好」，同时作用于导演便签与润色。
- **润色**
  - 选中 2–500 字 → 原文 / 润色稿 / 逐字差异（红删绿增）。
  - 采纳只替换选中的片段和当前分支；可撤销；等待时可取消并实时显示已等待秒数。
- **界面**
  - 吸顶三页签：**状态卡 / 导演便签 / 润色**。
  - 小黄点提示待处理候选或已选文字；生成完成、采纳、撤销后自动切到相关页签；全局状态与取消按钮不会被滚走。
- **只读本地模型监视**
  - 右下角「本地模型」面板：只读本机 Ollama `/api/ps` 与 `/api/tags`，查看已载入显存、上下文、到期时间。
- **会话隔离**
  - 每个会话有独立的状态卡、备份、长期事实、偏好与候选。
  - 复制聊天时，扩展把世界书一起 fork 到副本，互不串写。

## 安装

### 1. 准备本机 Ollama 与模型

扩展默认使用作者环境的两个 Ollama 模型名（可在源码常量里改）：

| 用途 | 默认模型 | 位置 |
|---|---|---|
| 状态卡整理 | `qwen38-heretic-lab:latest` | `core.mjs` 的 `DEFAULT_MODEL` |
| 导演便签 / 润色 | `kitchoon-final-26b-a4b-rp:latest` | `index.js` 的 `KITCH_MODEL` |

> 名字按你自己的 Ollama 环境修改即可；两个模型的体量都比较大，本机显存有限时第一次调用会多等几秒加载。

### 2. 放入 SillyTavern 用户扩展目录

把仓库中的扩展文件（`manifest.json`、`index.js`、`style.css`、`core.mjs`）放进：

```
SillyTavern/data/<你的用户目录>/extensions/DSH-StateCard/
```

也可以把本仓库地址用于 SillyTavern 的扩展安装入口（若你的酒馆版本支持从 Git 仓库安装）。

### 3. 刷新酒馆

按一次 `F5`，打开任意**单聊**：

- 没启用过：灰点按钮「启用状态卡」→ 面板点「启用并生成」；
- 已启用：绿点按钮「状态卡」→ 三页签面板。

更完整的操作说明见 [使用指导](docs/使用指导.md)。

## 实拍截图

以下截图均以角色卡「喵喵🐈」的隔离副本会话拍摄（1280×1000 @2x；完整 9 组全屏 + 面板截图见 [docs/screenshots/](docs/screenshots/)）：

<p align="center">
  <img src="docs/screenshots/panel-longterm-saved.png" alt="长期稳定事实 ★" width="280">
  <img src="docs/screenshots/panel-director-adopted.png" alt="已采纳的导演便签" width="280">
  <img src="docs/screenshots/panel-polish-undo.png" alt="采纳润色后可撤销" width="280">
</p>

| 画面 | 说明 |
|---|---|
| [状态卡页](docs/screenshots/panel-state.png) | 三页签默认视图，标题与页签吸顶 |
| [长期稳定事实 ★](docs/screenshots/panel-longterm-saved.png) | 从当前卡挑选两条并保存：`2 条 · 注入中` |
| [导演便签候选](docs/screenshots/panel-director-draft.png) | 104 字候选，采纳前先审阅 |
| [已采纳的导演便签](docs/screenshots/panel-director-adopted.png) | 显示完整原文、字数与采纳时间 |
| [最近用过的导演便签](docs/screenshots/panel-director-history.png) | 用过后仍可回看原文 |
| [润色候选与差异](docs/screenshots/panel-polish-diff.png) | 原文 / 润色稿 / 红删绿增逐字差异 |
| [采纳后撤销条](docs/screenshots/panel-polish-undo.png) | 可逐字还原；被改过的消息会拒绝乱撤 |
| [等待与取消](docs/screenshots/panel-polish-timer.png) | 实时「已等待 N 秒」+「取消润色」 |

## 目录结构

```
.
├─ manifest.json / index.js / style.css / core.mjs   # SillyTavern 用户扩展（直接可装）
├─ docs/
│  ├─ 公开思路说明.pdf                    # 13 页公开思路说明（带实拍截图）
│  ├─ 公开思路说明.md / 公开思路说明.html
│  ├─ 使用指导.md                         # 操作手册
│  ├─ assets/                            # 示例角色卡与聊天上下文图
│  └─ screenshots/                       # 9 组实拍截图（full-* 与 panel-*）
└─ README.md
```

## 数据、隐私与边界

- **本机**：只请求本机 Ollama `http://127.0.0.1:11434`；不调用云端主聊天服务，不改你的主聊天配置，不写 mem0。
- **写到哪**：只写当前会话的聊天元数据（`dshStateCard` / `dshKitchoon`）和该会话专属世界书中的条目。
- **可见可撤**：状态卡与长期事实都在酒馆**世界书面板**里可见；更新可撤销、润色可撤销、长期事实清空即停。
- **人工确认**：不自动采纳候选、不自动替换正文、不自动发送、不自动续写。
- **内容边界**：面向成年人合意的虚构创作，保持中性直接；不处理未成年人、真实人物或非合意暴力内容。群聊方向暂不支持。
- **不逞能**：本地模型也会看错、写偏。状态卡只是场记，不是判决；与最新用户消息冲突时，以用户消息为准。

## 当前状态与下一步

**状态**：`v0.1.0` 早期公开快照（2026-12-27）。功能已在本机完成隔离端到端验证，但还没有做社区级兼容性测试；欢迎先占位、关注和反馈。

**下一步在讨论、尚未开启**：

- 自动准备候选（云端主笔回复后，本机模型在后台准备状态卡候选 / 下一轮便签草稿，仍需人工确认）；
- 先跑影子模式（只记录触发意图，不真正改动）；
- 按需排队，手动任务优先；不默认每轮自动跑两个模型。

**明确不做**：自动采纳润色 / 自动代写正文 / 让本地模型做事实硬裁 / 为共存降低质量 / 自动发送。

## 许可证

当前为公开占位与展示版本，**尚未附带正式开源许可证**；如需转载或商用，请先联系仓库所有者。

---

<details>
<summary>English overview</summary>

A local-first **SillyTavern single-chat user extension** that keeps your cloud-written story consistent. The cloud model still does the writing; local Ollama models only assist in the background: maintain a **current state card**, write optional **director notes**, and suggest **polish candidates** for a selected passage. Every suggestion is a candidate: nothing is adopted, sent, or rewritten without your click. A second memory layer (**long-term stable facts ★**) lets you pin facts so they do not fade with the recent window. UI: three sticky tabs — State Card / Director Note / Polish.

Everything runs locally against `http://127.0.0.1:11434`. No cloud API calls, no API keys, no auto-send, no auto-adopt. Example screenshots use the character card 「喵喵🐈」 from an isolated copy. Docs are in Chinese; see `docs/公开思路说明.pdf` for the illustrated design note.

</details>
