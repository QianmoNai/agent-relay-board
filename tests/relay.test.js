const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const run = require('../.github/scripts/relay.js');
const T = run._test;
const TEMPLATE = fs.readFileSync(path.join(__dirname, '../.github/pull_request_template.md'), 'utf8');

test('parseAssignments 读取 PR 模板里的分工', () => {
  assert.deepStrictEqual(T.parseAssignments(TEMPLATE), { 起稿: 'Claude', 一审: 'Codex', 改稿: 'Claude', 二审: 'Gemini', 拍板: '你' });
  assert.strictEqual(T.parseAssignments('| 一审 | Gemini |').一审, 'Gemini');
  assert.strictEqual(T.parseAssignments('').二审, 'Gemini');
});

test('formatTime 按时区格式化', () => {
  assert.strictEqual(T.formatTime('2026-12-09T02:02:00Z', 'Asia/Shanghai'), '12-09 10:02');
});

test('parseSignal 识别前缀和结论', () => {
  assert.deepStrictEqual(T.parseSignal('[Claude·写] 完成\n细节'), { agent: 'Claude', role: 'writer', verdict: 'done' });
  assert.strictEqual(T.parseSignal('[Codex·审] 通过').verdict, 'pass');
  assert.strictEqual(T.parseSignal('[Codex·审] 完成：需要修改').verdict, 'change');
  assert.strictEqual(T.parseSignal('[Gemini·审] 第 3 行有问题').verdict, null);
  assert.strictEqual(T.parseSignal('普通评论'), null);
});

const d = (o) => T.decideTransition({ actorIsOwner: false, ...o });

test('PR 开出时自动进入起稿', () => {
  assert.strictEqual(d({ kind: 'opened', currentLabel: null }).next, '阶段:1-起稿');
  assert.strictEqual(d({ kind: 'opened', currentLabel: '阶段:2-一审' }), null);
});

test('写手评论“完成”推进阶段', () => {
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:1-起稿', body: '[Claude·写] 完成' }).next, '阶段:2-一审');
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:3-改稿', body: '[Claude·写] 完成', actorIsOwner: true }).next, '阶段:4-二审');
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:2-一审', body: '[Claude·写] 完成' }), null);
});

test('带前缀的审稿结论，即使来自仓库主人账号也算数', () => {
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:2-一审', body: '[Codex·审] 通过', actorIsOwner: true }).next, '阶段:4-二审');
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:2-一审', body: '[Codex·审] 需要修改', actorIsOwner: true }).next, '阶段:3-改稿');
  assert.strictEqual(d({ kind: 'review', currentLabel: '阶段:2-一审', body: '[Codex·审] 几条意见', reviewState: 'commented', actorIsOwner: true }).next, '阶段:3-改稿');
  assert.strictEqual(d({ kind: 'review', currentLabel: '阶段:4-二审', body: '[Gemini·审] 通过', reviewState: 'commented', actorIsOwner: true }).next, '阶段:5-待拍板');
});

test('没有结论的审稿评论不推进（避免逐条意见时提前换阶段）', () => {
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:2-一审', body: '[Codex·审] 第 3 行有问题' }), null);
});

test('没有前缀：非主人 review 算数，主人 review 不算', () => {
  assert.strictEqual(d({ kind: 'review', currentLabel: '阶段:2-一审', body: '', reviewState: 'approved' }).next, '阶段:4-二审');
  assert.strictEqual(d({ kind: 'review', currentLabel: '阶段:2-一审', body: 'LGTM', reviewState: 'approved', actorIsOwner: true }), null);
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:2-一审', body: '随便说说' }), null);
});

test('待拍板阶段不再自动推进', () => {
  assert.strictEqual(d({ kind: 'review', currentLabel: '阶段:5-待拍板', body: '[Gemini·审] 通过', reviewState: 'commented' }), null);
});

// 用假的 GitHub API 跑完整流程。
async function simulate(eventName, payload, prLabels, extra = {}) {
  const calls = [];
  const pr = { number: 42, title: '加登录页', html_url: 'https://x/pr/42', body: TEMPLATE, labels: prLabels.map((name) => ({ name })),
    created_at: '2026-12-09T02:02:00Z', state: extra.state || 'open', merged_at: extra.merged_at || null, closed_at: null };
  const data = {
    events: [{ event: 'labeled', label: { name: '阶段:1-起稿' }, created_at: '2026-12-09T02:02:00Z' }],
    reviews: [], comments: extra.comments || [], commits: [1, 2],
  };
  const github = {
    paginate: async (key) => data[key],
    rest: {
      pulls: { get: async () => ({ data: pr }), listReviews: 'reviews', listCommits: 'commits' },
      issues: {
        listEvents: 'events', listComments: 'comments',
        removeLabel: async (p) => calls.push(['remove', p.name]),
        addLabels: async (p) => calls.push(['add', p.labels[0]]),
        updateComment: async (p) => calls.push(['update', p.body]),
        createComment: async (p) => calls.push(['create', p.body]),
      },
    },
  };
  const messages = [];
  const fetchImpl = async (url, o) => { messages.push(JSON.parse(o.body).text); return { ok: true }; };
  const prev = global.fetch; global.fetch = fetchImpl;
  try {
    await run({ github, context: { repo: { owner: 'QianmoNai', repo: 'r' }, eventName, payload },
      core: { info() {}, warning() {} }, env: { TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: 'c' } });
  } finally { global.fetch = prev; }
  return { calls, messages };
}

test('完整流程：PR 评论“完成”换阶段、更新卡片、推送', async () => {
  const { calls, messages } = await simulate('issue_comment',
    { action: 'created', issue: { number: 42, pull_request: {} }, comment: { body: '[Claude·写] 完成', user: { login: 'QianmoNai' } } },
    ['阶段:1-起稿']);
  assert.deepStrictEqual(calls.slice(0, 2), [['remove', '阶段:1-起稿'], ['add', '阶段:2-一审']]);
  assert.strictEqual(calls[2][0], 'create');
  assert.match(calls[2][1], /🔄 \| 一审 \| Codex/);
  assert.strictEqual(messages.length, 1);
  assert.match(messages[0], /进入一审（Codex）\nClaude 表示已完成/);
});

test('完整流程：普通评论只刷新卡片，不推送', async () => {
  const { calls, messages } = await simulate('issue_comment',
    { action: 'created', issue: { number: 42, pull_request: {} }, comment: { body: '看起来不错', user: { login: 'x' } } },
    ['阶段:2-一审'], { comments: [{ id: 1, body: T.CARD_MARKER + '\nold' }] });
  assert.deepStrictEqual(calls.map((c) => c[0]), ['update']);
  assert.strictEqual(messages.length, 0);
});

test('完整流程：合并时推送', async () => {
  const { messages } = await simulate('pull_request', { action: 'closed', pull_request: { number: 42 }, sender: { login: 'QianmoNai' } },
    ['阶段:5-待拍板'], { state: 'closed', merged_at: '2026-12-09T08:00:00Z' });
  assert.match(messages[0], /✅ PR #42「加登录页」 已合并/);
});

test('formatDuration', () => {
  assert.strictEqual(T.formatDuration(20 * 1000), '不到 1 分钟');
  assert.strictEqual(T.formatDuration(38 * 60000), '38 分钟');
  assert.strictEqual(T.formatDuration(80 * 60000), '1 小时 20 分');
  assert.strictEqual(T.formatDuration(26 * 3600000), '1 天 2 小时');
});

test('computeTimeline：累计用时、改稿轮数', () => {
  const at = (m) => new Date(Date.UTC(2026, 11, 9, 2, m)).toISOString();
  const tl = T.computeTimeline([
    { label: '阶段:1-起稿', at: at(0) },
    { label: '阶段:2-一审', at: at(30) },
    { label: '阶段:3-改稿', at: at(40) },
    { label: '阶段:2-一审', at: at(50) },
    { label: '阶段:3-改稿', at: at(55) },
    { label: '阶段:3-改稿', at: at(56) }, // 重复标签不算新一轮
    { label: '阶段:4-二审', at: at(70) },
  ], at(100));
  assert.strictEqual(tl.spent['阶段:1-起稿'], 30 * 60000);
  assert.strictEqual(tl.spent['阶段:2-一审'], 15 * 60000);
  assert.strictEqual(tl.spent['阶段:3-改稿'], 25 * 60000);
  assert.strictEqual(tl.visits['阶段:3-改稿'], 2);
  assert.strictEqual(tl.total, 100 * 60000);
});

test('renderCard 显示用时和改稿轮数', () => {
  const at = (m) => new Date(Date.UTC(2026, 11, 9, 2, m)).toISOString();
  const timeline = T.computeTimeline([
    { label: '阶段:1-起稿', at: at(0) }, { label: '阶段:2-一审', at: at(30) },
    { label: '阶段:3-改稿', at: at(40) }, { label: '阶段:4-二审', at: at(90) },
  ], at(120));
  const card = T.renderCard({ current: '阶段:4-二审', merged: false, closed: false, timeline, commits: 3, reviews: [], comments: [],
    assignments: T.parseAssignments(TEMPLATE), tz: 'Asia/Shanghai' });
  assert.match(card, /✅ \| 起稿 \| Claude \| 12-09 10:00 开始 · 用时 30 分钟 · 3 个提交 \|/);
  assert.match(card, /🔄 \| 二审 \| Gemini \| 12-09 11:30 开始 · 已用 30 分钟 · 0 条意见 · 进行中 \|/);
  assert.match(card, /⏱️ 已进行 2 小时，改稿 1 轮/);
});

test('boardColumnFor / pickOption', () => {
  assert.strictEqual(T.boardColumnFor({ current: '阶段:5-待拍板' }), '待拍板');
  assert.strictEqual(T.boardColumnFor({ current: '阶段:3-改稿' }), '改稿');
  assert.strictEqual(T.boardColumnFor({ current: '阶段:5-待拍板', merged: true }), '完成');
  assert.strictEqual(T.boardColumnFor({ current: '阶段:2-一审', closed: true }), '已关闭');
  const field = { options: [{ id: 'a', name: { raw: '完成' } }, { id: 'b', name: '一审' }] };
  assert.strictEqual(T.pickOption(field, '一审').id, 'b');
  assert.strictEqual(T.pickOption(field, '已关闭').id, 'a');
  assert.strictEqual(T.pickOption(field, '二审'), null);
});

function fakeProjectOctokit({ fields, addFails = false, items = [] }) {
  const calls = [];
  return {
    calls,
    paginate: async (route) => (route.includes('/fields') ? fields : items),
    request: async (route, params) => {
      calls.push([route, params]);
      if (route.startsWith('POST') && route.endsWith('/items')) {
        if (addFails) { const e = new Error('exists'); e.status = 422; throw e; }
        return { data: { id: 900 } };
      }
      if (route.startsWith('POST') && route.endsWith('/fields')) {
        return { data: { id: 77, name: '接力阶段', data_type: 'single_select', options: params.single_select_options.map((o, i) => ({ id: `o${i}`, name: { raw: o.name } })) } };
      }
      return { data: {} };
    },
  };
}
const quietCore = { info() {}, warning() {} };
const PR = { id: 555, number: 7, html_url: 'https://x/pr/7' };

test('syncProject：已有“接力阶段”字段，加入看板并移列', async () => {
  const o = fakeProjectOctokit({ fields: [{ id: 5, name: '接力阶段', data_type: 'single_select', options: [{ id: 'x2', name: { raw: '二审' } }] }] });
  await T.syncProject({ octokit: o, projectOwner: 'QianmoNai', projectNumber: 3, pr: PR, column: '二审', core: quietCore });
  assert.deepStrictEqual(o.calls[0], ['POST /users/QianmoNai/projectsV2/3/items', { type: 'PullRequest', id: 555 }]);
  assert.deepStrictEqual(o.calls[1], ['PATCH /users/QianmoNai/projectsV2/3/items/900', { fields: [{ id: 5, value: 'x2' }] }]);
});

test('syncProject：没有字段时自动创建；PR 已在看板里时复用条目', async () => {
  const o = fakeProjectOctokit({ fields: [{ id: 1, name: 'Status', data_type: 'single_select', options: [{ id: 's', name: 'Todo' }] }],
    addFails: true, items: [{ id: 321, content: { id: 555 } }] });
  await T.syncProject({ octokit: o, projectOwner: 'QianmoNai', projectNumber: 3, pr: PR, column: '一审', core: quietCore });
  assert.strictEqual(o.calls[0][0], 'POST /users/QianmoNai/projectsV2/3/fields');
  assert.deepStrictEqual(o.calls[2], ['PATCH /users/QianmoNai/projectsV2/3/items/321', { fields: [{ id: 77, value: 'o1' }] }]);
});

const A = T.parseAssignments(TEMPLATE); // 一审 Codex，二审 Gemini

test('一审的人重复发结论（评论 + 正式 review），不会被当成二审结论', () => {
  const first = T.decideTransition({ kind: 'comment', currentLabel: '阶段:2-一审', body: '[Codex·审] 通过', actorIsOwner: true, assignments: A });
  assert.strictEqual(first.next, '阶段:4-二审');
  const dup = T.decideTransition({ kind: 'review', currentLabel: '阶段:4-二审', body: '[Codex·审] 通过', reviewState: 'commented', actorIsOwner: true, assignments: A });
  assert.strictEqual(dup, null);
  const gemini = T.decideTransition({ kind: 'review', currentLabel: '阶段:4-二审', body: '[Gemini·审] 通过', reviewState: 'commented', actorIsOwner: true, assignments: A });
  assert.strictEqual(gemini.next, '阶段:5-待拍板');
});

test('写手“完成”也必须来自当前阶段负责人；名字不区分大小写', () => {
  assert.strictEqual(T.decideTransition({ kind: 'comment', currentLabel: '阶段:1-起稿', body: '[Codex·写] 完成', assignments: A }), null);
  assert.strictEqual(T.decideTransition({ kind: 'comment', currentLabel: '阶段:1-起稿', body: '[claude·写] 完成', assignments: A }).next, '阶段:2-一审');
});

test('卡片：没到的阶段不显示用时，被跳过的阶段标“跳过”', () => {
  const at = (m) => new Date(Date.UTC(2026, 11, 9, 3, m)).toISOString();
  // 复现 CAN 分析仪 PR 16：一审 → 二审 → 被误推到待拍板 → 手动改回二审
  const timeline = T.computeTimeline([
    { label: '阶段:1-起稿', at: at(12) }, { label: '阶段:2-一审', at: at(13) }, { label: '阶段:4-二审', at: at(20) },
    { label: '阶段:5-待拍板', at: at(21) }, { label: '阶段:4-二审', at: at(41) },
  ], at(45));
  const card = T.renderCard({ current: '阶段:4-二审', merged: false, closed: false, timeline, commits: 1, reviews: [], comments: [], assignments: A, tz: 'Asia/Shanghai' });
  assert.match(card, /✅ \| 改稿 \| Claude \| 跳过 \|/);
  assert.match(card, /⬜ \| 拍板 \| 你 \|  \|/);
  assert.match(card, /🔄 \| 二审 \| Gemini \| 12-09 11:20 开始 · 已用 5 分钟/);
});
