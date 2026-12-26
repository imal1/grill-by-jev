import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cmdAdd,
  cmdAnswer,
  cmdClose,
  cmdConfirm,
  cmdDrop,
  cmdGiven,
  cmdNext,
  cmdRevise,
  frontier,
  GrillError,
  MAX_END_VETOES,
  newTree,
  quoteIsVerbatim,
  triageVerdict,
  type Judge,
  type Tree,
} from "../skills/grill-by-jev/scripts/grill.ts";

const thresholds = { auto: 0.85, review: 0.6 };

/**
 * A stand-in for Jev. `scores` maps a question id (or, for contradiction
 * checks, "a|b" with the two node ids sorted) to P(yes); anything else gets
 * `fallback`.
 */
function fakeJudge(scores: Record<string, number> = {}, fallback = 0.02): Judge & { calls: number } {
  const judge = {
    thresholds,
    calls: 0,
    async evaluate(request: { state: unknown; questions: Record<string, unknown> }) {
      judge.calls += 1;
      const answers: Record<string, { type: string; noul: number }> = {};
      for (const [id, question] of Object.entries(request.questions)) {
        let key = id;
        const instructions = (question as { instructions: string }).instructions;
        const pair = [...instructions.matchAll(/decisions\.([A-Za-z0-9_-]+)\.decision/g)].map((match) => match[1]);
        if (pair.length === 2) key = pair.sort().join("|");
        answers[id] = { type: "noul", noul: scores[key] ?? fallback };
      }
      return { model: "fake-jev", answers, latency_ms: 1 };
    },
  };
  return judge;
}

const using = (judge: Judge) => async (): Promise<Judge> => judge;
const broken = async (): Promise<Judge> => {
  throw new Error("network down");
};

function treeWith(...nodes: { id: string; depends_on?: string[] }[]): Tree {
  const tree = newTree("demo", "我想做一个自己用的记账工具");
  cmdAdd(tree, {
    nodes: nodes.map((node) => ({
      id: node.id,
      title: `title ${node.id}`,
      question: `question ${node.id}?`,
      recommendation: `recommended ${node.id}`,
      depends_on: node.depends_on ?? [],
    })),
  });
  return tree;
}

test("triageVerdict adopts only on a confident, unprotected signal", () => {
  assert.equal(triageVerdict({ implied: 0.9, low_stakes: 0.1, protected: 0.05 }, thresholds).basis, "implied");
  assert.equal(triageVerdict({ implied: 0.1, low_stakes: 0.9, protected: 0.05 }, thresholds).basis, "low_stakes");
  assert.equal(triageVerdict({ implied: 0.84, low_stakes: 0.84, protected: 0.05 }, thresholds).adopt, false);
  assert.equal(triageVerdict({ implied: 0.99, low_stakes: 0.99, protected: 0.2 }, thresholds).adopt, false);
  assert.equal(triageVerdict({ implied: Number.NaN, low_stakes: 0.99, protected: 0 }, thresholds).adopt, false);
  assert.equal(triageVerdict({ implied: 1, low_stakes: 0, protected: -0.1 }, thresholds).adopt, false);
  assert.equal(triageVerdict({ implied: 1.01, low_stakes: 0, protected: 0 }, thresholds).adopt, false);
});

test("quotes must appear word for word in the reply", () => {
  assert.equal(quoteIsVerbatim("1是\n2 选 b，因为便宜", "2 选 b"), true);
  assert.equal(quoteIsVerbatim("1是", "2是"), false);
  assert.equal(quoteIsVerbatim("1是", ""), false);
});

test("add rejects unknown prerequisites and cycles", () => {
  assert.throws(() => treeWith({ id: "a", depends_on: ["missing"] }), GrillError);
  assert.throws(() => treeWith({ id: "a", depends_on: ["b"] }, { id: "b", depends_on: ["a"] }), /cycle/);
});

test("frontier holds back questions whose prerequisites are open", () => {
  const tree = treeWith({ id: "a" }, { id: "b", depends_on: ["a"] });
  assert.deepEqual(
    frontier(tree).map((node) => node.id),
    ["a"],
  );
});

test("next asks what Jev is unsure of and waits for the answer before unlocking dependents", async () => {
  const tree = treeWith({ id: "a" }, { id: "b", depends_on: ["a"] });
  const out = await cmdNext(tree, using(fakeJudge()));
  assert.deepEqual((out.ask as { label: string }[]).map((item) => item.label), ["Q1"]);
  assert.deepEqual(out.adopted, []);
  assert.deepEqual(out.waiting_on_prerequisites, ["b"]);
  assert.equal(tree.nodes.a?.status, "asked");
  assert.equal(tree.nodes.b?.status, "open");
});

test("an adopted answer unlocks its dependents within the same round", async () => {
  const tree = treeWith({ id: "a" }, { id: "b", depends_on: ["a"] });
  const out = await cmdNext(tree, using(fakeJudge({ a__low_stakes: 0.95 })));
  assert.deepEqual((out.adopted as { label: string }[]).map((item) => item.label), ["D1"]);
  assert.deepEqual((out.ask as { id: string }[]).map((item) => item.id), ["b"]);
  assert.equal(tree.nodes.a?.status, "auto");
  assert.equal(tree.nodes.a?.decision, "recommended a");
  assert.equal(tree.nodes.a?.triage?.model, "fake-jev");
});

test("a protected question is asked even when everything else says adopt", async () => {
  const tree = treeWith({ id: "a" });
  const out = await cmdNext(tree, using(fakeJudge({ a__implied: 0.99, a__low_stakes: 0.99, a__protected: 0.6 })));
  assert.equal((out.ask as unknown[]).length, 1);
  assert.equal(tree.nodes.a?.status, "asked");
});

test("when Jev is unreachable every question goes to the user and nothing is adopted", async () => {
  const tree = treeWith({ id: "a" }, { id: "b" });
  const out = await cmdNext(tree, broken);
  assert.equal((out.ask as unknown[]).length, 2);
  assert.deepEqual(out.adopted, []);
  assert.equal((out.jev as { ok: boolean }).ok, false);
  assert.ok(Object.values(tree.nodes).every((node) => node.status === "asked"));
});

test("answer refuses a quote the user never wrote and records nothing", async () => {
  const tree = treeWith({ id: "a" });
  await cmdNext(tree, using(fakeJudge()));
  await assert.rejects(
    cmdAnswer(tree, { reply: "随便", answers: [{ label: "Q1", accept: true, quote: "1是" }] }, using(fakeJudge())),
    /word for word/,
  );
  assert.equal(tree.nodes.a?.status, "asked");
  assert.equal(tree.statements.length, 1);
});

test("a quote that opens with another open question's number is refused", async () => {
  const tree = treeWith({ id: "a" }, { id: "b" });
  await cmdNext(tree, using(fakeJudge()));
  await assert.rejects(
    cmdAnswer(tree, { reply: "2是", answers: [{ label: "Q1", accept: true, quote: "2是" }] }, using(fakeJudge())),
    /answers Q2, not Q1/,
  );
  // A leading number that is not a question on the table is just text.
  await cmdAnswer(
    tree,
    { reply: "30 元太贵，按推荐", answers: [{ label: "Q1", accept: true, quote: "30 元太贵，按推荐" }] },
    using(fakeJudge()),
  );
  assert.equal(tree.nodes.a?.status, "user");
});

test("givens are recorded only from the user's own words and take part in conflict checks", async () => {
  const tree = treeWith({ id: "a" });
  assert.throws(
    () => cmdGiven(tree, { givens: [{ title: "预算", decision: "预算为零", quote: "不想花钱" }] }),
    /word for word/,
  );
  cmdGiven(tree, { givens: [{ title: "用途", decision: "只给自己用", quote: "自己用的记账工具" }] });
  assert.equal(tree.nodes.g1?.status, "user");
  assert.equal(tree.nodes.g1?.label, "G1");
  await cmdNext(tree, using(fakeJudge()));
  const out = await cmdAnswer(
    tree,
    { reply: "1是", answers: [{ label: "Q1", accept: true, quote: "1是" }] },
    using(fakeJudge({ "a|g1": 0.9 })),
  );
  assert.equal((out.new_conflicts as unknown[]).length, 1);
});

test("answer records the decision with the user's words; unanswered questions carry over", async () => {
  const tree = treeWith({ id: "a" }, { id: "b" });
  await cmdNext(tree, using(fakeJudge()));
  const out = await cmdAnswer(
    tree,
    { reply: "1是", answers: [{ label: "Q1", accept: true, quote: "1是" }] },
    using(fakeJudge()),
  );
  assert.equal(tree.nodes.a?.status, "user");
  assert.equal(tree.nodes.a?.decision, "recommended a");
  assert.deepEqual(out.still_unanswered, ["Q2"]);
  const again = await cmdNext(tree, using(fakeJudge()));
  assert.deepEqual((again.ask as { label: string }[]).map((item) => item.label), ["Q2"]);
});

test("the user can overturn an adopted answer", async () => {
  const tree = treeWith({ id: "a" }, { id: "b", depends_on: ["a"] });
  await cmdNext(tree, using(fakeJudge({ a__low_stakes: 0.95 })));
  const out = await cmdAnswer(
    tree,
    { reply: "D1 不行，改成 SQLite", overturn: [{ label: "D1", decision: "用 SQLite", quote: "D1 不行，改成 SQLite" }] },
    using(fakeJudge()),
  );
  assert.equal(tree.nodes.a?.status, "user");
  assert.equal(tree.nodes.a?.decision, "用 SQLite");
  assert.deepEqual(out.built_on_an_overturned_decision, ["b"]);
});

test("a contradiction becomes a conflict the user must resolve before closing", async () => {
  const tree = treeWith({ id: "a" }, { id: "b" });
  await cmdNext(tree, using(fakeJudge()));
  const judge = fakeJudge({ "a|b": 0.93 });
  const out = await cmdAnswer(
    tree,
    {
      reply: "1是 2是",
      answers: [
        { label: "Q1", accept: true, quote: "1是" },
        { label: "Q2", accept: true, quote: "2是" },
      ],
    },
    using(judge),
  );
  assert.equal((out.new_conflicts as unknown[]).length, 1);
  await assert.rejects(cmdClose(tree, using(judge)), /conflict/);
  const round = await cmdNext(tree, using(judge));
  assert.equal((round.conflicts as { label: string }[])[0]?.label, "C1");
  assert.equal(round.frontier_empty, false);

  await cmdAnswer(
    tree,
    { reply: "C1 以 Q1 为准", conflicts: [{ label: "C1", resolution: "以 Q1 为准", quote: "以 Q1 为准" }] },
    using(judge),
  );
  // The same pair is not raised a second time.
  assert.equal(tree.conflicts.length, 1);
  assert.equal((await cmdNext(tree, using(judge))).frontier_empty, true);
});

test("close vetoes decisions Jev cannot trace to the user, at most MAX_END_VETOES times", async () => {
  const tree = treeWith({ id: "a" });
  await cmdNext(tree, using(fakeJudge()));
  await cmdAnswer(tree, { reply: "嗯", answers: [{ label: "Q1", accept: true, quote: "嗯" }] }, using(fakeJudge()));

  const doubtful = fakeJudge({ a: 0.2 });
  const first = await cmdClose(tree, using(doubtful));
  assert.equal(first.closed, false);
  assert.equal(first.vetoed_by, "unsupported");
  assert.equal(tree.nodes.a?.status, "asked");

  // Once the user has re-confirmed in their own words, Jev is not asked again.
  const round = await cmdNext(tree, using(doubtful));
  assert.equal((round.ask as { reconfirm?: boolean }[])[0]?.reconfirm, true);
  await cmdAnswer(
    tree,
    { reply: "Q1 我确认按推荐", answers: [{ label: "Q1", accept: true, quote: "Q1 我确认按推荐" }] },
    using(doubtful),
  );
  const second = await cmdClose(tree, using(doubtful));
  assert.equal(second.closed, true);
  assert.equal(tree.end_vetoes, 1);
  assert.ok(MAX_END_VETOES >= tree.end_vetoes);
});

test("close cannot be forced while questions are open, and Jev being down never blocks it", async () => {
  const tree = treeWith({ id: "a" });
  await cmdNext(tree, using(fakeJudge()));
  await assert.rejects(cmdClose(tree, broken), /unsettled/);
  await cmdAnswer(tree, { reply: "1是", answers: [{ label: "Q1", accept: true, quote: "1是" }] }, broken);
  const out = await cmdClose(tree, broken);
  assert.equal(out.closed, true);
  assert.equal((out.jev as { ok: boolean }).ok, false);
});

test("confirm needs the user's own words and comes only after close", async () => {
  const tree = treeWith({ id: "a" });
  assert.throws(() => cmdConfirm(tree, { reply: "确认", quote: "确认" }), /close/);
  await cmdNext(tree, using(fakeJudge({ a__implied: 0.9 })));
  const closed = await cmdClose(tree, using(fakeJudge()));
  assert.match(closed.decisions_markdown as string, /代定 · D1 · fake-jev 你的话已隐含 0.9/);
  assert.throws(() => cmdConfirm(tree, { reply: "确认", quote: "同意" }), GrillError);
  assert.equal(cmdConfirm(tree, { reply: "确认，开工吧", quote: "确认" }).confirmed, true);
  assert.equal(tree.phase, "confirmed");
});

test("revise and drop only touch undecided points", async () => {
  const tree = treeWith({ id: "a" }, { id: "b" }, { id: "c", depends_on: ["b"] });
  await cmdNext(tree, using(fakeJudge({ a__low_stakes: 0.95 })));
  assert.throws(() => cmdRevise(tree, { id: "a", question: "changed?" }), /already decided/);
  assert.throws(() => cmdDrop(tree, { ids: ["a"], reason: "x" }), /already decided/);
  cmdDrop(tree, { ids: ["b"], reason: "不做这部分了" });
  // A dropped prerequisite no longer holds its dependents back.
  assert.deepEqual(
    frontier(tree).map((node) => node.id),
    ["c"],
  );
});
