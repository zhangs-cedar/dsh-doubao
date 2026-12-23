import assert from 'node:assert/strict';
import {
  buildIncrementalPrompt,
  buildTurnPrompt,
  historySnapshot,
  planIncremental,
} from '../prompt.js';

const text = (t) => [{ type: 'text', text: t }];
const count = (s, sub) => s.split(sub).length - 1;

const AGENT_V1 = '持久化终端约定-V1';
const AGENT_V2 = '持久化终端约定-V2-NEW-RULE';
const agent1 = {
  role: 'user',
  source: { kind: 'agent-instructions' },
  content: text(`<system-reminder>\nThe following workspace instructions may be relevant to your work.\n## 重要提示：在持久化终端干活\n${AGENT_V1}\n</system-reminder>`),
};
const runtimeInfo = {
  role: 'user',
  source: { kind: 'runtime-context' },
  content: text('<system-reminder>\nThe following information describes your current session:\nCurrent working directory: /tmp/demo\n</system-reminder>'),
};
const skills = {
  role: 'user',
  source: { kind: 'skill-catalog' },
  content: text('<system-reminder>\nA skill is a reusable set of task-specific instructions.\n<available_skills>\n- demo-skill\n</available_skills>\n</system-reminder>'),
};
const time1 = {
  role: 'user',
  source: { kind: 'time-context' },
  content: text('<system-reminder>\nTime sampled while preparing turn 1, step 1: 2026-12-23T21:37:33+08:00\n</system-reminder>'),
};
const time2 = {
  role: 'user',
  source: { kind: 'time-context' },
  content: text('<system-reminder>\nTime sampled while preparing turn 2, step 1: 2026-12-23T21:47:51+08:00\n</system-reminder>'),
};
const systemV1 = { role: 'system', content: text('SYS-PROMPT V1 基础指令') };
const systemV2 = { role: 'system', content: text('SYS-PROMPT V2 基础指令') };
const user1 = { role: 'user', source: { kind: 'user' }, content: text('请记住暗号 BLUE-FALCON') };
const answer1 = { role: 'assistant', content: text('好的，记住了。') };
const time3 = {
  role: 'user',
  source: { kind: 'time-context' },
  content: text('<system-reminder>\nTime sampled while preparing turn 3, step 1: 2026-12-23T21:55:00+08:00\n</system-reminder>'),
};
const user2 = { role: 'user', source: { kind: 'user' }, content: text('暗号是什么？') };
const answer2 = { role: 'assistant', content: text('BLUE-FALCON') };
const user3 = { role: 'user', source: { kind: 'user' }, content: text('继续') };
const agent2 = {
  role: 'user',
  source: { kind: 'agent-instructions' },
  content: text(`<system-reminder>\nThe following workspace instructions may be relevant to your work.\n## 重要提示：在持久化终端干活\n${AGENT_V2}\n</system-reminder>`),
};

// DSH's real order for a fresh session: system, user, then injected reminders.
const turn1 = [systemV1, user1, agent1, runtimeInfo, skills, time1];

// 1. Fresh session sends guidelines + durable setup + the transient turn notice, each once.
const fresh1 = buildTurnPrompt(turn1, ['bash', 'read']);
assert.equal(count(fresh1, '<workspace_guidelines>'), 1);
assert.equal(count(fresh1, '<workspace_setup>'), 1);
assert.equal(count(fresh1, AGENT_V1), 1);
assert.equal(count(fresh1, '<available_skills>'), 1);
assert.equal(count(fresh1, 'Current working directory: /tmp/demo'), 1);
assert.equal(count(fresh1, '<runtime_context>'), 1);
assert.equal(count(fresh1, 'Time sampled while preparing turn 1'), 1);
assert.ok(fresh1.indexOf('The following workspace instructions') < fresh1.indexOf('The following information describes'));
assert.ok(fresh1.indexOf('The following information describes') < fresh1.indexOf('A skill is a reusable set'));
assert.ok(fresh1.trimEnd().endsWith('请记住暗号 BLUE-FALCON'));
console.log('ok: fresh session sends setup once and keeps turn-1 notice');

// 2. Reuse: only the new turn notice and the new user message; no repeated AGENTS.md/skills.
const turn2 = [...turn1, answer1, time2, user2];
const snap1 = historySnapshot(turn1);
const snap2 = historySnapshot(turn2);
assert.deepEqual(snap2.entries.map((e) => e.role), ['user', 'assistant', 'user']);
assert.equal(snap1.setupHash, snap2.setupHash);
assert.equal(snap1.systemHash, snap2.systemHash);
const plan2 = planIncremental(snap2, snap1.hashes, answer1.content[0].text);
assert.ok(plan2);
assert.equal(plan2.start, snap2.entries[1].index + 1);
const inc2 = buildIncrementalPrompt(turn2, snap2, plan2.start, false, false, ['bash', 'read']);
for (const forbidden of [AGENT_V1, 'The following workspace instructions', 'available_skills', 'Current working directory', 'Time sampled while preparing turn 1', '好的，记住了']) {
  assert.equal(inc2.includes(forbidden), false, `reuse prompt must not repeat ${forbidden}`);
}
assert.equal(count(inc2, 'Time sampled while preparing turn 2'), 1);
assert.equal(count(inc2, '暗号是什么？'), 1);
assert.ok(inc2.length < 500, `incremental prompt should be small, got ${inc2.length}`);
console.log('ok: reuse sends only new message + new transient notice (no setup replay)');

// 3. A changed AGENTS.md is resent once as a replacement; old version is not repeated.
const turn3 = [...turn2, answer2, agent2, time3, user3];
const snap3 = historySnapshot(turn3);
assert.notEqual(snap3.setupHash, snap2.setupHash);
const plan3 = planIncremental(snap3, snap2.hashes, answer2.content[0].text);
assert.ok(plan3);
const inc3 = buildIncrementalPrompt(turn3, snap3, plan3.start, false, snap3.setupHash !== snap2.setupHash, ['bash', 'read']);
assert.equal(count(inc3, 'The workspace setup changed'), 1);
assert.equal(count(inc3, '<workspace_setup>'), 1);
assert.equal(count(inc3, AGENT_V2), 1);
assert.equal(count(inc3, AGENT_V1), 0);
assert.equal(count(inc3, '<available_skills>'), 1);
assert.equal(count(inc3, 'Current working directory'), 1);
assert.equal(count(inc3, 'Time sampled while preparing turn 3'), 1);
assert.equal(inc3.includes('Time sampled while preparing turn 2'), false);
assert.equal(inc3.includes('暗号是什么？'), false);
assert.ok(inc3.trimEnd().endsWith('继续'));
console.log('ok: changed setup is sent once as a replacement, without old version or old turns');

// 4. Mid-conversation fresh session (fallback/full replay): setup once, latest version, history without reminders.
const fresh3 = buildTurnPrompt(turn3, ['bash', 'read']);
assert.equal(count(fresh3, '<workspace_setup>'), 1);
assert.equal(count(fresh3, AGENT_V2), 1);
assert.equal(count(fresh3, AGENT_V1), 0);
assert.equal(count(fresh3, '<available_skills>'), 1);
assert.equal(count(fresh3, '<conversation_history>'), 1);
assert.ok(fresh3.includes('请记住暗号 BLUE-FALCON'));
assert.ok(fresh3.includes('好的，记住了。'));
assert.ok(fresh3.includes('BLUE-FALCON'));
assert.equal(fresh3.includes('Time sampled while preparing turn'), false, 'transient notices must not be replayed as history');
assert.equal(count(fresh3, 'The following workspace instructions'), 1);
console.log('ok: fallback full replay includes latest setup once and skips transient notices');

// 5. System prompt change is delivered only on change; setup is not repeated with it.
const snapSys = historySnapshot([systemV2, ...turn2.slice(1)]);
assert.notEqual(snapSys.systemHash, snap2.systemHash);
assert.equal(snapSys.setupHash, snap2.setupHash);
const planSys = planIncremental(snapSys, snap1.hashes, answer1.content[0].text);
assert.ok(planSys);
const incSys = buildIncrementalPrompt([systemV2, ...turn2.slice(1)], snapSys, planSys.start, true, false, ['bash', 'read']);
assert.equal(count(incSys, 'The workspace guidelines changed'), 1);
assert.ok(incSys.includes('SYS-PROMPT V2 基础指令'));
assert.equal(incSys.includes('SYS-PROMPT V1 基础指令'), false);
assert.equal(incSys.includes(AGENT_V1), false);
assert.equal(incSys.includes('available_skills'), false);
assert.ok(incSys.includes('暗号是什么？'));
console.log('ok: system change resends guidelines without resending setup');

// 6. Source metadata stripped: classification falls back to DSH reminder text.
const strip = (list) => list.map(({ source, ...rest }) => rest);
const bare1 = strip(turn1);
const bare2 = strip(turn2);
const bs1 = historySnapshot(bare1);
const bs2 = historySnapshot(bare2);
assert.equal(bs1.setupHash, snap1.setupHash);
assert.equal(bs2.setupHash, snap2.setupHash);
assert.deepEqual(bs2.entries.map((e) => e.role), ['user', 'assistant', 'user']);
const bplan = planIncremental(bs2, bs1.hashes, answer1.content[0].text);
assert.ok(bplan);
const binc = buildIncrementalPrompt(bare2, bs2, bplan.start, false, false, ['bash', 'read']);
assert.equal(binc.includes(AGENT_V1), false);
assert.equal(binc.includes('available_skills'), false);
assert.ok(binc.includes('Time sampled while preparing turn 2'));
assert.ok(binc.includes('暗号是什么？'));
console.log('ok: text-based fallback classification matches source-based classification');

// 7. Divergent history (edit/fork/compaction) still falls back to full replay.
const edited = structuredClone(turn2);
edited[1].content = text('请记住暗号 RED-TIGER');
const editedSnap = historySnapshot(edited);
assert.equal(planIncremental(editedSnap, snap1.hashes, answer1.content[0].text), null);
const editedAnswer = structuredClone(turn2);
editedAnswer[6] = { role: 'assistant', content: text('不同的回答') };
assert.equal(planIncremental(historySnapshot(editedAnswer), snap1.hashes, answer1.content[0].text), null);
console.log('ok: divergent history still falls back');

// 8. Reuse after a tool step: tool-call assistant + tool result are seen; old reminders still skipped.
const toolCall = {
  role: 'assistant',
  content: [{ type: 'tool-call', id: 'call_1', name: 'read', arguments: '{"file_path":"a.txt"}' }],
};
const toolResult = { role: 'tool', toolCallId: 'call_1', content: text('file-body') };
const answerAfterTool = { role: 'assistant', content: text('读了 file-body') };
const toolCont = [systemV1, user1, agent1, runtimeInfo, skills, time1, toolCall, toolResult];
const toolSnapCont = historySnapshot(toolCont);
assert.deepEqual(toolSnapCont.entries.map((e) => e.role), ['user', 'assistant', 'tool']);
const toolTurnNext = [...toolCont, answerAfterTool, time2, user2];
const toolSnapNext = historySnapshot(toolTurnNext);
const toolPlan = planIncremental(toolSnapNext, toolSnapCont.hashes, answerAfterTool.content[0].text);
assert.ok(toolPlan);
const toolInc = buildIncrementalPrompt(toolTurnNext, toolSnapNext, toolPlan.start, false, false, ['bash', 'read']);
assert.equal(toolInc.includes(AGENT_V1), false);
assert.equal(toolInc.includes('file-body'), false);
assert.equal(toolInc.includes('available_skills'), false);
assert.ok(toolInc.includes('Time sampled while preparing turn 2'));
assert.ok(toolInc.includes('暗号是什么？'));
console.log('ok: reuse after tool step does not replay setup, tool call, or tool result');

// 9. Non-user roles after the human message never become the current request.
const withDeveloper = [...turn1, { role: 'developer', content: text('post-user developer note') }];
const freshDev = buildTurnPrompt(withDeveloper, ['bash', 'read']);
assert.ok(freshDev.trimEnd().endsWith('请记住暗号 BLUE-FALCON'));
assert.equal(count(freshDev, 'post-user developer note'), 1);
assert.ok(freshDev.indexOf('post-user developer note') < freshDev.lastIndexOf('请记住暗号 BLUE-FALCON'));
console.log('ok: splitIdx stays on the human user even when developer messages follow');

console.log('\nALL PROMPT TESTS PASSED');
