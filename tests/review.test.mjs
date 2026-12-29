import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  cmdAdd, cmdAnswer, cmdClose, cmdConfirm, cmdDrop, cmdGiven, cmdNext, cmdRevise,
  cmdStatus, exportMarkdown, newTree,
} from "../skills/grill-by-jev/scripts/grill.ts";

// No provider credentials or network. Keep every question open unless a test supplies scores.
function judge(scores = {}) {
  const requests = [];
  const get = async () => ({
    thresholds: { auto: 0.85, review: 0.6 },
    async evaluate({ state, questions }) {
      requests.push(state);
      const answers = Object.fromEntries(Object.keys(questions).map(id =>
        [id, { type: "noul", noul: scores[id] ?? (state.items ? 0.95 : 0.02) }]));
      return { model: "offline", answers };
    },
  });
  get.calls = requests;
  return get;
}

const point = (id, extra = {}) => ({
  id, title: id, question: id + "？", recommendation: "旧建议 " + id, ...extra,
});
const create = (...nodes) => {
  const t = newTree("提交草稿", "在红框中添加生成按钮");
  cmdAdd(t, { nodes });
  return t;
};
const answer = (tree, get, label, reply, decision) =>
  cmdAnswer(tree, { reply, answers: [{ label, quote: reply, decision }] }, get);

async function review() {
  const tree = create(point("mixed"), point("large"));
  const get = judge({ mixed: 0.41, large: 0.52 });
  await cmdNext(tree, get);
  const a = "Q1 排除图片后继续";
  const b = "Q2 大文件先确认";
  await cmdAnswer(tree, { reply: a + "\n" + b, answers: [
    { label: "Q1", decision: "排除图片后继续", quote: a },
    { label: "Q2", decision: "大文件先确认", quote: b },
  ] }, get);
  assert.equal((await cmdClose(tree, get)).closed, false);
  const round = await cmdNext(tree, get);
  return { tree, get, round };
}

test("#2 accepting a review keeps the amended decision, its quote and the unselected items", async () => {
  const { tree, get, round } = await review();
  assert.equal(round.ask[0].recommendation, "排除图片后继续");
  assert.equal(round.ask[0].recorded_decision, "排除图片后继续");
  assert.equal(round.ask[0].original_recommendation, "旧建议 mixed");
  const reply = "Q1 确认";
  const result = await cmdAnswer(tree, { reply, answers: [{ label: "Q1", accept: true, quote: reply }] }, get);
  assert.deepEqual(result.still_unanswered, ["Q2"]);
  assert.equal(tree.nodes.mixed.decision, "排除图片后继续");
  assert.equal(tree.nodes.mixed.quote, "Q1 排除图片后继续");
  assert.equal(tree.nodes.mixed.rev, 1);
  assert.throws(() => cmdRevise(tree, { id: "large", question: "重问？" }));
  assert.throws(() => cmdDrop(tree, { ids: ["large"], reason: "skip" }));
  const next = await cmdNext(tree, get);
  assert.deepEqual(next.review.items.map(x => x.label), ["Q2"]);
  await assert.rejects(cmdAnswer(tree, { reply: round.review.reply }, get));
  await cmdAnswer(tree, { reply: next.review.reply }, get);
  const final = await cmdClose(tree, get);
  assert.equal(final.closed, true);
  assert.doesNotMatch(final.decisions_markdown, /旧建议/);
});

test("#3 the selected behavior survives export independently of labels, order and rationale", async () => {
  const tree = create(point("anchor", { options: { a: "光标可见就跟随光标，否则跟随屏幕顶段", b: "从文首开始" },
    recommendation: "a", reason: "长文不必重新定位" }), point("stale", {
    recommendation: "丢弃过期结果并提示重新生成", reason: "避免覆盖草稿" }));
  const get = judge();
  const r = await cmdNext(tree, get);
  assert.equal(r.ask[0].options.b, "从文首开始");
  assert.equal(r.ask[0].reason, "长文不必重新定位");
  await cmdAnswer(tree, { reply: "Q1: a\nQ2: 是", answers: [
    { label: "Q1", accept: true, quote: "Q1: a" }, { label: "Q2", accept: true, quote: "Q2: 是" },
  ] }, get);
  const md = (await cmdClose(tree, get)).decisions_markdown;
  assert.match(md, /光标可见就跟随光标，否则跟随屏幕顶段/);
  assert.match(md, /丢弃过期结果并提示重新生成/);
  assert.doesNotMatch(md, /长文不必|避免覆盖/);
  assert.equal(md, cmdConfirm(tree, { reply: "确认", quote: "确认" }).decisions_markdown);
});

test("#3 a non-recommended option is checked and stored as its complete text", async () => {
  const tree = create(point("save", { recommendation: "a", options: { a: "暂停保存", b: "沿用写作页规则" } }));
  const get = judge();
  await cmdNext(tree, get);
  const pick = (option) => cmdAnswer(tree, { reply: "Q1: b", answers: [{ label: "Q1", option, quote: "Q1: b" }] }, get);
  await assert.rejects(pick("c"));
  await pick("b");
  assert.equal(tree.nodes.save.decision, "沿用写作页规则");
  assert.throws(() => create(point("bad", { options: { a: "一", b: "二" } })));
});

test("#4 an answered choice cannot be invented again as a given, context is not a user quote", async () => {
  const tree = create(point("api", { recommendation: "支持四种接口" }));
  const get = judge();
  const given = { title: "按钮", decision: "在红框中添加生成按钮", quote: "在红框中添加生成按钮",
    context: "截图定位在时钟左侧" };
  cmdGiven(tree, { givens: [given] });
  await cmdNext(tree, get);
  const reply = "Q1 支持四种接口: 是";
  await cmdAnswer(tree, { reply, answers: [{ label: "Q1", quote: reply, accept: true }] }, get);
  assert.throws(() => cmdGiven(tree, { givens: [{ title: "接口名称", decision: "支持四种接口", quote: reply }] }));
  assert.throws(() => cmdGiven(tree, { givens: [{ title: "又一名称", decision: "另一种诠释", quote: "是" }] }));
  assert.throws(() => cmdGiven(tree, { givens: [given] }));
  assert.equal(tree.counters.g, 1);
  const closed = await cmdClose(tree, get);
  const items = get.calls.find(x => x.items).items;
  assert.equal(items.g1.user_statement, tree.statements[0].text);
  assert.doesNotMatch(items.g1.recorded_decision, /时钟/);
  assert.match(items.api.question_shown, /api/);
  assert.match(closed.decisions_markdown, /截图定位在时钟左侧/);
});

test("#5 a supplement carries both statements, a later replacement retires the old rule", async () => {
  const tree = create(point("mixed"), point("tip", { depends_on: ["mixed"] }));
  const get = judge();
  await cmdNext(tree, get);
  await answer(tree, get, "Q1", "Q1 只排除图片", "只排除图片");
  await cmdNext(tree, get);
  const reply = "Q1 还要弹窗";
  await cmdAnswer(tree, { reply, supplements: [{ label: "Q1", quote: reply, decision: "还要弹窗" }],
    answers: [] }, get);
  await answer(tree, get, "Q2", "Q2 在当前窗口", "在当前窗口");
  const old = (await cmdClose(tree, get)).decisions_markdown;
  assert.match(old, /只排除图片.*还要弹窗/);
  const support = get.calls.find(x => x.items).items.mixed;
  assert.match(JSON.stringify(support), /Q1 只排除图片/);
  assert.match(JSON.stringify(support), /Q1 还要弹窗/);
  const change = "Q1 改为整次取消";
  const out = await cmdAnswer(tree, { reply: change, overturn: [
    { label: "Q1", quote: change, decision: "整次取消" },
  ] }, get);
  assert.deepEqual(out.built_on_an_overturned_decision, ["tip"]);
  assert.match(exportMarkdown(tree), /整次取消/);
  assert.doesNotMatch(exportMarkdown(tree), /排除图片|还要弹窗/);
  assert.ok(tree.nodes.mixed.history.some(h => h.quote === reply));
});


test("#6 mismatched and cropped question numbers fail atomically, including changes", async () => {
  const tree = create(...Array.from({ length: 12 }, (_, i) => point("id" + (i + 1))));
  const get = judge();
  await cmdNext(tree, get);
  for (const key of ["answers", "overturn"]) {
    const reply = "Q7 继续\nQ10两种都支持，默认选固定";
    for (const quote of ["Q10两种都支持，默认选固定", "两种都支持，默认选固定"]) {
      const before = structuredClone(tree);
      await assert.rejects(cmdAnswer(tree, { reply, [key]: [
        { label: "Q7", decision: "继续", quote: "Q7 继续" },
        { label: "Q12", decision: "两种都支持", quote },
      ] }, get), /Q10/);
      assert.deepEqual(tree, before);
    }
    if (key === "answers") {
      const all = "其余按推荐";
      const answers = Object.values(tree.nodes).map(n => ({ label: n.label, quote: all, accept: true }));
      await cmdAnswer(tree, { reply: all, answers }, get);
    }
  }
  const reply = "Q12 两种都支持，默认选固定";
  await cmdAnswer(tree, { reply, overturn: [{ label: "Q12", decision: "都支持", quote: reply }] }, get);
  assert.equal(tree.nodes.id12.quote, reply);
});

test("#7 independent choices allow partial answers and notes without settling the skipped question", async () => {
  const tree = create(point("binary"), point("size"));
  const get = judge();
  await cmdNext(tree, get);
  const reply = "Q1: 排除图片\nQ2: 暂不决定\n补充: 保留草稿";
  await cmdAnswer(tree, { reply, answers: [{ label: "Q1", quote: "Q1: 排除图片", decision: "排除图片" }] }, get);
  cmdGiven(tree, { givens: [{ title: "草稿", quote: "保留草稿", decision: "保留草稿" }] });
  await assert.rejects(cmdAnswer(tree, { reply, answers: [{ label: "Q2", accept: true, quote: "Q2: 暂不决定" }] }, get));
  assert.deepEqual((await cmdNext(tree, get)).ask.map(a => a.label), ["Q2"]);
  assert.equal(tree.nodes.g1.quote, "保留草稿");
});

test("#8 near-threshold cosmetic leaf choices may be reviewed together, never silently accepted", async () => {
  const tree = create(point("hover", { preference: true }), point("theme", { preference: true }),
    point("network", { preference: true }), point("save"), point("layout", { preference: true }),
    point("scroll", { depends_on: ["layout"] }));
  const get = judge({ hover__low_stakes: 0.83, theme__low_stakes: 0.82, network__low_stakes: 0.99,
    network__protected: 0.94, save__low_stakes: 0.83, layout__low_stakes: 0.82 });
  const r = await cmdNext(tree, get);
  assert.deepEqual(r.adopted, []);
  assert.deepEqual(r.preferences.map(x => x.label), ["Q1", "Q2"]);
  assert.equal(tree.nodes.hover.status, "asked");
  assert.equal((await cmdNext(tree, get)).preferences.length, 2);
  const reply = "Q1、Q2 按推荐";
  await cmdAnswer(tree, { reply, answers: ["Q1", "Q2"].map(label => ({ label, quote: reply, accept: true })) }, get);
  assert.equal(tree.nodes.theme.status, "user");
  assert.equal(tree.nodes.network.status, "asked");
  const offline = create(point("color", { preference: true }));
  const fallback = await cmdNext(offline, async () => { throw new Error("offline"); });
  assert.deepEqual(fallback.preferences, []);
  assert.equal(fallback.ask.length, 1);
});

test("#9 missing form data and placeholders do not confirm or modify anything", async () => {
  const { tree, get } = await review();
  const before = structuredClone(tree);
  for (const reply of ["需要调整的内容（可选）: —", "—", "Q1: —", "Q1: 否", "Q1 暂不确认", "我不确认", "Q1 确认吗？"]) {
    await assert.rejects(cmdAnswer(tree, { reply, answers: [{ label: "Q1", accept: true, quote: reply }] }, get), reply);
    assert.deepEqual(tree, before);
  }
  await assert.rejects(cmdAnswer(tree, { reply: "备注: —", answers: [
    { label: "Q1", decision: "改掉", quote: "—" },
  ] }, get));
  assert.deepEqual(tree, before);
});

test("#11 restoring a pending review never rescores or changes the presented batch", async () => {
  const { tree, round } = await review();
  const saved = JSON.parse(JSON.stringify(tree));
  const other = judge({ mixed: 0.98, large: 0.98 });
  assert.equal(round.review.items.length, 2);
  const again = await cmdNext(saved, other);
  assert.deepEqual(again.review, round.review);
  assert.equal(other.calls.length, 0);
  assert.equal(cmdStatus(saved).review.reply, round.review.reply);
  await cmdAnswer(saved, { reply: round.review.reply }, other);
  assert.equal(saved.nodes.mixed.decision, "排除图片后继续");
  assert.equal(saved.nodes.large.decision, "大文件先确认");
  await assert.rejects(cmdAnswer(saved, { reply: round.review.reply }, other));
});

test("#12 final confirmation is tied to the exact list, including cross-session and stale replies", async () => {
  const { tree, get, round } = await review();
  await cmdAnswer(tree, { reply: round.review.reply }, get);
  const first = await cmdClose(tree, get);
  assert.ok(first.confirmation.reply.includes(first.decisions_markdown));
  assert.equal((await cmdClose(tree, get)).confirmation.reply, first.confirmation.reply);
  const other = await review();
  await cmdAnswer(other.tree, { reply: other.round.review.reply }, other.get);
  const second = await cmdClose(other.tree, other.get);
  const submit = reply => cmdConfirm(tree, { reply, quote: "确认" });
  assert.notEqual(first.confirmation.reply, second.confirmation.reply);
  assert.throws(() => submit(second.confirmation.reply));
  assert.throws(() => submit(first.confirmation.reply.split("\n")[0]));
  const reply = "Q1 改为取消";
  await cmdAnswer(tree, { reply, overturn: [{ label: "Q1", quote: reply, decision: "取消" }] }, judge());
  const updated = await cmdClose(tree, judge());
  assert.throws(() => submit(first.confirmation.reply));
  assert.equal(submit(updated.confirmation.reply).confirmed, true);
});

test("#13 negative, ambiguous, placeholder and partial confirmations cannot close a session", async () => {
  const t = create(point("theme"));
  const get = judge();
  await cmdNext(t, get);
  await answer(t, get, "Q1", "Q1 蓝色", "蓝色");
  await cmdClose(t, get);
  for (const reply of ["我不确认，Q1 还要改", "这是要确认什么？", "需要调整的内容（可选）: —",
    "确认，不过 Q1 要改", "确认吗", "暂不确认", "确认 Q1", "not confirmed", "确认\nQ1 改成红色", "等一下"]) {
    assert.throws(() => cmdConfirm(t, { reply, quote: reply.includes("确认") ? "确认" : reply }), reply);
    assert.equal(t.phase, "awaiting_confirmation");
  }
  for (const reply of ["确认", "确认全部共识", "确认无误。", "Yes", "I confirm.", "确认，开工吧"]) {
    assert.equal(cmdConfirm(structuredClone(t), { reply, quote: reply }).confirmed, true);
  }
});

test("#13 renewed edits re-open support checks even after an earlier review", async () => {
  const { tree, get, round } = await review();
  await cmdAnswer(tree, { reply: round.review.reply }, get);
  await cmdClose(tree, get);
  const reply = "Q1 改成只发图片";
  await cmdAnswer(tree, { reply, overturn: [{ label: "Q1", quote: reply, decision: "只发图片" }] }, get);
  const after = await cmdClose(tree, get);
  assert.equal(after.closed, false);
  assert.deepEqual(after.reconfirm.map(x => x.label), ["Q1"]);
  const replacement = "Q1 改成取消";
  await answer(tree, get, "Q1", replacement, "取消");
  const warning = await cmdClose(tree, get);
  assert.equal(warning.closed, true);
  assert.match(warning.warnings[0], /Q1/);
});

test("invalid decision points, missing fields and duplicate identifiers are rejected", () => {
  const empty = () => newTree("topic", "brief");
  for (const nodes of [undefined, [], [{}], [point("bad__id")], [point("2bad")], [point("x"), point("x")],
    [point("blank", { question: " " })], [point("bad", { depends_on: ["missing"] })]]) {
    assert.throws(() => cmdAdd(empty(), { nodes }));
  }
  for (const options of [null, [], {}, { a: "only" }, { a: "ok", b: "" }, { a: "ok", B: "no" },
    { a: 1, b: true }, { a: "ok", b: null }]) {
    assert.throws(() => create(point("bad", { options, recommendation: "a" })), /options/);
  }
  const tree = create(point("n1"), point("  ", { title: "自动" }), point("last", { id: undefined }));
  assert.deepEqual(Object.keys(tree.nodes), ["n1", "n2", "n3"]);
  assert.throws(() => cmdRevise(tree, {}), /No decision/);
  assert.throws(() => cmdRevise(tree, { id: "unknown" }), /No decision/);
  cmdRevise(tree, { id: "n2", depends_on: ["n1"], preference: false });
  assert.deepEqual(tree.nodes.n2.depends_on, ["n1"]);
  cmdRevise(tree, { id: "n2", recommendation: "保留原文" });
  assert.equal(tree.nodes.n2.recommendation, "保留原文");
  for (const drop of [{}, { ids: ["n2"] }, { ids: [], reason: "无" }]) assert.throws(() => cmdDrop(tree, drop));
});

test("given validates a complete batch of original statements before saving", () => {
  const t = newTree("主题", "只在本机使用。不要登录。");
  const first = { title: "本地", decision: "只在本机使用", quote: "只在本机使用" };
  for (const givens of [undefined, [], [{}], [first, { title: "不登录" }], [first, { ...first, decision: "" }],
    [first, { title: "登录", decision: "不要登录" }], [first, first]]) {
    assert.throws(() => cmdGiven(t, { givens }));
    assert.deepEqual(t.nodes, {});
  }
  cmdAdd(t, { nodes: [point("g1")] });
  assert.throws(() => cmdGiven(t, { givens: [first] }), /already in use/);
  assert.equal(t.counters.g, 0);
});

test("confirmed trees are frozen, and new questions or givens invalidate a pending final list", async () => {
  const get = judge();
  const tree = newTree("校验", "界面要简洁");
  const form = (await cmdClose(tree, get)).confirmation;
  const given = { givens: [{ title: "简洁", decision: "简洁", quote: "简洁" }] };
  const add = { nodes: [point("new")] };
  const withGiven = structuredClone(tree);
  cmdGiven(withGiven, given);
  assert.equal(withGiven.phase, "grilling");
  assert.ok(!(await cmdClose(withGiven, get)).confirmation.reply.includes(form.id));
  const withNode = structuredClone(tree);
  cmdAdd(withNode, add);
  assert.equal(withNode.phase, "grilling");
  await assert.rejects(cmdClose(withNode, get), /new/);
  assert.throws(() => cmdConfirm(tree, {}), /quote/);
  cmdConfirm(tree, { reply: form.reply, quote: "确认" });
  assert.throws(() => cmdAdd(tree, add), /confirmed/);
  assert.throws(() => cmdGiven(tree, given), /confirmed/);
  assert.throws(() => cmdRevise(tree, {}), /confirmed/);
  assert.throws(() => cmdDrop(tree, {}), /confirmed/);
  await assert.rejects(cmdAnswer(tree, {}, get), /confirmed/);
  await assert.rejects(cmdNext(tree, get), /confirmed/);
  await assert.rejects(cmdClose(tree, get), /confirmed/);
});

test("invalid answer payloads fail before any answer or conflict resolution is saved", async () => {
  const tree = create(point("one"), point("two"));
  const get = judge({ pair0: 0.99 });
  const chosen = { id: "one", quote: "是", accept: true };
  const rest = { id: "two", quote: "是", accept: true };
  await assert.rejects(cmdAnswer(tree, { reply: "是", answers: [chosen] }, get), /not asked/);
  await cmdNext(tree, get);
  const initial = structuredClone(tree);
  for (const payload of [{}, { reply: " " }, { reply: "是" }, { answers: [{}] },
    { answers: [{ id: "one" }] }, { answers: [{ id: "one", quote: "是" }] },
    { answers: [chosen, chosen] }, { overturn: [{}] }, { overturn: [chosen] }, { conflicts: [{}] },
    { conflicts: [{ id: "missing" }] }]) {
    await assert.rejects(cmdAnswer(tree, { reply: "是", ...payload }, get));
    assert.deepEqual(tree, initial);
  }
  await assert.rejects(cmdAnswer(tree, {}, get), /reply/);
  await cmdAnswer(tree, { reply: "是", answers: [chosen, rest] }, get);
  const pending = structuredClone(tree);
  for (const payload of [{ overturn: [chosen] }, { overturn: [{ ...chosen, decision: " " }] },
    { conflicts: [{ id: "c1", resolution: " " }] }, { conflicts: [{ label: "C1" }] }]) {
    await assert.rejects(cmdAnswer(tree, { reply: "是", ...payload }, get));
    assert.deepEqual(tree, pending);
  }
  await cmdAnswer(tree, { reply: "用第二种", conflicts: [{ id: "c1", resolution: "用第二种", quote: "用第二种" }] }, get);
  assert.match((await cmdClose(tree, get)).decisions_markdown, /C1.*用第二种/);
});

test("#5 replacing one side retires stale conflicts and rechecks the new pair of decisions", async () => {
  const tree = create(point("mode"), point("background"));
  const get = judge({ pair0: 0.96, mode__low_stakes: 0.95, background__implied: 0.89 });
  const r = await cmdNext(tree, get);
  assert.equal(r.conflicts.length, 1);
  assert.equal(r.conflicts[0].a.decided_by, "offline");
  const reply = "D1 改成仅本地";
  const changed = await cmdAnswer(tree, { reply, overturn: [{ label: "D1", decision: "仅本地", quote: reply }] },
    judge({ pair0: 0.7 }));
  assert.equal(changed.possible_tensions.length, 1);
  assert.equal(tree.conflicts[0].status, "superseded");
  assert.equal(cmdStatus(tree).counts.open_conflicts, 0);
  assert.equal((await cmdClose(tree, get)).closed, true);
});

test("late conflicting givens veto close and retry after model errors without making automatic decisions", async () => {
  const tree = newTree("冲突", "离线使用，但要在云端存储");
  cmdGiven(tree, { givens: [
    { title: "网络", quote: "离线使用", decision: "离线使用" },
    { title: "存储", quote: "云端存储", decision: "云端存储" },
  ] });
  const round = await cmdNext(tree, async () => { throw "no service"; });
  assert.equal(round.jev.ok, false);
  assert.equal(round.jev.error, "no service");
  const get = judge({ pair0: 0.99 });
  const veto = await cmdClose(tree, get);
  assert.equal(veto.vetoed_by, "conflict");
  assert.equal(veto.conflicts.length, 1);
  assert.equal((await cmdNext(tree, get)).conflicts[0].label, "C1");
});

test("missing model results leave questions open, including preferences, and never invent conflicts", async () => {
  const tree = create(point("one", { preference: true }), point("two"));
  const incomplete = async () => ({ thresholds: { auto: 0.85, review: 0.6 },
    evaluate: async () => ({ model: "offline", answers: {} }) });
  const r = await cmdNext(tree, incomplete);
  assert.deepEqual(r.preferences, []);
  assert.deepEqual(r.adopted, []);
  assert.equal(r.ask.length, 2);
  const reply = "按推荐";
  const answers = r.ask.map(({ label }) => ({ label, accept: true, quote: reply }));
  await cmdAnswer(tree, { reply, answers }, incomplete);
  assert.deepEqual(tree.conflicts, []);
  assert.equal((await cmdClose(tree, incomplete)).closed, true);
  assert.equal(tree.nodes.one.support, undefined);
});

test("#3 rejecting a wrong letter is atomic and an explicit correction cannot masquerade as an acceptance", async () => {
  const tree = create(point("anchor", { options: { a: " 跟随光标 ", b: "从文首开始" }, recommendation: "a" }));
  const get = judge();
  await cmdNext(tree, get);
  const reply = "Q1: b";
  const before = structuredClone(tree);
  for (const fields of [{ accept: true }, { option: "a" }, { option: "x" }]) {
    await assert.rejects(cmdAnswer(tree, { reply, answers: [{ label: "Q1", quote: reply, ...fields }] }, get));
    assert.deepEqual(tree, before);
  }
  await assert.rejects(cmdAnswer(tree, { reply: "未列选项", answers: [
    { label: "Q1", option: "x", quote: "未列选项" }] }, get), /Unknown option/);
  await cmdAnswer(tree, { reply, answers: [{ label: "Q1", option: "b", quote: reply }] }, get);
  assert.equal(tree.nodes.anchor.decision, "从文首开始");
});

test("#9 review rejects an empty selection even with an exact reply if other action fields are submitted", async () => {
  const { tree, get, round } = await review();
  const before = structuredClone(tree);
  for (const key of ["answers", "overturn", "conflicts", "supplements"]) {
    await assert.rejects(cmdAnswer(tree, { reply: round.review.reply, [key]: [] }, get), /stale/);
  }
  for (const reply of ["我不确认", "Q1 确认吗？", "好像是", "我确认，除了 Q2"]) {
    await assert.rejects(cmdAnswer(tree, { reply, answers: [
      { label: "Q1", quote: reply, decision: tree.nodes.mixed.decision },
    ] }, get));
  }
  assert.deepEqual(tree, before);
  const reply = "Q1 确认\nQ2 暂不决定";
  await cmdAnswer(tree, { reply, answers: [{ label: "Q1", quote: "Q1 确认", accept: true }] }, get);
  assert.equal(tree.nodes.large.reconfirm, true);
});


test("#2 #11 a nine-item review preserves four replacements and the exact original membership after restart", async () => {
  const weak = ["G1", "G4", "Q8", "Q9", "Q10", "G5", "G7", "Q13", "G9"];
  const givens = Array.from({ length: 9 }, (_, i) => ({
    title: "约束" + i, decision: "条件" + i, quote: "条件" + i,
  }));
  const tree = newTree("生成草稿", givens.map(g => g.quote).join("，"));
  cmdGiven(tree, { givens });
  cmdAdd(tree, { nodes: Array.from({ length: 13 }, (_, i) => point("q" + (i + 1))) });
  const get = judge(Object.fromEntries(weak.map(label => [label.toLowerCase(), label === "Q10" ? 0.58 : 0.47])));
  const first = await cmdNext(tree, get);
  const reply = "先全部按推荐";
  await cmdAnswer(tree, { reply, answers: first.ask.map(({ label }) => ({ label, quote: reply, accept: true })) }, get);
  const changed = { Q8: "排除图片后继续", Q9: "特殊操作前确认", G5: "每次都询问", Q13: "可取消" };
  const overturn = Object.entries(changed).map(([label, decision]) => ({ label, decision, quote: label + " " + decision }));
  await cmdAnswer(tree, { reply: overturn.map(x => x.quote).join("\n"), overturn }, get);
  const pending = await cmdClose(tree, get);
  assert.deepEqual(pending.review.items.map(x => x.label).sort(), [...weak].sort());
  const restored = JSON.parse(JSON.stringify(tree));
  const differentScores = judge({ q10: 0.60, g9: 0.6 });
  const round = await cmdNext(restored, differentScores);
  assert.deepEqual(round.review, pending.review);
  assert.equal(differentScores.calls.length, 0);
  assert.equal(round.ask.filter(x => x.original_recommendation !== x.recorded_decision).length, 4);
  await cmdAnswer(restored, { reply: round.review.reply }, differentScores);
  const result = await cmdClose(restored, differentScores);
  for (const [label, decision] of Object.entries(changed)) {
    const node = restored.nodes[label.toLowerCase()];
    assert.equal(node.decision, decision);
    assert.equal(node.quote, label + " " + decision);
    assert.ok(result.decisions_markdown.includes(decision));
  }
  assert.equal(result.closed, true);
  assert.deepEqual(differentScores.calls, []);
});

test("#3 #7 #8 fifteen choices include a minority exception and never group an automatic save policy", async () => {
  const nodes = Array.from({ length: 15 }, (_, i) => point("task" + (i + 1)));
  nodes[7] = point("anchor", { preference: true, options: { a: "跟随可见光标，否则跟随顶部段落", b: "跳到文首" },
    recommendation: "a", reason: "保持原有阅读位置" });
  nodes[11] = point("hover", { preference: true, recommendation: "悬停时显示位置提示" });
  nodes[12] = point("save", { options: { a: "暂停", b: "沿用写作页的自动保存" }, recommendation: "a" });
  const t = create(...nodes);
  const get = judge({ anchor__low_stakes: 0.83, hover__low_stakes: 0.83, save__low_stakes: 0.54 });
  const round = await cmdNext(t, get);
  assert.deepEqual(round.preferences.map(x => x.label), ["Q8", "Q12"]);
  assert.ok(round.preferences.every(x => x.model === "offline" && x.low_stakes === 0.83));
  const answers = round.ask.map(({ label }) => label === "Q13"
    ? { label, option: "b", quote: "Q13: b" }
    : { label, accept: true, quote: label + ": 是" });
  await cmdAnswer(t, { reply: answers.map(a => a.quote).join("\n"), answers }, get);
  const result = await cmdClose(t, get);
  assert.equal(cmdStatus(t).counts.decided_by_user, 15);
  assert.match(result.decisions_markdown, /跟随可见光标，否则跟随顶部段落/);
  assert.match(result.decisions_markdown, /沿用写作页的自动保存/);
  assert.doesNotMatch(result.decisions_markdown, /保持原有阅读位置|暂停/);
});

test("incomplete legacy records keep available evidence and never acquire fabricated replies or model votes", async () => {
  const t = create(point("given"), point("cited"), point("missing"), point("oldAuto"), point("gone"), point("new"));
  Object.assign(t.nodes.given, { status: "user", given: true, rev: 1, quote: "不联网" });
  Object.assign(t.nodes.cited, { status: "user", rev: 1, quote: "蓝色", decision: "蓝色" });
  Object.assign(t.nodes.missing, { status: "user", rev: 1 });
  Object.assign(t.nodes.oldAuto, { status: "auto", label: "D1", rev: 1, decision: "旧偏好" });
  Object.assign(t.nodes.gone, { status: "dropped" });
  const get = judge();
  const r = await cmdNext(t, get);
  assert.equal(r.ask.length, 1);
  assert.deepEqual(r.adopted, []);
  assert.equal(get.calls[0].settled[0].decision, "");
  await answer(t, get, "Q1", "Q1 红色", "红色");
  const closed = await cmdClose(t, get);
  assert.equal(closed.closed, true);
  const { items } = get.calls.find(s => s.items);
  assert.equal(items.cited.user_reply, "蓝色");
  assert.equal(items.cited.question_label, "cited");
  assert.equal(items.given.user_statement, "不联网");
  assert.equal(items.given.recorded_decision, "");
  assert.equal(items.missing.user_reply, "");
  assert.equal(items.missing.recorded_decision, "");
  assert.match(closed.decisions_markdown, /旧偏好/);
  assert.match(closed.decisions_markdown, /不再需要决定/);
  const change = "D1 现在用红色";
  const amended = await cmdAnswer(t, { reply: change, overturn: [{ id: "oldAuto", quote: change, decision: "红色" }] }, get);
  assert.equal(amended.recorded[0].overturned, "jev");
});

test("legacy conflict resolutions with no quote cannot erase a new contradiction", async () => {
  const t = create(point("a"), point("b"));
  Object.assign(t.nodes.a, { status: "user", label: "Q1", rev: 2, decision: "本机" });
  Object.assign(t.nodes.b, { status: "auto", label: "D1", rev: 1, decision: "云端" });
  t.conflicts.push({ key: "a@1|b@1", label: "C1", id: "c1", a: "a", b: "b", status: "resolved", resolution: "允许云端" });
  assert.match(exportMarkdown(t), /允许云端/);
  const r = await cmdNext(t, judge({ pair0: 0.99 }));
  assert.equal(r.conflicts[0].b.decided_by, "jev");
  assert.equal(r.frontier_empty, false);
  assert.throws(() => cmdRevise(create(point("a")), { id: "a", depends_on: ["missing"] }), /does not exist/);
});

test("#9 #13 a positive word cropped out of a refusal cannot re-confirm a decision", async () => {
  const { tree, get } = await review();
  const before = structuredClone(tree);
  await assert.rejects(cmdAnswer(tree, { reply: "Q1 我不确认，还在考虑", answers: [
    { label: "Q1", accept: true, quote: "确认" },
  ] }, get), /explicit/);
  assert.deepEqual(tree, before);
});

test("#11 cached support for unchanged items is reused when a question is added after close", async () => {
  const t = create(point("first"));
  const get = judge();
  await cmdNext(t, get);
  await answer(t, get, "Q1", "Q1 本地", "本地");
  const first = await cmdClose(t, get);
  cmdAdd(t, { nodes: [point("second")] });
  await cmdNext(t, get);
  await answer(t, get, "Q2", "Q2 自动保存", "自动保存");
  const second = await cmdClose(t, get);
  assert.notEqual(first.confirmation.id, second.confirmation.id);
  assert.deepEqual(get.calls.filter(x => x.items).map(x => Object.keys(x.items)), [["first"], ["second"]]);
});


test("#7 the published interview examples execute against the documented commands", async () => {
  const guide = readFileSync(new URL("../skills/grill-by-jev/SKILL.md", import.meta.url), "utf8");
  const samples = [...guide.matchAll(/<<'JSON'\n([\s\S]*?)\nJSON/g)].map(m => JSON.parse(m[1]));
  assert.equal(samples.length, 7);
  const [start, given, add, answer, revise, drop, confirm] = samples;
  const tree = newTree(start.topic, start.brief);
  const get = judge({ d1__low_stakes: 0.92, d2__implied: 0.96 });
  cmdGiven(tree, given);
  cmdAdd(tree, add);
  cmdAdd(tree, { nodes: [point("sync")] });
  cmdDrop(tree, drop);
  const first = await cmdNext(tree, get);
  assert.equal(first.ask.length, 1);
  await cmdAnswer(tree, { reply: "1是", answers: [{ label: "Q1", quote: "1是", accept: true }] }, get);
  const second = await cmdNext(tree, get);
  assert.equal(second.ask[0].recommendation, add.nodes[1].options.a);
  assert.equal(second.ask[0].reason, add.nodes[1].reason);
  cmdRevise(structuredClone(tree), revise);
  await cmdAnswer(tree, { reply: "2是", answers: [{ label: "Q2", quote: "2是", accept: true }] }, get);
  cmdAdd(tree, { nodes: [point("d1"), point("d2"), point("book"), point("currency")] });
  const third = await cmdNext(tree, judge({ d1__low_stakes: 0.92, d2__implied: 0.96, pair0: 0.95 }));
  assert.deepEqual(third.ask.map(a => a.label), ["Q3", "Q4"]);
  assert.equal(third.conflicts[0].label, "C1");
  await cmdAnswer(tree, answer, get);
  const result = await cmdClose(tree, get);
  assert.equal(result.closed, true);
  assert.match(result.decisions_markdown, /导出 CSV 文件 保留表头/);
  assert.equal(cmdConfirm(tree, confirm).confirmed, true);
});

test("#9 #12 submitting a broken snapshot, a notes-only form or a truncated list is harmless", async () => {
  const { tree, get, round } = await review();
  const { reply } = round.review;
  const before = structuredClone(tree);
  for (const damaged of [reply.split("\n")[0], reply.split("\n").slice(0, 2).join("\n"),
    reply.replace("排除图片后继续", "取消"), reply + "\n备注：—"]) {
    await assert.rejects(cmdAnswer(tree, { reply: damaged }, get), /stale/);
  }
  await assert.rejects(cmdAnswer(tree, { reply: "需要调整的内容（可选）: —\n备注: —", answers: [
    { label: "Q1", quote: "需要调整的内容", decision: "改成其他" }] }, get));
  assert.deepEqual(tree, before);
  await cmdAnswer(tree, { reply }, get);
  const closed = await cmdClose(tree, get);
  const original = structuredClone(tree);
  for (const damaged of [closed.confirmation.reply.slice(0, -1), closed.confirmation.reply.replace("Q1", "Q7"),
    closed.confirmation.reply + "\n我不同意"]) {
    assert.throws(() => cmdConfirm(tree, { reply: damaged, quote: "确认" }));
    assert.deepEqual(tree, original);
  }
});

test("#11 reviving a dropped question invalidates the final approval until a new close", async () => {
  const tree = create(point("extra"));
  const get = judge();
  cmdDrop(tree, { ids: ["extra"], reason: "以后再做" });
  const previous = (await cmdClose(tree, get)).confirmation;
  cmdRevise(tree, { id: "extra", question: "现在需要吗？" });
  assert.equal(cmdStatus(tree).phase, "grilling");
  assert.equal(cmdStatus(tree).confirmation, undefined);
  assert.throws(() => cmdConfirm(tree, { reply: previous.reply, quote: "确认" }));
  await cmdNext(tree, get);
  await answer(tree, get, "Q1", "Q1 需要", "现在需要");
  assert.notEqual((await cmdClose(tree, get)).confirmation.id, previous.id);
});

test("#11 a score just under the support threshold is not rounded into approval", async () => {
  const t = create(point("weak"), point("boundary"));
  const get = judge({ weak: 0.599, boundary: 0.60 });
  await cmdNext(t, get);
  await cmdAnswer(t, { reply: "都按推荐", answers: ["Q1", "Q2"].map(label => ({
    label, quote: "都按推荐", accept: true,
  })) }, get);
  const close = await cmdClose(t, get);
  assert.equal(close.reconfirm.length, 1);
  assert.equal(close.reconfirm[0].label, "Q1");
  assert.equal(close.reconfirm[0].jev_p_supported, 0.599);
});

test("#8 explicit preferences never group with an invalid, protected or missing score", async () => {
  for (const scores of [{ color__implied: -1 }, { color__low_stakes: 2 }, { color__protected: -0.1 },
    { color__protected: 0.16 }, { color__low_stakes: 0.799 }]) {
    const t = create(point("color", { preference: true }));
    const round = await cmdNext(t, judge({ color__low_stakes: 0.83, ...scores }));
    assert.equal(round.ask.length, 1);
    assert.deepEqual(round.preferences, []);
    assert.deepEqual(round.adopted, []);
  }
});

test("#3 legacy prompts with inline lettered choices retain the selected behavior, independently of the reason", async () => {
  const tree = create(
    point("anchor", { question: "打开后看哪里？（a）光标可见就跟随光标，否则跟随当前屏幕顶段（b）从文首开始。",
      recommendation: "选 a。复用原来的定位方式。" }),
    point("layout", { question: "窄窗口如何显示？(a) 上下排列 (b) 只展示一栏", recommendation: "选择 A" }),
    point("repeat", { question: "重名选项 (a) 左边 (a) 右边", recommendation: "选 a" }),
    point("unknown", { question: "缺少 (a) 左边 (b) 右边", recommendation: "选 c" }),
    point("single", { question: "一个 (a) 引用", recommendation: "选 a" }),
  );
  const get = judge();
  const questions = (await cmdNext(tree, get)).ask;
  const behavior = "光标可见就跟随光标，否则跟随当前屏幕顶段";
  assert.equal(questions[0].recommendation, behavior);
  assert.equal(questions[0].reason, "复用原来的定位方式。");
  assert.equal(questions[1].recommendation, "上下排列");
  assert.ok(questions.slice(2).every(q => !q.options));
  assert.equal(get.calls[0].candidates.anchor.recommended_answer, behavior);
  await cmdAnswer(tree, { reply: "Q1 同意\nQ2 b", answers: [
    { label: "Q1", accept: true, quote: "Q1 同意" }, { label: "Q2", option: "b", quote: "Q2 b" },
  ] }, get);
  const md = exportMarkdown(tree);
  assert.ok(md.includes(behavior));
  assert.match(md, /只展示一栏/);
  assert.doesNotMatch(md, /选 a|复用原来/);
});

test("#11 repeated close reuses the original warnings, list and provider check after a restart", async () => {
  const { tree, get, round } = await review();
  await cmdAnswer(tree, { reply: round.review.reply }, get);
  const firstChange = "Q1 不生成";
  await cmdAnswer(tree, { reply: firstChange, overturn: [
    { label: "Q1", quote: firstChange, decision: "不生成" },
  ] }, get);
  await cmdClose(tree, get);
  await answer(tree, get, "Q1", "Q1 再次改成生成", "可以生成");
  const final = await cmdClose(tree, get);
  assert.equal(final.warnings.length, 1);
  const restart = JSON.parse(JSON.stringify(tree));
  let attempts = 0;
  const again = await cmdClose(restart, async () => { attempts++; throw new Error("offline"); });
  assert.equal(attempts, 0);
  assert.deepEqual(again, final);
  assert.deepEqual(cmdStatus(restart).warnings, final.warnings);
  const reply = "Q1 去掉这次改动";
  await cmdAnswer(restart, { reply, overturn: [{ label: "Q1", quote: reply, decision: "去掉改动" }] }, judge());
  assert.equal(cmdStatus(restart).warnings, undefined);
  assert.equal(cmdStatus(restart).confirmation, undefined);
  assert.deepEqual((await cmdClose(restart, judge())).warnings, []);
});

test("#3 #7 an answer has one meaning and a selected option needs an identifiable quote", async () => {
  const tree = create(point("view", { options: { a: "全屏显示", b: "分栏显示" }, recommendation: "a" }));
  const get = judge();
  await cmdNext(tree, get);
  const before = structuredClone(tree);
  for (const fields of [{ accept: true, option: "b" }, { option: "a", decision: "不同意" },
    { option: "b" }, { accept: true, decision: "临时替换" }]) {
    const reply = "Q1: 是";
    await assert.rejects(cmdAnswer(tree, { reply, answers: [{ label: "Q1", quote: reply, ...fields }] }, get));
  }
  assert.deepEqual(tree, before);
  const reply = "Q1: 分栏显示，另外保留底栏";
  await cmdAnswer(tree, { reply, answers: [{ label: "Q1", option: "b", quote: "Q1: 分栏显示" }] }, get);
  cmdGiven(tree, { givens: [{ title: "底栏", decision: "保留底栏", quote: "保留底栏" }] });
  assert.equal(tree.nodes.view.decision, "分栏显示");
  assert.equal(tree.nodes.g1.quote, "保留底栏");
});

test("#13 citing the list body instead of the approval is rejected", async () => {
  const t = newTree("生成大纲", "保留草稿");
  const result = await cmdClose(t, judge());
  const { reply } = result.confirmation;
  assert.throws(() => cmdConfirm(t, { reply, quote: "生成大纲" }), /approval/);
  assert.equal(cmdConfirm(t, { reply, quote: "确认全部共识" }).confirmed, true);
});

test("#6 an explicit exception and a recommendation for the remaining questions can share a reply", async () => {
  for (const [separator, rest] of [["，", "其余按推荐"], ["\n", "其他按你的来"], ["；", "剩下的都按建议"]]) {
    const tree = create(point("color"), point("hover"), point("font"));
    const get = judge();
    await cmdNext(tree, get);
    const reply = "Q1 蓝色" + separator + rest;
    const other = label => ({ label, quote: rest, accept: true });
    const before = structuredClone(tree);
    await assert.rejects(cmdAnswer(tree, { reply, answers: [other("Q1")] }, get));
    assert.deepEqual(tree, before);
    await cmdAnswer(tree, { reply, answers: [
      { label: "Q1", quote: "Q1 蓝色", decision: "蓝色" }, other("Q2"), other("Q3"),
    ] }, get);
    assert.equal(tree.nodes.color.decision, "蓝色");
    assert.equal(tree.nodes.hover.decision, tree.nodes.hover.recommendation);
    assert.equal(tree.nodes.font.decision, tree.nodes.font.recommendation);
    assert.equal(tree.nodes.hover.quote, rest);
  }
});

test("#6 a cropped or negated remainder clause cannot move a numbered answer to an unrelated decision", async () => {
  const tree = create(point("one"), point("two"));
  const get = judge();
  await cmdNext(tree, get);
  for (const reply of ["Q1 我没说其余按推荐", "Q1 我不同意，别说其余按推荐", "Q1 其余按推荐吗？"]) {
    await assert.rejects(cmdAnswer(tree, { reply, answers: [{ label: "Q2", quote: "其余按推荐", accept: true }] }, get));
  }
  assert.equal(tree.nodes.two.status, "asked");
});

test("#8 explicitly flagged preferences require consent even above the automatic threshold", async () => {
  const tree = create(point("hover", { preference: true }), point("theme", { preference: true }), point("normal"));
  const get = judge({ hover__low_stakes: 0.95, theme__implied: 0.98, normal__low_stakes: 0.95 });
  const r = await cmdNext(tree, get);
  assert.deepEqual(r.adopted.map(n => n.id), ["normal"]);
  assert.deepEqual(r.ask.map(n => n.id), ["hover", "theme"]);
  assert.deepEqual(r.preferences.map(n => n.label), ["Q1"]);
  assert.equal(r.preferences[0].low_stakes, 0.95);
  assert.equal(tree.nodes.hover.triage.basis, null);
  assert.equal(tree.nodes.theme.status, "asked");
  assert.equal(tree.nodes.hover.decision, undefined);
  const reply = "Q1 按推荐";
  await cmdAnswer(tree, { reply, answers: [{ label: "Q1", quote: reply, accept: true }] }, get);
  assert.equal(tree.nodes.hover.status, "user");
  assert.equal(tree.nodes.theme.status, "asked");
});

test("#13 an ordinary acceptance cannot quote around a refusal, uncertainty or question", async () => {
  const tree = create(point("a"), point("b"));
  const get = judge();
  await cmdNext(tree, get);
  const before = structuredClone(tree);
  for (const [reply, quote] of [
    ["Q1 我不确认，还在考虑", "Q1 我不确认，还在考虑"], ["Q1 我不确认，重新选", "确认"],
    ["Q1 我不同意，先等等", "同意"], ["Q1: 否，需要讨论", "否"], ["Q1: no, please wait", "no"],
    ["Q1 确认吗？", "确认"], ["Q1 暂不确定，明天再说", "暂不确定"],
  ]) {
    await assert.rejects(cmdAnswer(tree, { reply, answers: [{ label: "Q1", quote, accept: true }] }, get));
    assert.deepEqual(tree, before);
  }
  const reply = "Q1 我不确认，还在考虑，Q2 是否显示提示: 是";
  const result = await cmdAnswer(tree, { reply, answers: [{ label: "Q2", quote: "Q2 是否显示提示: 是", accept: true }] }, get);
  assert.deepEqual(result.still_unanswered, ["Q1"]);
  assert.equal(tree.nodes.b.status, "user");
});

test("#6 #13 numbers inside answers never bypass refusals or break remaining approvals, and Chinese/bracketed labels are caught", async () => {
  const tree = create(...Array.from({ length: 12 }, (_, i) => point("n" + (i + 1))));
  const get = judge();
  await cmdNext(tree, get);
  const before = structuredClone(tree);
  for (const [reply, label, quote] of [
    ["Q1 3天太久，我不同意", "Q1", "Q1 3天太久，我不同意"],
    ["Q1 100 条够吗？", "Q1", "Q1 100 条够吗？"],
    ["Q1 同意，Q2否", "Q2", "Q2否"],
    ["Q1 确认吗？再看看", "Q1", "确认"],
    ["Q1 同意，不过还要改一下", "Q1", "同意"],
    ["Q1 我没确认", "Q1", "Q1 我没确认"],
    ["Q1 不行", "Q1", "Q1 不行"],
    ["Q1 不要按推荐", "Q1", "按推荐"],
    ["Q1 I don't agree", "Q1", "agree"],
    ["其余按推荐，不对，暂不决定", "Q2", "其余按推荐"],
    ["先别急，其余按推荐，这句撤回", "Q2", "其余按推荐"],
  ]) {
    await assert.rejects(cmdAnswer(tree, { reply, answers: [{ label, quote, accept: true }] }, get), reply);
  }
  for (const reply of ["关于Q10两种都支持", "(Q10) 两种都支持", "（Q10）两种都支持"]) {
    await assert.rejects(cmdAnswer(tree, { reply, answers: [{ label: "Q12", decision: "两种都支持", quote: "两种都支持" }] }, get), /Q10/);
  }
  assert.deepEqual(tree, before);
  await cmdAnswer(tree, { reply: "Q1 超过 2 MB 时按推荐", answers: [{ label: "Q1", quote: "按推荐", accept: true }] }, get);
  await cmdAnswer(tree, { reply: "Q2 用 no-cache，同意", answers: [{ label: "Q2", quote: "Q2 用 no-cache，同意", accept: true }] }, get);
  await cmdAnswer(tree, { reply: "Q3 保留 2 天，其余按推荐！", answers: [
    { label: "Q3", decision: "保留 2 天", quote: "Q3 保留 2 天" },
    ...Array.from({ length: 9 }, (_, i) => ({ label: "Q" + (i + 4), quote: "其余按推荐", accept: true })),
  ] }, get);
  assert.equal(tree.nodes.n3.decision, "保留 2 天");
  assert.equal(tree.nodes.n4.status, "user");
});

test("#2 #9 #13 multi-line refusals cannot bypass reconfirm, while single-line multi-reconfirm, partial status and clear approvals work", async () => {
  const { tree, get } = await review();
  const before = structuredClone(tree);
  for (const [reply, quote] of [["Q1 我不确认\n确认", "确认"], ["我不确认 Q1\n同意", "同意"]]) {
    await assert.rejects(cmdAnswer(tree, { reply, answers: [{ label: "Q1", accept: true, quote }] }, get), /explicit/);
  }
  assert.deepEqual(tree, before);
  const partial = structuredClone(tree);
  await cmdAnswer(partial, { reply: "Q1 确认，保留排除图片后继续", answers: [
    { label: "Q1", accept: true, quote: "Q1 确认，保留排除图片后继续" },
  ] }, get);
  assert.deepEqual(cmdStatus(partial).review.items.map(x => x.label), ["Q2"]);
  const both = structuredClone(tree);
  await cmdAnswer(both, { reply: "Q1 确认，Q2 确认", answers: [
    { label: "Q1", accept: true, quote: "Q1 确认" },
    { label: "Q2", accept: true, quote: "Q2 确认" },
  ] }, get);
  const closed = await cmdClose(both, get);
  assert.equal(closed.closed, true);
  for (const reply of ["确认，没问题", "好的，确认", "LGTM", "looks good"]) {
    assert.equal(cmdConfirm(structuredClone(both), { reply, quote: reply }).confirmed, true);
  }
  const header = closed.confirmation.reply.split("\n")[0];
  assert.equal(cmdConfirm(both, { reply: closed.confirmation.reply, quote: header }).confirmed, true);
  const edited = structuredClone(tree);
  await cmdAnswer(edited, { reply: "Q1 确认，Q2 不同意，改成取消", answers: [
    { label: "Q1", accept: true, quote: "Q1 确认" },
    { label: "Q2", decision: "取消", quote: "Q2 不同意，改成取消" },
  ] }, get);
  assert.equal(edited.nodes.large.decision, "取消");
});

test("#3 option parsing supports punctuation/parentheses, qualified decisions, legacy questions and atomic revise", async () => {
  const tree = create(
    point("fmt", { options: { a: "导出 CSV", b: "导出 JSON" }, recommendation: "a" }),
    point("math", { question: "计算 f(x) 时：(a) 向上取整 (b) 向下取整", recommendation: "选 a，四舍五入" }),
    point("dep", { depends_on: ["fmt"] }),
  );
  const get = judge({ fmt: 0.4 });
  assert.throws(() => cmdRevise(tree, { id: "fmt", recommendation: "b", depends_on: ["dep"] }), /cycle/);
  assert.equal(tree.nodes.fmt.recommendation, "导出 CSV");
  cmdRevise(tree, { id: "fmt", recommendation: "b" });
  assert.equal(tree.nodes.fmt.recommendation, "导出 JSON");
  assert.equal(tree.nodes.fmt.options.a, "导出 CSV");
  cmdRevise(tree, { id: "fmt", recommendation: "a" });
  await cmdNext(tree, get);
  assert.equal(tree.nodes.math.options.x, undefined);
  assert.equal(tree.nodes.math.recommendation, "向上取整");
  assert.equal(tree.nodes.math.reason, "四舍五入");
  await assert.rejects(cmdAnswer(tree, { reply: "Q1 选 b，因为简单", answers: [
    { label: "Q1", accept: true, quote: "Q1 选 b，因为简单" },
  ] }, get), /does not match/);
  await assert.rejects(cmdAnswer(tree, { reply: "Q1: a。但超时改 5 秒", answers: [
    { label: "Q1", decision: "选 a", quote: "Q1: a。但超时改 5 秒" },
  ] }, get), /does not match/);
  await assert.rejects(cmdAnswer(tree, { reply: "Q1: b", answers: [
    { label: "Q1", decision: "导出 CSV", quote: "Q1: b" },
  ] }, get), /does not match/);
  const qualified = structuredClone(tree);
  await cmdAnswer(qualified, { reply: "Q1: a。但超时改 5 秒", answers: [
    { label: "Q1", decision: "导出 CSV，但超时改 5 秒", quote: "Q1: a。但超时改 5 秒" },
  ] }, get);
  assert.equal(qualified.nodes.fmt.decision, "导出 CSV，但超时改 5 秒");
  await cmdAnswer(tree, { reply: "Q1 选 b，因为简单\nQ2 (b)", answers: [
    { label: "Q1", option: "b", quote: "Q1 选 b，因为简单" },
    { label: "Q2", option: "b", quote: "Q2 (b)" },
  ] }, get);
  assert.equal(tree.nodes.fmt.decision, "导出 JSON");
  assert.equal(tree.nodes.math.decision, "向下取整");
  await cmdNext(tree, get);
  await cmdAnswer(tree, { reply: "Q3 是", answers: [{ label: "Q3", accept: true, quote: "Q3 是" }] }, get);
  const veto = await cmdClose(tree, get);
  assert.equal(veto.reconfirm[0].original_recommendation, "导出 CSV");
  await cmdNext(tree, get);
  await assert.rejects(cmdAnswer(tree, { reply: "Q1 选 a", answers: [{ label: "Q1", accept: true, quote: "Q1 选 a" }] }, get), /does not match/);
  await cmdAnswer(tree, { reply: "Q1 选 a", answers: [{ label: "Q1", decision: "导出 CSV", quote: "Q1 选 a" }] }, get);
  assert.equal(tree.nodes.fmt.decision, "导出 CSV");
  // Legacy pre-asked node expands on direct answer without running next first.
  const preAsked = create(point("old", { question: "选哪个？(a) 方案一 (b) 方案二", recommendation: "选 a，简单" }));
  Object.assign(preAsked.nodes.old, { status: "asked", label: "Q1" });
  await cmdAnswer(preAsked, { reply: "Q1 是", answers: [{ label: "Q1", accept: true, quote: "Q1 是" }] }, get);
  assert.equal(preAsked.nodes.old.decision, "方案一");
});

test("#7 #9 placeholders reject empty notes and skip tokens without blocking inline notes or domain skip answers", async () => {
  const tree = create(
    point("fmt", { recommendation: "CSV" }),
    point("empty", { question: "遇到空行如何处理？", options: { a: "跳过", b: "报错" }, recommendation: "a" }),
  );
  const get = judge();
  await cmdNext(tree, get);
  const before = structuredClone(tree);
  for (const reply of ["需要调整的内容（可选）:", "备注：无", "备注：暂无", "备注：(空)", "备注: N/A", "2 暂不决定", "Q2 暂不决定。", "Q1: 跳过"]) {
    await assert.rejects(cmdAnswer(tree, { reply, answers: [{ label: "Q1", accept: true, quote: reply }] }, get), reply);
  }
  assert.deepEqual(tree, before);
  await cmdAnswer(tree, { reply: "Q1: 确定用 CSV，备注: —", answers: [
    { label: "Q1", accept: true, quote: "Q1: 确定用 CSV" },
  ] }, get);
  await cmdAnswer(tree, { reply: "Q2: 跳过", answers: [{ label: "Q2", decision: "跳过", quote: "Q2: 跳过" }] }, get);
  assert.equal(tree.nodes.fmt.decision, "CSV");
  assert.equal(tree.nodes.empty.decision, "跳过");
  const cross = create(point("one"), point("two"));
  await cmdNext(cross, get);
  await cmdAnswer(cross, { reply: "Q1: 是\n是否需要调整: —", answers: [{ label: "Q1", accept: true, quote: "是" }] }, get);
  await cmdAnswer(cross, { reply: "Q2: 无", answers: [{ label: "Q2", decision: "无", quote: "Q2: 无" }] }, get);
  assert.equal(cross.nodes.one.status, "user");
  assert.equal(cross.nodes.two.decision, "无");
});

test("#4 cmdGiven blocks bare-number, wider, supplemented and cross-line duplicates without blocking unrelated short decisions", async () => {
  const tree = newTree("导出", "不要用第三方服务。导出行数不限制。在红框中添加生成按钮。");
  cmdAdd(tree, { nodes: [point("timeout"), point("api")] });
  const get = judge();
  await cmdNext(tree, get);
  await cmdAnswer(tree, { reply: "Q1 不限制，因为不要用第三方服务\n2 支持四种接口", answers: [
    { label: "Q1", decision: "不限制", quote: "Q1 不限制" },
  ] }, get);
  // Bare-number answer for still-unanswered Q2 must be blocked by cmdGiven.
  assert.throws(() => cmdGiven(tree, { givens: [{ title: "裸号接口", decision: "支持四种接口", quote: "2 支持四种接口" }] }));
  await cmdAnswer(tree, { reply: "2 支持四种接口", answers: [
    { label: "Q2", decision: "支持四种接口", quote: "2 支持四种接口" },
  ] }, get);
  // Opening-brief constraint still records even though Q1 reply echoed the same phrase.
  cmdGiven(tree, { givens: [
    { title: "零依赖", decision: "不要用第三方服务", quote: "不要用第三方服务" },
    { title: "导出行数", decision: "不限制", quote: "导出行数不限制" },
    { title: "按钮", decision: "添加生成按钮", quote: "添加生成按钮" },
  ] });
  assert.throws(() => cmdGiven(tree, { givens: [{ title: "重复按钮", decision: "红框按钮", quote: "在红框中添加生成按钮" }] }));
  assert.throws(() => cmdGiven(tree, { givens: [{ title: "跨行", decision: "综合", quote: "Q1 不限制，因为不要用第三方服务\n2 支持四种接口" }] }));
  await cmdAnswer(tree, { reply: "Q2 还要限流", supplements: [{ label: "Q2", decision: "还要限流", quote: "Q2 还要限流" }] }, get);
  assert.throws(() => cmdGiven(tree, { givens: [{ title: "旧接口", decision: "四种接口", quote: "2 支持四种接口" }] }));
  assert.equal(tree.counters.g, 3);
});

test("#5 supplements preserve auto-adopted provenance, work on reconfirm nodes, and same-decision overturn re-verifies", async () => {
  const tree = create(point("mode"), point("tip"));
  const get = judge({ mode__low_stakes: 0.95, tip: 0.4 });
  await cmdNext(tree, get);
  await assert.rejects(cmdAnswer(tree, { reply: "Q1 补充", supplements: [{ label: "Q1", decision: "补充", quote: "Q1 补充" }] }, get), /supplement/);
  await assert.rejects(cmdAnswer(tree, { reply: "D1 补充", supplements: [{ label: "D1", decision: " ", quote: "D1 补充" }] }, get), /supplements/);
  const supAuto = await cmdAnswer(tree, { reply: "D1 还要保留表头", supplements: [
    { label: "D1", decision: "还要保留表头", quote: "D1 还要保留表头" },
  ] }, get);
  assert.equal(supAuto.recorded[0].supplemented, true);
  assert.equal(supAuto.recorded[0].overturned, undefined);
  assert.match(exportMarkdown(tree), /原代定\(offline\): 旧建议 mode.*D1 还要保留表头/);
  await cmdAnswer(tree, { reply: "Q1 只排除图片", answers: [{ label: "Q1", decision: "只排除图片", quote: "Q1 只排除图片" }] }, get);
  await cmdClose(tree, get);
  await cmdNext(tree, get);
  await cmdAnswer(tree, { reply: "Q1 还要弹窗", supplements: [{ label: "Q1", decision: "还要弹窗", quote: "Q1 还要弹窗" }] }, get);
  assert.equal(tree.nodes.tip.reconfirm, undefined);
  assert.deepEqual(tree.nodes.tip.supporting_quotes, ["Q1 只排除图片"]);
  const revBefore = tree.nodes.tip.rev;
  await cmdAnswer(tree, { reply: "Q1 依然只排除图片且弹窗", overturn: [
    { label: "Q1", decision: tree.nodes.tip.decision, quote: "Q1 依然只排除图片且弹窗" },
  ] }, get);
  assert.equal(tree.nodes.tip.rev, revBefore + 1);
  assert.equal(tree.nodes.tip.support, undefined);
});

test("#11 #12 cmdClose invalidates stale awaiting_confirmation state when vetoed by conflict or weak support", async () => {
  for (const scores of [{ a: 0.4 }, { pair0: 0.99 }]) {
    const tree = create(point("a"), point("b"));
    const get = judge();
    await cmdNext(tree, get);
    await cmdAnswer(tree, { reply: "Q1 一\nQ2 二", answers: [
      { label: "Q1", decision: "一", quote: "Q1 一" },
      { label: "Q2", decision: "二", quote: "Q2 二" },
    ] }, async () => { throw new Error("offline"); });
    tree.phase = "awaiting_confirmation";
    tree.confirmation_id = "legacy-id";
    const out = await cmdClose(tree, judge(scores));
    assert.equal(out.closed, false);
    assert.equal(tree.phase, "grilling");
    assert.equal(cmdStatus(tree).confirmation, undefined);
    assert.throws(() => cmdConfirm(tree, { reply: "确认", quote: "确认" }), /close/);
  }
});
