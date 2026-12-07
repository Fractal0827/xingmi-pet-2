const host = window.chrome?.webview;
function postHost(obj) {
  try { host?.postMessage(obj); } catch {}
}

let currentPage = 1;
let latestSnap = null;
let latestLive = null;
let latestHistory = null;
let selectedConvId = ''; // '' means auto-follow active

let hmSpan = 'month';   // 'month' | 'year'
let hmMetric = 'token'; // 'token' | 'usd'
const nowDate = new Date();
let hmYear = nowDate.getFullYear();
let hmMonth = nowDate.getMonth(); // 0..11

const els = {
  dashRoot: document.getElementById('dashRoot'),
  connDot: document.getElementById('connDot'),
  connBadge: document.getElementById('connBadge'),
  btnFlip: document.getElementById('btnFlip'),
  btnClose: document.getElementById('btnClose'),
  pageIndicator: document.getElementById('pageIndicator'),
  flipHint: document.querySelector('.flip-hint'),
  page1: document.getElementById('page1'),
  page2: document.getElementById('page2'),

  // Page 1
  convRunTag: document.getElementById('convRunTag'),
  convTitle: document.getElementById('convTitle'),
  modelChip: document.getElementById('modelChip'),
  convSelect: document.getElementById('convSelect'),
  runningCountBadge: document.getElementById('runningCountBadge'),
  q5hPct: document.getElementById('q5hPct'),
  q5hBar: document.getElementById('q5hBar'),
  q5hReset: document.getElementById('q5hReset'),
  qWkPct: document.getElementById('qWkPct'),
  qWkBar: document.getElementById('qWkBar'),
  qWkReset: document.getElementById('qWkReset'),
  quotaGroupRow: document.getElementById('quotaGroupRow'),
  ctxPct: document.getElementById('ctxPct'),
  ctxVal: document.getElementById('ctxVal'),
  ctxBar: document.getElementById('ctxBar'),
  ctxSub: document.getElementById('ctxSub'),
  tpsVal: document.getElementById('tpsVal'),
  tpsSub: document.getElementById('tpsSub'),
  ttftVal: document.getElementById('ttftVal'),
  cacheVal: document.getElementById('cacheVal'),
  cacheLatest: document.getElementById('cacheLatest'),
  cumVal: document.getElementById('cumVal'),
  stepCount: document.getElementById('stepCount'),
  toolSub: document.getElementById('toolSub'),
  stepsList: document.getElementById('stepsList'),

  // Page 2
  hTotalTok: document.getElementById('hTotalTok'),
  hPeakTok: document.getElementById('hPeakTok'),
  hPeakSub: document.getElementById('hPeakSub'),
  hStreak: document.getElementById('hStreak'),
  hStreakMax: document.getElementById('hStreakMax'),
  hCostTotal: document.getElementById('hCostTotal'),
  hCostToday: document.getElementById('hCostToday'),
  hCostSaved: document.getElementById('hCostSaved'),
  monthNav: document.getElementById('monthNav'),
  monthLabel: document.getElementById('monthLabel'),
  btnPrevMonth: document.getElementById('btnPrevMonth'),
  btnNextMonth: document.getElementById('btnNextMonth'),
  btnSpanMonth: document.getElementById('btnSpanMonth'),
  btnSpanYear: document.getElementById('btnSpanYear'),
  btnMetricTok: document.getElementById('btnMetricTok'),
  btnMetricUsd: document.getElementById('btnMetricUsd'),
  heatmapContainer: document.getElementById('heatmapContainer'),
  hmTooltip: document.getElementById('hmTooltip'),
  hConvCount: document.getElementById('hConvCount'),
  modelsList: document.getElementById('modelsList'),
};

const NOISE_TOOLS = new Set(['update_steps', 'update_focus']);

function describeStepTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return '💬 回复正文';
  const filtered = tools.filter((t) => !NOISE_TOOLS.has(String(t || '')));
  if (filtered.length === 0) return '📌 更新进度';

  const counts = new Map();
  for (const raw of filtered) {
    const t = String(raw || '').toLowerCase();
    let label = `🔧 ${raw}`;
    if (/run_command|terminal|shell|exec/.test(t)) label = '⚡ 终端命令';
    else if (/edit_file|replace_file|multi_replace|patch/.test(t)) label = '✏️ 改代码';
    else if (/write_file|write_to_file/.test(t)) label = '📝 写文件';
    else if (/read_file|view_file|list_dir|outline/.test(t)) label = '📖 读文件';
    else if (/grep|find_by_name|search_web|fetch/.test(t)) label = '🔍 检索';
    else if (/subagent|swarm|workflow/.test(t)) label = '🤖 派子代理';
    else if (/mcp/.test(t)) label = '🔌 MCP 工具';
    else if (/ask_question/.test(t)) label = '❓ 询问确认';
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([lbl, n]) => (n > 1 ? `${lbl}×${n}` : lbl))
    .join(' · ');
}

function formatVariantToken(raw) {
  return String(raw || '')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .split('-')
    .filter(Boolean)
    .map((seg) => (seg.length === 1 ? seg.toUpperCase() : seg.charAt(0).toUpperCase() + seg.slice(1).toLowerCase()))
    .join('-');
}

function shortenModelForChip(rawLabel) {
  const s = String(rawLabel || '').trim();
  if (!s || s === '—') return '—';
  const cm = canonicalizeModelClient(s);
  if (cm.key === 'unknown') return s;
  return cm.tier ? `${cm.shortName} · ${cm.tier}` : cm.shortName;
}

function tierBadgeHtml(tier) {
  if (!tier) return '';
  const cls = tier === 'XH' ? 't-xh' : tier === 'H' ? 't-h' : tier === 'M' ? 't-m' : 't-l';
  return `<span class="tier-pill ${cls}">${escapeHtml(tier)}</span>`;
}

function canonicalizeModelClient(raw) {
  const s = String(raw || '').trim();
  const lower = s.toLowerCase();
  if (!s || lower === 'unknown_model' || lower === 'unknown model' || s === '未知模型') {
    return { key: 'unknown', shortName: '未知模型', tier: '', fullName: '未知模型（旧离线日志未记录）' };
  }
  if (lower.includes('m669') || lower.includes('flash-worker') || lower === 'flash worker') {
    return { key: 'flash-worker', shortName: 'Flash Worker', tier: '', fullName: 'Antigravity Flash Worker (内部子代理/M669)' };
  }
  let tier = '';
  let tierFull = '';
  if (/\bxhigh\b|\(xhigh\)|-xhigh$/i.test(lower)) { tier = 'XH'; tierFull = 'XHigh'; }
  else if (/\bhigh\b|\(high\)|-high$/i.test(lower)) { tier = 'H'; tierFull = 'High'; }
  else if (/\bmedium\b|\(medium\)|-medium$/i.test(lower)) { tier = 'M'; tierFull = 'Medium'; }
  else if (/\blow\b|\(low\)|-low$/i.test(lower)) { tier = 'L'; tierFull = 'Low'; }
  else if (/\bminimal\b|\(minimal\)|-minimal$/i.test(lower)) { tier = 'Min'; tierFull = 'Minimal'; }

  const stripped = s
    .replace(/\s*\((xhigh|high|medium|low|minimal)\)\s*$/i, '')
    .replace(/[\s_-]+(?:tiered[\s_-]+)?(?:xhigh|high|medium|low|minimal)$/i, '')
    .replace(/[\s_-]+tiered$/i, '')
    .trim();

  const orch = /orchestrator[\s(-]+([a-z0-9][a-z0-9\s_-]*?)(?:\)|$)/i.exec(stripped);
  if (orch) {
    const fam = formatVariantToken(orch[1]);
    return { key: `orch-${fam.toLowerCase()}`, shortName: `Orch · ${fam}`, tier: '', fullName: `Orchestrator (${fam})` };
  }
  const gem = /gemini[\s_-]+(\d+(?:\.\d+)?)[\s_-]+([a-z0-9][a-z0-9\s_-]*)$/i.exec(stripped);
  if (gem) {
    const fam = formatVariantToken(gem[2]);
    return {
      key: `g${gem[1]}-${fam.toLowerCase()}|${tier}`,
      shortName: `G${gem[1]} ${fam}`,
      tier,
      fullName: tierFull ? `Gemini ${gem[1]} ${fam} (${tierFull})` : `Gemini ${gem[1]} ${fam}`
    };
  }
  const claude = /claude[\s_-]+(opus|sonnet|haiku)[\s_-]+(\d+(?:[.\-]\d+)?)/i.exec(s);
  if (claude) {
    const fam = claude[1].charAt(0).toUpperCase() + claude[1].slice(1).toLowerCase();
    const ver = claude[2].replace('-', '.');
    return {
      key: `claude-${fam.toLowerCase()}-${ver}|${tier}`,
      shortName: `${fam} ${ver}`,
      tier,
      fullName: tierFull ? `Claude ${fam} ${ver} (${tierFull})` : `Claude ${fam} ${ver}`
    };
  }
  const base = s.replace(/\s*\((xhigh|high|medium|low|minimal)\)\s*$/i, '').replace(/-(tiered-)?(xhigh|high|medium|low|minimal)$/i, '').trim();
  return { key: `${base.toLowerCase()}|${tier}`, shortName: base, tier, fullName: tierFull ? `${base} (${tierFull})` : base };
}

function normalizeAndMergeModels(rawModels) {
  const byKey = new Map();
  let grandTotal = 0;
  for (const m of rawModels) {
    const cm = m.shortName ? { key: m.key || `${m.shortName}|${m.tier || ''}`, shortName: m.shortName, tier: m.tier || '', fullName: m.fullName || m.label || m.shortName } : canonicalizeModelClient(m.label);
    const tok = Number(m.totalTokens || 0);
    grandTotal += tok;
    let acc = byKey.get(cm.key);
    if (!acc) {
      acc = {
        ...cm,
        steps: 0,
        totalTokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        tpsWeightTok: 0,
        tpsWeightSec: 0,
      };
      byKey.set(cm.key, acc);
    }
    acc.steps += Number(m.steps || 0);
    acc.totalTokens += tok;
    acc.inputTokens += Number(m.inputTokens || 0);
    acc.cacheReadTokens += Number(m.cacheReadTokens || 0);
    acc.outputTokens += Number(m.outputTokens || 0);
    acc.costUsd += Number(m.costUsd || 0);
    const r = Number(m.avgDecodeTps);
    const out = Number(m.outputTokens || 0);
    if (Number.isFinite(r) && r > 0 && r <= 600 && out > 0) {
      acc.tpsWeightTok += out;
      acc.tpsWeightSec += out / r;
    }
  }
  const denom = grandTotal || 1;
  return [...byKey.values()]
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .map((a) => {
      const prompt = a.inputTokens + a.cacheReadTokens;
      return {
        ...a,
        sharePct: (a.totalTokens / denom) * 100,
        cacheHitPct: prompt > 0 ? (a.cacheReadTokens / prompt) * 100 : 0,
        avgDecodeTps: a.tpsWeightSec > 0 ? a.tpsWeightTok / a.tpsWeightSec : null,
      };
    });
}

function fmtTok(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return `${Math.round(v)}`;
}

function fmtUsd(v) {
  const n = Number(v || 0);
  if (n >= 100) return `$${n.toFixed(1)}`;
  return `$${n.toFixed(2)}`;
}

function fmtReset(iso) {
  if (!iso) return '暂无重置时间';
  const target = Date.parse(iso);
  if (!Number.isFinite(target)) return '';
  const diffMin = (target - Date.now()) / 60_000;
  const d = new Date(target);
  const clock = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (diffMin <= 0) return '即将重置';
  if (diffMin >= 1440) {
    const days = Math.floor(diffMin / 1440);
    const hrs = Math.floor((diffMin % 1440) / 60);
    return `${days}天 ${hrs}h 后重置 (${d.getMonth() + 1}/${d.getDate()} ${clock})`;
  }
  if (diffMin >= 60) {
    return `${Math.floor(diffMin / 60)}h ${Math.floor(diffMin % 60)}m 后重置 (${clock})`;
  }
  return `${Math.ceil(diffMin)}m 后重置 (${clock})`;
}

function setPage(page) {
  currentPage = page === 2 ? 2 : 1;
  els.page1.classList.toggle('active', currentPage === 1);
  els.page2.classList.toggle('active', currentPage === 2);
  els.pageIndicator.textContent = `${currentPage} / 2`;
  els.flipHint.textContent = currentPage === 1 ? '切历史 ⇄' : '回实时 ⇄';
}

function togglePage() {
  setPage(currentPage === 1 ? 2 : 1);
}

// Click anywhere on dashboard (outside interactive controls) flips Page 1 <-> Page 2
els.dashRoot.addEventListener('click', (e) => {
  if (e.target.closest('.no-flip, select, option, button, a')) return;
  togglePage();
});

els.btnFlip.addEventListener('click', (e) => {
  e.stopPropagation();
  togglePage();
});

els.btnClose.addEventListener('click', (e) => {
  e.stopPropagation();
  postHost({ type: 'close' });
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') postHost({ type: 'close' });
  else if (e.key === 'Tab' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    togglePage();
  }
});

els.convSelect.addEventListener('change', (e) => {
  e.stopPropagation();
  selectedConvId = els.convSelect.value;
  renderPage1();
});

els.btnSpanMonth.addEventListener('click', (e) => {
  e.stopPropagation();
  hmSpan = 'month';
  syncHmButtons();
  renderHeatmap();
});

els.btnSpanYear.addEventListener('click', (e) => {
  e.stopPropagation();
  hmSpan = 'year';
  syncHmButtons();
  renderHeatmap();
});

els.btnMetricTok.addEventListener('click', (e) => {
  e.stopPropagation();
  hmMetric = 'token';
  syncHmButtons();
  renderHeatmap();
});

els.btnMetricUsd.addEventListener('click', (e) => {
  e.stopPropagation();
  hmMetric = 'usd';
  syncHmButtons();
  renderHeatmap();
});

els.btnPrevMonth.addEventListener('click', (e) => {
  e.stopPropagation();
  hmMonth--;
  if (hmMonth < 0) { hmMonth = 11; hmYear--; }
  renderHeatmap();
});

els.btnNextMonth.addEventListener('click', (e) => {
  e.stopPropagation();
  hmMonth++;
  if (hmMonth > 11) { hmMonth = 0; hmYear++; }
  renderHeatmap();
});

function syncHmButtons() {
  els.btnSpanMonth.classList.toggle('active', hmSpan === 'month');
  els.btnSpanYear.classList.toggle('active', hmSpan === 'year');
  els.btnMetricTok.classList.toggle('active', hmMetric === 'token');
  els.btnMetricUsd.classList.toggle('active', hmMetric === 'usd');
  els.monthNav.classList.toggle('hidden', hmSpan !== 'month');
}

function applyQuotaCard(quotaObj, pctEl, barEl, resetEl) {
  const pct = quotaObj?.remainingPct;
  if (typeof pct === 'number' && Number.isFinite(pct)) {
    const clamped = Math.max(0, Math.min(100, pct));
    pctEl.textContent = `${clamped.toFixed(0)}%`;
    barEl.style.width = `${clamped.toFixed(1)}%`;
    barEl.classList.toggle('warn', clamped < 35 && clamped >= 15);
    barEl.classList.toggle('crit', clamped < 15);
    pctEl.style.color = clamped < 15 ? '#fb7185' : clamped < 35 ? '#fbbf24' : '#7ce8ff';
    resetEl.textContent = fmtReset(quotaObj.resetTime);
  } else {
    pctEl.textContent = '--%';
    pctEl.style.color = '#889bc4';
    barEl.style.width = '0%';
    barEl.classList.remove('warn', 'crit');
    resetEl.textContent = latestSnap?.connectionStatus === 'connected' ? '当前账号未上报该窗口' : '等待 Antigravity 连接…';
  }
}

function renderHeader() {
  const status = latestSnap?.connectionStatus || 'waiting';
  const working = Boolean(latestSnap?.working);

  els.connDot.className = 'status-dot ' + (working ? 'running' : status);
  if (working) {
    els.connBadge.textContent = latestSnap.runningCount > 1 ? `干活中 (${latestSnap.runningCount}会话)` : '实时工作中';
  } else if (status === 'connected') {
    els.connBadge.textContent = 'RPC 已连线';
  } else if (status === 'offline') {
    els.connBadge.textContent = 'IDE 离线';
  } else {
    els.connBadge.textContent = '等待桥接启动';
  }
}

function renderPage1() {
  renderHeader();
  const live = latestLive;
  const convs = Array.isArray(live?.conversations) ? live.conversations : [];

  // Populate multi-session selector cleanly without resetting user's open dropdown unnecessarily
  const prevVal = selectedConvId;
  const formatConvLabel = (c) => {
    const base = c.displayTitle || (c.projectName ? `${c.title} / ${c.projectName}` : (c.title || c.conversationId.slice(0, 8)));
    return base.length > 34 ? `${base.slice(0, 33)}…` : base;
  };
  const desiredOptions = [
    { value: '', label: '自动跟随当前焦点会话' },
    ...convs.map((c) => ({
      value: c.conversationId,
      label: `${c.running ? '⚡ ' : ''}${formatConvLabel(c)} (${c.steps || 0}步)`
    }))
  ];
  const sig = desiredOptions.map((o) => `${o.value}|${o.label}`).join('\n');
  if (els.convSelect.dataset.sig !== sig) {
    els.convSelect.dataset.sig = sig;
    els.convSelect.innerHTML = '';
    for (const opt of desiredOptions) {
      const el = document.createElement('option');
      el.value = opt.value;
      el.textContent = opt.label;
      els.convSelect.appendChild(el);
    }
    if (desiredOptions.some((o) => o.value === prevVal)) {
      els.convSelect.value = prevVal;
    } else {
      selectedConvId = '';
      els.convSelect.value = '';
    }
  }

  const runningCount = Number(live?.runningCount || 0);
  if (runningCount > 0) {
    els.runningCountBadge.textContent = `⚡ ${runningCount} 个主会话运行中`;
    els.runningCountBadge.classList.remove('hidden');
  } else {
    els.runningCountBadge.classList.add('hidden');
  }

  const chosen = (selectedConvId ? convs.find((c) => c.conversationId === selectedConvId) : null) || live?.active || convs[0] || null;

  if (!chosen) {
    els.convRunTag.className = 'run-tag idle';
    els.convRunTag.textContent = '待机';
    els.convTitle.textContent = '尚未收到实时会话数据（重启 Antigravity 激活桥接插件）';
    els.modelChip.textContent = live?.selectedModelLabel || '—';
  } else {
    if (chosen.awaitingDecision) {
      els.convRunTag.className = 'run-tag warn';
      els.convRunTag.textContent = '待审批';
    } else if (chosen.waitingOnSubagent) {
      els.convRunTag.className = 'run-tag running';
      els.convRunTag.textContent = chosen.runningSubagents > 1 ? `子代理×${chosen.runningSubagents}` : '子代理中';
    } else if (chosen.waitingOnTimer) {
      els.convRunTag.className = 'run-tag running';
      els.convRunTag.textContent = '定时等待中';
    } else if (chosen.running) {
      els.convRunTag.className = 'run-tag running';
      els.convRunTag.textContent = '运行中';
    } else {
      els.convRunTag.className = 'run-tag idle';
      els.convRunTag.textContent = '空闲';
    }
    const rawTitle = chosen.title || `会话 ${String(chosen.conversationId || '').slice(0, 8)}`;
    const shortTitle = rawTitle.length > 26 ? `${rawTitle.slice(0, 25)}…` : rawTitle;
    if (chosen.projectName) {
      els.convTitle.innerHTML = `${escapeHtml(shortTitle)} <span class="conv-proj">/ ${escapeHtml(chosen.projectName)}</span>`;
      els.convTitle.title = `${rawTitle} / ${chosen.projectName}`;
    } else {
      els.convTitle.textContent = shortTitle;
      els.convTitle.title = rawTitle;
    }
    const mdl = (chosen.running && chosen.lastStepModelLabel) ? chosen.lastStepModelLabel : (chosen.selectedModelLabel || chosen.lastStepModelLabel || '—');
    els.modelChip.textContent = shortenModelForChip(mdl);
    els.modelChip.title = mdl;
  }

  // Dual quotas
  applyQuotaCard(live?.quota5h, els.q5hPct, els.q5hBar, els.q5hReset);
  applyQuotaCard(live?.quotaWeek, els.qWkPct, els.qWkBar, els.qWkReset);

  // Multi-group chips when more than 2 buckets exist
  const buckets = Array.isArray(live?.quotaBuckets) ? live.quotaBuckets : [];
  if (buckets.length > 2) {
    const seen = new Map();
    for (const b of buckets) {
      if (typeof b.remainingPct !== 'number') continue;
      const key = `${b.group || '默认'}_${b.kind || b.name}`;
      if (!seen.has(key) || b.remainingPct < seen.get(key).remainingPct) seen.set(key, b);
    }
    const items = [...seen.values()].slice(0, 6);
    if (items.length > 2) {
      els.quotaGroupRow.innerHTML = items.map((b) => {
        const shortGroup = (b.group || '通用').replace(/models?/i, '').trim();
        const tag = b.kind === '5h' ? '5h' : b.kind === 'week' ? '周' : (b.name || '窗');
        return `<span class="group-chip">${escapeHtml(shortGroup)}·${escapeHtml(tag)} <b>${b.remainingPct.toFixed(0)}%</b></span>`;
      }).join('');
      els.quotaGroupRow.classList.remove('hidden');
    } else {
      els.quotaGroupRow.classList.add('hidden');
    }
  } else {
    els.quotaGroupRow.classList.add('hidden');
  }

  // 2x2 Metrics
  const ctxUsed = Number(chosen?.contextUsedTokens || 0);
  const ctxLim = Number(chosen?.contextLimitTokens || 524_288);
  const ctxPct = Number(chosen?.contextUsedPct || 0);
  const compactions = Number(chosen?.compactionCount || 0);
  els.ctxPct.textContent = `${ctxPct.toFixed(1)}%`;
  els.ctxVal.textContent = `${fmtTok(ctxUsed)} / ${fmtTok(ctxLim)}`;
  els.ctxBar.style.width = `${Math.min(100, Math.max(0, ctxPct)).toFixed(1)}%`;
  els.ctxBar.classList.toggle('warn', ctxPct >= 65 && ctxPct < 85);
  els.ctxBar.classList.toggle('crit', ctxPct >= 85);
  if (els.ctxSub) {
    els.ctxSub.textContent = compactions > 0
      ? `已压缩 ${compactions} 次 · 不含单步思考`
      : '已剔除单步思考 · 未压缩';
  }

  const latestTps = chosen?.latestDecodeTokPerSec;
  const avgTps = chosen?.avgDecodeTokPerSec;
  const ttft = chosen?.latestTtftMs;
  els.tpsVal.innerHTML = `${typeof latestTps === 'number' ? latestTps.toFixed(1) : '—'} <span class="unit">tok/s</span>`;
  els.tpsSub.textContent = `会话均值 ${typeof avgTps === 'number' ? avgTps.toFixed(1) + ' tok/s' : '—'}`;
  els.ttftVal.textContent = typeof ttft === 'number' ? `TTFT ${(ttft / 1000).toFixed(2)}s` : 'TTFT —';

  const cacheHit = Number(chosen?.cacheHitRatePct || 0);
  const latestCache = chosen?.latestCacheHitRatePct;
  els.cacheVal.textContent = `${cacheHit.toFixed(1)}%`;
  els.cacheLatest.textContent = typeof latestCache === 'number' ? `最新 ${latestCache.toFixed(0)}%` : '最新 —';

  els.cumVal.textContent = fmtTok(chosen?.cumulativeTotalTokens || 0);
  els.stepCount.textContent = `${chosen?.steps || 0} 步`;
  els.toolSub.textContent = chosen?.activeToolName
    ? `最近工具：${chosen.activeToolName}`
    : (chosen?.running ? '正在思考推理中…' : '当前工具：待命中');

  // Recent Steps
  const steps = Array.isArray(chosen?.recentSteps) ? chosen.recentSteps : [];
  if (steps.length === 0) {
    els.stepsList.innerHTML = '<div class="empty-note">暂无步骤明细；对话开始生成后这里会实时滚动更新。</div>';
  } else {
    els.stepsList.innerHTML = steps.slice(0, 8).map((s) => {
      const actionTxt = describeStepTools(s.tools);
      const outTok = Number(s.outputTokens || 0);
      const thinkTok = Number(s.thinkingTokens || 0);
      const respTok = Math.max(0, outTok - thinkTok);
      const outHtml = thinkTok > 0
        ? `${fmtTok(outTok)}<span class="think-sub">(思${fmtTok(thinkTok)})</span>`
        : `${fmtTok(outTok)}`;
      const tpsTxt = typeof s.decodeTokPerSec === 'number' && s.decodeTokPerSec <= 600
        ? `${s.decodeTokPerSec.toFixed(0)}/s`
        : '—';
      const ttftPart = typeof s.ttftMs === 'number' ? ` · 首包 ${(s.ttftMs / 1000).toFixed(1)}s` : '';
      const rawTools = Array.isArray(s.tools) && s.tools.length > 0 ? ` · 工具: ${s.tools.join(', ')}` : '';
      const tip = `第 ${s.stepNo} 步 · ${s.modelLabel || '未知模型'} · 精确上下文 ${fmtTok(s.contextTokens)} (新入 ${fmtTok(s.inputTokens)} + 缓存 ${fmtTok(s.cacheReadTokens)} + 正文 ${fmtTok(respTok)} / 思考 ${fmtTok(thinkTok)})${ttftPart}${rawTools}`;
      return `<div class="step-row ${s.isError ? 'err' : ''}" title="${escapeHtml(tip)}">
        <span class="step-no">#${s.stepNo}</span>
        <span class="step-tool">${escapeHtml(actionTxt)}</span>
        <span class="step-tok">${outHtml}</span>
        <span class="step-tps">${tpsTxt}</span>
      </div>`;
    }).join('');
  }
}

function renderPage2() {
  const h = latestHistory;
  if (!h) {
    els.hTotalTok.textContent = '—';
    els.hPeakTok.textContent = '—';
    els.hStreak.textContent = '0天';
    els.hStreakMax.textContent = '最长 0天';
    els.hCostTotal.textContent = '$0.00';
    els.hCostToday.textContent = '今日 $0.00';
    els.hCostSaved.textContent = '$0.00';
    els.hConvCount.textContent = '等待历史聚合…';
    els.modelsList.innerHTML = '<div class="empty-note">暂无本地历史记录；安装并运行桥接插件后自动生成热力图与榜单。</div>';
    renderHeatmap();
    return;
  }

  els.hTotalTok.textContent = fmtTok(h.totalTokens);
  els.hPeakTok.textContent = fmtTok(h.peakDailyTokens);
  els.hPeakSub.textContent = h.peakDailyDate ? `峰值 ${h.peakDailyDate.slice(5)}` : '单日峰值';
  els.hStreak.textContent = `${h.currentStreakDays || 0}天`;
  els.hStreakMax.textContent = `最长 ${h.longestStreakDays || 0}天`;
  els.hCostTotal.textContent = fmtUsd(h.costTotalUsd);
  els.hCostToday.textContent = `今日 ${fmtUsd(h.costTodayUsd)}`;
  els.hCostSaved.textContent = fmtUsd(h.cacheSavedUsd);
  els.hConvCount.textContent = `${h.conversationCount || 0} 会话 · ${h.totalSteps || 0} 步`;

  renderHeatmap();

  const models = normalizeAndMergeModels(Array.isArray(h.models) ? h.models : []);
  if (models.length === 0) {
    els.modelsList.innerHTML = '<div class="empty-note">暂无模型统计数据</div>';
  } else {
    els.modelsList.innerHTML = models.slice(0, 10).map((m) => {
      const share = Math.max(0, Math.min(100, Number(m.sharePct || 0)));
      const barWidth = share > 0 ? Math.max(2.5, share) : 0;
      const tps = typeof m.avgDecodeTps === 'number' ? `${m.avgDecodeTps.toFixed(0)}/s` : '—';
      const shortName = m.shortName || m.label || '未知模型';
      const tier = m.tier || '';
      const fullName = m.fullName || m.label || shortName;
      const tip = `${fullName} · 占比 ${share.toFixed(1)}% · 缓存命中 ${Number(m.cacheHitPct || 0).toFixed(0)}% · ${m.steps}步 · 输入 ${fmtTok(m.inputTokens)} / 缓存 ${fmtTok(m.cacheReadTokens)} / 输出 ${fmtTok(m.outputTokens)}`;
      return `<div class="model-row" title="${escapeHtml(tip)}">
        <span class="model-name-wrap">
          <span class="model-name">${escapeHtml(shortName)}</span>
          ${tierBadgeHtml(tier)}
        </span>
        <span class="model-share-wrap">
          <span class="model-bar-bg"><span class="model-bar-fill" style="width:${barWidth.toFixed(1)}%"></span></span>
          <span class="model-share-pct">${share >= 10 ? share.toFixed(0) : share.toFixed(1)}%</span>
        </span>
        <span class="model-tok">${fmtTok(m.totalTokens)}</span>
        <span class="model-tps">${tps}</span>
        <span class="model-cost">${fmtUsd(m.costUsd)}</span>
      </div>`;
    }).join('');
  }
}

function getLevel(val, maxVal) {
  if (!val || val <= 0 || !maxVal || maxVal <= 0) return 0;
  const r = val / maxVal;
  if (r < 0.22) return 1;
  if (r < 0.48) return 2;
  if (r < 0.75) return 3;
  return 4;
}

function dateKeyLocal(y, m0, d) {
  return `${y}-${String(m0 + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function renderHeatmap() {
  syncHmButtons();
  const tokMap = latestHistory?.dailyTokens || {};
  const usdMap = latestHistory?.dailyUsd || {};
  const stepMap = latestHistory?.dailySteps || {};
  const valMap = hmMetric === 'usd' ? usdMap : tokMap;
  const todayStr = dateKeyLocal(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());

  const bindHover = (el, key) => {
    el.addEventListener('mouseenter', () => {
      const t = tokMap[key] || 0;
      const u = usdMap[key] || 0;
      const st = stepMap[key] || 0;
      els.hmTooltip.textContent = `${key} · ${fmtTok(t)} token · ${st} 步 · 等效 ${fmtUsd(u)}`;
    });
  };

  els.heatmapContainer.innerHTML = '';

  if (hmSpan === 'month') {
    els.monthLabel.textContent = `${hmYear}-${String(hmMonth + 1).padStart(2, '0')}`;
    const firstDay = new Date(hmYear, hmMonth, 1);
    const daysInMonth = new Date(hmYear, hmMonth + 1, 0).getDate();
    const startOffset = (firstDay.getDay() + 6) % 7; // Monday = 0

    let peak = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      const v = Number(valMap[dateKeyLocal(hmYear, hmMonth, d)] || 0);
      if (v > peak) peak = v;
    }

    const wk = document.createElement('div');
    wk.className = 'hm-month-weekdays';
    wk.innerHTML = '<span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span>';
    els.heatmapContainer.appendChild(wk);

    const grid = document.createElement('div');
    grid.className = 'hm-month-grid';
    for (let i = 0; i < startOffset; i++) {
      const pad = document.createElement('div');
      pad.className = 'hm-cell month empty';
      grid.appendChild(pad);
    }
    for (let d = 1; d <= daysInMonth; d++) {
      const key = dateKeyLocal(hmYear, hmMonth, d);
      const val = Number(valMap[key] || 0);
      const lvl = getLevel(val, peak);
      const cell = document.createElement('div');
      cell.className = `hm-cell month lvl-${lvl}${key === todayStr ? ' today' : ''}`;
      const badge = val > 0 ? (hmMetric === 'usd' ? fmtUsd(val) : fmtTok(val)) : '';
      cell.innerHTML = `<span>${d}</span><span style="font-size:8.5px;opacity:.88">${badge}</span>`;
      bindHover(cell, key);
      grid.appendChild(cell);
    }
    els.heatmapContainer.appendChild(grid);
  } else {
    // Rolling 38-week (fits nicely in 520px without cramped scrolling) up to today
    const end = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
    const weeks = 38;
    const totalDays = weeks * 7;
    const start = new Date(end.getTime() - (totalDays - 1) * 86_400_000);
    const shift = (start.getDay() + 6) % 7;
    start.setDate(start.getDate() - shift);

    const keys = [];
    let peak = 0;
    for (let dt = new Date(start); dt <= end; dt.setDate(dt.getDate() + 1)) {
      const k = dateKeyLocal(dt.getFullYear(), dt.getMonth(), dt.getDate());
      keys.push(k);
      const v = Number(valMap[k] || 0);
      if (v > peak) peak = v;
    }

    const wrap = document.createElement('div');
    wrap.className = 'hm-year-wrap';
    for (const k of keys) {
      const val = Number(valMap[k] || 0);
      const lvl = getLevel(val, peak);
      const cell = document.createElement('div');
      cell.className = `hm-cell year lvl-${lvl}${k === todayStr ? ' today' : ''}`;
      bindHover(cell, k);
      wrap.appendChild(cell);
    }
    els.heatmapContainer.appendChild(wrap);
  }
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

host?.addEventListener('message', (ev) => {
  const msg = ev.data;
  if (!msg || !msg.type) return;
  if (msg.type === 'data') {
    latestSnap = msg.snapshot || null;
    latestLive = msg.live || null;
    latestHistory = msg.history || null;
    if (msg.resetPage) {
      setPage(1);
    }
    renderPage1();
    renderPage2();
  }
});

setPage(1);
syncHmButtons();
postHost({ type: 'ready' });
