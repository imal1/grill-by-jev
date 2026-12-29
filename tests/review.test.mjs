import assert from "node:assert/strict";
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
