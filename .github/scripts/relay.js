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

function formatDuration(ms) {
  const min = Math.floor(ms / 60000);
  if (min < 1) return '不到 1 分钟';
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 ? `${h} 小时 ${min % 60} 分` : `${h} 小时`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} 天 ${h % 24} 小时` : `${d} 天`;
}

// 把阶段标签的进入记录整理成：每个阶段第一次进入的时间、累计用时、进入次数。
// entries: [{ label, at }]，endIso：流程结束（合并/关闭）或当前时间。
function computeTimeline(entries, endIso) {
  const sorted = entries.filter((e) => STAGE_LABELS.includes(e.label)).sort((x, y) => new Date(x.at) - new Date(y.at));
  const runs = [];
  for (const e of sorted) {
    if (runs.length && runs[runs.length - 1].label === e.label) continue;
    runs.push(e);
  }
  const firstAt = {};
  const spent = {};
  const visits = {};
  runs.forEach((r, i) => {
    const until = i + 1 < runs.length ? runs[i + 1].at : endIso;
    if (!firstAt[r.label]) firstAt[r.label] = r.at;
    spent[r.label] = (spent[r.label] || 0) + Math.max(0, new Date(until) - new Date(r.at));
    visits[r.label] = (visits[r.label] || 0) + 1;
  });
  const total = runs.length ? Math.max(0, new Date(endIso) - new Date(runs[0].at)) : 0;
  return { firstAt, spent, visits, total };
}

// state: { current, merged, closed, mergedAt, closedAt, timeline, commits, reviews, comments, assignments, tz }
function renderCard(state) {
  const { current, merged, closed, timeline, assignments, tz } = state;
  const cur = stageIndexOf(current);
  const rows = STAGES.map((s, i) => {
    const who = assignments[s.key];
    let icon;
    if (merged) icon = '✅';
    else if (closed) icon = i < cur ? '✅' : i === cur ? '⛔' : '⬜';
    else icon = i < cur ? '✅' : i === cur ? '🔄' : '⬜';

    const parts = [];
    const first = timeline.firstAt[s.label];
    if (icon !== '⬜' && first) parts.push(`${formatTime(first, tz)} 开始`);
    if (s.key === '拍板' && merged) parts.length = 0;
    if (icon === '✅' && timeline.spent[s.label] === undefined && !(s.key === '拍板' && merged)) parts.push('跳过');
    if (icon !== '⬜' && timeline.spent[s.label] !== undefined && !(s.key === '拍板' && merged)) {
      parts.push(`${icon === '🔄' ? '已用' : '用时'} ${formatDuration(timeline.spent[s.label])}`);
    }
    if (s.key === '改稿' && (timeline.visits[s.label] || 0) > 1) parts.push(`共 ${timeline.visits[s.label]} 轮`);
    if (s.key === '起稿' && icon !== '⬜') parts.push(`${state.commits} 个提交`);
    if ((s.key === '一审' || s.key === '二审') && icon !== '⬜') {
      parts.push(`${countReviewNotes(who, state.reviews, state.comments)} 条意见`);
    }
    if (s.key === '拍板' && merged) parts.push(`${formatTime(state.mergedAt, tz)} 已合并`);
    if (icon === '🔄') parts.push('进行中');
    return `| ${icon} | ${s.key} | ${who} | ${parts.join(' · ')} |`;
  });

  const rounds = timeline.visits['阶段:3-改稿'] || 0;
  const summary = [`总用时 ${formatDuration(timeline.total)}`, `改稿 ${rounds} 轮`];
  if (!merged && !closed) summary[0] = `已进行 ${formatDuration(timeline.total)}`;
  let footer = `\n\n⏱️ ${summary.join('，')}`;
  if (closed && !merged) footer += `\n\n⛔ ${formatTime(state.closedAt, tz)} 已关闭，未合并。`;
  if (cur === -1 && !merged && !closed) footer += '\n\n⚠️ 当前没有阶段标签。';
  return [
    CARD_MARKER,
    '### 📋 流程进度',
    '',
    '| | 阶段 | 负责 | 情况 |',
    '|---|---|---|---|',
    ...rows,
  ].join('\n') + footer + '\n\n<sub>这条评论由 relay Action 自动维护，请勿手动编辑。</sub>';
}

// 解析发言的第一行：[名字·写] / [名字·审] 前缀，以及“完成 / 通过 / 需要修改”这类结论。
function parseSignal(body) {
  const first = (body || '').trim().split('\n')[0];
  const m = first.match(/^\[([^\]·]+)·(写|审)\]\s*(.*)$/);
  if (!m) return null;
  const rest = m[3];
  let verdict = null;
  if (/^(完成[:：]?\s*)?(通过|LGTM|approve)/i.test(rest)) verdict = 'pass';
  else if (/^(完成[:：]?\s*)?(需要修改|要求修改|需修改|request changes)/i.test(rest)) verdict = 'change';
  else if (/^完成/.test(rest)) verdict = 'done';
  return { agent: m[1].trim(), role: m[2] === '写' ? 'writer' : 'reviewer', verdict };
}

// 根据事件决定要不要自动换阶段。返回 { next, who } 或 null。
// 输入：kind = 'opened' | 'review' | 'comment'；body；reviewState（仅 review）；actorIsOwner。
const sameAgent = (a, b) => (a || '').trim().toLowerCase() === (b || '').trim().toLowerCase();

// 当前阶段应该由谁发言（读“本轮分工”）。拍板阶段不需要。
function expectedAgent(currentLabel, assignments) {
  const key = { '阶段:1-起稿': '起稿', '阶段:2-一审': '一审', '阶段:3-改稿': '改稿', '阶段:4-二审': '二审' }[currentLabel];
  return key && assignments ? assignments[key] : null;
}

function decideTransition({ kind, currentLabel, body, reviewState, actorIsOwner, assignments }) {
  if (kind === 'opened') return currentLabel ? null : { next: '阶段:1-起稿', who: null };
  if (kind !== 'review' && kind !== 'comment') return null;

  const sig = parseSignal(body);
  // 带前缀的信号必须来自当前阶段的负责人。否则会出现：一审的人重复发一次结论，被当成二审结论。
  const expected = expectedAgent(currentLabel, assignments);
  if (sig && expected && !sameAgent(sig.agent, expected)) return null;

  // 写手宣布完成：起稿 → 一审，改稿 → 二审。
  if (sig && sig.role === 'writer' && sig.verdict === 'done') {
    if (currentLabel === '阶段:1-起稿') return { next: '阶段:2-一审', who: sig.agent };
    if (currentLabel === '阶段:3-改稿') return { next: '阶段:4-二审', who: sig.agent };
    return null;
  }

  if (currentLabel !== '阶段:2-一审' && currentLabel !== '阶段:4-二审') return null;

  // 审稿结论。带 [名字·审] 前缀的一律算数（哪怕是用仓库主人的账号发的）；
  // 没有前缀时，只有非仓库主人提交的正式 review 算数，主人自己的 review 视为拍板动作，不触发。
  let verdict = null;
  let who = null;
  if (sig && sig.role === 'reviewer') {
    who = sig.agent;
    if (kind === 'review' && reviewState === 'approved') verdict = 'pass';
    else if (kind === 'review' && reviewState === 'changes_requested') verdict = 'change';
    else if (sig.verdict === 'pass') verdict = 'pass';
    else if (sig.verdict === 'change' || sig.verdict === 'done') verdict = 'change';
    else if (kind === 'review') verdict = 'change'; // 只留了意见的 review，按需要修改处理
  } else if (!sig && kind === 'review' && !actorIsOwner) {
    verdict = reviewState === 'approved' ? 'pass' : 'change';
  }
  if (!verdict) return null;

  if (currentLabel === '阶段:2-一审') return { next: verdict === 'pass' ? '阶段:4-二审' : '阶段:3-改稿', who, verdict };
  return { next: '阶段:5-待拍板', who, verdict };
}

// ---- GitHub Projects 看板同步 ----
// 用户名下的 Projects 只能用经典 PAT（project 权限）访问，所以单独用 RELAY_PROJECT_TOKEN 建一个客户端。
const BOARD_FIELD_NAMES = ['接力阶段', 'Status', '状态'];
const BOARD_COLUMNS = ['起稿', '一审', '改稿', '二审', '待拍板', '完成', '已关闭'];

function boardColumnFor({ current, merged, closed }) {
  if (merged) return '完成';
  if (closed) return '已关闭';
  const i = stageIndexOf(current);
  if (i === -1) return null;
  return i === 4 ? '待拍板' : STAGES[i].key;
}

function optionName(o) {
  return typeof o.name === 'string' ? o.name : (o.name && (o.name.raw || o.name.html)) || '';
}

// 在看板字段里找到对应列；“已关闭”没有时退回“完成”。
function pickOption(field, column) {
  const opts = field.options || [];
  const find = (n) => opts.find((o) => optionName(o).trim() === n);
  return find(column) || (column === '已关闭' ? find('完成') : null) || null;
}

async function syncProject({ octokit, projectOwner, projectNumber, pr, column, core }) {
  const base = `/users/${projectOwner}/projectsV2/${projectNumber}`;
  const fields = await octokit.paginate(`GET ${base}/fields`, { per_page: 100 });
  let field = null;
  for (const name of BOARD_FIELD_NAMES) {
    field = fields.find((f) => f.name === name && f.data_type === 'single_select' && pickOption(f, column));
    if (field) break;
  }
  if (!field && !fields.some((f) => f.name === '接力阶段')) {
    const { data } = await octokit.request(`POST ${base}/fields`, {
      name: '接力阶段',
      data_type: 'single_select',
      single_select_options: BOARD_COLUMNS.map((name, i) => ({
        name, color: ['GRAY', 'YELLOW', 'ORANGE', 'PURPLE', 'BLUE', 'GREEN', 'RED'][i], description: '',
      })),
    });
    field = data;
    core.info('看板里还没有“接力阶段”字段，已自动创建。');
  }
  const option = field && pickOption(field, column);
  if (!option) {
    core.warning(`看板里找不到名为“${column}”的列，请在“接力阶段”或 Status 字段里加上这个选项。`);
    return;
  }

  // 加入看板（已在看板里时再查出原来的条目）。
  let itemId = null;
  try {
    const { data } = await octokit.request(`POST ${base}/items`, { type: 'PullRequest', id: pr.id });
    itemId = data.id;
  } catch (e) {
    const items = await octokit.paginate(`GET ${base}/items`, { per_page: 100 });
    const hit = items.find((it) => it.content && (it.content.id === pr.id || it.content.html_url === pr.html_url));
    if (!hit) throw e;
    itemId = hit.id;
  }
  await octokit.request(`PATCH ${base}/items/${itemId}`, { fields: [{ id: field.id, value: option.id }] });
  core.info(`看板已更新：PR #${pr.number} → ${column}`);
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

async function run({ github, context, core, env = process.env, getOctokit }) {
  const { owner, repo } = context.repo;
  const payload = context.payload;
  const number = payload.pull_request ? payload.pull_request.number : payload.issue.number;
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
  const comment = context.eventName === 'issue_comment' ? payload.comment : null;
  let kind = null;
  if (context.eventName === 'pull_request' && (payload.action === 'opened' || payload.action === 'reopened')) kind = 'opened';
  if (context.eventName === 'pull_request_review' && payload.action === 'submitted') kind = 'review';
  if (comment && payload.action === 'created') kind = 'comment';
  const actor = (review || comment || {}).user;
  const assignments = parseAssignments(pr.body);
  const decision = decideTransition({
    assignments,
    kind,
    currentLabel,
    body: (review || comment || {}).body,
    reviewState: review && review.state,
    actorIsOwner: !!actor && actor.login === owner,
  });
  if (decision && decision.next !== currentLabel) {
    const next = decision.next;
    for (const old of current) {
      await github.rest.issues.removeLabel({ owner, repo, issue_number: number, name: old }).catch(() => {});
    }
    await github.rest.issues.addLabels({ owner, repo, issue_number: number, labels: [next] });
    current = [next];
    notifyLabel = next;
    const by = decision.who || (actor && actor.login);
    if (kind === 'opened') summary = '新 PR 已开出';
    else if (decision.verdict) summary = `${by} 审完：${decision.verdict === 'pass' ? '通过' : '需要修改'}`;
    else summary = `${by} 表示已完成`;
  }

  // 3. 收集卡片需要的数据。
  const [events, reviews, comments, commits] = await Promise.all([
    github.paginate(github.rest.issues.listEvents, { owner, repo, issue_number: number, per_page: 100 }),
    github.paginate(github.rest.pulls.listReviews, { owner, repo, pull_number: number, per_page: 100 }),
    github.paginate(github.rest.issues.listComments, { owner, repo, issue_number: number, per_page: 100 }),
    github.paginate(github.rest.pulls.listCommits, { owner, repo, pull_number: number, per_page: 100 }),
  ]);
  const now = new Date().toISOString();
  const entries = events
    .filter((e) => e.event === 'labeled' && STAGE_LABELS.includes(e.label.name))
    .map((e) => ({ label: e.label.name, at: e.created_at }));
  // 这次运行刚加的标签，事件列表里可能还查不到。
  const latest = current[current.length - 1];
  if (latest && (!entries.length || entries[entries.length - 1].label !== latest)) entries.push({ label: latest, at: now });
  if (!entries.some((e) => e.label === '阶段:1-起稿')) entries.unshift({ label: '阶段:1-起稿', at: pr.created_at });

  const merged = !!pr.merged_at;
  const closed = pr.state === 'closed';
  const timeline = computeTimeline(entries, pr.merged_at || pr.closed_at || now);
  const body = renderCard({
    current: current[current.length - 1] || null,
    merged, closed,
    mergedAt: pr.merged_at, closedAt: pr.closed_at,
    timeline, commits: commits.length, reviews, comments, assignments, tz,
  });

  // 4. 更新或创建置顶卡片（同一条评论反复编辑）。
  const card = comments.find((c) => (c.body || '').startsWith(CARD_MARKER));
  if (card) {
    if (card.body !== body) await github.rest.issues.updateComment({ owner, repo, comment_id: card.id, body });
  } else {
    await github.rest.issues.createComment({ owner, repo, issue_number: number, body });
  }

  // 5. 同步 Projects 看板（配置了 RELAY_PROJECT_TOKEN 和 RELAY_PROJECT_NUMBER 才做，失败不影响其他步骤）。
  if (env.RELAY_PROJECT_TOKEN && env.RELAY_PROJECT_NUMBER && getOctokit) {
    const column = boardColumnFor({ current: current[current.length - 1] || null, merged, closed });
    if (column) {
      try {
        await syncProject({
          octokit: getOctokit(env.RELAY_PROJECT_TOKEN),
          projectOwner: env.RELAY_PROJECT_OWNER || owner,
          projectNumber: env.RELAY_PROJECT_NUMBER,
          pr, column, core,
        });
      } catch (e) {
        core.warning(`看板同步失败：${e.status || ''} ${e.message}`);
      }
    }
  }

  // 6. 推送。
  const finished = context.eventName === 'pull_request' && payload.action === 'closed';
  if (notifyLabel || finished) {
    const text = buildMessage({ pr, newLabel: notifyLabel, merged, closed: finished && !merged, assignments, summary });
    await sendTelegram(text, { token: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID, core });
  }
}

module.exports = run;
module.exports._test = { boardColumnFor, pickOption, syncProject, computeTimeline, formatDuration, parseSignal, parseAssignments, renderCard, decideTransition, buildMessage, formatTime, sendTelegram, CARD_MARKER };
