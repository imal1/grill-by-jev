# grill-by-jev

给 [Matt Pocock 的访谈技能](https://github.com/mattpocock/skills) 加上 [JEV](https://docs.typesafe.ai/concepts/system-one) 的问题筛选、矛盾检查和决定溯源。继续用已有的 `grill-me`、`grill-with-docs`，也可以单独使用 `grill-by-jev`。支持 Claude Code 和 Codex，能读取 Magpie 路由背后的技能。

## 快速开始

需要 Node.js 22.18 以上和 npm。在本仓库根目录运行以下命令。安装器使用符号链接，请保留本地仓库。

```bash
node install.mjs --dry-run
node install.mjs
node install.mjs doctor
```

默认接入已有配置目录的客户端。只装一个时用 `node install.mjs --agent codex` 或 `node install.mjs --agent claude`。支持 `CODEX_HOME` 和 `CLAUDE_CONFIG_DIR`。安装时按锁文件补齐依赖，不下载 Matt，不改原版技能或 Magpie 的生成文件。

在启动客户端的环境中设置 `TYPESAFE_API_KEY`，然后开新会话。已有代理注入密钥的 Claude 云端环境可以继续使用代理。**启用 JEV 后，访谈原话、候选问题和决定会发往配置的 TypeSafe 服务评估。** 不要输入密钥或不适合发送的内容。安装器不保存密钥。

Claude Code 用户沿用原来的命令，插件安装时沿用客户端显示的命名空间。

```text
/grill-me 我想做一个离线记账工具
/grill-with-docs 给账单列表加一个 CSV 导出功能
```

Codex 用户可以在技能选择器选择对应入口，也可以直接输入 `$grill-me` 或 `$grill-with-docs`。没有安装 Matt 时，使用 `/grill-by-jev` 或 `$grill-by-jev` 即可。

### 一次访谈

脚本根据依赖关系挑出当前可以问的问题，JEV 对每项推荐答案评分。你可能只需要回答导出范围，文件名等低风险选择会单列为 D 项。回复「只导出当前页，D1 改成带时间的文件名」即可修改代定。最后核对决定清单，确认之前不会据此实施或发布。

- **Q** 是待答题，回复「是」接受推荐。**D** 是 JEV 代定，附理由和分数，可随时推翻。**C** 是待裁决的矛盾。
- 只有当 JEV 有把握问题不涉及花钱、硬约束或不可逆操作，且用户已经隐含了答案或选择低风险、易修改时，脚本才代定。默认阈值为 0.85，可用 `JEV_AUTO_THRESHOLD` 调整。
- 脚本核对用户原话，JEV 检查矛盾和决定依据。JEV 可以拦住结束，不能代替最终确认。自检失败时继续原版访谈，所有题都问用户。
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

更新本项目后重新运行 `node install.mjs` 即可补齐接入配置。卸载用 `node install.mjs uninstall`，也可用 `--agent` 限定客户端。卸载只移除本项目的链接和接入内容，保留已有的 Matt 技能、其他钩子和指令。

## 排查

`node install.mjs doctor --agent codex` 或 `--agent claude` 查看接入状态、依赖、密钥环境变量是否存在，以及每个入口实际使用的源文件。`augment` 表示可接入，`native` 表示保留原入口，`issues` 说明原因。这个检查不请求 JEV。要测试一次真实的 JEV 连通性，用下列命令查看 `jev.ok`。

```bash
node .claude/skills/grill-by-jev/scripts/grill.ts doctor
```

手动调用脚本时，`init` 返回 `session` 和后续命令所需的 `args`。使用 `status --session <编号>` 查看，`cancel --session <编号>` 清理。临时树只在当前系统的临时目录内有效。旧版 `.grill/tree.json` 不会自动续接或覆盖，需要时显式传 `--file .grill/tree.json`。指定文件的访谈在确认后保留记录，其中可能包含用户原话与 JEV 日志，请勿提交。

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

Skill 是给模型的说明，脚本只能约束实际交给它的决定点。JEV 看不到遗漏的分支，评分也不保证结论正确。真实 JEV 的使用数据仍有限。

历史 Matt 对照文件仅在 [tests/fixtures/matt](tests/fixtures/matt/UPSTREAM.md) 中用于离线测试，保留上游 MIT 许可。JEV 调用通过 [jevwire](https://github.com/Brainwires/jevwire)。
