const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const run = require('../.github/scripts/relay.js');
const T = run._test;
const TEMPLATE = fs.readFileSync(path.join(__dirname, '../.github/pull_request_template.md'), 'utf8');

test('parseAssignments：只做展示，默认任意 AI', () => {
  assert.deepStrictEqual(T.parseAssignments(TEMPLATE), { 起稿: '任意 AI', 审稿: '任意 AI', 改稿: '任意 AI' });
  assert.strictEqual(T.parseAssignments('| 审稿 | Codex / Gemini |').审稿, 'Codex / Gemini');
  assert.strictEqual(T.parseAssignments('').改稿, '任意 AI');
});

test('formatTime / formatDuration', () => {
  assert.strictEqual(T.formatTime('2026-12-09T02:02:00Z', 'Asia/Shanghai'), '12-09 10:02');
  assert.strictEqual(T.formatDuration(20 * 1000), '不到 1 分钟');
  assert.strictEqual(T.formatDuration(80 * 60000), '1 小时 20 分');
  assert.strictEqual(T.formatDuration(26 * 3600000), '1 天 2 小时');
});

test('parseSignal 识别前缀和结论', () => {
  assert.deepStrictEqual(T.parseSignal('[Claude·写] 完成\n细节'), { agent: 'Claude', role: 'writer', verdict: 'done' });
  assert.strictEqual(T.parseSignal('[Codex·审] 通过').verdict, 'pass');
  assert.strictEqual(T.parseSignal('[Codex·审] 完成：需要修改').verdict, 'change');
  assert.strictEqual(T.parseSignal('[Gemini·审] 第 3 行有问题').verdict, null);
  assert.strictEqual(T.parseSignal('普通评论'), null);
});

const A = T.parseAssignments(TEMPLATE);
const d = (o) => T.decideTransition({ actorIsOwner: true, ...o });

test('完整循环：起稿 → 审稿 → 改稿 → 审稿 → 待拍板', () => {
  assert.strictEqual(d({ kind: 'opened', currentLabel: null }).next, '阶段:1-起稿');
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:1-起稿', body: '[Claude·写] 完成' }).next, '阶段:2-审稿');
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:2-审稿', body: '[Codex·审] 需要修改' }).next, '阶段:3-改稿');
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:3-改稿', body: '[Claude·写] 完成' }).next, '阶段:2-审稿');
  assert.strictEqual(d({ kind: 'review', currentLabel: '阶段:2-审稿', body: '[Gemini·审] 需要修改', reviewState: 'commented' }).next, '阶段:3-改稿');
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:3-改稿', body: '[Claude·写] 完成' }).next, '阶段:2-审稿');
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:2-审稿', body: '[Gemini·审] 通过' }).next, '阶段:4-待拍板');
});

test('任何 AI 都能起稿、审稿、改稿', () => {
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:1-起稿', body: '[Codex·写] 完成' }).next, '阶段:2-审稿');
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:2-审稿', body: '[Claude·审] 需要修改', lastWriter: 'Codex' }).next, '阶段:3-改稿');
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:3-改稿', body: '[Gemini·写] 完成' }).next, '阶段:2-审稿');
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:2-审稿', body: '[DeepSeek·审] 通过', lastWriter: 'Gemini' }).next, '阶段:4-待拍板');
});

test('关掉自审时，不能审自己刚写完的稿（不区分大小写）', () => {
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:2-审稿', body: '[Claude·审] 通过', lastWriter: 'claude' }), null);
  assert.strictEqual(d({ kind: 'review', currentLabel: '阶段:2-审稿', body: '[Claude·审] 需要修改', reviewState: 'commented', lastWriter: 'Claude' }), null);
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:2-审稿', body: '[Codex·审] 通过', lastWriter: 'Claude' }).next, '阶段:4-待拍板');
});

test('待拍板：重复的“通过”不动；再有人提“需要修改”就回到改稿', () => {
  assert.strictEqual(d({ kind: 'review', currentLabel: '阶段:4-待拍板', body: '[Codex·审] 通过', reviewState: 'commented' }), null);
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:4-待拍板', body: '[Gemini·审] 需要修改' }).next, '阶段:3-改稿');
});

test('没有结论的逐条意见、写手在审稿阶段说完成，都不换阶段', () => {
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:2-审稿', body: '[Codex·审] 第 3 行有问题' }), null);
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:2-审稿', body: '[Claude·写] 完成' }), null);
});

test('没有前缀：别人的正式 review 算数，主人自己的不算', () => {
  assert.strictEqual(d({ kind: 'review', currentLabel: '阶段:2-审稿', body: '', reviewState: 'approved', actorIsOwner: false }).next, '阶段:4-待拍板');
  assert.strictEqual(d({ kind: 'review', currentLabel: '阶段:2-审稿', body: 'LGTM', reviewState: 'approved' }), null);
});

test('旧版标签自动换算', () => {
  assert.strictEqual(T.normalizeLabel('阶段:4-二审'), '阶段:2-审稿');
  assert.strictEqual(T.normalizeLabel('阶段:5-待拍板'), '阶段:4-待拍板');
  assert.strictEqual(d({ kind: 'comment', currentLabel: '阶段:4-二审', body: '[Gemini·审] 通过' }).next, '阶段:4-待拍板');
});

const at = (m) => new Date(Date.UTC(2026, 11, 9, 2, m)).toISOString();

test('卡片：按轮次列出每段经历、谁审的、结论和用时', () => {
  const runs = T.computeRuns([
    { label: '阶段:1-起稿', at: at(0) }, { label: '阶段:2-审稿', at: at(30) },
    { label: '阶段:3-改稿', at: at(45) }, { label: '阶段:2-审稿', at: at(75) },
  ], at(90));
  const signals = [
    { at: at(29), sig: T.parseSignal('[Claude·写] 完成'), kind: 'comment' },
    { at: at(40), sig: T.parseSignal('[Codex·审] 第 1 行'), kind: 'comment' },
    { at: at(44), sig: T.parseSignal('[Codex·审] 需要修改'), kind: 'comment' },
    { at: at(74), sig: T.parseSignal('[Claude·写] 完成'), kind: 'comment' },
    { at: at(80), sig: T.parseSignal('[Gemini·审] 第 2 行'), kind: 'comment' },
  ];
  const card = T.renderCard({ current: '阶段:2-审稿', merged: false, closed: false, runs, signals, commits: 3, assignments: A, tz: 'Asia/Shanghai' });
  assert.match(card, /🔄 当前：审稿（任意 AI）/);
  assert.match(card, /\| ✅ \| 1 \| 起稿 \| Claude \| 12-09 10:00 \| 30 分钟 \| 完成 · 3 个提交 \|/);
  assert.match(card, /\| ✅ \| 1 \| 审稿 \| Codex \| 12-09 10:30 \| 15 分钟 \| 需要修改（2 条意见） \|/);
  assert.match(card, /\| ✅ \| 2 \| 改稿 \| Claude \| 12-09 10:45 \| 30 分钟 \| 完成 \|/);
  assert.match(card, /\| 🔄 \| 2 \| 审稿 \| 任意 AI \| 12-09 11:15 \| 已用 15 分钟 \| 进行中 \|/);
  assert.match(card, /⏱️ 已进行 1 小时 30 分，审稿 2 次，改稿 1 轮/);
});

test('卡片：默认允许自己审自己，结论照常计入', () => {
  const runs = T.computeRuns([{ label: '阶段:1-起稿', at: at(0) }, { label: '阶段:2-审稿', at: at(10) }], at(20));
  const signals = [
    { at: at(9), sig: T.parseSignal('[Claude·写] 完成'), kind: 'comment' },
    { at: at(12), sig: T.parseSignal('[Claude·审] 通过'), kind: 'comment' },
  ];
  const card = T.renderCard({ current: '阶段:2-审稿', merged: false, closed: false, runs, signals, commits: 1, assignments: A, tz: 'Asia/Shanghai' });
  assert.match(card, /\| 🔄 \| 1 \| 审稿 \| Claude \| .* \| 通过（1 条意见） · 进行中 \|/);
});

test('卡片：关掉自审时，自己审自己的发言不计入结论', () => {
  const runs = T.computeRuns([{ label: '阶段:1-起稿', at: at(0) }, { label: '阶段:2-审稿', at: at(10) }], at(20));
  const signals = [
    { at: at(9), sig: T.parseSignal('[Claude·写] 完成'), kind: 'comment' },
    { at: at(12), sig: T.parseSignal('[Claude·审] 通过'), kind: 'comment' },
  ];
  const card = T.renderCard({ current: '阶段:2-审稿', merged: false, closed: false, runs, signals, commits: 1, assignments: A, tz: 'Asia/Shanghai', allowSelfReview: false });
  assert.match(card, /\| 🔄 \| 1 \| 审稿 \| 任意 AI \| .* \| 进行中 \|/);
});

test('卡片：待拍板和合并', () => {
  const runs = T.computeRuns([{ label: '阶段:1-起稿', at: at(0) }, { label: '阶段:2-审稿', at: at(10) }, { label: '阶段:4-待拍板', at: at(20) }], at(30));
  const signals = [{ at: at(19), sig: T.parseSignal('[Gemini·审] 通过'), kind: 'comment' }];
  const waiting = T.renderCard({ current: '阶段:4-待拍板', merged: false, closed: false, runs, signals, commits: 1, assignments: A, tz: 'Asia/Shanghai' });
  assert.match(waiting, /🔄 当前：待拍板（你）/);
  assert.match(waiting, /审稿 \| Gemini \| .* \| 通过（1 条意见） \|/);
  assert.match(waiting, /待拍板 \| 你 \| .* \| 等你决定 · 进行中 \|/);
  const done = T.renderCard({ current: '阶段:4-待拍板', merged: true, mergedAt: at(30), closed: true, runs, signals, commits: 1, assignments: A, tz: 'Asia/Shanghai' });
  assert.match(done, /✅ 12-09 10:30 已合并/);
  assert.match(done, /待拍板 .* \| 已合并 \|/);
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
      core: { info() {}, warning() {} }, env: { TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: 'c', ...(extra.env || {}) } });
  } finally { global.fetch = prev; }
  return { calls, messages };
}

test('完整流程：评论“完成”进入审稿、更新卡片、推送', async () => {
  const { calls, messages } = await simulate('issue_comment',
    { action: 'created', issue: { number: 42, pull_request: {} }, comment: { body: '[Claude·写] 完成', user: { login: 'QianmoNai' } } },
    ['阶段:1-起稿']);
  assert.deepStrictEqual(calls.slice(0, 2), [['remove', '阶段:1-起稿'], ['add', '阶段:2-审稿']]);
  assert.strictEqual(calls[2][0], 'create');
  assert.match(calls[2][1], /🔄 当前：审稿（任意 AI）/);
  assert.match(messages[0], /进入审稿（任意 AI）\nClaude 表示已完成/);
});

test('完整流程：审稿通过时推送“等你决定合并”', async () => {
  const { messages } = await simulate('issue_comment',
    { action: 'created', issue: { number: 42, pull_request: {} }, comment: { body: '[Gemini·审] 通过', user: { login: 'QianmoNai' } } },
    ['阶段:2-审稿']);
  assert.match(messages[0], /🟢 PR #42「加登录页」 审稿通过，等你决定合并\nGemini 审完：通过/);
});

test('完整流程：普通评论只刷新卡片，不推送', async () => {
  const { calls, messages } = await simulate('issue_comment',
    { action: 'created', issue: { number: 42, pull_request: {} }, comment: { body: '看起来不错', user: { login: 'x' } } },
    ['阶段:2-审稿'], { comments: [{ id: 1, body: T.CARD_MARKER + '\nold' }] });
  assert.deepStrictEqual(calls.map((c) => c[0]), ['update']);
  assert.strictEqual(messages.length, 0);
});

test('完整流程：合并时推送', async () => {
  const { messages } = await simulate('pull_request', { action: 'closed', pull_request: { number: 42 }, sender: { login: 'QianmoNai' } },
    ['阶段:4-待拍板'], { state: 'closed', merged_at: '2026-12-09T08:00:00Z' });
  assert.match(messages[0], /✅ PR #42「加登录页」 已合并/);
});

test('boardColumnFor / pickOption', () => {
  assert.strictEqual(T.boardColumnFor({ current: '阶段:4-待拍板' }), '待拍板');
  assert.strictEqual(T.boardColumnFor({ current: '阶段:2-审稿' }), '审稿');
  assert.strictEqual(T.boardColumnFor({ current: '阶段:4-二审' }), '审稿');
  assert.strictEqual(T.boardColumnFor({ current: '阶段:4-待拍板', merged: true }), '完成');
  assert.strictEqual(T.boardColumnFor({ current: '阶段:2-审稿', closed: true }), '已关闭');
  const field = { options: [{ id: 'a', name: { raw: '完成' } }, { id: 'b', name: '审稿' }] };
  assert.strictEqual(T.pickOption(field, '审稿').id, 'b');
  assert.strictEqual(T.pickOption(field, '已关闭').id, 'a');
  assert.strictEqual(T.pickOption(field, '改稿'), null);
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
  const o = fakeProjectOctokit({ fields: [{ id: 5, name: '接力阶段', data_type: 'single_select', options: [{ id: 'x2', name: { raw: '审稿' } }] }] });
  await T.syncProject({ octokit: o, projectOwner: 'QianmoNai', projectNumber: 3, pr: PR, column: '审稿', core: quietCore });
  assert.deepStrictEqual(o.calls[0], ['POST /users/QianmoNai/projectsV2/3/items', { type: 'PullRequest', id: 555 }]);
  assert.deepStrictEqual(o.calls[1], ['PATCH /users/QianmoNai/projectsV2/3/items/900', { fields: [{ id: 5, value: 'x2' }] }]);
});

test('syncProject：没有字段时自动创建；PR 已在看板里时复用条目', async () => {
  const o = fakeProjectOctokit({ fields: [{ id: 1, name: 'Status', data_type: 'single_select', options: [{ id: 's', name: 'Todo' }] }],
    addFails: true, items: [{ id: 321, content: { id: 555 } }] });
  await T.syncProject({ octokit: o, projectOwner: 'QianmoNai', projectNumber: 3, pr: PR, column: '审稿', core: quietCore });
  assert.strictEqual(o.calls[0][0], 'POST /users/QianmoNai/projectsV2/3/fields');
  assert.deepStrictEqual(o.calls[2], ['PATCH /users/QianmoNai/projectsV2/3/items/321', { fields: [{ id: 77, value: 'o1' }] }]);
});

const SELF_REVIEW = {
  payload: { action: 'created', issue: { number: 42, pull_request: {} }, comment: { id: 99, body: '[Claude·审] 通过', user: { login: 'QianmoNai' } } },
  comments: [{ id: 5, created_at: '2026-12-09T02:10:00Z', body: '[Claude·写] 完成' }, { id: 99, created_at: '2026-12-09T02:20:00Z', body: '[Claude·审] 通过' }],
};

test('完整流程：默认允许写手说完成后自己发审稿结论，进入待拍板', async () => {
  const { calls } = await simulate('issue_comment', SELF_REVIEW.payload, ['阶段:2-审稿'], { comments: SELF_REVIEW.comments });
  assert.ok(calls.some((c) => c[0] === 'add' && c[1] === '阶段:4-待拍板'));
});

test('完整流程：allow-self-review 为 false 时，写手自己发审稿结论不换阶段', async () => {
  const { calls, messages } = await simulate('issue_comment', SELF_REVIEW.payload, ['阶段:2-审稿'],
    { comments: SELF_REVIEW.comments, env: { RELAY_ALLOW_SELF_REVIEW: 'false' } });
  assert.ok(!calls.some((c) => c[0] === 'add'));
  assert.strictEqual(messages.length, 0);
});
