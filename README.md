# grill-by-jev

在 Codex 和 Claude Code 里用 `grill-by-jev` 梳理需求。决策模型帮你跳过已回答或低风险的问题，指出相互矛盾的决定。你可以随时改答案，最后确认一份决策清单。每次 grill 独立进行。

## 安装

需要 Node.js 22.18+ 和仓库读取权限。在项目目录运行，按提示选择客户端。

```bash
npx skills add imal1/grill-by-jev --skill grill-by-jev
```

加 `-g` 可全局安装。无需另装依赖，开新会话即可使用。

- **本地源码**　在仓库根目录运行 `npx skills add . --skill grill-by-jev`。要装到其他项目，把 `.` 换成源码目录的绝对路径。更新源码后重跑同一条命令。
- **Magpie**　导入 `skills/grill-by-jev`，或解压 [最新 Release](https://github.com/imal1/grill-by-jev/releases/latest) 后导入其中的 `grill-by-jev` 目录。已由技能库管理时无需再用 npx 安装。
- **旧版迁移**　如果用 `node install.mjs` 安装且未交给 Magpie 管理，先在旧版目录运行 `node install.mjs uninstall`，再用上面的命令安装。

## 使用

```text
$grill-by-jev 帮我确定账单 CSV 导出的需求
/grill-by-jev 这次用 Gemini Decision 2，帮我梳理离线记账方案
```

Codex 用 `$`，Claude Code 用 `/`。**Q** 是待答题，**D** 是模型暂选的答案，**C** 是需要你裁决的矛盾。可以直接回复「Q1 同意，D2 改成只导出当前页」。

**沿用 Matt 命令（可选）**　如果已有 [Matt Skills](https://github.com/mattpocock/skills)，按客户端选一组运行，就能在 `grill-me` 和 `grill-with-docs` 中使用决策模型。

```bash
# Codex
SKILL=.agents/skills/grill-by-jev
node "$SKILL/scripts/setup.mjs" install --agent codex

# Claude Code
SKILL=.claude/skills/grill-by-jev
node "$SKILL/scripts/setup.mjs" install --agent claude
```

全局安装时在路径前加 `~/`。接入只更新相应的 Codex 指令或 Claude Code 钩子。每次 grill 都读取本机当前的 Matt 技能，更新 Matt 后无需重新接入。

## 模型接入

默认使用 JEV。可在消息里指定本次模型。要固定使用 Magpie 中的 Gemini，在启动客户端前运行 `export GRILL_DECISION_MODEL=google/gemini-decision-2`。

| 接入方式 | 模型名示例 | 配置 |
| --- | --- | --- |
| Magpie | `google/gemini-decision-2`、`typesafe/jev-latest` | 在本机网关启用对应模型 |
| TypeSafe / System One | `typesafe:jev-latest` | `TYPESAFE_API_KEY`，可选 `TYPESAFE_BASE_URL` |
| Google Gemini | `gemini:gemini-decision-2` | `GEMINI_API_KEY`，可选 `GEMINI_BASE_URL` |
| OpenAI Decisions | `openai:gpt-6-luna` | `OPENAI_API_KEY`，可选 `OPENAI_BASE_URL` |

`服务商/模型` 走 Magpie，`服务商:模型` 直连。Magpie 已接管的副本可直接用 `jev` 或 `gemini`，无需复制密钥。已有 TypeSafe 环境配置时，`jev` 优先使用该配置。

评分时会将你的原话、候选问题和决定发送给所选服务。服务不可用时照常逐题询问。

## 命令速查

以下命令沿用上面的 `SKILL` 路径。日常使用只需调用 `grill-by-jev` 或已接入的 Matt 技能。

| 操作 | 命令 |
| --- | --- |
| 查看、更新、移除技能 | `npx skills list` · `npx skills update grill-by-jev` · `npx skills remove grill-by-jev` |
| 检查或取消 Matt 接入 | `node "$SKILL/scripts/setup.mjs" doctor` · `node "$SKILL/scripts/setup.mjs" uninstall` |
| 查看模型选项 | `node "$SKILL/scripts/grill.ts" models` |
| 测试模型 | `node "$SKILL/scripts/grill.ts" doctor --model google/gemini-decision-2` |

手动运行 grill 时，`grill.ts init` 从标准输入接收 `{"topic":"话题","brief":"原话"}`，可加 `--model`。后续命令带上返回的 `--session <编号>`。

- `given` 记录已知条件，`add`、`revise`、`drop` 添加、修改、移除问题。
- `next` 取下一轮，`answer` 记录回复，`status` 看进度，`export` 导出清单。
- `close` 核对清单，`confirm` 确认，`cancel` 取消。复核确认保留当前决定。补充已有决定用 `answer` 的 `supplements`，改口用 `overturn`。

自动会话保存在 `$XDG_STATE_HOME/grill-by-jev/sessions/`，未设绝对路径时使用 `~/.local/state/grill-by-jev/sessions/`。其中包含原话和模型评分，未结束的会话会保留到确认或取消。换终端后用原编号执行 `status` 即可恢复。旧临时目录中的树仍在时可用原编号迁移。使用 `--file <路径>` 自行保存的树在确认后仍保留。

全局技能的查看、更新和移除命令都加 `-g`。已启用 Matt 接入时，先取消接入再移除技能。

## 开发与测试

在仓库根目录运行 `npm ci --ignore-scripts`，再运行 `npm run check`。这会做类型检查、运行离线测试并生成 `coverage/coverage-summary.json` 和 `coverage/lcov.info`。测试使用隔离的用户目录、模拟服务和本机回环地址，无需真实模型密钥。

GitHub Actions 对推送、拉取请求和合并队列运行相同检查。覆盖范围包括 `install.mjs` 和技能的 `scripts/` 下所有运行脚本。每个文件的行、语句、函数和分支覆盖率都要达到 98%。另在最低支持版本 Node.js 22.18.0 运行测试。将 `Full suite and 98% coverage` 和 `Node 22.18 compatibility` 设为目标分支的必需检查，即可在合并前强制执行。

## 许可证

grill-by-jev 的原创内容采用 [MITNC-1.0（MIT + NO CLAUDE）](LICENSE)。来自 mattpocock/skills 的测试样例保留[上游 MIT 许可](tests/fixtures/matt/UPSTREAM.md)。
