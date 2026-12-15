// 接力流程的核心逻辑：自动换阶段、维护置顶进度卡片、推送 Telegram。
// 由 .github/workflows/relay.yml 通过 actions/github-script 调用。

const CARD_MARKER = '<!-- relay-progress-card -->';

// 循环流程：起稿 → 审稿 ⇄ 改稿 → …，直到仓库主人合并。
// 审稿通过时停在“待拍板”；任何审稿人再提“需要修改”会回到改稿。
const STAGES = [
  { key: '起稿', label: '阶段:1-起稿', role: 'writer' },
  { key: '审稿', label: '阶段:2-审稿', role: 'reviewer' },
  { key: '改稿', label: '阶段:3-改稿', role: 'writer' },
  { key: '待拍板', label: '阶段:4-待拍板', role: 'reviewer' },
];
const STAGE_LABELS = STAGES.map((s) => s.label);
// 旧版五阶段标签，读历史记录时换算成新标签。
const LEGACY_LABELS = { '阶段:2-一审': '阶段:2-审稿', '阶段:4-二审': '阶段:2-审稿', '阶段:5-待拍板': '阶段:4-待拍板' };
const normalizeLabel = (l) => LEGACY_LABELS[l] || l;
const isStageLabel = (l) => STAGE_LABELS.includes(normalizeLabel(l));
const stageOf = (label) => STAGES.find((s) => s.label === normalizeLabel(label)) || null;

// 分工表只用来显示“谁负责”，不限制谁能发言：任何 AI 都可以起稿、审稿、改稿。
const ANY_AI = '任意 AI';
const DEFAULT_ASSIGNMENTS = { 起稿: ANY_AI, 审稿: ANY_AI, 改稿: ANY_AI };

// 从 PR 描述里的“本轮分工”表格读出各阶段写的人（只做展示），读不到就是“任意 AI”。
function parseAssignments(body) {
  const result = { ...DEFAULT_ASSIGNMENTS };
  for (const line of (body || '').split('\n')) {
    const m = line.match(/^\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*$/);
    if (!m || /^-+$/.test(m[2]) || m[2] === '负责方') continue;
    const key = ['起稿', '审稿', '改稿'].find((k) => m[1].includes(k));
    if (key) result[key] = m[2];
  }
  return result;
}

const sameAgent = (a, b) => (a || '').trim().toLowerCase() === (b || '').trim().toLowerCase();
const whoFor = (stage, assignments) => (stage.key === '待拍板' ? '你' : (assignments || DEFAULT_ASSIGNMENTS)[stage.key] || ANY_AI);

function formatTime(iso, tz) {
  if (!iso) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(iso));
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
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

// 审稿结论：正式 review 的 Approve / Request changes 优先，其次看文字。
function reviewVerdict({ sig, kind, reviewState }) {
  if (kind === 'review' && reviewState === 'approved') return 'pass';
  if (kind === 'review' && reviewState === 'changes_requested') return 'change';
  if (sig && sig.verdict === 'pass') return 'pass';
  if (sig && (sig.verdict === 'change' || sig.verdict === 'done')) return 'change';
  if (kind === 'review') return 'change'; // 只留了意见的 review，按需要修改处理
  return null;
}

// 根据事件决定要不要自动换阶段。返回 { next, who, verdict } 或 null。
// kind = 'opened' | 'review' | 'comment'；lastWriter = 最近一次说“完成”的写手。
// 默认允许自己审自己；只有关掉 allow-self-review 时才传 lastWriter，忽略写手自己的审稿结论。
function decideTransition({ kind, currentLabel, body, reviewState, actorIsOwner, lastWriter }) {
  if (kind === 'opened') return currentLabel ? null : { next: '阶段:1-起稿', who: null };
  if (kind !== 'review' && kind !== 'comment') return null;
  const cur = normalizeLabel(currentLabel);
  const sig = parseSignal(body);

  // 任何 AI 写完都可以：起稿 / 改稿 → 审稿。
  if (sig && sig.role === 'writer') {
    if (sig.verdict !== 'done') return null;
    if (cur === '阶段:1-起稿' || cur === '阶段:3-改稿') return { next: '阶段:2-审稿', who: sig.agent };
    return null;
  }

  // 审稿结论：审稿中 → 通过进待拍板 / 需要修改进改稿；待拍板时再有人提“需要修改”也回到改稿。
  if (cur !== '阶段:2-审稿' && cur !== '阶段:4-待拍板') return null;
  let who = null;
  if (sig && sig.role === 'reviewer') {
    if (lastWriter && sameAgent(sig.agent, lastWriter)) return null; // 关掉自审时：不能审自己刚写完的稿
    who = sig.agent;
  } else if (sig || kind !== 'review' || actorIsOwner) {
    return null; // 没有前缀时，只认别人（如审稿机器人）提交的正式 review，主人自己的不算
  }
  const verdict = reviewVerdict({ sig, kind, reviewState });
  if (!verdict) return null;
  if (cur === '阶段:2-审稿') return { next: verdict === 'pass' ? '阶段:4-待拍板' : '阶段:3-改稿', who, verdict };
  return verdict === 'change' ? { next: '阶段:3-改稿', who, verdict } : null;
}

// 把阶段标签记录整理成一段段“经历”：[{ label, at, until }]，连续相同的合并。
function computeRuns(entries, endIso) {
  const sorted = entries
    .map((e) => ({ label: normalizeLabel(e.label), at: e.at }))
    .filter((e) => STAGE_LABELS.includes(e.label))
    .sort((x, y) => new Date(x.at) - new Date(y.at));
  const runs = [];
  for (const e of sorted) {
    if (runs.length && runs[runs.length - 1].label === e.label) continue;
    runs.push({ ...e });
  }
  runs.forEach((r, i) => { r.until = i + 1 < runs.length ? runs[i + 1].at : endIso; });
  return runs;
}

// signals: [{ at, sig, kind, reviewState }]，所有带前缀的评论和 review。
// 每段审稿经历里：结论 = 段内最后一条审稿人结论；意见数 = 段内该审稿人带前缀的发言数。
function describeRun(run, signals, assignments, lastWriterBefore) {
  const t = (iso) => new Date(iso).getTime();
  const inRun = signals.filter((x) => t(x.at) >= t(run.at) - 5000 && t(x.at) <= t(run.until) + 5000);
  const stage = stageOf(run.label);
  if (stage.key === '待拍板') {
    const back = inRun.filter((x) => x.sig.role === 'reviewer' && reviewVerdict(x) === 'change').pop();
    return { who: '你', result: back ? `${back.sig.agent} 又提出需要修改` : '' };
  }
  if (stage.role === 'writer') {
    const done = inRun.filter((x) => x.sig.role === 'writer' && x.sig.verdict === 'done').pop();
    return { who: done ? done.sig.agent : whoFor(stage, assignments), result: done ? '完成' : '' };
  }
  const reviewerSignals = inRun.filter((x) => x.sig.role === 'reviewer' && !(lastWriterBefore && sameAgent(x.sig.agent, lastWriterBefore)));
  const verdicts = reviewerSignals.filter((x) => reviewVerdict(x));
  const last = verdicts.pop();
  if (!last) return { who: whoFor(stage, assignments), result: '' };
  const notes = reviewerSignals.filter((x) => sameAgent(x.sig.agent, last.sig.agent)).length;
  const v = reviewVerdict(last) === 'pass' ? '通过' : '需要修改';
  return { who: last.sig.agent, result: `${v}（${notes} 条意见）` };
}

// state: { current, merged, closed, mergedAt, closedAt, runs, signals, commits, assignments, tz }
function renderCard(state) {
  const { runs, merged, closed, assignments, tz, allowSelfReview = true } = state;
  let round = 0;
  let lastWriter = null;
  const rows = runs.map((r, i) => {
    const stage = stageOf(r.label);
    if (stage.key === '起稿' || stage.key === '改稿') round += 1;
    const last = i === runs.length - 1;
    const live = last && !merged && !closed;
    const d = describeRun(r, state.signals, assignments, allowSelfReview ? null : lastWriter);
    if (stage.role === 'writer' && d.result === '完成') lastWriter = d.who;
    let result = d.result;
    if (stage.key === '起稿' && !result) result = live ? '' : '完成';
    if (stage.key === '起稿') result = [result, `${state.commits} 个提交`].filter(Boolean).join(' · ');
    if (stage.key === '待拍板') result = merged && last ? '已合并' : live ? '等你决定' : result;
    if (live) result = [result, '进行中'].filter(Boolean).join(' · ');
    const icon = live ? '🔄' : closed && !merged && last ? '⛔' : '✅';
    const dur = formatDuration(new Date(r.until) - new Date(r.at));
    return `| ${icon} | ${Math.max(round, 1)} | ${stage.key} | ${d.who} | ${formatTime(r.at, tz)} | ${live ? '已用 ' : ''}${dur} | ${result} |`;
  });

  const reviews = runs.filter((r) => normalizeLabel(r.label) === '阶段:2-审稿').length;
  const revisions = runs.filter((r) => normalizeLabel(r.label) === '阶段:3-改稿').length;
  const total = runs.length ? new Date(runs[runs.length - 1].until) - new Date(runs[0].at) : 0;
  const cur = stageOf(state.current);
  let status;
  if (merged) status = `✅ ${formatTime(state.mergedAt, tz)} 已合并`;
  else if (closed) status = `⛔ ${formatTime(state.closedAt, tz)} 已关闭，未合并`;
  else if (cur) status = `🔄 当前：${cur.key}（${whoFor(cur, assignments)}）`;
  else status = '⚠️ 当前没有阶段标签';

  return [
    CARD_MARKER,
    '### 📋 流程进度',
    '',
    status,
    '',
    '| | 轮次 | 阶段 | 谁 | 开始 | 用时 | 结果 |',
    '|---|---|---|---|---|---|---|',
    ...rows,
    '',
    `⏱️ ${merged || closed ? '总用时' : '已进行'} ${formatDuration(total)}，审稿 ${reviews} 次，改稿 ${revisions} 轮`,
    '',
    '<sub>这条评论由 relay Action 自动维护，请勿手动编辑。循环会一直继续，直到仓库主人合并。</sub>',
  ].join('\n');
}

// ---- GitHub Projects 看板同步 ----
// 用户名下的 Projects 只能用经典 PAT（project 权限）访问，所以单独用 RELAY_PROJECT_TOKEN 建一个客户端。
const BOARD_FIELD_NAMES = ['接力阶段', 'Status', '状态'];
const BOARD_COLUMNS = ['起稿', '审稿', '改稿', '待拍板', '完成', '已关闭'];

function boardColumnFor({ current, merged, closed }) {
  if (merged) return '完成';
  if (closed) return '已关闭';
  const stage = stageOf(current);
  return stage ? stage.key : null;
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
        name, color: ['GRAY', 'YELLOW', 'ORANGE', 'BLUE', 'GREEN', 'RED'][i], description: '',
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
    const stage = stageOf(newLabel);
    line = stage.key === '待拍板'
      ? `🟢 ${head} 审稿通过，等你决定合并`
      : `🔄 ${head} 进入${stage.key}（${whoFor(stage, assignments)}）`;
  }
  return [line, summary, pr.html_url].filter(Boolean).join('\n');
}

async function run({ github, context, core, env = process.env, getOctokit }) {
  const { owner, repo } = context.repo;
  const payload = context.payload;
  const number = payload.pull_request ? payload.pull_request.number : payload.issue.number;
  const tz = env.RELAY_TZ || 'Asia/Shanghai';
  // 是否允许同一个 AI 审自己刚写完的稿。默认允许，设成 false 才禁止。
  const allowSelfReview = String(env.RELAY_ALLOW_SELF_REVIEW || '').trim().toLowerCase() !== 'false';

  const { data: pr } = await github.rest.pulls.get({ owner, repo, pull_number: number });
  const labels = pr.labels.map((l) => l.name);
  let current = labels.filter(isStageLabel);

  let notifyLabel = null;
  let summary = '';

  // 1. 手动加了一个阶段标签：清掉其他阶段标签，并推送。
  if (context.eventName === 'pull_request' && payload.action === 'labeled' && isStageLabel(payload.label.name)) {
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
  // 最近一次说“完成”的写手；关掉 allow-self-review 时用来防止自己审自己。
  const prior = [
    ...(await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number: number, per_page: 100 })).map((c) => ({ at: c.created_at, body: c.body, id: c.id })),
    ...(await github.paginate(github.rest.pulls.listReviews, { owner, repo, pull_number: number, per_page: 100 })).map((r) => ({ at: r.submitted_at, body: r.body, id: r.id })),
  ].filter((x) => x.id !== ((review || comment || {}).id))
    .map((x) => ({ at: x.at, sig: parseSignal(x.body) }))
    .filter((x) => x.sig && x.sig.role === 'writer' && x.sig.verdict === 'done')
    .sort((x, y) => new Date(x.at) - new Date(y.at));
  const lastWriter = prior.length ? prior[prior.length - 1].sig.agent : null;
  const decision = decideTransition({
    lastWriter: allowSelfReview ? null : lastWriter,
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
    .filter((e) => e.event === 'labeled' && isStageLabel(e.label.name))
    .map((e) => ({ label: normalizeLabel(e.label.name), at: e.created_at }));
  // 这次运行刚加的标签，事件列表里可能还查不到。
  const latest = current.length ? normalizeLabel(current[current.length - 1]) : null;
  if (latest && (!entries.length || entries[entries.length - 1].label !== latest)) entries.push({ label: latest, at: now });
  if (!entries.some((e) => e.label === '阶段:1-起稿')) entries.unshift({ label: '阶段:1-起稿', at: pr.created_at });

  const signals = [
    ...reviews.map((r) => ({ at: r.submitted_at, sig: parseSignal(r.body), kind: 'review', reviewState: (r.state || '').toLowerCase() })),
    ...comments.map((c) => ({ at: c.created_at, sig: parseSignal(c.body), kind: 'comment' })),
  ].filter((x) => x.sig && x.at);

  const merged = !!pr.merged_at;
  const closed = pr.state === 'closed';
  const runs = computeRuns(entries, pr.merged_at || pr.closed_at || now);
  const body = renderCard({
    current: latest,
    merged, closed,
    mergedAt: pr.merged_at, closedAt: pr.closed_at,
    runs, signals, commits: commits.length, assignments, tz, allowSelfReview,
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
module.exports._test = { ANY_AI, boardColumnFor, pickOption, syncProject, computeRuns, describeRun, formatDuration, parseSignal, parseAssignments, renderCard, decideTransition, buildMessage, formatTime, sendTelegram, CARD_MARKER, normalizeLabel };
