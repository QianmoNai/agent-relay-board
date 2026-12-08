// 接力流程的核心逻辑：自动换阶段、维护置顶进度卡片、推送 Telegram。
// 由 .github/workflows/relay.yml 通过 actions/github-script 调用。

const CARD_MARKER = '<!-- relay-progress-card -->';

const STAGES = [
  { key: '起稿', label: '阶段:1-起稿', fallback: 'Claude' },
  { key: '一审', label: '阶段:2-一审', fallback: 'Codex' },
  { key: '改稿', label: '阶段:3-改稿', fallback: 'Claude' },
  { key: '二审', label: '阶段:4-二审', fallback: 'Gemini' },
  { key: '拍板', label: '阶段:5-待拍板', fallback: '你' },
];
const STAGE_LABELS = STAGES.map((s) => s.label);

function stageIndexOf(label) {
  return STAGE_LABELS.indexOf(label);
}

// 从 PR 描述里的“本轮分工”表格读出每个阶段的负责方，读不到就用默认值。
function parseAssignments(body) {
  const result = {};
  for (const s of STAGES) result[s.key] = s.fallback;
  for (const line of (body || '').split('\n')) {
    const m = line.match(/^\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*$/);
    if (!m) continue;
    const stage = STAGES.find((s) => m[1].includes(s.key));
    if (stage && m[2] && !/^-+$/.test(m[2]) && m[2] !== '负责方') {
      result[stage.key] = m[2] === '仓库主人' ? '你' : m[2];
    }
  }
  return result;
}

function formatTime(iso, tz) {
  if (!iso) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(iso));
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

// 某个审稿方留下的意见数：带 [名字·审] 前缀的 review 和评论。
function countReviewNotes(agent, reviews, comments) {
  const prefix = `[${agent}·审]`;
  const hit = (b) => (b || '').trim().startsWith(prefix);
  return reviews.filter((r) => hit(r.body)).length + comments.filter((c) => hit(c.body)).length;
}

// state: { current, merged, closed, mergedAt, closedAt, enteredAt: {label: iso}, commits, reviews, comments, assignments, tz }
function renderCard(state) {
  const { current, merged, closed, enteredAt, assignments, tz } = state;
  const cur = stageIndexOf(current);
  const rows = STAGES.map((s, i) => {
    const who = assignments[s.key];
    let icon;
    let detail = '';
    if (merged) icon = '✅';
    else if (closed) icon = i < cur ? '✅' : i === cur ? '⛔' : '⬜';
    else icon = i < cur ? '✅' : i === cur ? '🔄' : '⬜';

    if (icon !== '⬜') {
      const t = formatTime(enteredAt[s.label], tz);
      if (t) detail = `${t} 开始`;
    }
    if (s.key === '起稿' && icon !== '⬜') detail += `${detail ? '，' : ''}共 ${state.commits} 个提交`;
    if ((s.key === '一审' || s.key === '二审') && icon !== '⬜') {
      const n = countReviewNotes(who, state.reviews, state.comments);
      detail += `${detail ? '，' : ''}${n} 条意见`;
    }
    if (icon === '🔄') detail += `${detail ? '，' : ''}进行中`;
    if (s.key === '拍板' && merged) detail = `${formatTime(state.mergedAt, tz)} 已合并`;
    return `| ${icon} | ${s.key} | ${who} | ${detail} |`;
  });
  let footer = '';
  if (closed && !merged) footer = `\n\n⛔ ${formatTime(state.closedAt, tz)} 已关闭，未合并。`;
  if (cur === -1 && !merged && !closed) footer = '\n\n⚠️ 当前没有阶段标签。';
  return [
    CARD_MARKER,
    '### 📋 流程进度',
    '',
    '| | 阶段 | 负责 | 情况 |',
    '|---|---|---|---|',
    ...rows,
  ].join('\n') + footer + '\n\n<sub>这条评论由 relay Action 自动维护，请勿手动编辑。</sub>';
}

// 根据事件决定要不要自动换阶段。返回新标签或 null。
function decideTransition({ eventName, action, currentLabel, reviewState, reviewerIsOwner }) {
  if (eventName === 'pull_request' && (action === 'opened' || action === 'reopened') && !currentLabel) {
    return '阶段:1-起稿';
  }
  if (eventName === 'pull_request_review' && action === 'submitted' && !reviewerIsOwner) {
    if (currentLabel === '阶段:2-一审') {
      return reviewState === 'approved' ? '阶段:4-二审' : '阶段:3-改稿';
    }
    if (currentLabel === '阶段:4-二审') return '阶段:5-待拍板';
  }
  return null;
}

async function sendTelegram(text, { token, chatId, fetchImpl = fetch, core }) {
  if (!token || !chatId) {
    core.info('没有配置 TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID，跳过推送。');
    return;
  }
  const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
  });
  if (!res.ok) core.warning(`Telegram 推送失败：HTTP ${res.status} ${await res.text()}`);
}

function buildMessage({ pr, newLabel, merged, closed, assignments, summary }) {
  const head = `PR #${pr.number}「${pr.title}」`;
  let line;
  if (merged) line = `✅ ${head} 已合并`;
  else if (closed) line = `⛔ ${head} 已关闭`;
  else {
    const stage = STAGES[stageIndexOf(newLabel)];
    line = `🔄 ${head} 进入${stage.key}（${assignments[stage.key]}）`;
  }
  return [line, summary, pr.html_url].filter(Boolean).join('\n');
}

async function run({ github, context, core, env = process.env }) {
  const { owner, repo } = context.repo;
  const payload = context.payload;
  const number = payload.pull_request.number;
  const tz = env.RELAY_TZ || 'Asia/Shanghai';

  const { data: pr } = await github.rest.pulls.get({ owner, repo, pull_number: number });
  const labels = pr.labels.map((l) => l.name);
  let current = labels.filter((l) => STAGE_LABELS.includes(l));

  let notifyLabel = null;
  let summary = '';

  // 1. 手动加了一个阶段标签：清掉其他阶段标签，并推送。
  if (context.eventName === 'pull_request' && payload.action === 'labeled' && STAGE_LABELS.includes(payload.label.name)) {
    for (const old of current.filter((l) => l !== payload.label.name)) {
      await github.rest.issues.removeLabel({ owner, repo, issue_number: number, name: old }).catch(() => {});
    }
    current = [payload.label.name];
    notifyLabel = payload.label.name;
    summary = `由 ${payload.sender.login} 手动切换`;
  }

  // 2. 自动换阶段。用 GITHUB_TOKEN 改的标签不会再触发新的 workflow，所以卡片和推送在这里一起做。
  const currentLabel = current.length ? current[current.length - 1] : null;
  const review = payload.review;
  const next = decideTransition({
    eventName: context.eventName,
    action: payload.action,
    currentLabel,
    reviewState: review && review.state,
    reviewerIsOwner: review && review.user.login === owner,
  });
  if (next && next !== currentLabel) {
    for (const old of current) {
      await github.rest.issues.removeLabel({ owner, repo, issue_number: number, name: old }).catch(() => {});
    }
    await github.rest.issues.addLabels({ owner, repo, issue_number: number, labels: [next] });
    current = [next];
    notifyLabel = next;
    if (review) {
      const stateText = { approved: '通过', changes_requested: '要求修改', commented: '留了意见' }[review.state] || review.state;
      summary = `${review.user.login} 提交了审查：${stateText}`;
    } else {
      summary = '新 PR 已开出';
    }
  }

  // 3. 收集卡片需要的数据。
  const [events, reviews, comments, commits] = await Promise.all([
    github.paginate(github.rest.issues.listEvents, { owner, repo, issue_number: number, per_page: 100 }),
    github.paginate(github.rest.pulls.listReviews, { owner, repo, pull_number: number, per_page: 100 }),
    github.paginate(github.rest.issues.listComments, { owner, repo, issue_number: number, per_page: 100 }),
    github.paginate(github.rest.pulls.listCommits, { owner, repo, pull_number: number, per_page: 100 }),
  ]);
  const enteredAt = {};
  for (const e of events) {
    if (e.event === 'labeled' && STAGE_LABELS.includes(e.label.name)) enteredAt[e.label.name] = e.created_at;
  }
  const now = new Date().toISOString();
  for (const l of current) if (!enteredAt[l]) enteredAt[l] = now;
  if (!enteredAt['阶段:1-起稿']) enteredAt['阶段:1-起稿'] = pr.created_at;

  const merged = !!pr.merged_at;
  const closed = pr.state === 'closed';
  const assignments = parseAssignments(pr.body);
  const body = renderCard({
    current: current[current.length - 1] || null,
    merged, closed,
    mergedAt: pr.merged_at, closedAt: pr.closed_at,
    enteredAt, commits: commits.length, reviews, comments, assignments, tz,
  });

  // 4. 更新或创建置顶卡片（同一条评论反复编辑）。
  const card = comments.find((c) => (c.body || '').startsWith(CARD_MARKER));
  if (card) {
    if (card.body !== body) await github.rest.issues.updateComment({ owner, repo, comment_id: card.id, body });
  } else {
    await github.rest.issues.createComment({ owner, repo, issue_number: number, body });
  }

  // 5. 推送。
  const finished = context.eventName === 'pull_request' && payload.action === 'closed';
  if (notifyLabel || finished) {
    const text = buildMessage({ pr, newLabel: notifyLabel, merged, closed: finished && !merged, assignments, summary });
    await sendTelegram(text, { token: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID, core });
  }
}

module.exports = run;
module.exports._test = { parseAssignments, renderCard, decideTransition, buildMessage, formatTime, sendTelegram, CARD_MARKER };
