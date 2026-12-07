/**
 * 星米桌宠 2.0 Antigravity 原生插件 Sidecar (xingmi-bridge)
 *
 * 架构红线：
 * - 零反代、零扫进程：只读取 Antigravity 注入的本地 127.0.0.1 LanguageServerService RPC。
 * - 每 1.5s 原子写出 <appData>/sidecar_data/xingmi-pet-bridge/data/pet_live.json
 * - 每 30s 聚合写出 <appData>/sidecar_data/xingmi-pet-bridge/data/pet_history.json
 * - 首次启动按 bridge_settings.json (默认 autoLaunchPet: true) 自动拉起一次 XingmiPet.exe
 * - 自动记录陌生非 IDLE/RUNNING 状态枚举至 status_probe.log，并支持 external_signals.json 外部信号合并。
 */

import { spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = dirname(dirname(__dirname));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_CONTEXT_LIMIT = 524_288;
const UNKNOWN_MODEL_LABELS = new Set(['', '未知模型', '未选择模型', 'unknown model', 'UNKNOWN_MODEL']);

// ---------------------------------------------------------------------------
// Path resolution
// ---------------------------------------------------------------------------

function findAppDataDirs() {
  const execDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execDataDir) {
    for (let d = execDataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        const appData = dirname(d);
        if (existsSync(appData)) return [appData];
      }
    }
  }
  const envAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  if (envAppData && existsSync(envAppData)) return [envAppData];

  const geminiRoot = join(homedir(), '.gemini');
  const out = [];
  const preferred = join(geminiRoot, 'antigravity');
  if (existsSync(join(preferred, 'brain'))) out.push(preferred);
  try {
    for (const entry of readdirSync(geminiRoot)) {
      const candidate = join(geminiRoot, entry);
      if (candidate !== preferred && existsSync(join(candidate, 'brain'))) out.push(candidate);
    }
  } catch {
    // Ignore unreadable root.
  }
  return out;
}

function resolveAppDataDir() {
  return findAppDataDirs()[0] || join(homedir(), '.gemini', 'antigravity');
}

function resolveDataDir() {
  if (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    return process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  }
  return join(resolveAppDataDir(), 'sidecar_data', 'xingmi-pet-bridge', 'xingmi-bridge', 'data');
}

function resolveActiveSessionPath() {
  return join(resolveAppDataDir(), 'sidecar_data', 'xingmi-pet-bridge', 'active_session.json');
}

function resolveProjectsDir() {
  return join(dirname(resolveAppDataDir()), 'config', 'projects');
}

function resolvePetExePath() {
  const envExe = process.env.XINGMI_PET_EXE;
  if (envExe && existsSync(envExe)) return envExe;
  const linkFile = join(PLUGIN_ROOT, '.pet_exe');
  if (existsSync(linkFile)) {
    try {
      const target = readFileSync(linkFile, 'utf-8').trim();
      if (target && existsSync(target)) return target;
    } catch {
      // Ignore unreadable link file.
    }
  }
  return '';
}

function atomicWriteJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  const text = JSON.stringify(data, null, 2);
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      writeFileSync(tmp, text, 'utf-8');
      renameSync(tmp, filePath);
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr) throw lastErr;
}

function readBridgeSettings() {
  const p = join(resolveDataDir(), 'bridge_settings.json');
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8'));
    return { autoLaunchPet: raw?.autoLaunchPet !== false };
  } catch {
    const defaults = { autoLaunchPet: true };
    try { atomicWriteJson(p, defaults); } catch {}
    return defaults;
  }
}

const SIDECAR_BOOT_MS = Date.now();
let messageFallbackLaunchUsed = false;
let baselineUserInputMs = 0;
let isSidecarShuttingDown = false;

function getPetLocalDataDir() {
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  return join(localAppData, 'XingmiPet2');
}

function isPidAlive(pid) {
  const n = Number(pid || 0);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    // EPERM means process exists but owned by elevated user; ESRCH means dead.
    return err?.code === 'EPERM';
  }
}

/**
 * 精确检测桌宠进程状态（零扫进程、纯 OS 句柄探测）：
 * 返回 'alive' | 'exiting' | 'stopped'
 */
function inspectPetProcessState() {
  const hbPath = join(getPetLocalDataDir(), 'heartbeat.json');
  try {
    const data = JSON.parse(readFileSync(hbPath, 'utf-8'));
    const pid = Number(data?.pid || 0);
    const ts = Number(data?.updatedMs || 0);
    const alive = isPidAlive(pid);
    if (!alive) return 'stopped';
    if (data?.exiting) return 'exiting';
    if (ts > 0 && Math.abs(Date.now() - ts) < 60_000) return 'alive';
    return 'alive';
  } catch {
    return 'stopped';
  }
}

function wasManuallyClosedInThisIdeSession() {
  const p = join(getPetLocalDataDir(), 'exit_state.json');
  try {
    const data = JSON.parse(readFileSync(p, 'utf-8'));
    const ts = Number(data?.updatedMs || 0);
    return data?.reason === 'manual' && ts >= SIDECAR_BOOT_MS - 1500;
  } catch {
    return false;
  }
}

function spawnPetProcess() {
  const exe = resolvePetExePath();
  if (!exe) return false;
  try {
    if (process.platform === 'win32') {
      // Launch via desktop explorer.exe shell IPC so XingmiPet.exe runs completely OUTSIDE
      // Antigravity Sidecar's Windows Job Object & process tree!
      // Otherwise closing/reloading Antigravity hard-kills XingmiPet.exe immediately via TerminateProcess,
      // skipping goodbye_magic and breaking ExitWithAgy=false.
      const winExe = exe.replace(/\//g, '\\');
      const child = spawn('explorer.exe', [winExe], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.unref();
      return true;
    }
    const child = spawn(exe, [], {
      cwd: dirname(exe),
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function autoLaunchPetOnStartup(attempt = 0) {
  const bridge = readBridgeSettings();
  if (!bridge.autoLaunchPet) return;
  if (wasManuallyClosedInThisIdeSession()) return;

  const st = inspectPetProcessState();
  if (st === 'alive') return;
  if (st === 'exiting' && attempt < 6) {
    // Old pet is mid-goodbye_magic shutdown during rapid Antigravity restart -> wait cleanly and retry!
    setTimeout(() => autoLaunchPetOnStartup(attempt + 1), 900).unref();
    return;
  }
  spawnPetProcess();
}

/**
 * 仅检测一次的“发消息补拉起”机制（无 1 代技术路径，纯 Sidecar 信号驱动）：
 * - 若开局因快速重启等原因漏拉起，在本次 IDE 会话首次检测到用户发消息/对话启动时补拉起一次；
 * - 若用户本轮 IDE 会话里主动手动关闭过桌宠（exit_state.reason === 'manual'），绝不再拉出来打扰。
 */
function checkOneShotMessageLaunch(hook, latestUserInputMs, anyRunningNow) {
  if (messageFallbackLaunchUsed || isSidecarShuttingDown) return;
  const bridge = readBridgeSettings();
  if (!bridge.autoLaunchPet) {
    messageFallbackLaunchUsed = true;
    return;
  }

  // Establish initial baseline on first poll and wait 4.5s for startup launch to settle
  if (baselineUserInputMs === 0) {
    baselineUserInputMs = Math.max(SIDECAR_BOOT_MS, latestUserInputMs || 0);
    return;
  }
  if (Date.now() - SIDECAR_BOOT_MS < 4500) return;

  const hookFresh = Boolean(hook && hook.updatedMs > SIDECAR_BOOT_MS + 1200);
  const inputAdvanced = Boolean(latestUserInputMs && latestUserInputMs > baselineUserInputMs);
  if (!hookFresh && !inputAdvanced && !anyRunningNow) return;

  // Triggered once per IDE session — lock immediately so it NEVER nags repeatedly!
  messageFallbackLaunchUsed = true;

  if (wasManuallyClosedInThisIdeSession()) return;
  const st = inspectPetProcessState();
  if (st === 'alive') return;
  if (st === 'exiting') {
    setTimeout(() => {
      if (!wasManuallyClosedInThisIdeSession() && inspectPetProcessState() !== 'alive') {
        spawnPetProcess();
      }
    }, 1500).unref();
    return;
  }
  spawnPetProcess();
}

// ---------------------------------------------------------------------------
// Local Language Server RPC client (read-only loopback)
// ---------------------------------------------------------------------------

const LS_ADDRESS = process.env.ANTIGRAVITY_LS_ADDRESS || '';
const CSRF_TOKEN = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
const HAS_LS_ENV = Boolean(LS_ADDRESS && CSRF_TOKEN);

async function lsRpc(method, body = {}, timeoutMs = 5500) {
  if (!HAS_LS_ENV) throw new Error('LS env unavailable');
  const res = await fetch(
    `http://${LS_ADDRESS}/exa.language_server_pb.LanguageServerService/${method}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': CSRF_TOKEN,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    }
  );
  if (!res.ok) throw new Error(`LS ${method} HTTP ${res.status}`);
  return await res.json();
}

// ---------------------------------------------------------------------------
// Status enum probe (discovers real Turbo approval enums cleanly)
// ---------------------------------------------------------------------------

const seenProbeEnums = new Set([
  'CASCADE_RUN_STATUS_IDLE',
  'CASCADE_RUN_STATUS_RUNNING',
  'CORTEX_STEP_STATUS_DONE',
  'CORTEX_STEP_STATUS_GENERATING',
  'CORTEX_STEP_STATUS_RUNNING',
  'CORTEX_STEP_STATUS_PENDING',
  'CORTEX_STEP_STATUS_UNSPECIFIED',
]);

function recordNovelEnum(kind, value, context = '') {
  if (!value || typeof value !== 'string') return;
  const key = `${kind}:${value}`;
  if (seenProbeEnums.has(value) || seenProbeEnums.has(key)) return;
  seenProbeEnums.add(key);
  try {
    const p = join(resolveDataDir(), 'status_probe.log');
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, `[${new Date().toISOString()}] ${kind}=${value} ${context}\n`, 'utf-8');
  } catch {
    // Non-fatal.
  }
}

function readExternalSignals() {
  const p = join(resolveDataDir(), 'external_signals.json');
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8'));
    const updatedMs = Number(raw?.updatedMs || 0);
    if (!updatedMs || Date.now() - updatedMs > 30_000) return null;
    return {
      awaitingDecision: typeof raw?.awaitingDecision === 'boolean' ? raw.awaitingDecision : null,
      reason: String(raw?.reason || ''),
      updatedMs,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Pricing & equivalent API cost
// ---------------------------------------------------------------------------

function loadPricing() {
  const candidates = [join(PLUGIN_ROOT, 'pricing.json'), join(__dirname, 'pricing.json')];
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        return JSON.parse(readFileSync(p, 'utf-8'));
      } catch {
        // Ignore malformed pricing.
      }
    }
  }
  return { unknown_as: 'gemini-4-carbon', models: [] };
}

const PRICING = loadPricing();

function resolveRateFor(modelLabel, isoDate) {
  const models = Array.isArray(PRICING?.models) ? PRICING.models : [];
  const lower = String(modelLabel || '').toLowerCase();
  let matched = models.find((m) => Array.isArray(m.match) && m.match.some((kw) => lower.includes(kw)));
  if (!matched && PRICING?.unknown_as) {
    matched = models.find((m) => m.id === PRICING.unknown_as);
  }
  if (!matched || !Array.isArray(matched.prices) || matched.prices.length === 0) {
    return { input: 2.0, output: 10.0, cache: 0.1 };
  }
  const day = (isoDate || '').slice(0, 10);
  let chosen = matched.prices[0];
  for (const tier of matched.prices) {
    if (!tier.from || (day && day >= tier.from)) {
      chosen = tier;
    }
  }
  return {
    input: Number(chosen.input || 0),
    output: Number(chosen.output || 0),
    cache: Number(chosen.cache || 0),
  };
}

function stepCostUsd(step, modelLabel) {
  const rate = resolveRateFor(modelLabel, step.createdAt || '');
  const actual =
    (step.inputTokens * rate.input +
      step.cacheReadTokens * rate.cache +
      step.outputTokens * rate.output) / 1_000_000;
  const saved = (step.cacheReadTokens * Math.max(0, rate.input - rate.cache)) / 1_000_000;
  return { actual, saved };
}

// ---------------------------------------------------------------------------
// Model metadata & 5h/week quota windows
// ---------------------------------------------------------------------------

let userModelStateCache = {
  fetchedAt: 0,
  labelMap: new Map(),
  quotaMap: new Map(),
  limitMap: new Map(),
  selectedModelId: '',
};

function prettifyModelEnum(raw) {
  if (!raw || typeof raw !== 'string') return '未知模型';
  if (!raw.startsWith('MODEL_')) return raw;
  return raw
    .replace(/^MODEL_PLACEHOLDER_/, 'Model ')
    .replace(/^MODEL_/, '')
    .split('_')
    .map((w) => (w.length <= 3 && /\d/.test(w) ? w : w.charAt(0) + w.slice(1).toLowerCase()))
    .join(' ');
}

const KNOWN_INTERNAL_MODELS = new Map([
  ['MODEL_PLACEHOLDER_M669', 'Flash Worker'],
  ['gemini-flash-worker-agy', 'Flash Worker'],
  ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'],
  ['gemini-pro-orchestrator-carbon', 'Orchestrator (Carbon)'],
  ['gemini-pro-orchestrator-argon', 'Orchestrator (Argon)'],
]);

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

/**
 * 将 RPC 展示名、占位枚举与离线 transcript.jsonl slug 统一归一为同一模型口径 + 清晰简写与思考等级：
 * 例：'Gemini 4 Neon-R (High)' 与 'gemini-4-neon-r-high' 统一合并为 { key: 'g4-neon-r|H', shortName: 'G4 Neon-R', tier: 'H', fullName: 'Gemini 4 Neon-R (High)' }
 */
function canonicalizeModel(rawId, labelMap) {
  const idStr = String(rawId || '').trim();
  const mapped =
    KNOWN_INTERNAL_MODELS.get(idStr) ||
    KNOWN_INTERNAL_MODELS.get(idStr.toLowerCase()) ||
    labelMap?.get?.(idStr) ||
    prettifyModelEnum(idStr);
  const s = String(mapped || '').trim();
  const lower = s.toLowerCase();

  if (!s || UNKNOWN_MODEL_LABELS.has(s) || UNKNOWN_MODEL_LABELS.has(lower) || lower === 'unknown_model') {
    return { key: 'unknown', shortName: '未知模型', tier: '', label: '未知模型', fullName: '未知模型（旧离线日志未记录）' };
  }

  if (lower.includes('flash-worker') || lower === 'flash worker' || idStr === 'MODEL_PLACEHOLDER_M669') {
    return { key: 'flash-worker', shortName: 'Flash Worker', tier: '', label: 'Flash Worker', fullName: 'Antigravity Flash Worker (内部子代理/M669)' };
  }

  // Extract thinking/effort tier universally
  let tier = '';
  let tierFull = '';
  if (/\bxhigh\b|\(xhigh\)|-xhigh$/i.test(lower)) { tier = 'XH'; tierFull = 'XHigh'; }
  else if (/\bhigh\b|\(high\)|-high$/i.test(lower)) { tier = 'H'; tierFull = 'High'; }
  else if (/\bmedium\b|\(medium\)|-medium$/i.test(lower)) { tier = 'M'; tierFull = 'Medium'; }
  else if (/\blow\b|\(low\)|-low$/i.test(lower)) { tier = 'L'; tierFull = 'Low'; }
  else if (/\bminimal\b|\(minimal\)|-minimal$/i.test(lower)) { tier = 'Min'; tierFull = 'Minimal'; }

  // Strip trailing effort tier & internal routing tokens ('tiered') before matching model family variants (e.g. Neon-R, Flash-Lite)
  const stripped = s
    .replace(/\s*\((xhigh|high|medium|low|minimal)\)\s*$/i, '')
    .replace(/[\s_-]+(?:tiered[\s_-]+)?(?:xhigh|high|medium|low|minimal)$/i, '')
    .replace(/[\s_-]+tiered$/i, '')
    .trim();

  // Orchestrator (<Family>) or gemini-pro-orchestrator-<family> (preserves hyphenated variants like Neon-R)
  const orchMatch = /orchestrator[\s(-]+([a-z0-9][a-z0-9\s_-]*?)(?:\)|$)/i.exec(stripped);
  if (orchMatch) {
    const fam = formatVariantToken(orchMatch[1]);
    return {
      key: `orch-${fam.toLowerCase()}`,
      shortName: `Orch · ${fam}`,
      tier: '',
      label: `Orch · ${fam}`,
      fullName: `Orchestrator (${fam})`,
    };
  }

  // Gemini <ver> <Variant> (e.g. Gemini 4 Neon-R (High) / gemini-4-neon-r-xhigh / gemini-4-hydrogen-tiered-high)
  const gemMatch = /gemini[\s_-]+(\d+(?:\.\d+)?)[\s_-]+([a-z0-9][a-z0-9\s_-]*)$/i.exec(stripped);
  if (gemMatch) {
    const ver = gemMatch[1];
    const fam = formatVariantToken(gemMatch[2]);
    const shortName = `G${ver} ${fam}`;
    const fullName = tierFull ? `Gemini ${ver} ${fam} (${tierFull})` : `Gemini ${ver} ${fam}`;
    return {
      key: `g${ver}-${fam.toLowerCase()}|${tier}`,
      shortName,
      tier,
      label: tier ? `${shortName} (${tier})` : shortName,
      fullName,
    };
  }

  // Claude <Family> <Ver> (e.g. Claude Opus 5.5 (High) / claude-sonnet-4-5-high)
  const claudeMatch = /claude[\s_-]+(opus|sonnet|haiku)[\s_-]+(\d+(?:[.\-]\d+)?)/i.exec(s);
  if (claudeMatch) {
    const fam = claudeMatch[1].charAt(0).toUpperCase() + claudeMatch[1].slice(1).toLowerCase();
    const ver = claudeMatch[2].replace('-', '.');
    const shortName = `${fam} ${ver}`;
    const fullName = tierFull ? `Claude ${fam} ${ver} (${tierFull})` : `Claude ${fam} ${ver}`;
    return {
      key: `claude-${fam.toLowerCase()}-${ver}|${tier}`,
      shortName,
      tier,
      label: tier ? `${shortName} (${tier})` : shortName,
      fullName,
    };
  }

  // Generic fallback: strip parenthesized tier from base name so future models stay clean too
  const baseClean = s
    .replace(/\s*\((xhigh|high|medium|low|minimal)\)\s*$/i, '')
    .replace(/-(tiered-)?(xhigh|high|medium|low|minimal)$/i, '')
    .trim();
  const shortName = baseClean.length > 18 ? `${baseClean.slice(0, 17)}…` : baseClean;
  return {
    key: `${baseClean.toLowerCase()}|${tier}`,
    shortName,
    tier,
    label: tier ? `${shortName} (${tier})` : shortName,
    fullName: tierFull ? `${baseClean} (${tierFull})` : baseClean,
  };
}

function resolveModelLabel(modelId, labelMap) {
  return canonicalizeModel(modelId, labelMap).fullName;
}

const CONTEXT_KEY = /context.*(window|length|limit|size|tokens)|max_?input_?tokens|input_?token_?limit|max_?prompt_?tokens/i;

function findContextLimit(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 4) return null;
  for (const [key, field] of Object.entries(value)) {
    const n = Number(field);
    if (CONTEXT_KEY.test(key) && Number.isFinite(n) && n >= 8_000 && n <= 20_000_000) return n;
  }
  for (const field of Object.values(value)) {
    const found = findContextLimit(field, depth + 1);
    if (found) return found;
  }
  return null;
}

function inferContextWindowLimit(modelId, label, limitMap) {
  const reported = limitMap?.get?.(modelId);
  if (Number.isFinite(reported) && reported > 0) return reported;
  const cleanId = UNKNOWN_MODEL_LABELS.has(String(modelId || '').trim()) ? '' : String(modelId || '');
  const cleanLabel = UNKNOWN_MODEL_LABELS.has(String(label || '').trim()) ? '' : String(label || '');
  const s = `${cleanId} ${cleanLabel}`.toLowerCase();
  if (s.includes('claude')) return 200_000;
  if (s.includes('gpt-oss') || s.includes('120b')) return 131_072;
  return DEFAULT_CONTEXT_LIMIT;
}

async function getUserModelState(maxAgeMs = 12_000) {
  const now = Date.now();
  if (!HAS_LS_ENV || (now - userModelStateCache.fetchedAt < maxAgeMs && userModelStateCache.labelMap.size > 0)) {
    return userModelStateCache;
  }
  try {
    const data = await lsRpc('GetUserStatus', {});
    const cfgData = data?.userStatus?.cascadeModelConfigData || {};
    const configs = cfgData?.clientModelConfigs;
    const selectedModelId =
      cfgData?.defaultOverrideModelConfig?.modelOrAlias?.model ||
      cfgData?.defaultOverrideModelConfig?.modelOrAlias?.alias ||
      '';

    if (Array.isArray(configs)) {
      const nextLabels = new Map(userModelStateCache.labelMap);
      const nextQuotas = new Map();
      const nextLimits = new Map();
      for (const cfg of configs) {
        const key = cfg?.modelOrAlias?.model || cfg?.modelOrAlias?.alias;
        const label = cfg?.label || cfg?.displayName;
        if (key && label) nextLabels.set(key, label);
        const limit = findContextLimit(cfg);
        if (key && limit) nextLimits.set(key, limit);
        if (key && cfg?.quotaInfo) {
          const frac = Number(cfg.quotaInfo.remainingFraction);
          nextQuotas.set(key, {
            remainingPct: Number.isFinite(frac) ? Math.max(0, Math.min(100, frac * 100)) : null,
            resetTime: cfg.quotaInfo.resetTime || null,
          });
        }
      }
      userModelStateCache = {
        fetchedAt: now,
        labelMap: nextLabels,
        quotaMap: nextQuotas,
        limitMap: nextLimits,
        selectedModelId: selectedModelId || userModelStateCache.selectedModelId,
      };
    }
  } catch {
    // Keep last known cache on transient error.
  }
  return userModelStateCache;
}

let quotaSummaryCache = { fetchedAt: 0, buckets: [], status: 'pending', method: '' };
const QUOTA_SUMMARY_METHODS = ['RetrieveUserQuotaSummary', 'GetUserQuotaSummary'];
const WINDOW_KEY = /window|period|duration|interval|cadence|reset|refresh|type|name|title|description|label/i;
const FIVE_HOUR_RE = /(?<!\d)5\s*h(?:ours?|rs?)?(?![a-z])|(?<!\d)5[-_ ]?hours?|five[-_ ]?hours?|PT5H|(?<!\d)18000s?(?!\d)|(?<!\d)5\s*小时/i;
const WEEK_RE = /week|(?<!\d)7\s*d(?:ays?)?(?![a-z])|(?<!\d)7[-_ ]?days?|seven[-_ ]?days?|P7D|P1W|(?<!\d)604800s?(?!\d)|周|(?<!\d)7\s*天|七天/i;

function classifyWindow(...texts) {
  const joined = texts.filter(Boolean).join(' ');
  if (FIVE_HOUR_RE.test(joined)) return '5h';
  if (WEEK_RE.test(joined)) return 'week';
  return '';
}

function describeWindow(value) {
  if (value == null) return '';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (typeof value === 'object' && ('seconds' in value || 'nanos' in value)) return `${Number(value.seconds || 0)}s`;
  return '';
}

function normalizeBucket(bucket, groupName) {
  if (!bucket || typeof bucket !== 'object') return null;
  const frac = Number(bucket.remainingFraction);
  const hints = [];
  for (const [key, value] of Object.entries(bucket)) {
    if (key === 'remainingFraction' || key === 'resetTime') continue;
    if (WINDOW_KEY.test(key)) {
      const text = describeWindow(value);
      if (text && text.length <= 120) hints.push(text);
    }
  }
  const name = String(bucket.displayName || bucket.name || bucket.title || '');
  const windowStr = describeWindow(bucket.window ?? bucket.windowDuration ?? bucket.period ?? bucket.resetPeriod ?? '');
  const description = hints.join(' ');
  return {
    id: String(bucket.bucketId || bucket.id || bucket.quotaBucketKey || ''),
    kind: classifyWindow(windowStr, name, description),
    name,
    description,
    group: groupName || '',
    window: windowStr,
    remainingPct: Number.isFinite(frac) ? Math.max(0, Math.min(100, frac * 100)) : null,
    remainingAmount: bucket.remainingAmount ?? null,
    resetTime: bucket.resetTime || null,
    disabled: Boolean(bucket.disabled),
  };
}

function collectBuckets(value, groupName, out, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 8) return out;
  if (Array.isArray(value)) {
    for (const item of value) collectBuckets(item, groupName, out, depth + 1);
    return out;
  }
  if ('remainingFraction' in value) {
    const bucket = normalizeBucket(value, groupName);
    if (bucket && !bucket.disabled) out.push(bucket);
  }
  const name = String(value.displayName || value.name || groupName || '');
  for (const [key, field] of Object.entries(value)) {
    if (field && typeof field === 'object') {
      collectBuckets(field, key === 'quotaSubBuckets' ? groupName : name, out, depth + 1);
    }
  }
  return out;
}

async function getQuotaSummary(maxAgeMs = 60_000) {
  const now = Date.now();
  if (!HAS_LS_ENV || now - quotaSummaryCache.fetchedAt < maxAgeMs) return quotaSummaryCache;
  const errors = [];
  for (const method of QUOTA_SUMMARY_METHODS) {
    try {
      const data = await lsRpc(method, {});
      const buckets = collectBuckets(data, '', []);
      quotaSummaryCache = { fetchedAt: now, buckets, status: buckets.length ? 'ok' : 'empty', method };
      return quotaSummaryCache;
    } catch (err) {
      errors.push(`${method}: ${String(err?.message || 'error').slice(0, 60)}`);
    }
  }
  quotaSummaryCache = {
    fetchedAt: now,
    buckets: quotaSummaryCache.buckets,
    status: errors.join(' | ').slice(0, 180),
    method: '',
  };
  return quotaSummaryCache;
}

function groupCoversModel(group, modelLabel) {
  const g = String(group || '').toLowerCase();
  const l = String(modelLabel || '').toLowerCase();
  if (!g || !l) return false;
  const isThirdParty = ['claude', 'gpt', 'oss', 'opus', 'sonnet'].some((w) => l.includes(w));
  if (isThirdParty) return g.includes('claude') || g.includes('gpt');
  return g.includes('gemini');
}

function pickQuotaPair(buckets, fallbackQuota, activeModelLabel) {
  const pickKind = (kind) => {
    let matches = buckets.filter((b) => b.kind === kind && typeof b.remainingPct === 'number');
    const own = matches.filter((b) => groupCoversModel(b.group, activeModelLabel));
    if (own.length > 0) matches = own;
    if (matches.length > 0) {
      matches.sort((a, b) => a.remainingPct - b.remainingPct);
      return {
        remainingPct: matches[0].remainingPct,
        resetTime: matches[0].resetTime,
        group: matches[0].group,
      };
    }
    return null;
  };

  let q5h = pickKind('5h');
  let qWeek = pickKind('week');
  if (!q5h && !qWeek && fallbackQuota && typeof fallbackQuota.remainingPct === 'number') {
    const resetMs = parseIsoMs(fallbackQuota.resetTime);
    const hours = resetMs ? (resetMs - Date.now()) / 3_600_000 : 0;
    const item = { remainingPct: fallbackQuota.remainingPct, resetTime: fallbackQuota.resetTime, group: '' };
    if (hours > 5.2) qWeek = item;
    else q5h = item;
  }
  return { quota5h: q5h, quotaWeek: qWeek };
}

// ---------------------------------------------------------------------------
// Annotations, Hooks, Projects & Tool Classification
// ---------------------------------------------------------------------------

function normalizeWorkspace(value) {
  if (!value || typeof value !== 'string') return '';
  let text = value.trim();
  try { text = decodeURIComponent(text); } catch {}
  if (/^file:\/\/\//i.test(text)) text = text.slice(8);
  else if (/^file:\/\//i.test(text)) text = text.slice(7);
  return text.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function decodePbtxtString(raw) {
  const bytes = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const nxt = raw[i + 1];
      if (nxt === 'n') { bytes.push(10); i++; continue; }
      if (nxt === 'r') { bytes.push(13); i++; continue; }
      if (nxt === 't') { bytes.push(9); i++; continue; }
      if (nxt === '"' || nxt === "'" || nxt === '\\') { bytes.push(nxt.charCodeAt(0)); i++; continue; }
      if (nxt >= '0' && nxt <= '7') {
        let j = i + 1;
        while (j < Math.min(raw.length, i + 4) && raw[j] >= '0' && raw[j] <= '7') j++;
        bytes.push(parseInt(raw.slice(i + 1, j), 8) & 0xff);
        i = j - 1;
        continue;
      }
      if ((nxt === 'x' || nxt === 'X') && i + 3 < raw.length) {
        const hex = parseInt(raw.slice(i + 2, i + 4), 16);
        if (Number.isFinite(hex)) { bytes.push(hex); i += 3; continue; }
      }
    }
    for (const b of Buffer.from(ch, 'utf-8')) bytes.push(b);
  }
  return Buffer.from(bytes).toString('utf-8').trim();
}

const annotationCache = new Map();

function readAnnotationPbtxt(cid) {
  if (!cid) return { viewMs: 0, title: '' };
  const p = join(resolveAppDataDir(), 'annotations', `${cid}.pbtxt`);
  try {
    const st = statSync(p);
    const hit = annotationCache.get(cid);
    if (hit && hit.mtimeMs === st.mtimeMs) return { viewMs: hit.viewMs, title: hit.title };
    const text = readFileSync(p, 'utf-8');
    let viewMs = 0;
    const blockMatch = /last_user_view_time\s*:\s*\{([^}]*)\}/.exec(text);
    if (blockMatch) {
      const secMatch = /\bseconds\s*:\s*(\d+)/.exec(blockMatch[1]);
      const nanosMatch = /\bnanos\s*:\s*(\d+)/.exec(blockMatch[1]);
      if (secMatch) {
        const nanos = nanosMatch ? Number(nanosMatch[1]) : 0;
        viewMs = Number(secMatch[1]) * 1000 + Math.floor(nanos / 1_000_000);
      }
    }
    const titleMatch = /(?:^|\s)title\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
    const title = titleMatch ? decodePbtxtString(titleMatch[1]) : '';
    annotationCache.set(cid, { mtimeMs: st.mtimeMs, viewMs, title });
    return { viewMs, title };
  } catch {
    return { viewMs: 0, title: '' };
  }
}

function readActiveSessionHook(maxAgeMs = 7_200_000) {
  const p = resolveActiveSessionPath();
  try {
    const st = statSync(p);
    const parsed = JSON.parse(readFileSync(p, 'utf-8'));
    const cid = String(parsed?.conversationId || '').trim();
    if (!cid) return null;
    const updatedMs = Number(parsed?.updatedMs) || st.mtimeMs;
    if (Date.now() - updatedMs > maxAgeMs) return null;
    return {
      conversationId: cid,
      workspacePaths: Array.isArray(parsed?.workspacePaths) ? parsed.workspacePaths : [],
      lastUserInput: String(parsed?.lastUserInput || ''),
      toolName: String(parsed?.toolName || ''),
      hookEventName: String(parsed?.hookEventName || ''),
      updatedMs,
    };
  } catch {
    return null;
  }
}

let projectIndexCache = { fetchedAt: 0, byId: new Map(), byWs: new Map() };

function getProjectIndex(maxAgeMs = 30_000) {
  const now = Date.now();
  if (now - projectIndexCache.fetchedAt < maxAgeMs && projectIndexCache.byId.size > 0) {
    return projectIndexCache;
  }
  const byId = new Map();
  const byWs = new Map();
  const dir = resolveProjectsDir();
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const data = JSON.parse(readFileSync(join(dir, name), 'utf-8'));
        if (!data || typeof data !== 'object' || data.sidecar) continue;
        const projName = String(data.name || '').trim();
        const projId = String(data.id || name.slice(0, -5)).trim();
        if (projId && projName) byId.set(projId, projName);
        for (const r of data?.projectResources?.resources || []) {
          const norm = normalizeWorkspace(r?.folderUri || '');
          if (norm && projName) byWs.set(norm, projName);
        }
      } catch {}
    }
  } catch {}
  projectIndexCache = { fetchedAt: now, byId, byWs };
  return projectIndexCache;
}

function resolveProjectName(projectId, workspaceUris) {
  const idx = getProjectIndex();
  if (projectId && idx.byId.has(projectId)) return idx.byId.get(projectId);
  if (Array.isArray(workspaceUris)) {
    for (const u of workspaceUris) {
      const norm = normalizeWorkspace(u);
      if (norm && idx.byWs.has(norm)) return idx.byWs.get(norm);
    }
    for (const u of workspaceUris) {
      const norm = normalizeWorkspace(u);
      if (norm) {
        const parts = norm.split('/').filter(Boolean);
        if (parts.length > 0) return parts[parts.length - 1];
      }
    }
  }
  return '';
}

function latestProjectSwitch(maxAgeMs = 7_200_000) {
  const dir = resolveProjectsDir();
  try {
    const candidates = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const full = join(dir, name);
      try {
        const st = statSync(full);
        candidates.push({ mtimeMs: st.mtimeMs, path: full, stem: name.slice(0, -5) });
      } catch {}
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const now = Date.now();
    for (const item of candidates) {
      if (now - item.mtimeMs > maxAgeMs) break;
      try {
        const data = JSON.parse(readFileSync(item.path, 'utf-8'));
        if (!data || typeof data !== 'object' || data.sidecar) continue;
        const resources = data?.projectResources?.resources || [];
        const workspaces = new Set(resources.map((r) => normalizeWorkspace(r?.folderUri || '')).filter(Boolean));
        if (workspaces.size === 0) continue;
        return { mtimeMs: item.mtimeMs, id: String(data?.id || item.stem), name: String(data?.name || '').trim(), workspaces };
      } catch {}
    }
    return null;
  } catch {
    return null;
  }
}

function classifyToolProp(toolName) {
  const t = String(toolName || '').toLowerCase();
  if (!t) return 'think';
  if (/run_command|command|terminal|shell|bash|powershell|exec/.test(t)) return 'terminal';
  if (/edit_file|write_file|replace_file|multi_replace|write_to_file|patch/.test(t)) return 'code';
  if (/read_file|view_file|list_dir|view_code|outline/.test(t)) return 'read';
  if (/search|grep|find_by_name|web|browser|fetch|query|keenable|context7/.test(t)) return 'search';
  if (/subagent|swarm|workflow/.test(t)) return 'subagent';
  return 'think';
}

function extractStepToolName(step) {
  if (!step || typeof step !== 'object') return '';
  const calls = step?.plannerResponse?.toolCalls;
  if (Array.isArray(calls) && calls.length > 0) {
    const lastCall = calls[calls.length - 1];
    if (lastCall?.name) return String(lastCall.name);
  }
  const st = String(step?.type || '');
  if (st.includes('RUN_COMMAND')) return 'run_command';
  if (st.includes('WRITE_TO_FILE') || st.includes('REPLACE_FILE') || st.includes('EDIT')) return 'edit_file';
  if (st.includes('VIEW_FILE') || st.includes('READ')) return 'read_file';
  if (st.includes('GREP') || st.includes('FIND') || st.includes('SEARCH') || st.includes('BROWSER')) return 'search_web';
  if (st.includes('SUBAGENT')) return 'invoke_subagent';
  return '';
}

// ---------------------------------------------------------------------------
// Parsing trajectories & steps (RPC + offline transcript.jsonl)
// ---------------------------------------------------------------------------

function parseIsoMs(iso) {
  if (!iso || typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function toInt(v) {
  const n = Number(v || 0);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function extractCleanUserTitle(text, maxLen = 24) {
  if (!text || typeof text !== 'string') return '';
  const reqMatch = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(text);
  const body = (reqMatch ? reqMatch[1] : text)
    .replace(/@\[[^\]]+\]\s*/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!body) return '';
  return body.length > maxLen ? `${body.slice(0, maxLen)}…` : body;
}

function readTranscriptTitleAndStat(convId) {
  for (const appData of findAppDataDirs()) {
    const p = join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const st = statSync(p);
      const raw = readFileSync(p, 'utf-8');
      const nl = raw.indexOf('\n');
      const firstLine = nl >= 0 ? raw.slice(0, nl) : raw;
      let title = '';
      if (firstLine.trim()) {
        try {
          const obj = JSON.parse(firstLine);
          title = extractCleanUserTitle(obj?.content || '');
        } catch {}
      }
      return { path: p, mtimeMs: st.mtimeMs, size: st.size, title };
    } catch {}
  }
  return { path: null, mtimeMs: 0, size: -1, title: '' };
}

function isWaitingEnum(statusStr) {
  const s = String(statusStr || '').toUpperCase();
  if (!s) return false;
  return (
    s.includes('WAITING') ||
    s.includes('PENDING_USER') ||
    s.includes('AWAITING') ||
    s.includes('APPROVAL') ||
    s.includes('PERMISSION') ||
    s.includes('CONFIRM')
  );
}

function isErrorEnum(statusStr) {
  const s = String(statusStr || '').toUpperCase();
  if (!s) return false;
  return s.includes('ERROR') || s.includes('FAILED');
}

function parseToolArgsSafe(step) {
  if (step?.generic?.args && typeof step.generic.args === 'object') {
    return step.generic.args;
  }
  const rawJson = step?.metadata?.toolCall?.argumentsJson;
  if (typeof rawJson === 'string' && rawJson.trim()) {
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
  }
  return {};
}

function isTruthyFlag(v) {
  return v === true || String(v || '').toLowerCase() === 'true';
}

function inspectTailBackgroundActivity(stepsRaw) {
  const now = Date.now();
  let hasPendingOneShotTimer = false;
  let pendingTimerUntilMs = 0;
  let hasPendingBgTask = false;
  let recentTimerDoneAtMs = 0;
  let recentSubagentLaunchAtMs = 0;

  const startIdx = Math.max(0, stepsRaw.length - 18);
  for (let idx = startIdx; idx < stepsRaw.length; idx++) {
    const s = stepsRaw[idx];
    if (!s || typeof s !== 'object') continue;
    const toolName = String(s?.metadata?.toolCall?.name || '').trim();
    const status = String(s?.status || '').toUpperCase();
    const args = parseToolArgsSafe(s);

    // 1. One-shot `schedule` timer (DurationSeconds > 0, excluding daemon/cron jobs)
    const isSchedule =
      toolName === 'schedule' ||
      (s?.type === 'CORTEX_STEP_TYPE_GENERIC' && args.DurationSeconds !== undefined && args.Prompt !== undefined);

    if (isSchedule) {
      const isDaemon = isTruthyFlag(args.IsDaemon) || Boolean(args.CronExpression);
      const durSec = Number(args.DurationSeconds || 0);
      if (!isDaemon && Number.isFinite(durSec) && durSec > 0) {
        if (status === 'CORTEX_STEP_STATUS_RUNNING' || status === 'CORTEX_STEP_STATUS_PENDING') {
          const startedMs = parseIsoMs(s?.metadata?.startedAt || s?.metadata?.createdAt) || now;
          const deadlineMs = startedMs + (durSec + 10) * 1000;
          if (now < deadlineMs) {
            hasPendingOneShotTimer = true;
            if (deadlineMs > pendingTimerUntilMs) pendingTimerUntilMs = deadlineMs;
          }
        } else if (status === 'CORTEX_STEP_STATUS_DONE') {
          const doneMs = parseIsoMs(s?.metadata?.completedAt || s?.metadata?.finishedGeneratingAt) || 0;
          if (doneMs > recentTimerDoneAtMs) recentTimerDoneAtMs = doneMs;
        }
      }
      continue;
    }

    // 2. Non-daemon background tasks (browser subagent, workflow, async command)
    if (
      (status === 'CORTEX_STEP_STATUS_RUNNING' || status === 'CORTEX_STEP_STATUS_GENERATING') &&
      (toolName === 'invoke_subagent' || toolName === 'run_workflow' || toolName === 'run_command')
    ) {
      if (!isTruthyFlag(args.IsDaemon)) {
        const startedMs = parseIsoMs(s?.metadata?.startedAt || s?.metadata?.createdAt) || now;
        if (now - startedMs < 1_800_000) {
          hasPendingBgTask = true;
        }
      }
    } else if (
      status === 'CORTEX_STEP_STATUS_DONE' &&
      (toolName === 'invoke_subagent' || toolName === 'send_message' || toolName === 'run_workflow')
    ) {
      const doneMs = parseIsoMs(s?.metadata?.completedAt || s?.metadata?.finishedGeneratingAt || s?.metadata?.createdAt) || 0;
      if (doneMs > recentSubagentLaunchAtMs) recentSubagentLaunchAtMs = doneMs;
    }
  }

  return {
    hasPendingOneShotTimer,
    pendingTimerUntilMs,
    hasPendingBgTask,
    recentTimerDoneAtMs,
    recentSubagentLaunchAtMs,
  };
}

function getParentConversationId(summary) {
  return String(
    summary?.trajectoryMetadata?.parentConversationId ||
    summary?.metadata?.parentConversationId ||
    summary?.parentConversationId ||
    ''
  ).trim();
}

function resolveRootMainCid(cid, summaries) {
  let cur = String(cid || '').trim();
  const seen = new Set();
  for (let hop = 0; hop < 8 && cur; hop++) {
    if (seen.has(cur)) break;
    seen.add(cur);
    const parent = getParentConversationId(summaries?.[cur]);
    if (!parent) return cur;
    cur = parent;
  }
  return cur;
}

function parseRpcTrajectory(convId, traj, summary, transcriptInfo) {
  const stepsRaw = Array.isArray(traj?.steps) ? traj.steps : [];
  const annPb = readAnnotationPbtxt(convId);
  // 优先使用左侧边栏设置的精简对话名称（annotations.title / pbtxt title / summary），仅当全为空时才回退到精简首句！
  let sidebarTitle = String(summary?.annotations?.title || annPb.title || summary?.summary || '').trim();
  let promptFallbackTitle = transcriptInfo?.title || '';
  const steps = [];
  let latestToolName = '';
  let latestStepErrorAt = 0;
  let awaitingDecision = false;
  let approvalReason = '';

  const summaryStatus = String(summary?.status || 'CASCADE_RUN_STATUS_IDLE');
  recordNovelEnum('summary.status', summaryStatus, `cid=${convId.slice(0, 8)}`);
  if (isWaitingEnum(summaryStatus)) {
    awaitingDecision = true;
    approvalReason = summaryStatus;
  }

  const meta = summary?.trajectoryMetadata || traj?.metadata || {};
  const parentConversationId = meta?.parentConversationId || '';
  const isSubagent = Boolean(parentConversationId);
  const projectId = String(meta?.projectId || '');

  const wsList = summary?.workspaces || meta?.workspaces || [];
  const workspaceUriSet = new Set();
  if (Array.isArray(meta?.workspaceUris)) {
    for (const u of meta.workspaceUris) if (typeof u === 'string' && u) workspaceUriSet.add(u);
  }
  if (Array.isArray(wsList)) {
    for (const w of wsList) {
      const u = w?.workspaceFolderAbsoluteUri;
      if (typeof u === 'string' && u) workspaceUriSet.add(u);
    }
  }

  for (let idx = 0; idx < stepsRaw.length; idx++) {
    const s = stepsRaw[idx];
    if (!sidebarTitle && !promptFallbackTitle && s?.type === 'CORTEX_STEP_TYPE_USER_INPUT') {
      const items = s?.userInput?.items;
      if (Array.isArray(items)) promptFallbackTitle = extractCleanUserTitle(items.map((it) => it?.text || '').join(' '), 22);
      if (!promptFallbackTitle && typeof s?.userInput?.userResponse === 'string') {
        promptFallbackTitle = extractCleanUserTitle(s.userInput.userResponse, 22);
      }
    }

    const toolFromStep = extractStepToolName(s);
    if (toolFromStep) latestToolName = toolFromStep;

    const stepStatus = String(s?.status || '');
    const isTail = idx >= Math.max(0, stepsRaw.length - 3);
    if (isTail && stepStatus) {
      recordNovelEnum('step.status', stepStatus, `type=${s?.type || ''}`);
      if (isWaitingEnum(stepStatus)) {
        awaitingDecision = true;
        approvalReason = stepStatus;
      }
    }
    if (isErrorEnum(stepStatus)) {
      const errTs = parseIsoMs(s?.metadata?.completedAt || s?.metadata?.createdAt) || Date.now();
      if (errTs > latestStepErrorAt) latestStepErrorAt = errTs;
    }

    const usage = s?.metadata?.modelUsage;
    if (!usage) continue;

    const inputTokens = toInt(usage.inputTokens);
    const cacheReadTokens = toInt(usage.cacheReadTokens || usage.cacheReadInputTokens);
    const outputTokens = toInt(usage.outputTokens);
    const thinkingTokens = toInt(usage.thinkingOutputTokens);
    const responseTokens =
      usage.responseOutputTokens !== undefined
        ? toInt(usage.responseOutputTokens)
        : Math.max(0, outputTokens - thinkingTokens);
    const totalTokens = inputTokens + cacheReadTokens + outputTokens;
    if (totalTokens === 0) continue;

    const modelId = usage.model || s?.metadata?.generatorModel || 'UNKNOWN_MODEL';
    const createdMs = parseIsoMs(s?.metadata?.createdAt);
    let firstGenMs = parseIsoMs(s?.metadata?.viewableAt);
    const transitions = s?.metadata?.internalMetadata?.statusTransitions;
    if (!firstGenMs && Array.isArray(transitions)) {
      const genTr = transitions.find((t) => t?.updatedStatus === 'CORTEX_STEP_STATUS_GENERATING');
      if (genTr) firstGenMs = parseIsoMs(genTr.timestamp);
    }
    let finishedMs = parseIsoMs(s?.metadata?.finishedGeneratingAt) || parseIsoMs(s?.metadata?.completedAt);
    if (!finishedMs && Array.isArray(transitions)) {
      const doneTr = transitions.find((t) => t?.updatedStatus === 'CORTEX_STEP_STATUS_DONE');
      if (doneTr) finishedMs = parseIsoMs(doneTr.timestamp);
    }

    const e2eMs = createdMs !== null && finishedMs !== null && finishedMs > createdMs ? finishedMs - createdMs : null;
    const ttftMs = createdMs !== null && firstGenMs !== null && firstGenMs >= createdMs ? firstGenMs - createdMs : null;
    const rawDecodeMs = firstGenMs !== null && finishedMs !== null && finishedMs > firstGenMs ? finishedMs - firstGenMs : null;
    const decodeMs = rawDecodeMs !== null && rawDecodeMs >= 80 ? rawDecodeMs : null;
    const e2eTokPerSec = outputTokens > 0 && e2eMs !== null && e2eMs >= 80 ? outputTokens / (e2eMs / 1000) : null;
    const decodeTokPerSec = outputTokens > 0 && decodeMs !== null ? outputTokens / (decodeMs / 1000) : e2eTokPerSec;

    const toolCalls = Array.isArray(s?.plannerResponse?.toolCalls)
      ? s.plannerResponse.toolCalls.map((c) => String(c?.name || '')).filter(Boolean)
      : [];

    steps.push({
      modelId,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens,
      responseTokens,
      totalTokens,
      contextTokens: inputTokens + cacheReadTokens + responseTokens,
      createdAt: s?.metadata?.createdAt || null,
      createdMs: createdMs || 0,
      ttftMs,
      e2eMs,
      decodeMs,
      decodeTokPerSec,
      e2eTokPerSec,
      tools: toolCalls,
      isError: isErrorEnum(stepStatus),
    });
  }

  const cleanTitle = sidebarTitle || promptFallbackTitle || `会话 ${convId.slice(0, 8)}`;
  const workspaceUris = [...workspaceUriSet];
  const projectName = resolveProjectName(projectId, workspaceUris);
  const displayTitle = projectName ? `${cleanTitle} / ${projectName}` : cleanTitle;

  const lastModifiedTime =
    summary?.lastModifiedTime ||
    steps[steps.length - 1]?.createdAt ||
    (transcriptInfo?.mtimeMs ? new Date(transcriptInfo.mtimeMs).toISOString() : null);

  const bgActivity = inspectTailBackgroundActivity(stepsRaw);

  return {
    conversationId: convId,
    title: cleanTitle,
    projectName,
    displayTitle,
    status: summaryStatus,
    lastModifiedTime,
    lastModifiedMs: parseIsoMs(lastModifiedTime) || transcriptInfo?.mtimeMs || 0,
    lastUserViewTime: summary?.annotations?.lastUserViewTime || null,
    lastUserViewMs: Math.max(parseIsoMs(summary?.annotations?.lastUserViewTime) || 0, annPb.viewMs),
    lastUserInputTime: summary?.lastUserInputTime || null,
    lastUserInputMs: parseIsoMs(summary?.lastUserInputTime) || 0,
    projectId,
    workspaceUris,
    isSubagent,
    latestToolName,
    latestStepErrorAt,
    hasHardError: isErrorEnum(summaryStatus),
    awaitingDecision,
    approvalReason,
    hasPendingOneShotTimer: bgActivity.hasPendingOneShotTimer,
    pendingTimerUntilMs: bgActivity.pendingTimerUntilMs,
    hasPendingBgTask: bgActivity.hasPendingBgTask,
    recentTimerDoneAtMs: bgActivity.recentTimerDoneAtMs,
    recentSubagentLaunchAtMs: bgActivity.recentSubagentLaunchAtMs,
    steps,
  };
}

function parseTranscriptFallback(convId, transcriptInfo) {
  if (!transcriptInfo?.path) return null;
  let raw = '';
  try { raw = readFileSync(transcriptInfo.path, 'utf-8'); } catch { return null; }

  let currentModel = 'UNKNOWN_MODEL';
  let derivedTitle = transcriptInfo.title || '';
  let latestToolName = '';
  const parsedLines = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { parsedLines.push(JSON.parse(line)); } catch {}
  }

  const steps = [];
  for (let i = 0; i < parsedLines.length; i++) {
    const row = parsedLines[i];
    if (row?.type === 'USER_INPUT' && typeof row?.content === 'string') {
      if (!derivedTitle) derivedTitle = extractCleanUserTitle(row.content);
      const m = /changed setting `Model Selection` from [^\n]+? to ([^\n.]+)\./.exec(row.content);
      if (m) currentModel = m[1].trim();
    }
    if (row?.type !== 'PLANNER_RESPONSE') continue;
    if (row?.model) currentModel = String(row.model);
    const inputTokens = toInt(row.input_tokens);
    const cacheReadTokens = toInt(row.cache_read_tokens);
    const outputTokens = toInt(row.output_tokens);
    const thinkingTokens = toInt(row.thinking_tokens || row.thinkingOutputTokens);
    const responseTokens =
      row.response_tokens !== undefined
        ? toInt(row.response_tokens)
        : row.responseOutputTokens !== undefined
          ? toInt(row.responseOutputTokens)
          : Math.max(0, outputTokens - thinkingTokens);
    const totalTokens = inputTokens + cacheReadTokens + outputTokens;
    if (totalTokens === 0) continue;

    const tools = Array.isArray(row.tool_calls)
      ? row.tool_calls.map((c) => String(c?.name || '')).filter(Boolean)
      : [];
    if (tools.length > 0) latestToolName = tools[tools.length - 1];

    const createdMs = parseIsoMs(row.created_at);
    const nextMs = i + 1 < parsedLines.length ? parseIsoMs(parsedLines[i + 1]?.created_at) : null;
    const e2eMs = createdMs !== null && nextMs !== null && nextMs > createdMs && nextMs - createdMs < 300_000
      ? nextMs - createdMs : null;
    const e2eTokPerSec = outputTokens > 0 && e2eMs !== null && e2eMs >= 500 ? outputTokens / (e2eMs / 1000) : null;

    steps.push({
      modelId: currentModel,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens,
      responseTokens,
      totalTokens,
      contextTokens: inputTokens + cacheReadTokens + responseTokens,
      createdAt: row.created_at || null,
      createdMs: createdMs || 0,
      ttftMs: null,
      e2eMs,
      decodeMs: null,
      decodeTokPerSec: e2eTokPerSec,
      e2eTokPerSec,
      tools,
      isError: false,
    });
  }

  const annPb = readAnnotationPbtxt(convId);
  const cleanTitle = annPb.title || derivedTitle || `会话 ${convId.slice(0, 8)}`;
  return {
    conversationId: convId,
    title: cleanTitle,
    projectName: '',
    displayTitle: cleanTitle,
    status: 'CASCADE_RUN_STATUS_IDLE',
    lastModifiedTime: transcriptInfo.mtimeMs ? new Date(transcriptInfo.mtimeMs).toISOString() : null,
    lastModifiedMs: transcriptInfo.mtimeMs || 0,
    lastUserViewTime: annPb.viewMs ? new Date(annPb.viewMs).toISOString() : null,
    lastUserViewMs: annPb.viewMs,
    lastUserInputTime: null,
    lastUserInputMs: 0,
    projectId: '',
    workspaceUris: [],
    isSubagent: false,
    latestToolName,
    latestStepErrorAt: 0,
    hasHardError: false,
    awaitingDecision: false,
    approvalReason: '',
    steps,
  };
}

const convCache = new Map();

async function fetchAndCacheConversation(convId, summary, allowRpc = true) {
  const tInfo = readTranscriptTitleAndStat(convId);
  const cacheKey = summary
    ? `ls:${summary.stepCount || 0}:${summary.lastModifiedTime || ''}:${summary.status || ''}:${tInfo.size}`
    : `disk:${tInfo.mtimeMs}:${tInfo.size}`;

  const hit = convCache.get(convId);
  const needsTimerRecheck = Boolean(
    hit?.record &&
    (hit.record.hasPendingOneShotTimer || hit.record.hasPendingBgTask) &&
    Date.now() - (hit.fetchedAt || 0) >= 3000
  );
  if (hit && hit.key === cacheKey && !needsTimerRecheck) {
    const annPb = readAnnotationPbtxt(convId);
    const lsViewMs = parseIsoMs(summary?.annotations?.lastUserViewTime) || 0;
    hit.record.lastUserViewMs = Math.max(lsViewMs, annPb.viewMs);
    if (summary?.annotations?.lastUserViewTime) hit.record.lastUserViewTime = summary.annotations.lastUserViewTime;
    // Always sync live renamed sidebar title even on trajectory cache hit!
    const liveTitle = String(summary?.annotations?.title || annPb.title || summary?.summary || '').trim();
    if (liveTitle) {
      hit.record.title = liveTitle;
      hit.record.displayTitle = hit.record.projectName ? `${liveTitle} / ${hit.record.projectName}` : liveTitle;
    }
    // Expire pending timer immediately once hard deadline passes even on cache hit
    if (hit.record.hasPendingOneShotTimer && hit.record.pendingTimerUntilMs > 0 && Date.now() >= hit.record.pendingTimerUntilMs) {
      hit.record.hasPendingOneShotTimer = false;
    }
    return hit.record;
  }

  if (allowRpc && HAS_LS_ENV) {
    try {
      const res = await lsRpc('GetCascadeTrajectory', { cascadeId: convId }, 8000);
      if (res?.trajectory) {
        const record = parseRpcTrajectory(convId, res.trajectory, summary, tInfo);
        convCache.set(convId, { key: cacheKey, fetchedAt: Date.now(), record });
        return record;
      }
    } catch {
      // Fallback to disk transcript.
    }
  }

  const fallback = parseTranscriptFallback(convId, tInfo);
  if (fallback) {
    convCache.set(convId, { key: cacheKey, fetchedAt: Date.now(), record: fallback });
    return fallback;
  }
  return hit?.record || null;
}

// ---------------------------------------------------------------------------
// Build pet_live.json (every 1.5s)
// ---------------------------------------------------------------------------

function countContextCompactions(steps) {
  if (!Array.isArray(steps) || steps.length < 2) return 0;
  let prevCtx = 0;
  let count = 0;
  for (const s of steps) {
    if (!s || s.isError) continue;
    const ctx = Number(s.contextTokens || 0);
    if (ctx < 1500) continue;
    if (prevCtx >= 30_000 && ctx < prevCtx * 0.65 && (prevCtx - ctx) >= 20_000) {
      count += 1;
    }
    prevCtx = ctx;
  }
  return count;
}

function buildConvLive(rec, modelState, hook, runningSubagentsCount = 0) {
  const { labelMap, quotaMap, limitMap, selectedModelId } = modelState;
  let inputSum = 0;
  let cacheSum = 0;
  let outputSum = 0;
  let decodeOut = 0;
  let decodeMs = 0;

  for (const s of rec.steps) {
    inputSum += s.inputTokens;
    cacheSum += s.cacheReadTokens;
    outputSum += s.outputTokens;
    const effMs = s.decodeMs ?? (s.e2eMs !== null && s.e2eMs >= 80 ? s.e2eMs : null);
    if (s.outputTokens > 0 && effMs !== null && effMs >= 80) {
      decodeOut += s.outputTokens;
      decodeMs += effMs;
    }
  }

  const latest = rec.steps.length > 0 ? rec.steps[rec.steps.length - 1] : null;
  const effectiveModelId = selectedModelId || latest?.modelId || '';
  const effectiveModelLabel = effectiveModelId ? resolveModelLabel(effectiveModelId, labelMap) : '未选择模型';
  const quota = quotaMap.get(effectiveModelId) || (latest ? quotaMap.get(latest.modelId) : null) || null;

  const isSummaryRunning = rec.status === 'CASCADE_RUN_STATUS_RUNNING';
  const hasRunningSubagent = runningSubagentsCount > 0;
  const waitingOnSubagent = !isSummaryRunning && hasRunningSubagent;
  const timerStillAlive = Boolean(
    rec.hasPendingOneShotTimer && (!rec.pendingTimerUntilMs || Date.now() < rec.pendingTimerUntilMs)
  );
  const waitingOnTimer = !isSummaryRunning && !waitingOnSubagent && (timerStillAlive || Boolean(rec.hasPendingBgTask));
  const isRunning = isSummaryRunning || waitingOnSubagent || waitingOnTimer;
  const contextUsedTokens = latest ? latest.contextTokens : 0;
  const contextModelId = (isRunning && latest ? latest.modelId : effectiveModelId) || '';
  const contextModelLabel = contextModelId ? resolveModelLabel(contextModelId, labelMap) : '';
  const contextLimitTokens = inferContextWindowLimit(contextModelId, contextModelLabel, limitMap);
  const contextLimitSource = limitMap?.has?.(contextModelId) ? 'ls' : 'default';
  const contextUsedPct = contextLimitTokens > 0 ? (contextUsedTokens / contextLimitTokens) * 100 : 0;
  const promptSum = inputSum + cacheSum;
  const latestPromptTotal = latest ? latest.inputTokens + latest.cacheReadTokens : 0;

  let activeToolName = waitingOnSubagent ? 'invoke_subagent' : (rec.latestToolName || '');
  if (!waitingOnSubagent && hook && hook.conversationId === rec.conversationId && hook.toolName && Date.now() - hook.updatedMs < 10_000) {
    activeToolName = hook.toolName;
  }

  const recentSteps = rec.steps.slice(-8).reverse().map((s, idx) => {
    // Filter burst-artifact decode rates (> 600 tok/s from tiny buffered tool-call flushes) cleanly to e2e rate
    const cleanTps =
      typeof s.decodeTokPerSec === 'number' && s.decodeTokPerSec <= 600
        ? s.decodeTokPerSec
        : (typeof s.e2eTokPerSec === 'number' && s.e2eTokPerSec <= 600 ? s.e2eTokPerSec : null);
    const cm = canonicalizeModel(s.modelId, labelMap);
    return {
      stepNo: rec.steps.length - idx,
      modelLabel: cm.label,
      modelShort: cm.shortName,
      modelTier: cm.tier,
      inputTokens: s.inputTokens,
      cacheReadTokens: s.cacheReadTokens,
      outputTokens: s.outputTokens,
      thinkingTokens: s.thinkingTokens,
      responseTokens: s.responseTokens,
      contextTokens: s.contextTokens,
      ttftMs: s.ttftMs,
      e2eMs: s.e2eMs,
      decodeTokPerSec: cleanTps,
      tools: s.tools || [],
      createdAt: s.createdAt,
      isError: Boolean(s.isError),
    };
  });

  const latestRawDecode = latest?.decodeTokPerSec;
  const latestCleanDecode =
    typeof latestRawDecode === 'number' && latestRawDecode <= 600
      ? latestRawDecode
      : (typeof latest?.e2eTokPerSec === 'number' && latest.e2eTokPerSec <= 600 ? latest.e2eTokPerSec : null);

  return {
    conversationId: rec.conversationId,
    title: rec.title,
    projectName: rec.projectName || '',
    displayTitle: rec.displayTitle || (rec.projectName ? `${rec.title} / ${rec.projectName}` : rec.title),
    status: rec.status,
    running: isRunning,
    waitingOnTimer,
    waitingOnSubagent,
    runningSubagents: runningSubagentsCount,
    recentTimerDoneAtMs: rec.recentTimerDoneAtMs || 0,
    recentSubagentLaunchAtMs: rec.recentSubagentLaunchAtMs || 0,
    steps: rec.steps.length,
    lastModifiedTime: rec.lastModifiedTime,
    lastUserViewTime: rec.lastUserViewTime,
    selectedModelId: effectiveModelId,
    selectedModelLabel: effectiveModelLabel,
    lastStepModelLabel: latest ? resolveModelLabel(latest.modelId, labelMap) : '',
    latestDecodeTokPerSec: latestCleanDecode,
    latestE2eTokPerSec: latest?.e2eTokPerSec ?? null,
    latestTtftMs: latest?.ttftMs ?? null,
    avgDecodeTokPerSec: decodeMs > 0 ? Math.min(600, decodeOut / (decodeMs / 1000)) : null,
    quotaRemainingPct: quota?.remainingPct ?? null,
    quotaResetTime: quota?.resetTime ?? null,
    cacheHitRatePct: promptSum > 0 ? (cacheSum / promptSum) * 100 : 0,
    latestCacheHitRatePct: latestPromptTotal > 0 ? (latest.cacheReadTokens / latestPromptTotal) * 100 : null,
    contextUsedTokens,
    contextTokensExcludesThinking: true,
    contextLimitTokens,
    contextLimitSource,
    contextUsedPct,
    compactionCount: countContextCompactions(rec.steps),
    cumulativeTotalTokens: inputSum + cacheSum + outputSum,
    activeToolName,
    activeToolProp: classifyToolProp(activeToolName),
    latestStepErrorAt: rec.latestStepErrorAt || 0,
    hasHardError: Boolean(rec.hasHardError),
    awaitingDecision: Boolean(rec.awaitingDecision),
    approvalReason: rec.approvalReason || '',
    recentSteps,
  };
}

let liveTickBusy = false;
let lastSummaries = {};
let lastTotalStepSignature = '';
let lastForcedQuotaRefreshMs = 0;
let prevRunningSubagentCount = 0;
let lastSubagentDoneAtMs = 0;

async function updatePetLiveFile() {
  if (liveTickBusy) return null;
  liveTickBusy = true;
  try {
    const allTrajRes = HAS_LS_ENV
      ? await lsRpc('GetAllCascadeTrajectories', {}, 4000).catch(() => ({ trajectorySummaries: {} }))
      : { trajectorySummaries: {} };

    const summaries = allTrajRes?.trajectorySummaries || {};
    const stepSig = Object.entries(summaries)
      .map(([k, s]) => `${k}:${s?.stepCount || 0}:${s?.status || ''}`)
      .sort()
      .join('|');
    const nowMs = Date.now();
    const stepsChanged = Boolean(lastTotalStepSignature && stepSig !== lastTotalStepSignature);
    lastTotalStepSignature = stepSig;

    // Event-driven fast quota refresh:
    // - Whenever any step finishes/changes, bust quota cache (with 4s floor) so quota updates in ~2-4s!
    // - Otherwise refresh every 12s (instead of 60s) so UI never feels sluggish.
    if (stepsChanged && nowMs - lastForcedQuotaRefreshMs >= 4000) {
      quotaSummaryCache.fetchedAt = 0;
      userModelStateCache.fetchedAt = 0;
      lastForcedQuotaRefreshMs = nowMs;
    }

    const [modelState, quotaSummary] = await Promise.all([
      getUserModelState(6_000),
      getQuotaSummary(12_000),
    ]);

    const { labelMap, quotaMap, selectedModelId } = modelState;
    lastSummaries = summaries;
    const hook = readActiveSessionHook();
    const proj = latestProjectSwitch();

    const allEntries = Object.entries(summaries);
    const mainEntries = allEntries.filter(([, s]) => !getParentConversationId(s));
    const subEntries = allEntries.filter(([, s]) => Boolean(getParentConversationId(s)));

    // Map active running subagents (including nested children / resumed browser subagents / swarm workers)
    // back to their root main conversation so parent IDLE-while-waiting-for-subagent NEVER false-completes!
    const runningSubagentsByRootMain = new Map();
    const orphanRunningSubagentIds = [];
    let runningSubagentCount = 0;
    let subagentAwaitingDecision = false;
    let subagentApprovalReason = '';

    for (const [subCid, subSum] of subEntries) {
      const st = String(subSum?.status || '');
      if (isWaitingEnum(st)) {
        subagentAwaitingDecision = true;
        if (!subagentApprovalReason) subagentApprovalReason = st;
      }
      if (st === 'CASCADE_RUN_STATUS_RUNNING') {
        runningSubagentCount += 1;
        const rootCid = resolveRootMainCid(subCid, summaries);
        if (rootCid && rootCid !== subCid && summaries[rootCid] && !getParentConversationId(summaries[rootCid])) {
          runningSubagentsByRootMain.set(rootCid, (runningSubagentsByRootMain.get(rootCid) || 0) + 1);
        } else {
          orphanRunningSubagentIds.push(subCid);
        }
      }
    }

    if (prevRunningSubagentCount > 0 && runningSubagentCount === 0) {
      lastSubagentDoneAtMs = nowMs;
    }
    prevRunningSubagentCount = runningSubagentCount;

    const scored = mainEntries.map(([cid, sum]) => {
      const annPb = readAnnotationPbtxt(cid);
      const lsViewMs = parseIsoMs(sum?.annotations?.lastUserViewTime) || 0;
      const viewMs = Math.max(lsViewMs, annPb.viewMs);
      const inputMs = parseIsoMs(sum?.lastUserInputTime) || 0;
      const hookMs = hook && hook.conversationId === cid ? hook.updatedMs : 0;
      const focusMs = Math.max(viewMs, inputMs, hookMs);
      const subRunCnt = runningSubagentsByRootMain.get(cid) || 0;
      const isMainOrSubRunning = sum?.status === 'CASCADE_RUN_STATUS_RUNNING' || subRunCnt > 0;
      let focusSource = 'recent';
      if (focusMs > 0) {
        if (focusMs === hookMs) focusSource = 'hook';
        else if (focusMs === viewMs) focusSource = 'view';
        else if (focusMs === inputMs) focusSource = 'input';
      } else if (isMainOrSubRunning) {
        focusSource = 'running';
      }

      const meta = sum?.trajectoryMetadata || {};
      const wsSet = new Set();
      for (const u of meta?.workspaceUris || []) {
        const n = normalizeWorkspace(u);
        if (n) wsSet.add(n);
      }
      for (const w of sum?.workspaces || meta?.workspaces || []) {
        const n = normalizeWorkspace(w?.workspaceFolderAbsoluteUri || '');
        if (n) wsSet.add(n);
      }

      return {
        cid,
        sum,
        focusMs,
        focusSource,
        running: isMainOrSubRunning ? 1 : 0,
        runningSubagents: subRunCnt,
        modMs: parseIsoMs(sum?.lastModifiedTime) || 0,
        projectId: String(meta?.projectId || ''),
        wsSet,
      };
    });

    // Scheme A global running aggregation across ALL main conversations (including their running subagents)
    const runningEntries = scored.filter((item) => item.running === 1);
    const runningConversationIds = runningEntries.map((item) => item.cid);

    const maxFocusMs = scored.reduce((m, item) => Math.max(m, item.focusMs), 0);
    const projMs = proj ? proj.mtimeMs : 0;
    let pool = scored;
    if (proj && projMs > maxFocusMs + 2000) {
      const matched = scored.filter(
        (item) => (item.projectId && item.projectId === proj.id) || [...item.wsSet].some((ws) => proj.workspaces.has(ws))
      );
      if (matched.length > 0) pool = matched;
    }

    const hasFocus = pool.some((item) => item.focusMs > 0);
    pool.sort((a, b) => {
      if (hasFocus && a.focusMs !== b.focusMs) return b.focusMs - a.focusMs;
      if (a.running !== b.running) return b.running - a.running;
      return b.modMs - a.modMs;
    });

    // Always include all running main conversations + top recent ones (up to 12)
    const selectedMap = new Map();
    for (const item of pool.slice(0, 8)) selectedMap.set(item.cid, item);
    for (const item of runningEntries) {
      if (!selectedMap.has(item.cid) && selectedMap.size < 12) selectedMap.set(item.cid, item);
    }
    const topPool = [...selectedMap.values()];

    const records = (
      await Promise.all(topPool.map((item) => fetchAndCacheConversation(item.cid, item.sum, true)))
    ).filter(Boolean);

    const focusSourceById = new Map(topPool.map((item) => [item.cid, item.focusSource]));
    const convSnapList = records.map((rec) => {
      const subCnt = runningSubagentsByRootMain.get(rec.conversationId) || 0;
      const snap = buildConvLive(rec, modelState, hook, subCnt);
      snap.focusSource = focusSourceById.get(rec.conversationId) || 'recent';
      return snap;
    });

    const active = convSnapList[0] || null;
    const selectedQuota = quotaMap.get(selectedModelId) || null;
    const selectedModelLabel = selectedModelId ? resolveModelLabel(selectedModelId, labelMap) : '';
    const activeModelLabel = (active?.running && active?.lastStepModelLabel)
      ? active.lastStepModelLabel
      : (active?.selectedModelLabel || selectedModelLabel);

    const { quota5h, quotaWeek } = pickQuotaPair(quotaSummary.buckets, selectedQuota, activeModelLabel);

    // Aggregate active tool, running sessions (including active subagents / one-shot timers / bg tasks), & approval
    const runningSnaps = convSnapList.filter((c) => c.running);
    const effectiveRunningIds = new Set(runningConversationIds);
    for (const c of runningSnaps) effectiveRunningIds.add(c.conversationId);
    for (const subId of orphanRunningSubagentIds) effectiveRunningIds.add(subId);
    const effectiveAnyRunning = effectiveRunningIds.size > 0;
    const waitingOnTimerAny = runningSnaps.some((c) => c.waitingOnTimer);
    const waitingOnSubagentAny = runningSnaps.some((c) => c.waitingOnSubagent) || orphanRunningSubagentIds.length > 0;
    const rawRecentTimerDoneAtMs = convSnapList.reduce((mx, c) => Math.max(mx, Number(c.recentTimerDoneAtMs || 0)), 0);
    const recentSubagentLaunchMax = convSnapList.reduce((mx, c) => Math.max(mx, Number(c.recentSubagentLaunchAtMs || 0)), 0);
    const recentSubagentDoneAtMs = Math.max(lastSubagentDoneAtMs, recentSubagentLaunchMax);
    const effectiveWakeupAtMs = Math.max(rawRecentTimerDoneAtMs, recentSubagentDoneAtMs);
    const primaryWorkSnap = (active && active.running ? active : runningSnaps[0]) || active;

    let awaitingDecision = convSnapList.some((c) => c.awaitingDecision) || subagentAwaitingDecision;
    let approvalReason = convSnapList.find((c) => c.awaitingDecision)?.approvalReason || subagentApprovalReason || '';
    const ext = readExternalSignals();
    if (ext && typeof ext.awaitingDecision === 'boolean') {
      awaitingDecision = ext.awaitingDecision;
      if (ext.reason) approvalReason = ext.reason;
    }

    const activeToolProp = primaryWorkSnap?.waitingOnSubagent || (orphanRunningSubagentIds.length > 0 && !primaryWorkSnap?.running)
      ? 'subagent'
      : (primaryWorkSnap?.waitingOnTimer ? 'think' : (primaryWorkSnap?.activeToolProp || 'think'));

    const payload = {
      schemaVersion: 2,
      source: HAS_LS_ENV ? 'sidecar_rpc' : 'offline_scan',
      sidecarPid: process.pid,
      shuttingDown: isSidecarShuttingDown,
      updatedAt: new Date().toISOString(),
      updatedMs: Date.now(),
      anyRunning: effectiveAnyRunning,
      runningCount: effectiveRunningIds.size,
      runningSubagentCount,
      runningConversationIds: [...effectiveRunningIds],
      waitingOnTimer: waitingOnTimerAny,
      waitingOnSubagent: waitingOnSubagentAny,
      recentTimerDoneAtMs: effectiveWakeupAtMs,
      recentSubagentDoneAtMs,
      awaitingDecision,
      approvalReason,
      activeToolName: primaryWorkSnap?.activeToolName || (waitingOnSubagentAny ? 'invoke_subagent' : ''),
      activeToolProp,
      selectedModelId,
      selectedModelLabel,
      quota5h,
      quotaWeek,
      quotaBuckets: quotaSummary.buckets,
      quotaSummaryStatus: quotaSummary.status,
      activeConversationId: active?.conversationId || '',
      focusSource: active?.focusSource || '',
      active,
      conversations: convSnapList,
    };

    atomicWriteJson(join(resolveDataDir(), 'pet_live.json'), payload);

    // One-shot fallback launch when user sends a message in this IDE session (respects manual quit!)
    const maxInputMs = scored.reduce((m, item) => Math.max(m, parseIsoMs(item.sum?.lastUserInputTime) || 0), 0);
    checkOneShotMessageLaunch(hook, maxInputMs, effectiveAnyRunning);

    return payload;
  } catch {
    return null;
  } finally {
    liveTickBusy = false;
  }
}

// ---------------------------------------------------------------------------
// Build pet_history.json (every 30s + startup)
// ---------------------------------------------------------------------------

function toLocalDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function computeStreaks(dailyTokens) {
  const activeDays = Object.entries(dailyTokens)
    .filter(([, v]) => v > 0)
    .map(([k]) => k)
    .sort();
  if (activeDays.length === 0) return { current: 0, longest: 0 };

  const dayToEpochDay = (s) => Math.floor(Date.parse(`${s}T00:00:00Z`) / 86_400_000);
  let longest = 1;
  let run = 1;
  for (let i = 1; i < activeDays.length; i++) {
    if (dayToEpochDay(activeDays[i]) - dayToEpochDay(activeDays[i - 1]) === 1) {
      run++;
      if (run > longest) longest = run;
    } else {
      run = 1;
    }
  }

  const todayStr = toLocalDateKey(Date.now());
  const yestStr = toLocalDateKey(Date.now() - 86_400_000);
  const lastDay = activeDays[activeDays.length - 1];
  let current = 0;
  if (lastDay === todayStr || lastDay === yestStr) {
    current = 1;
    for (let i = activeDays.length - 2; i >= 0; i--) {
      if (dayToEpochDay(activeDays[i + 1]) - dayToEpochDay(activeDays[i]) === 1) current++;
      else break;
    }
  }
  return { current, longest };
}

let historyTickBusy = false;

async function updatePetHistoryFile() {
  if (historyTickBusy) return null;
  historyTickBusy = true;
  try {
    const modelState = await getUserModelState(30_000);
    const { labelMap } = modelState;

    const allIds = new Set(Object.keys(lastSummaries || {}));
    for (const appData of findAppDataDirs()) {
      const brainDir = join(appData, 'brain');
      try {
        for (const name of readdirSync(brainDir)) {
          if (UUID_RE.test(name)) allIds.add(name);
        }
      } catch {}
    }

    const records = [];
    let rpcBudget = 24;
    for (const cid of allIds) {
      const summary = lastSummaries?.[cid] || null;
      const allowRpc = Boolean(summary) && rpcBudget > 0;
      if (allowRpc && !convCache.has(cid)) rpcBudget--;
      const rec = await fetchAndCacheConversation(cid, summary, allowRpc);
      if (rec && rec.steps.length > 0) records.push(rec);
    }

    const dailyTokens = {};
    const dailyUsd = {};
    const dailySteps = {};
    const modelMap = new Map();

    const todayKey = toLocalDateKey(Date.now());
    const monthPrefix = todayKey.slice(0, 7);
    const weekAgoMs = Date.now() - 6 * 86_400_000;
    const weekAgoKey = toLocalDateKey(weekAgoMs);

    let totalTokens = 0;
    let totalSteps = 0;
    let costTodayUsd = 0;
    let cost7dUsd = 0;
    let costMonthUsd = 0;
    let costTotalUsd = 0;
    let cacheSavedUsd = 0;

    for (const rec of records) {
      for (const s of rec.steps) {
        const cm = canonicalizeModel(s.modelId, labelMap);
        const ts = s.createdMs || rec.lastModifiedMs || Date.now();
        const dayKey = toLocalDateKey(ts);
        const { actual, saved } = stepCostUsd(s, cm.fullName);

        totalTokens += s.totalTokens;
        totalSteps += 1;
        costTotalUsd += actual;
        cacheSavedUsd += saved;
        if (dayKey === todayKey) costTodayUsd += actual;
        if (dayKey >= weekAgoKey) cost7dUsd += actual;
        if (dayKey.startsWith(monthPrefix)) costMonthUsd += actual;

        dailyTokens[dayKey] = (dailyTokens[dayKey] || 0) + s.totalTokens;
        dailyUsd[dayKey] = (dailyUsd[dayKey] || 0) + actual;
        dailySteps[dayKey] = (dailySteps[dayKey] || 0) + 1;

        let row = modelMap.get(cm.key);
        if (!row) {
          row = {
            key: cm.key,
            label: cm.label,
            shortName: cm.shortName,
            tier: cm.tier,
            fullName: cm.fullName,
            steps: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            thinkingTokens: 0,
            responseTokens: 0,
            totalTokens: 0,
            decodeOut: 0,
            decodeSec: 0,
            peakDecodeTps: 0,
            ttftSum: 0,
            ttftCount: 0,
            costUsd: 0,
          };
          modelMap.set(cm.key, row);
        }
        row.steps += 1;
        row.inputTokens += s.inputTokens;
        row.cacheReadTokens += s.cacheReadTokens;
        row.outputTokens += s.outputTokens;
        row.thinkingTokens += s.thinkingTokens;
        row.responseTokens += s.responseTokens;
        row.totalTokens += s.totalTokens;
        row.costUsd += actual;
        const cleanRate = (s.decodeTokPerSec && s.decodeTokPerSec <= 600) ? s.decodeTokPerSec : s.e2eTokPerSec;
        if (cleanRate && cleanRate <= 600 && s.outputTokens > 0) {
          row.decodeOut += s.outputTokens;
          row.decodeSec += s.outputTokens / cleanRate;
          if (cleanRate > row.peakDecodeTps) row.peakDecodeTps = cleanRate;
        }
        if (typeof s.ttftMs === 'number') {
          row.ttftSum += s.ttftMs;
          row.ttftCount += 1;
        }
      }
    }

    let peakDailyTokens = 0;
    let peakDailyDate = '';
    for (const [day, val] of Object.entries(dailyTokens)) {
      if (val > peakDailyTokens) {
        peakDailyTokens = val;
        peakDailyDate = day;
      }
    }

    const streaks = computeStreaks(dailyTokens);
    const grand = totalTokens || 1;
    const models = [...modelMap.values()]
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .map((r) => {
        const prompt = r.inputTokens + r.cacheReadTokens;
        return {
          key: r.key,
          label: r.label,
          shortName: r.shortName,
          tier: r.tier,
          fullName: r.fullName,
          steps: r.steps,
          totalTokens: r.totalTokens,
          sharePct: (r.totalTokens / grand) * 100,
          inputTokens: r.inputTokens,
          cacheReadTokens: r.cacheReadTokens,
          outputTokens: r.outputTokens,
          thinkingTokens: r.thinkingTokens,
          responseTokens: r.responseTokens,
          cacheHitPct: prompt > 0 ? (r.cacheReadTokens / prompt) * 100 : 0,
          avgDecodeTps: r.decodeSec > 0 ? r.decodeOut / r.decodeSec : null,
          peakDecodeTps: r.peakDecodeTps > 0 ? r.peakDecodeTps : null,
          avgTtftMs: r.ttftCount > 0 ? r.ttftSum / r.ttftCount : null,
          costUsd: r.costUsd,
        };
      });

    const history = {
      schemaVersion: 2,
      updatedAt: new Date().toISOString(),
      updatedMs: Date.now(),
      conversationCount: records.length,
      totalSteps,
      totalTokens,
      peakDailyTokens,
      peakDailyDate,
      currentStreakDays: streaks.current,
      longestStreakDays: streaks.longest,
      costTodayUsd,
      cost7dUsd,
      costMonthUsd,
      costTotalUsd,
      cacheSavedUsd,
      dailyTokens,
      dailyUsd,
      dailySteps,
      models,
    };

    atomicWriteJson(join(resolveDataDir(), 'pet_history.json'), history);
    return history;
  } catch {
    return null;
  } finally {
    historyTickBusy = false;
  }
}

// ---------------------------------------------------------------------------
// Sidecar lifecycle bootstrap
// ---------------------------------------------------------------------------

async function loadSidecarSdk() {
  try {
    return await import('sidecar_sdk');
  } catch {
    for (const appData of findAppDataDirs()) {
      const sdkPath = join(appData, 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs');
      if (existsSync(sdkPath)) return await import(pathToFileURL(sdkPath).href);
    }
    const fallback = join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs');
    if (existsSync(fallback)) return await import(pathToFileURL(fallback).href);
    return null;
  }
}

const isOnceMode = process.argv.includes('--once');

if (isOnceMode) {
  await updatePetLiveFile();
  await updatePetHistoryFile();
  process.exit(0);
}

function writeShutdownSignal() {
  if (isSidecarShuttingDown) return;
  isSidecarShuttingDown = true;
  try {
    const p = join(resolveDataDir(), 'pet_live.json');
    let existing = {};
    try { existing = JSON.parse(readFileSync(p, 'utf-8')); } catch {}
    existing.shuttingDown = true;
    existing.anyRunning = false;
    existing.runningCount = 0;
    existing.updatedAt = new Date().toISOString();
    existing.updatedMs = Date.now();
    atomicWriteJson(p, existing);
  } catch {}
}

process.on('SIGTERM', () => { writeShutdownSignal(); process.exit(0); });
process.on('SIGINT', () => { writeShutdownSignal(); process.exit(0); });
process.on('beforeExit', () => { writeShutdownSignal(); });

function scheduleNextLiveTick(lastPayload) {
  if (isSidecarShuttingDown) return;
  // Adaptive local loopback polling: 800ms while any agent/subagent is working,
  // relaxing to 2000ms while idle (zero extra RAM, lower idle CPU/disk writes).
  const delayMs = lastPayload?.anyRunning ? 800 : 2000;
  setTimeout(async () => {
    const nextPayload = await updatePetLiveFile();
    scheduleNextLiveTick(nextPayload);
  }, delayMs);
}

autoLaunchPetOnStartup(0);
const bootLivePayload = await updatePetLiveFile();
updatePetHistoryFile().catch(() => {});

scheduleNextLiveTick(bootLivePayload);
setInterval(updatePetHistoryFile, 30_000);

// If Antigravity injected a Sidecar Web Port, bind SidecarApp cleanly for health probes.
if (HAS_LS_ENV && process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
  try {
    const sdk = await loadSidecarSdk();
    if (sdk?.SidecarApp) {
      const app = new sdk.SidecarApp();
      app.api('/api/health', () => ({ ok: true, updatedAt: new Date().toISOString() }), 'GET');
      await app.run();
    }
  } catch {
    // Headless polling loop remains alive regardless.
  }
}
