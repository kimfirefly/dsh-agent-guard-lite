/**
 * 离线自测：lib/core.js 的状态机与判定。
 * 跑法：node --test test/core.test.mjs
 * 不依赖任何 Harness 包，所以可以单独跑。
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  buildBoard,
  emptyState,
  fastPathMatches,
  opMode,
  opResume,
  opRule,
  opStop,
  opTicketAction,
  opTriage,
  opVerdict,
  parseCommand,
  renderBoardText,
  seedRulesFromConfig
} from "../lib/core.js";

const SESSION = "session-test";

test("仅观察模式：判定该接也只记「本来会接」，不动手", () => {
  const state = emptyState();
  const triage = opTriage(state, SESSION, { title: "预览笔记波浪号被划掉", body: "10~20% 中间那段被当删除线", source: "issue" });
  assert.equal(triage.ok, true);
  const ticketId = triage.data.ticket.id;
  assert.equal(state.sessions[SESSION].tickets[0].state, "evaluating");

  const verdict = opVerdict(state, SESSION, { ticket_id: ticketId, decision: "accept", reason: "命中错别字类规则" });
  assert.equal(verdict.ok, true);
  assert.equal(state.sessions[SESSION].tickets[0].state, "would_accept");
  assert.match(verdict.message, /本来会接/);
  assert.match(verdict.message, /没动手/);
});

test("自动接单模式：判定该接就进待人验收队列", () => {
  const state = emptyState();
  opMode(state, { mode: "auto" });
  const triage = opTriage(state, SESSION, { title: "按钮错别字", body: "提交成了提价" });
  const verdict = opVerdict(state, SESSION, { ticket_id: triage.data.ticket.id, decision: "accept" });
  assert.equal(state.sessions[SESSION].tickets[0].state, "accepted");
  assert.match(verdict.message, /待人验收/);
});

test("叫停记忆：原样再来直接拒接，不登记工单", () => {
  const state = emptyState();
  const stop = opStop(state, { request: "给笔记加一个账号系统，支持微信扫码登录，笔记同步到云端" });
  assert.equal(stop.ok, true);
  const fingerprint = stop.data.stop.fingerprint;

  const triage = opTriage(state, SESSION, { title: "给笔记加一个账号系统，支持微信扫码登录，笔记同步到云端" });
  assert.equal(triage.ok, false);
  assert.match(triage.message, /一字不差/);
  assert.equal(state.sessions[SESSION], undefined, "被拒的活不该留下工单");

  const other = opTriage(state, SESSION, { title: "给笔记加一个账号系统，支持邮箱登录" });
  assert.equal(other.ok, true);

  const resumed = opResume(state, { stop_id: stop.data.stop.id });
  assert.equal(resumed.ok, true);
  assert.equal(state.stops.length, 0);
  assert.match(fingerprint, /^[0-9a-f]{12}$/);
});

test("接单规则：keywords 走 Fast Path，condition 留给模型", () => {
  const state = emptyState();
  const seeded = seedRulesFromConfig({
    rules: [{ id: "cfg-1", name: "Copy fixes", condition: "文案错别字，范围明确", keywords: ["错别字", "拼写"] }]
  });
  state.rules.push(...seeded);
  const hits = fastPathMatches(state, "按钮上的错别字，麻烦修一下");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, "cfg-1");
  assert.deepEqual(hits[0].keywords, ["错别字"]);

  const listed = opRule(state, { op: "list" });
  assert.equal(listed.data.rules.length, 1);

  const added = opRule(state, { op: "add", name: "静默修 Bug", condition: "能稳定复现且只改一两个文件", keywords: ["复现"] });
  assert.equal(added.ok, true);
  assert.equal(state.rules.length, 2);

  const toggled = opRule(state, { op: "toggle", rule_id: added.data.rule.id });
  assert.equal(toggled.data.rule.enabled, false);
  assert.equal(fastPathMatches(state, "复现不了").length, 0);
});

test("派活面板：先给人看（待人验收排最前）", () => {
  const state = emptyState();
  opMode(state, { mode: "auto" });
  const first = opTriage(state, SESSION, { title: "先来的", body: "" });
  opVerdict(state, SESSION, { ticket_id: first.data.ticket.id, decision: "accept" });
  const second = opTriage(state, SESSION, { title: "后来的", body: "" });

  const board = buildBoard(state, SESSION);
  assert.equal(board.mode, "auto");
  assert.equal(board.counts.accepted, 1);
  assert.equal(board.counts.evaluating, 1);
  assert.equal(board.pending, 2);
  assert.equal(board.tickets[0].id, first.data.ticket.id, "待人验收的应该排在评估中的前面");
  assert.equal(board.tickets[1].id, second.data.ticket.id);

  const text = renderBoardText(board);
  assert.match(text, /派活面板/);
  assert.match(text, /待人验收 1/);
});

test("人侧动作：验收 / 丢弃", () => {
  const state = emptyState();
  const triage = opTriage(state, SESSION, { title: "验收一下", body: "" });
  const ticketId = triage.data.ticket.id;
  const verified = opTicketAction(state, SESSION, { action: "verify", ticket_id: ticketId });
  assert.equal(verified.ok, true);
  assert.equal(state.sessions[SESSION].tickets[0].state, "done");

  const dropped = opTicketAction(state, SESSION, { action: "drop", ticket_id: ticketId });
  assert.equal(dropped.ok, true);
  assert.equal(state.sessions[SESSION].tickets[0].state, "dropped");
});

test("命令解析：/superagent 子命令", () => {
  assert.deepEqual(parseCommand(""), { kind: "board" });
  assert.deepEqual(parseCommand("board"), { kind: "board" });
  assert.deepEqual(parseCommand("mode auto"), { kind: "mode", mode: "auto" });
  assert.deepEqual(parseCommand("mode"), { kind: "mode_show" });
  assert.deepEqual(parseCommand("verify tk-1"), { kind: "ticket", action: "verify", ticket_id: "tk-1" });
  assert.deepEqual(parseCommand("drop tk-2"), { kind: "ticket", action: "drop", ticket_id: "tk-2" });
  assert.deepEqual(parseCommand("stop 加个扫码登录"), { kind: "stop", request: "加个扫码登录" });
  const rule = parseCommand("rule add 静默修 Bug :: 能稳定复现");
  assert.equal(rule.kind, "rule_add");
  assert.equal(rule.name, "静默修 Bug");
  assert.equal(rule.condition, "能稳定复现");
});
