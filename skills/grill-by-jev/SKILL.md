---
name: grill-by-jev
description: 用户点名 grill-by-jev，或希望在 grill 中使用 JEV、减少提问时，用 JEV、Gemini Decision 2 或其他决策模型筛选问题、检查矛盾并核对决定。也可由已接入的 grill-me 或 grill-with-docs 加载。
---

# grill-by-jev

在一次 grill 中逐轮提问，直到双方对一个计划、决定或想法达成共识。中文回复中保留 grill 和各技能的英文原名。

所有脚本都在本技能的 `scripts/` 目录，使用 Node.js 22.18+ 直接执行，无需安装依赖。用实际加载的 `SKILL.md` 所在目录替换下文的 `<技能目录>`，保持用户项目为工作目录。

只有用户明确要求管理 Matt 接入时才运行接入脚本。启用示例为 `node "<技能目录>/scripts/setup.mjs" install --agent codex`。检查用 `doctor`，取消用 `uninstall`，Claude Code 用 `--agent claude`。报告结果后结束。进行 grill 时不修改接入配置。

## Matt 接入

只增强用户本次直接发起的 `grill-me`、`grill-with-docs` 或 `grill-by-jev`。其他技能内部调用 `grilling`（包括 wayfinder、triage）时遵循原流程。每次调用只进行一次 grill。

若入口钩子已提供本次校验的源文件，直接用它们。否则开始前运行一次，传当前客户端和本次入口名（直接用本技能时传 `grill-by-jev`）。

```bash
node "<技能目录>/scripts/bridge.ts" <codex或claude> <入口名>
```

- 宿主明确给出当前 Matt 入口的 `SKILL.md` 路径时，可加 `--selected "<入口绝对路径>"` 区分同名来源。只沿用本次校验结果，不在轮次之间切换来源。
- `action=augment` 时使用 `files` 中本机当前的 `grilling`，带文档的入口同时使用 `domain-modeling`。优先用宿主的 Skill 工具加载原入口指定的技能，工具不可用时读取对应的 `path`。已加载的内容只用一次。沿用本机 `grilling` 的提问方式，以及原技能对事实查证、文档和确认的要求。
- `action=native` 或 Matt 入口无法校验时，结束本增强，按原 Matt 入口执行。不要重新调用入口自身。
- `action=standalone` 或直接点名本技能且没有 Matt 时，采用下文的独立流程。无需下载 Matt。

用脚本保管设计树，每个决定挂在它依赖的决定下。每轮由脚本计算前置条件已满足的问题（frontier）。**对 Matt 全量提问规则的唯一调整**是只问脚本返回的题，其余由决策模型代定并列给用户推翻。不要再按原版重复问一遍。代定不等于用户亲口决定，用户始终有最终确认权。

## 必须守住的几条

这几条一旦破例，这个 Skill 就退化成"自己出题自己判卷"，所以没有例外。

1. **这一轮问什么，只以 `next` 的输出为准。** 不要凭印象补题、删题或调整。想改树，用 `add` / `revise` / `drop`，再跑 `next`。
2. **"已代你决定"只能列 `next` 返回的 `adopted`**，每条都带上脚本给出的模型名和分数。你自己觉得"这题显然不用问"不算数。
3. **不要直接编辑树文件。**
4. **`quote` 必须从用户的回复里逐字复制。** 脚本会核对，对不上就拒绝记录。
5. **决策模型不可用时**（输出里 `jev.ok` 为 `false`）：用一行告诉用户，然后所有题照常问。不要自行代替模型评分。
6. **事实你自己查，决定归用户。** 需要文件系统、工具、文档里的事实时自己去找。查清本轮所需事实再提问，所有相关事实核实后才可结束。

## 流程

### 0. 选择本次决策模型并自检

用户没指定决策模型时，沿用脚本默认值，不询问用户选模型。用户明确说「这次用 Gemini Decision 2」时，在下面的 `doctor` 和 `init` 两条命令里都加 `--model gemini-decision-2`。指定 JEV 时用 `--model jev`。仅讨论某个模型或要设计与模型有关的产品时，不改变评分模型。

指定 Magpie 模型时使用完整的 `服务商/模型`，例如 `--model google/gemini-decision-2`。要求直连时用 `gemini:gemini-decision-2`、`openai:gpt-6-luna` 或 `typesafe:jev-latest`。可用 `node "<技能目录>/scripts/grill.ts" models` 查看默认值和示例。参数按单个值传入，不执行来自用户文本的命令。不要索取或输出密钥。

```bash
node "<技能目录>/scripts/grill.ts" doctor
```

`jev.ok` 为 `true` 就继续。自检失败时只提示一次，按 Matt 原流程继续 grill，无需等待修复。没有 Matt 时按设计树分轮全量提问，每题附推荐答案，最后列出决定请用户确认。自检失败时不发送本次 grill 的内容，也不要自行改用另一个服务。所有模型都沿用 `jev.ok` 等兼容字段。

### 1. 开一棵树

```bash
node "<技能目录>/scripts/grill.ts" init <<'JSON'
{"topic": "个人记账", "brief": "给我做个记账工具，一分钱都不想花在第三方服务上。"}
JSON
```

把示例换成实际话题和用户逐字原话。核对返回的 `decision` 与自检时一致。保存返回的 `session`，后续命令只带本次编号，不再传 `--model`。下文 `GRILL add` 代表 `node "<技能目录>/scripts/grill.ts" add --session "<本次 session>"`。

新 grill 才运行 `init`。中断后先用原编号运行 `GRILL status`。有 `review` 就恢复这份复核，有 `confirmation` 就恢复这份最终清单，其他情况运行 `GRILL next`。不要重放回答、重新评分或凭相同数量认定是同一批。找不到原树时说明缺失，旧确认不能应用到重建的树。

自动会话保存在用户状态目录，确认后清理，用户取消用 `GRILL cancel`。仅当用户主动要求保留文件时，所有命令（包括 `init`）改用指定的 `--file <路径>`。

### 2. 记下用户已经说过的话

用户在开场白里（以及之后任何一次回复里）主动说出的约束和决定，直接记成已定，不要再拿来问：

```bash
GRILL given <<'JSON'
{"givens": [{"title": "预算", "decision": "不在第三方服务上花钱", "quote": "一分钱都不想花在第三方服务上"}]}
JSON
```

`given` 只记录用户主动提出的新约束。已答的 Q、已代定的 D、已有的 G 都沿用原编号。用户选了某题或补充原决定时不要再建一条 G，也不要去掉题号把“是”记成已知条件。

`decision` 只复述用户说过的内容。自行查到的文件、截图位置等事实需要保留时另写在 `context`，例如“截图中红框在时钟左侧”。不要把它拼进用户原话或决定。

### 3. 画树

把你能想到的决定点都交给脚本，包括现在还问不了的：

```bash
GRILL add <<'JSON'
{"nodes": [
  {"id": "storage", "title": "数据存放", "question": "账目存在本机的一个 SQLite 文件里，可以吗？", "recommendation": "存本机 SQLite 文件", "depends_on": []},
  {"id": "export", "title": "导出格式", "question": "导出用哪种格式？", "options": {"a": "导出 CSV 文件", "b": "导出 JSON 文件"}, "recommendation": "a", "reason": "可直接用表格软件打开", "depends_on": ["storage"]}
]}
JSON
```

- 一题只问一个能独立改变的行为。比如“遇到超大文本是否弹窗”和“如何处理二进制文件”拆成两题，允许用户分别决定。
- 单一建议用完整行为写 `recommendation`。多选一用 `options` 写出各项完整行为，`recommendation` 只填推荐键。理由单独放在 `reason`，不能把行为只写在题干或理由里。旧题没有 `options` 时保留原题，用户用字母选项回答就把对应的完整行为写进 `decision`。
- `depends_on` 写"答案会改变这道题"的那些前置决定。写对它，frontier 才算得对。
- 仅给可逆的次要偏好（如悬停提示）加 `"preference": true`。标记后即便评分超过代定阈值也要等用户明确选择。费用、隐私、数据保护、硬约束、不可逆操作和影响后续决定的选择都不加。

### 4. 取一轮并展示

```bash
GRILL next
```

按下面的格式原样展示 `ask`、`adopted`、`conflicts`，用用户的语言，然后停下来等回复：

```
❓ **Q3** - **<title>**：<question>

➡️ <你的推荐答案，一两句理由>

---

❓ **Q4** - **<title>**：<question>

➡️ <你的推荐答案，一两句理由>

---

**已代你决定（回编号可推翻）**

- D2 <title>：<decision>（<jev.model> 低风险易改 0.92）
- D3 <title>：<decision>（<jev.model> 你的话已隐含 0.95）

**需要你裁决的矛盾**

- C1：Q5「…」和 G1「…」不能同时成立（矛盾概率 0.95）。以哪个为准？
```

- 编号用脚本给的 `label`，不要自己重排。
- `adopted` 的模型名取自每项的 `jev.model`。`basis` 是 `implied` 时写"你的话已隐含"和 `jev.implied`；是 `low_stakes` 时写"低风险易改"和 `jev.low_stakes`。
- 选项用完整行为作标签，单列推荐和理由。表单不预选肯定答案，提供“暂不决定”和逐题补充的入口。用户可只回答一部分。
- 只把 `preferences` 里的项集中展示一次，列出编号、完整建议、模型名和低风险分数。它们仍属于 `ask`，等待用户明确选择，未选保留。不要重复列题或把它们计入 `adopted`。模型不可用时逐项问。
- 带 `reconfirm: true` 的项只展示 `recorded_decision`，让用户确认或改动当前决定。`original_recommendation` 只用于查历史，不能写回。复核清单使用 `review.items`，同一项只问一次。
- `ask` 里上一轮没答的题会再次出现，照常展示。
- `possible_tensions` 是模型不太确定的潜在冲突，不必展示；你自己判断是否值得加一道题。
- 没有待答题和矛盾且 `frontier_empty` 时直接到第 7 步，代定随清单一并确认。

### 5. 记录回复

```bash
GRILL answer <<'JSON'
{"reply": "3是\n4 不，要支持美元和人民币\nQ2 还要保留表头\nD2 改成 ledger\nC1 保留零花费，汇率改为手动输入",
 "answers": [
   {"label": "Q3", "accept": true, "quote": "3是"},
   {"label": "Q4", "decision": "支持美元和人民币", "quote": "4 不，要支持美元和人民币"}
 ],
 "supplements": [{"label": "Q2", "decision": "保留表头", "quote": "Q2 还要保留表头"}],
 "overturn": [{"label": "D2", "decision": "叫 ledger", "quote": "D2 改成 ledger"}],
 "conflicts": [{"label": "C1", "resolution": "保留零花费，汇率改为手动输入", "quote": "C1 保留零花费，汇率改为手动输入"}]}
JSON
```

- `reply` 用本条用户消息全文。每条 `quote` 保留原题号。编号与内容不符、一个引用可能指向多题时，先澄清，禁止裁掉编号或猜测归属。
- 接受推荐用 `"accept": true`。明确选择了某项用 `"option": "b"`，脚本按 `options` 保存完整行为。用户另答用 `decision`。三者每项只填一个。
- “其他按你的来”只对本轮剩余的 Q 题逐条记 `accept`，`quote` 都用这句话。已代定的 D 项保留原有来源。
- 未答、跳过、空备注、占位符和未勾选的项都不记录。全部跳过时不要调用 `answer`。部分复核仅为逐项明确同意的编号填 `accept`，用户修改复核项时用同一题的 `decision`。
- 用户不是在回答而是在反问或要解释：先回答他，不要记录。
- 既有决定仍有效时，用 `supplements` 只写增量。改口或推翻代定用 `overturn`，写完整的新决定。例如从“首次提示”改成“每次提示”，直接替换原项。不要保留两条生效规则。
- 回复里顺带出现了新的约束或要求：另外用 `given` 记下来。
- 输出里 `built_on_an_overturned_decision` 列出的决定点建立在刚被推翻的决定之上，逐个看是否要 `revise` 或 `drop`。

记录之后脚本会让模型检查新决定和已有决定之间有没有矛盾；有的话会出现在下一次 `next` 的 `conflicts` 里。

#### 在 Paseo 里提交复核和最终清单

- 展示和发送必须来自同一个已加载的对象。复核用 `review.items` 和 `review.reply`，最终清单用 `confirmation.decisions_markdown` 和 `confirmation.reply`。核对编号、版本和正文完整，正文与提交文本里的清单一致才提供确认按钮。按钮发送对应的完整 `reply`，禁止写死“确认全部共识”或只发送编号。
- 加载中、加载失败、正文为空或不一致时，不显示提交控件。重新取 `status`，必要时把完整清单直接写进消息，等用户用文字逐项或整体确认。不要把依赖外部文件的 Checklist 和独立备注框放在同一提交表单里。
- 整批复核仅当用户实际发回完整的 `review.reply` 才向 `answer` 传 `{"reply": "用户实际发回的完整文本"}`，不附加其他字段。部分复核用上一节的逐项方式。严禁代用户构造、补全或替换确认文本。

### 6. 重塑树，回到第 4 步

每轮回答都会改变树：新的分支用 `add`；题目或推荐答案需要改用 `revise`；不再相关的分支用 `drop` 并写明原因。已定的决定只有用户能改。

```bash
GRILL revise <<'JSON'
{"id": "export", "recommendation": "CSV 和 JSON 都支持", "reason": "用户要给别的工具读"}
JSON
GRILL drop <<'JSON'
{"ids": ["sync"], "reason": "用户已决定不做任何联网功能"}
JSON
```

### 7. 结束

`next` 返回 `frontier_empty: true` 时：

```bash
GRILL close
```

- `closed: false` 表示模型发现待确认事项。原因是有矛盾，或有决定看不出用户原话的支撑。回到第 4 步，`next` 会把它们带回来。这种拦截最多发生 2 次，之后改为在 `warnings` 里提示。
- `closed: true` 时把 `confirmation.decisions_markdown` 原样展示给用户（有 `warnings` 也一并说明），问这份清单是不是双方的共识。否定、反问、有保留或提出修改都不能当作确认。

**用户确认之前不要据此行动。** 用户确认后：

```bash
GRILL confirm <<'JSON'
{"reply": "确认，开工吧", "quote": "确认"}
JSON
```

上例是纯文字确认。按钮确认保留完整的 `confirmation.reply` 和其中的肯定原话。确认被拒绝时先核对 `status` 并澄清。用户要改时用 `answer` 的 `overturn` 记录，再 `next`、`close` 一遍，重新展示新清单。

`grill-with-docs` 按本机 `domain-modeling` 维护术语和 ADR，未确认的代定不得写成已定事实。`grill-me` 不落项目文档。把 `confirm` 返回的 `decisions_markdown` 留在本次对话中供用户后续调用 `to-spec`、`to-tickets` 等复用。确认决策清单不代表授权发布或实施。

## 其他命令

- `GRILL status`：话题、阶段、各状态的数量和所有决定点。中断后续接时先看它。
- `GRILL export`：随时导出当前的决定清单。

树文件里的 `log` 记录模型调用及评分结果，便于核对代定依据。

## 代定规则

供你向用户解释，不需要你执行：推荐答案被直接采纳，当且仅当决策模型有把握这道题不涉及花钱、硬约束或不可逆的事，并且有把握"用户的话已经隐含了这个答案"或"这是低风险且易改的选择"。"有把握"指概率不低于 0.85（可用环境变量 `JEV_AUTO_THRESHOLD` 调整）。
