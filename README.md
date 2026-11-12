# grill-by-jev

一个 Claude Code Skill：用追问访谈把一个计划、决定或想法问到双方达成共识，由 [JEV](https://docs.typesafe.ai/concepts/system-one)（TypeSafe AI 的决策模型，只输出概率、不生成文字）替你挡掉不值得问的问题，并检查主 LLM 自己容易放过的错误。

访谈方法来自 Matt Pocock 的 [grilling](https://github.com/mattpocock/skills)：设计树、frontier、分轮提问、每题给推荐答案、最后由用户确认。

## 它解决什么

1. **问题太多。** 每轮该问的题先过一遍 JEV，推荐答案可以直接采纳的就不问你，只在每轮末尾列出来，你回编号即可推翻。
2. **主 LLM 既出题又判卷。** 每轮回答后由 JEV 检查决定之间有没有矛盾；结束前由 JEV 逐条检查每个决定是不是真的出自你的原话。JEV 只能拦住结束，不能促成结束。

## 怎么做到的

设计树不在 LLM 的脑子里，而是存成一个文件，由脚本 `scripts/grill.ts` 管：

- LLM 只能通过脚本增改决定点、记录你的回答、取下一轮问题。
- 每轮问什么，由脚本按依赖关系算出来。
- "代决定"这个状态只有脚本在拿到 JEV 结果后才能写入。
- 记录回答时必须附上你回复里的逐字引文，对不上就拒绝记录。

JEV 采纳推荐答案的规则：有把握这道题不涉及花钱、硬约束或不可逆的事，并且有把握"你的话已经隐含了这个答案"或"这是低风险且易改的选择"。"有把握"指概率不低于 0.85。

## 使用

在装了这个 Skill 的会话里说：

```
/grill-by-jev 我想做一个……
```

或者"用 grill-by-jev 追问我这个想法：……"。

树文件默认存在当前项目的 `.grill/tree.json`，不会自动提交；一次追问中断后可以接着来。文件里的 `log` 记着每一次 JEV 调用的分数和耗时。

## 安装

Skill 在 `.claude/skills/grill-by-jev/`。需要 Node 22.18 以上和一个 TypeSafe API key。

**Claude 云端会话**：用名为 `grill-by-jev` 的环境开会话。环境已放行 `api.typesafe.ai`，key 存为网络密钥，由代理附加到请求上，脚本和会话都看不到它；安装脚本会在新容器里自动装依赖。

**本地**：

```bash
cp -r .claude/skills/grill-by-jev ~/.claude/skills/
```

```bash
npm install --omit=dev --prefix ~/.claude/skills/grill-by-jev
```

```bash
export TYPESAFE_API_KEY=你的key
```

自检（返回 `"ok": true` 即可用）：

```bash
node ~/.claude/skills/grill-by-jev/scripts/grill.ts doctor
```

JEV 连不上时 Skill 仍然可用：它会提示一行，然后退回原版做法，所有题照常问你。

## 测试

```bash
cd .claude/skills/grill-by-jev && npm install && npm test
```

单元测试用假的 JEV，不联网。

## 已知限制

- Skill 是写给 LLM 的说明，LLM 理论上可以整个不按它来。脚本只能保证"按它来的时候 JEV 绕不过去"。
- JEV 只看得到写进树里的内容。LLM 没想到的分支，JEV 也发现不了。
- 目前只在一个虚构的中文场景上用真实 JEV（`jev-1.14.0`）完整跑过，还没有真实使用的数据。规则和阈值是否合适，要靠实际使用里"代决定被你推翻了多少"来判断。

## 来源

`.claude/skills/grill-me/` 和 `.claude/skills/grilling/` 是 Matt Pocock 原版的未改动副本，留作对照，来源和许可见 `.claude/skills/UPSTREAM.md`。JEV 的调用通过 [jevwire](https://github.com/Brainwires/jevwire)。
