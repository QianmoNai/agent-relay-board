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
