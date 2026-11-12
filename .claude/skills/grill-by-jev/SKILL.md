---
name: grill-by-jev
description: 追问访谈，把一个计划、决定或想法问到双方达成共识；设计树由脚本保管，由 JEV 决策模型挡掉不值得问的问题、检查矛盾、在结束前把关。当用户点名 grill-by-jev 或 JEV 追问，或想被追问但嫌问题太多时使用。
---

# grill-by-jev

追问用户，直到双方对一个计划、决定或想法达成共识。

方法沿用 Matt Pocock 的 grilling：把话题画成一棵**设计树**，每个决定下面挂着依赖它的决定；按**轮**推进，每轮问完整个 **frontier**（前置决定都已定、现在就能问的那些题）；每题给出你的推荐答案；最后由用户确认。

和原版的区别只有一处，但它是这个 Skill 存在的理由：**树不在你脑子里，在脚本管的文件里。** 每轮问什么由脚本按依赖关系算出来，再交给 JEV（一个只输出概率、不生成文字的独立决策模型）判断哪些题的推荐答案可以直接采纳。这样做有两个目的：用户少被问；判断"可以不问""没有矛盾""确实是用户说的"的不是出题的你自己。

脚本在本文件同目录下：`scripts/grill.ts`。下文用 `GRILL` 代表 `node <本文件所在目录>/scripts/grill.ts`。每条命令从标准输入读一个 JSON，向标准输出写一个 JSON。

## 必须守住的几条

这几条一旦破例，这个 Skill 就退化成"自己出题自己判卷"，所以没有例外。

1. **这一轮问什么，只以 `next` 的输出为准。** 不要凭印象补题、删题或调整。想改树，用 `add` / `revise` / `drop`，再跑 `next`。
2. **"已代你决定"只能列 `next` 返回的 `adopted`**，每条都带上脚本给的 JEV 分数。你自己觉得"这题显然不用问"不算数。
3. **不要直接编辑树文件。**
4. **`quote` 必须从用户的回复里逐字复制。** 脚本会核对，对不上就拒绝记录。
5. **JEV 不可用时**（输出里 `jev.ok` 为 `false`）：用一行告诉用户，然后所有题照常问。不要替 JEV 做这些判断。
6. **事实你自己查，决定归用户。** 需要文件系统、工具、文档里的事实时自己去找（能派子代理就派），不要拿来问用户；等事实回来之前，只有依赖它的题需要等。

## 流程

### 0. 自检

```bash
GRILL doctor
```

`jev.ok` 为 `true` 就继续。提示 jevwire 未安装时，按提示执行 `npm install`。其他错误（没有 key、网络不通）不妨碍开始，只是这次会按第 5 条退回全部照问。

### 1. 开一棵树

```bash
GRILL init <<'JSON'
{"topic": "一句话的话题名", "brief": "用户提出这件事时的原话，逐字"}
JSON
```

树文件默认是当前项目目录下的 `.grill/tree.json`。已存在说明有一次没做完的追问：先 `GRILL status` 看进度并接着做；要另开一个话题，给所有命令加 `--file .grill/<名字>.json`。

### 2. 记下用户已经说过的话

用户在开场白里（以及之后任何一次回复里）主动说出的约束和决定，直接记成已定，不要再拿来问：

```bash
GRILL given <<'JSON'
{"givens": [{"title": "预算", "decision": "不在第三方服务上花钱", "quote": "一分钱都不想花在第三方服务上"}]}
JSON
```

`decision` 只复述用户说了的内容，不要引申。

### 3. 画树

把你能想到的决定点都交给脚本，包括现在还问不了的：

```bash
GRILL add <<'JSON'
{"nodes": [
  {"id": "storage", "title": "数据存放", "question": "账目存在本机的一个 SQLite 文件里，可以吗？", "recommendation": "存本机 SQLite 文件", "depends_on": []},
  {"id": "export", "title": "导出格式", "question": "导出用 CSV，可以吗？", "recommendation": "CSV", "depends_on": ["storage"]}
]}
JSON
```

- `question` 的措辞要让用户答"是"就等于接受 `recommendation`。有多个选项时列成 (a)(b)(c)。
- `depends_on` 写"答案会改变这道题"的那些前置决定。写对它，frontier 才算得对。
- 一道题只问一个决定。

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

- D2 <title>：<decision>（JEV：低风险易改 0.92）
- D3 <title>：<decision>（JEV：你的话已隐含 0.95）

**需要你裁决的矛盾**

- C1：Q5「…」和 G1「…」不能同时成立（JEV 0.95）。以哪个为准？
```

- 编号用脚本给的 `label`，不要自己重排。
- `adopted` 的分数：`basis` 是 `implied` 时写"你的话已隐含"和 `jev.implied`；是 `low_stakes` 时写"低风险易改"和 `jev.low_stakes`。
- 带 `reconfirm: true` 的题是结束前被 JEV 拦回来的：说明记录里看不出这是用户自己的决定，请用户用一句话明确确认。
- `ask` 里上一轮没答的题会再次出现，照常展示。
- `possible_tensions` 是 JEV 不太确定的潜在冲突，不必展示；你自己判断是否值得加一道题。

### 5. 记录回复

```bash
GRILL answer <<'JSON'
{"reply": "用户这条回复的全文，逐字",
 "answers": [
   {"label": "Q3", "accept": true, "quote": "3是"},
   {"label": "Q4", "decision": "支持美元和人民币", "quote": "4 不，要支持美元和人民币"}
 ],
 "overturn": [{"label": "D2", "decision": "叫 ledger", "quote": "D2 改成 ledger"}],
 "conflicts": [{"label": "C1", "resolution": "保留零花费，汇率改为手动输入", "quote": "那就不花钱"}]}
JSON
```

- 接受推荐用 `"accept": true`；用户给了别的答案就写 `decision`，只写用户说了的。
- "其他按你的来"这类话：给每一道剩下的题各记一条 `accept`，`quote` 都用这句话。
- 用户没答的题不要记，它会留到下一轮。
- 用户不是在回答而是在反问或要解释：先回答他，不要记录。
- 用户推翻了一条代决定、改了主意，或裁决矛盾时改了某个决定：用 `overturn`。
- 回复里顺带出现了新的约束或要求：另外用 `given` 记下来。
- 输出里 `built_on_an_overturned_decision` 列出的决定点建立在刚被推翻的决定之上，逐个看是否要 `revise` 或 `drop`。

记录之后脚本会让 JEV 检查新决定和已有决定之间有没有矛盾；有的话会出现在下一次 `next` 的 `conflicts` 里。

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

- `closed: false`：JEV 拦住了。原因是有矛盾，或有决定看不出用户原话的支撑。回到第 4 步，`next` 会把它们带回来。这种拦截最多发生 2 次，之后改为在 `warnings` 里提示。
- `closed: true`：把 `decisions_markdown` 原样展示给用户（有 `warnings` 也一并说明），问这份清单是不是双方的共识。

**用户确认之前不要据此行动。** 用户确认后：

```bash
GRILL confirm <<'JSON'
{"reply": "用户的确认原话", "quote": "确认"}
JSON
```

用户看了清单要改：用 `answer` 的 `overturn` 记录，再 `next`、`close` 一遍。

## 其他命令

- `GRILL status`：话题、阶段、各状态的数量和所有决定点。中断后续接时先看它。
- `GRILL export`：随时导出当前的决定清单。

树文件里的 `log` 记着每一次 JEV 调用的分数、耗时和失败，是事后判断 JEV 靠不靠谱的依据。

## JEV 的采纳规则

供你向用户解释，不需要你执行：推荐答案被直接采纳，当且仅当 JEV 有把握这道题不涉及花钱、硬约束或不可逆的事，并且有把握"用户的话已经隐含了这个答案"或"这是低风险且易改的选择"。"有把握"指概率不低于 0.85（可用环境变量 `JEV_AUTO_THRESHOLD` 调整）。
