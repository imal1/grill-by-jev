# grill-by-jev

在 [Matt Pocock 的访谈技能](https://github.com/mattpocock/skills) 里，用决策模型筛选问题、检查矛盾、核对决定依据。继续使用 `grill-me` 和 `grill-with-docs`，也可以单独调用 `grill-by-jev`。支持 Codex 和 Claude Code。

**v0.3.0 支持多个决策模型。** 默认仍用 [TypeSafe JEV](https://docs.typesafe.ai/concepts/system-one)。可以按次指定 [Gemini Decision 2](https://aistudio.google.com/docs/decisions-api)、[OpenAI Decisions](https://developers.openai.com/api/docs/guides/decisions) 或 [Magpie](https://github.com/yetone/magpie) 中已启用的其他决策模型。

## 快速开始

需要 Node.js 22.18 以上和 npm。下载 [最新 Release](https://github.com/imal1/grill-by-jev/releases/latest) 的 **installer.zip** 或 **Source code**，解压后在项目根目录运行以下命令。安装器使用符号链接，请保留本地目录。已有安装请先看[升级说明](#从-v020-升级)。

```bash
node install.mjs --dry-run
node install.mjs
node install.mjs doctor
```

默认接入已有配置目录的客户端。只装一个时用 `node install.mjs --agent codex` 或 `node install.mjs --agent claude`。支持 `CODEX_HOME` 和 `CLAUDE_CONFIG_DIR`。安装时按锁文件补齐依赖，不下载或改写 Matt 原版技能。

已有 Magpie 的用户可以让它接管刚安装的技能。下面的命令只操作 `grill-by-jev`。已经接管的用户可以跳过。

```bash
magpie library skill take-over grill-by-jev
magpie library skill router grill-by-jev direct
```

开新会话，照常使用原命令。想在某次访谈中换模型，把模型名称写进同一条消息即可。

```text
$grill-me 我想做一个离线记账工具
$grill-with-docs 这次用 Gemini Decision 2，给账单列表加一个 CSV 导出功能
/grill-by-jev 这次用 JEV，帮我确定导出范围
```

Codex 支持技能选择器和 `$技能名`。Claude Code 使用 `/技能名`，插件安装时沿用客户端显示的命名空间。没有 Matt 时直接用 `grill-by-jev`。

**数据去向**　启用评分后，访谈原话、候选问题和决定会发送到选定的模型服务。请勿输入密钥或不适合发送的内容。网关或模型不可用时保留普通访谈，脚本不会自行换到另一家服务。

## 选择决策模型

### 使用 Magpie

Magpie 管理的技能会从本机 `gateway.json` 读取回环地址，使用 Magpie 已配置的服务商和密钥。脚本不读取服务商密钥，也不依赖 `jev-ultrafast`。以下命令在安装目录的项目根目录运行。只有独立技能目录时，把 `GRILL` 改成该目录内 `scripts/grill.ts` 的路径。

```bash
GRILL=.claude/skills/grill-by-jev/scripts/grill.ts
node "$GRILL" models
node "$GRILL" doctor --model google/gemini-decision-2
node "$GRILL" doctor --model typesafe/jev-latest
```

`models` 离线显示当前默认选择、别名和示例。`doctor` 发送固定的测试句，可以检查自己是否开通了对应模型。使用 `服务商/模型` 可明确指定 Magpie 网关，包括 Magpie 支持的其他决策模型和决策路由组。普通聊天模型需要服务商支持决策接口才能使用。

### 直连模型服务

在启动客户端的环境里设置对应的密钥。选择带冒号的名称可以明确直连，即使技能已由 Magpie 接管。安装器不保存密钥。

- `gemini:gemini-decision-2` 使用 `GEMINI_API_KEY` 和 Google Decisions API。可用 `GEMINI_BASE_URL` 指定版本根地址，默认 `https://generativelanguage.googleapis.com/v1beta`。
- `openai:gpt-6-luna` 使用 `OPENAI_API_KEY` 和 OpenAI Decisions API。可用 `OPENAI_BASE_URL` 指定版本根地址，默认 `https://api.openai.com/v1`。
- `typesafe:jev-latest` 使用 `TYPESAFE_API_KEY`。其他兼容 System One 的服务可设置 `TYPESAFE_BASE_URL` 为服务根地址，使用 `typesafe:<模型 ID>`，脚本请求 `/v1/systemone`。Claude 云端支持已有的密钥代理。

### 指定一次或更换默认值

`doctor` 和 `init` 都支持 `--model`。下面是一次使用 Gemini Decision 2 的独立访谈。后续命令带上 `init` 返回的 `--session` 编号即可，不用再传模型名。

```bash
node "$GRILL" doctor --model gemini-decision-2
node "$GRILL" init --model gemini-decision-2 <<'JSON'
{"topic":"账单导出","brief":"给账单列表加个 CSV 导出。"}
JSON
```

`--model` 优先于环境变量 `GRILL_DECISION_MODEL`。例如在启动客户端前运行 `export GRILL_DECISION_MODEL=google/gemini-decision-2`，后续新访谈默认走 Magpie。未指定新选项时沿用 `GRILL_JEV_MODEL` 和原 JEV 配置。

- `gemini`、`decision2` 和 `gemini-decision-2` 指向 Gemini Decision 2。Magpie 管理的副本经网关调用，其他副本直连 Google。
- `jev` 和 `jev-latest` 使用 JEV。已有 `TYPESAFE_API_KEY` 或 `TYPESAFE_BASE_URL` 时沿用该直连配置，否则 Magpie 管理的副本走网关。
- 一次访谈只记录所选服务和模型名。不同访谈可同时使用不同模型。临时改变默认值不会切换已开始的访谈。`status` 可查看本次 `decision`，最终清单会标出每个代定项的实际评分模型。

## 一次访谈

脚本根据依赖关系挑出当前可以问的问题，决策模型对每项推荐答案评分。你可能只需要回答导出范围，文件名等低风险选择会单列为 D 项。回复「只导出当前页，D1 改成带时间的文件名」即可修改代定。最后核对决定清单，确认之前不会据此实施或发布。

- **Q** 是待答题，回复「是」接受推荐。**D** 是模型代定，附理由和分数，可随时推翻。**C** 是待裁决的矛盾。
- 只有当模型有把握问题不涉及花钱、硬约束或不可逆操作，且用户已经隐含了答案或选择低风险、易修改时，脚本才代定。默认阈值为 0.85，可用 `JEV_AUTO_THRESHOLD` 调整。不同模型的概率不一定可直接比较。
- 脚本核对用户原话，模型检查矛盾和决定依据。模型可以拦住结束，最终仍由用户确认。自检失败时继续原版访谈，所有题都问用户。
- 每次调用创建独立临时树。多轮问答共用本次编号，确认或取消后删除。异常退出可能留下临时文件，新访谈不会读取。`grill-me` 不写项目文档。`grill-with-docs` 继续使用本机 `domain-modeling` 维护术语表和 ADR。
- 确认清单留在当前对话，可供随后手动调用的 `to-spec`、`to-tickets` 复用。`wayfinder`、`triage` 等内部调用 `grilling` 时不触发本增强。

## 接入与更新

**Claude Code** 在用户 `settings.json` 增加一条 [UserPromptExpansion](https://code.claude.com/docs/en/hooks#userpromptexpansion) 钩子，只匹配两个直接调用的入口及其 Matt 插件命名空间。需要支持此事件的客户端。钩子只在本地读取命令和技能来源，不把用户输入写入日志。客户端不支持钩子时仍可直接使用 `grill-by-jev`。

**Codex 和 Magpie** 在 Codex 用户配置目录的生效指令文件（`AGENTS.override.md` 或 `AGENTS.md`）添加一小段带边界标记的提示，提醒模型仅在直接调用两个入口时加载增强。模型遵循指令的程度取决于宿主。优先查询本机 [App Server 的 skills/list](https://developers.openai.com/codex/app-server/) 并排除已禁用的技能。没有 CLI 时按常见的本地技能目录查找。遇到 Magpie 生成的转发文件，会继续解析到它实际指向的原件。

如果你维护自己的 Codex App Server 客户端，可以在发送 `turn/start` 前显式组合技能。下面的 `skills` 为本次工作目录对应的 `skills/list` 结果中的 `skills` 数组。新的访谈或收到 `skills/changed` 时重新查询。普通用户不需要修改客户端。

```js
import { withGrillByJev } from "./.claude/skills/grill-by-jev/scripts/bridge.ts";

const turn = withGrillByJev(params, skills);
await rpc("turn/start", turn);
```

**跟随本机更新**。继续用原来的方式更新 Matt。每次新访谈重新读取生效的 `SKILL.md`，校验入口依赖、分轮提问、推荐答案、用户确认和文档职责，输出源文件路径和内容指纹。只使用本次所需的技能。校验不通过或同名来源无法区分时，原入口继续原版流程，独立入口仍可用。不根据插件版本号猜测兼容性。文本检查不能保证识别所有语义变化。

### 从 v0.2.0 升级

原目录更新后重新运行 `node install.mjs`。如果每次发布解压到新目录，先在旧目录运行 `node install.mjs uninstall`，再按快速开始安装新版。可以用 `--agent codex` 或 `--agent claude` 限定客户端。

若曾用上面的 `take-over` 接管安装器创建的链接，换目录或卸载前，先运行 `magpie library skill rm grill-by-jev` 让 Magpie 交还链接。确认指向旧目录后再卸载。装好新版后重新接管。保留 Matt 技能和其他客户端指令。

旧脚本使用的 `jev.ok`、`jev.model`、`JEV_AUTO_THRESHOLD` 和 `JEV_REVIEW_THRESHOLD` 仍然有效。新访谈的 `decision` 包含服务和模型名，旧 `--file` 记录会在首次需要评分时采用当前设置。

## 排查

`node install.mjs doctor --agent codex` 或 `--agent claude` 查看接入状态、依赖、默认模型和每个入口实际使用的源文件。`jevSource` 为 `magpie` 时无需在客户端提供密钥，`keyInEnv` 可以为 `false`。`augment` 表示可接入，`native` 表示保留原入口，`issues` 说明原因。这个检查不请求模型。要测试一次真实的决策服务连通性，在已安装的项目目录运行下列命令，查看 `jev.ok` 和 `jev.source`。

```bash
node .claude/skills/grill-by-jev/scripts/grill.ts doctor
```

手动调用脚本时，`init` 返回 `session` 和后续命令所需的 `args`。使用 `status --session <编号>` 查看，`cancel --session <编号>` 清理。临时树只在当前系统的临时目录内有效。旧版 `.grill/tree.json` 不会自动续接或覆盖，需要时显式传 `--file .grill/tree.json`。指定文件的访谈在确认后保留记录，其中可能包含用户原话和模型调用记录，请勿提交。

## 测试

```bash
cd .claude/skills/grill-by-jev
npm ci --ignore-scripts
npm test
```

默认测试使用临时目录和本地模拟服务，不需要真实 API key。可选的在线兼容检查下载一份 GitHub 快照，用系统的 `tar` 取出四份技能说明，不执行上游脚本。也可以直接指定本机的 Matt 仓库，无需联网。

```bash
npm run test:upstream
MATT_REF=4ae2317ddb22b046e26455e4f9c9b3aaaf62212d npm run test:upstream
npm run test:upstream -- /path/to/local/mattpocock-skills
```

## 边界和来源

Skill 是给模型的说明，脚本只能约束实际交给它的决定点。模型看不到遗漏的分支，评分也不保证结论正确。

历史 Matt 对照文件仅在 [tests/fixtures/matt](tests/fixtures/matt/UPSTREAM.md) 中用于离线测试，保留上游 MIT 许可。System One 调用通过 [jevwire](https://github.com/Brainwires/jevwire)。
