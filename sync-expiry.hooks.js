// sync-expiry.hooks.js — 由 magpie 插件宿主管理的配额账本同步守护
// 每 5 分钟从 /v1/magpie/quotas 拉全量窗口，压成紧凑结构写入
// 同目录 nearest-expiry.middleware.js 的 AUTO_BOOK 块（mtime 变化触发热重载）。
// 数据形状：data[] = {provider, user, windows:[{name, used, remaining,
//   resetsAt, runsOutAt, runsOut, amount, limit, unit, holdsWhy, display}]}
// 注入结构：{ 账号键: [ {r: unix ms, o?: runsOut, d?: 1} | {x: 1}, ... ] }
//   账号键 = 同一 provider 首次出现用裸 provider，其余用 provider@user，
//   与 magpie 的 seat key 对应；策略按精确匹配 + 最长前缀回退查表。
//   r = runsOutAt（真失效批次）优先，否则 resetsAt（到期重置窗）；
//   o = runsOut（过期量），仅 runsOutAt 带；策略按 MIN_RUNSOUT 过滤小批次。
//   d = 每日签到限额：供应商给的是 resetsAt，但它当天作废而非重置，
//       打标记让同步侧豁免 2h 保护、策略侧豁免 skipMs；已烧完的不进账本。
//   z = zai 5h 作废窗：仅类型 A（只有 5h+月窗）保留，用 resetsAt 作排序键，
//       同样豁免 2h/skipMs，策略侧按精确剩余时间排在积分类型之前。
//   x = 耗尽占位：账号没有任何会作废/会到期的窗口时写入，显式标记它当前
//       没有临期资格。账本保持命中以屏蔽 seat 里滞后的 soon/lapse，但不提供
//       排序用的到期时间，账号自然回落到后段。
// codearts 的限时批次由 runsOutAt/runsOut 表达，批次剩余不足阈值时视为
//   已经烧完，直接写耗尽占位；不再退回月度 resetting 窗口，也不再依赖
//   display 文案。阈值留一点余量，避免小额尾量把账号挂在第一档，在
//   stays=turn 下反复粘住请求、转而消耗长时效赠送额度。
// opencode-go 月窗剩余不足 20% 时剔除周窗排序键：周窗是重置型，到点刷新，
//   但把它作为排序键会把账号顶到第一档、提前烧掉月窗余额；剔除后让位给
//   真正临期作废的账号。月窗重置后 remaining 回到 100%，规则自动失效。
// 只保留 2h 之后、30d 之内的窗口；已过期/追不上的丢弃。
// 相对当前时间计算的短速率窗每次读数都会给出新时间戳，会让账本反复变化、
// 每次改写源码都热重载并清空策略里的轮换游标，故按窗口名称排除。
// r 按 5 分钟对齐、o 取整，进一步容忍供应商读数抖动。写入前再做排序等价
// 比较：o/d 的数值变化不改变排序（策略只用 r 时刻与存在性）时跳过重写，
// 轮换游标不再被频繁热重载清零。
const ROUND_MS = 5 * 60 * 1000;
const SHORT_WINDOW = /5\s*(hours|hour|h|小时)/i;
const DAILY_WINDOW = /每日签到|今日积分/;
// 导出的 onRequest 是空操作直通，仅用于让宿主识别并常驻本模块 —— 定时器在模块顶层。
import { createHmac } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN = join(DIR, 'nearest-expiry.middleware.js');
const MAGPIE_DIR = join(homedir(), '.config', 'magpie');
const DATA_DIR = join(MAGPIE_DIR, 'nearest-expiry');
const LOG = join(DATA_DIR, 'sync-expiry.log');
const INTERVAL = 5 * 60 * 1000;
// quotas 拉取端口可在插件 options 里配 quotasPort 覆盖，默认 3425（服务器端）。
// 本机 magpie 若监听别的端口（如 hermes-lan 的 4000），改 options 即可，
// 不必改源码硬链接，也不必重启托盘进程设环境变量。
const DEFAULT_QUOTAS_PORT = 3425;
function quotasUrl() {
  let port = DEFAULT_QUOTAS_PORT;
  try {
    const d = JSON.parse(readFileSync(join(MAGPIE_DIR, 'plugins.json'), 'utf8'));
    const list = Array.isArray(d.plugins) ? d.plugins : [];
    for (const p of list) {
      if (typeof p.spec === 'string' && p.spec.indexOf('magpie-nearest-expiry') >= 0) {
        const q = p.options && p.options.quotasPort;
        if (Number.isInteger(q) && q > 0 && q <= 65535) port = q;
        break;
      }
    }
  } catch {}
  return `http://127.0.0.1:${port}/v1/magpie/quotas`;
}
const QUOTAS_URL = quotasUrl();
export { QUOTAS_URL, quotasUrl };
const REF_KEY_PATH = join(MAGPIE_DIR, 'account-ref.key');
const PROVIDERS_PATH = join(MAGPIE_DIR, 'providers.json');
const ROUTING_ID = 'nearest-expiry/nearest-expiry';
// 与 magpie 源码 internal/middleware/account.go 的 accountRef 完全一致：
// HMAC-SHA256(key, "magpie account ref v1\0" + name + "\0" + agent + "\0"
//   + lower(user) + "\0" + lower(plan) + "\0")[:16] 的 hex。
// name = plugin.Name(spec)，git spec 且配置根无 package.json 时为 spec 原样；
// agent = 插件账号固定 "plugin"；user/plan 取自 quotas。
const REF_AGENT = 'plugin';
// plugin.Name(spec)：git spec 且配置根无 package.json 时为 spec 原样。
// 从 plugins.json 读出本插件的 spec，避免把仓库路径写死在源码里。
function pluginSpec() {
  try {
    const d = JSON.parse(readFileSync(join(MAGPIE_DIR, 'plugins.json'), 'utf8'));
    const list = Array.isArray(d.plugins) ? d.plugins : [];
    for (const p of list) {
      if (typeof p.spec === 'string' && p.spec.indexOf('magpie-nearest-expiry') >= 0) return p.spec;
    }
  } catch {}
  return '';
}
// magpie 的 plugin.Name(spec)：实测安装后为 package.json 的 name
// （middleware-nearest-expiry），而非 git spec。优先读安装目录的 name，
// 与 magpie 运行时一致；读不到再回退到 spec。
function refName() {
  try {
    const pj = JSON.parse(readFileSync(join(DIR, 'package.json'), 'utf8'));
    if (pj.name) return pj.name;
  } catch {}
  return pluginSpec();
}
// 每个请求都会经过 onRequest，ctx.options 是当前插件配置；缓存下来供定时 sync 使用。
// 同步定时器在首次请求前就可能跑，因此同时从 plugins.json 读一份初始配置。
let liveOptions = null;
function pluginOptions() {
  if (liveOptions) return liveOptions;
  try {
    const d = JSON.parse(readFileSync(join(MAGPIE_DIR, 'plugins.json'), 'utf8'));
    const list = Array.isArray(d.plugins) ? d.plugins : [];
    for (const p of list) {
      if (typeof p.spec === 'string' && p.spec.indexOf('magpie-nearest-expiry') >= 0) return p.options || {};
    }
  } catch {}
  return {};
}
const MIN_RUNSOUT = 10;
const SMALL_WINDOW_MS = 24 * 3600 * 1000; // 短窗判定，与 middleware 的 SMALL_WINDOW_MS 一致
const MIN_MS = 2 * 3600 * 1000;
const MAX_MS = 30 * 86400 * 1000;

function ensureDataDir() {
  try { if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true }); } catch {}
}

function log(line) {
  ensureDataDir();
  try { appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`); } catch {}
}

// 原子替换入口文件：避免就地写入穿透 github: 安装目录里的硬链接，污染 bun 缓存副本。
// 热重载仍由 middleware 入口文件的 mtime/size 变化触发。
function atomicWrite(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, file);
}

async function fetchQuotas() {
  try {
    const ctl = new AbortController();
    // /v1/magpie/quotas 会串行拉取各供应商配额，账号增多后实测约 12s，
    // 10s 超时会让整轮同步被 abort、账本冻结；留足余量且小于 5 分钟同步周期。
    const timer = setTimeout(() => ctl.abort(), 30000);
    const res = await fetch(QUOTAS_URL, { signal: ctl.signal });
    clearTimeout(timer);
    if (!res.ok) { log(`quotas http ${res.status}`); return null; }
    return await res.json();
  } catch (e) { log(`quotas fetch failed: ${e.message}`); return null; }
}

// 限时免费池（options.freeModels）命中的「组 + 渠道」，其模型免费窗与账号通用积分无关。
// 这些窗口单独打 f 标记：免费组排序只认 f 窗，通用积分窗不进免费组排序键；
// 通用积分账本照常保留给其他组，且 f 窗存在时不生成 x 占位与跳过名单。
// 按组名映射到该组的成员模型名，用于识别 quotas 窗口名（如 kimi-k3.2-flash tokens）。
function freePoolsForProvider(options, provider, now) {
  const list = options && Array.isArray(options.freeModels) ? options.freeModels : [];
  const groups = nearestGroupsWithMembers();
  const out = [];
  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    if (String(m.provider || '') !== String(provider || '')) continue;
    if (m.until) {
      const t = Date.parse(m.until);
      if (!isNaN(t) && now > t) continue;
    }
    const g = groups.find((x) => x.id === String(m.pool || '').replace(/^group\//, ''));
    if (g && g.models.length) out.push(g.models);
  }
  return out;
}
function isFreePoolWindow(w, modelSets) {
  const n = String((w && w.name) || '').toLowerCase();
  if (/credits|积分|points/.test(n)) return false; // 通用积分窗不参与免费组排序
  return modelSets.some((models) => models.some((m) => {
    const low = m.toLowerCase();
    return n === low || n.startsWith(`${low} tokens`);
  }));
}

// 把窗口按 provider 语义映射成统一候选。各分支只负责「这个窗口是什么类型」，
// 之后的阈值过滤、去重、账本签名由 windowsToRows 统一处理，所有 provider 同一套规则。
// 候选字段：at 到期时刻；out 作废量（有值即 o）；free/daily/subscription 为语义标记。
export function windowsToCandidates(p, windows, options) {
  const name = (w) => String((w && w.name) || '');
  const now = Date.now();
  const freeSets = freePoolsForProvider(options, p.provider, now);
  // 限时免费池命中的组+渠道：独立模型免费窗打 f 标记，与通用积分窗分开进账本。
  // 策略在免费组只认 f 窗排序，通用积分窗留给其他组；used=100 视为已烧完。
  const freeCandidates = freeSets.length ? (windows || [])
    .filter((w) => isFreePoolWindow(w, freeSets) && Number(w.used) < 100 && (w.resetsAt || w.runsOutAt))
    .map((w) => ({ at: w.resetsAt || w.runsOutAt, short: true, free: true })) : [];
  if (p.provider === 'codearts') {
    // 0.3.25 起厂商把 runsOutAt/runsOut 挪到「总积分」上，分项桶只作 aside。
    // 月度「总积分/基础积分包」当月用完即作废（用户确认），按作废余额处理：
    // 用 resetsAt 作到期键、remaining 当作废量(o)，让它进第一档优先烧。
    // 同时保留对 runsOutAt 真批次的识别（若插件版本又变化）。
    const monthly = windows.filter((w) => w &&
        (w.name === '总积分' || w.name === '基础积分包') &&
        w.resetsAt && Number(w.remaining) > 0);
    const batches = windows.filter((w) => w &&
        (w.name === '赠送积分包' || w.name === '按需积分包' || w.name === '总积分') &&
        w.runsOutAt && Number(w.runsOut) >= MIN_RUNSOUT && Number(w.remaining) > 0);
    return [
      ...batches.map((w) => ({ at: w.runsOutAt, out: w.runsOut })),
      ...monthly.map((w) => ({ at: w.resetsAt, out: w.remaining })),
    ];
  }
  // zai：分两种账号。类型 A（用户的账号）只有 5h + 月窗，5h 窗的额度用不完就作废，
  // 必须按 5h 窗的剩余刷新时间排序（月窗是 aside 展示窗，不作为排序键）；
  // 类型 B 同时有周窗，按周窗排，5h 窗仍当速率窗过滤。用窗口名识别周窗。
  if (/^zai/i.test(p.provider)) {
    const hasWeekly = windows.some((w) => w && /7\s*days|week|周/i.test(String(w.name || '')));
    if (!hasWeekly) {
      return windows
        .filter((w) => w && /5\s*hours/i.test(String(w.name || '')) && w.resetsAt && Number(w.remaining) > 0)
        .map((w) => ({ at: w.resetsAt, short: true }));
    }
    // 类型 B：5h 窗过滤，周窗/月窗走通用分支（下面继续）
  }
  // qoder-cn 月度订阅窗：账号 until 到点时订阅结束，账号内所有未耗尽的余额窗
  // （Total credits、Add-on credits 等）一并作废，不只是 resetsAt==until 的主窗。
  // 这类窗带 unit=credits，会被通用订阅判据(!unit)漏掉，又因无作废量 o 被 MIN_MS
  // 当成重置短窗过滤成 x 占位，导致策略看不到临期额度。这里以账号 until 为作废时刻，
  // 取主窗剩余额度当作废量(o)、subscription 标记，让它进账本打 s 参与排序与 7 天追赶；
  // 同一时刻的多窗由 windowsToRows 去重合并，Add-on 随账号一起被优先消耗。
  if (p.provider === 'qoder-cn' && p.until) {
    const untilMs = Date.parse(p.until);
    const main = windows.find((w) => w && !w.aside && Number(w.remaining) > 0);
    if (Number.isFinite(untilMs) && main) {
      return [{ at: new Date(untilMs).toISOString(), out: Number(main.remaining), subscription: true }];
    }
  }
  // 书生端砚：5h/7d 窗额度极宽松（用量不足 0.1%），实际限制是整账号的「每月免费基础包」
  // 墨点额度，当月用不完即作废。只保留带 runsOutAt 的作废包作为排序键，
  // 5h/7d 重置窗不进账本，避免它们抢第一档排序键、也避免 paceLag 误判。
  if (p.provider === 'intern-inkstone') {
    return windows
      .filter((w) => w && w.runsOutAt && Number(w.runsOut) >= MIN_RUNSOUT && Number(w.remaining) > 0)
      .map((w) => ({ at: w.runsOutAt, out: w.runsOut }));
  }
  // opencode-go 的月窗剩余不足 20% 时剔除周窗排序键：周窗是重置型（到点刷新），
  // 但把账号顶到第一档会提前烧掉月窗余额；此时让位给真正临期作废的账号。
  // 月窗重置后 remaining 回到 100%，规则自动失效。
  const monthWindow = p.provider === 'opencode-go' &&
    windows.find((w) => w && /month/i.test(name(w)));
  const skipWeekly = !!monthWindow && Number(monthWindow.remaining) <= 20;
  const creditCandidates = windows
    .filter((w) => {
      if (!w || !(w.runsOutAt || w.resetsAt)) return false;
      const n = name(w);
      if (SHORT_WINDOW.test(n)) return false;
      if (skipWeekly && /7\s*days/i.test(n)) return false;
      // 用量计数器窗（如 workbuddy 的 deepseek tokens (est.)）是展示用的百分比
      // 计数器：名字含 tokens、无计量单位、无 runsOutAt，到点只是刷新，额度实际
      // 按月 Credits 扣。它会被下面的 subscription 判据误当成百分比订阅窗写进账本。
      // 按名字 + 结构特征排除，不用 limit/amount 比值——那个比值会随用量漂移
      // （用量涨大后比值掉到阈值以下，假窗就混进来了）。
      if (!w.runsOutAt && !w.unit && /tokens/i.test(n)) return false;
      // 烧完（remaining=0）的重置窗没有可消耗的额度，按耗尽处理，写 x 占位；
      // 每日签到额度烧完后同理，不再占第一档。
      if (!w.runsOutAt && Number(w.remaining) === 0) return false;
      return true;
    })
    .map((w) => {
      const n = name(w);
      // opencode-go Month 当月作废（用户确认），用 remaining 当作废量(o)，
      // 让它进第一档优先烧；7 days 标记为 weak，同刻到期时排其他供应商后。
      const isMonth = p.provider === 'opencode-go' && /^month$/i.test(n);
      const is7d = p.provider === 'opencode-go' && /7\s*days/i.test(n);
      const daily = !w.runsOutAt && DAILY_WINDOW.test(n) && Number(w.remaining) > 0;
      // 订阅制窗（opencode-go/opendesign 等，remaining 是百分比、无 unit）
      // 的额度不用就是亏：尾量也进排序，豁免 MIN_RUNSOUT 阈值。
      // 积分类窗（积分/credits/points）仍有绝对量阈值；签到窗(d)按作废处理，不算订阅制。
      const subscription = !w.runsOutAt && !w.unit && !daily;
      return {
        at: w.runsOutAt || w.resetsAt,
        out: w.runsOutAt ? w.runsOut : (isMonth ? w.remaining : undefined),
        weak: is7d ? 1 : undefined,
        subscription: subscription || undefined,
        daily,
      };
    });
  return [...freeCandidates, ...creditCandidates];
}

// 所有 provider 共用的账本构建：先按作废量阈值过滤，再去重，最后做整数化与持久化签名。
// 关键顺序：阈值过滤必须在去重之前，否则同刻的低价值尾量会占据去重名额、挤掉有效候选，
// 随后自己又被过滤，导致该账号一个窗口都不剩、写成 x 占位。
export function windowsToRows(candidates, now) {
  const rows = [];
  for (const c of candidates) {
    const ms = Date.parse(c.at);
    if (!Number.isFinite(ms)) continue;
    const dt = ms - now;
    if (dt > MAX_MS || (c.free && dt <= 0)) continue;
    const o = c.out === undefined ? undefined : Number(c.out);
    // 订阅制窗豁免 MIN_RUNSOUT：百分比尾量（如 opencode-go Month 剩 5%）
    // 也是已付费额度，不用就亏；积分类窗仍按绝对量阈值过滤无价值尾量。
    if (o !== undefined && Number.isFinite(o) && o < MIN_RUNSOUT && !c.subscription) continue;
    // 真失效批次(o)、每日签到窗(d)、zai 5h 作废窗(z)豁免 MIN_MS：临近失效时仍要保留，
    // 否则会从账本消失。重置型短窗仍需过 2h 保护，避免计数器/速率窗抢排序。
    if (dt < MIN_MS && !c.daily && !c.short && (o === undefined || !Number.isFinite(o))) continue;
    const row = { r: ms };
    if (o !== undefined && Number.isFinite(o)) row.o = Math.round(o * 100) / 100;
    if (c.daily) row.d = 1;
    if (c.weak) row.w = 1;
    if (c.subscription) row.s = 1;
    if (c.short && !c.free) row.z = 1;
    if (c.free) row.f = 1;
    rows.push(row);
  }
  // 没有会作废/会到期的窗口时显式写耗尽占位：保持账本命中（屏蔽 seat 里
  // 滞后的 soon/lapse），但不给排序用的到期时间，账号回落到后段。
  if (!rows.length) return [{ x: 1 }];
  // f 窗保留精确刷新时刻、不与通用积分窗互相去重；其余 r 对齐到 5 分钟、o 取整
  const weight = (r) => (r.d ? 2 : 0) + (r.o !== undefined ? 1 : 0) + (r.z ? 1 : 0);
  const freeRows = rows.filter((r) => r.f);
  const byTime = new Map();
  for (const row of rows) {
    if (row.f) continue;
    row.r = Math.floor(row.r / ROUND_MS) * ROUND_MS;
    if (row.o !== undefined) row.o = Math.round(row.o);
    const prev = byTime.get(row.r);
    if (!prev || weight(row) > weight(prev)) byTime.set(row.r, row);
  }
  return [...freeRows, ...byTime.values()].sort((a, b) => a.r - b.r).slice(0, 12);
}

async function sync() {
  const data = await fetchQuotas();
  if (!data || !Array.isArray(data.data)) return;
  const now = Date.now();
  const book = {};
  const seen = new Set();
  for (const p of data.data) {
    if (!p || typeof p.provider !== 'string') continue;
    // 与 magpie 的 seat key 对齐：同 provider 第一张卡用裸 id，其余用 id@user
    const first = !seen.has(p.provider);
    seen.add(p.provider);
    const key = first || !p.user ? p.provider : `${p.provider}@${p.user}`;
    const windows = p.windows || [];
    // 两边走同一条流水线：provider 语义只在 windowsToCandidates 里体现，
    // 阈值过滤、去重、签名全部由 windowsToRows 统一处理。
    const candidates = windowsToCandidates(p, windows, pluginOptions());
    book[key] = windowsToRows(candidates, now);
  }
  const lines = Object.keys(book).sort().map((k) => `  ${JSON.stringify(k)}: ${JSON.stringify(book[k])},`);
  // 空响应守卫：0 个有效账号时不写账本，避免一次刷新失败把已有账本清空。
  if (!lines.length) { log('no accounts, keep ledger'); return; }
  // 块内不含时间戳：数据不变时 next === content，避免每次同步都热重载清零策略状态。
  const block = `/*AUTO-BOOK-BEGIN*/\n${lines.join('\n')}\n/*AUTO-BOOK-END*/`;
  let content;
  try { content = readFileSync(PLUGIN, 'utf8'); } catch (e) { log(`read plugin failed: ${e.message}`); return; }
  const re = /\/\*AUTO-BOOK-BEGIN\*\/[\s\S]*?\/\*AUTO-BOOK-END\*\//;
  const skipRe = /\/\*AUTO-SKIP-BEGIN\*\/[\s\S]*?\/\*AUTO-SKIP-END\*\//;
  if (!re.test(content) || !skipRe.test(content)) { log('AUTO blocks not found'); return; }
  // 生成跳过名单：x 耗尽账号 + 短窗刚耗尽交接事件 + 全组最优账号 ref。
  // 整组耗尽时清空 skip，避免所有候选被 skip 导致请求失败。
  const skipRefs = buildSkipRefs(data.data, book, pluginOptions());
  let prevSkipObj = null;
  try {
    const m = content.match(skipRe);
    prevSkipObj = JSON.parse(`{${m[0].replace(/\/\*AUTO-SKIP-BEGIN\*\//, '').replace(/\/\*AUTO-SKIP-END\*\//, '').trim().replace(/,$/, '')}}`);
  } catch (e) { prevSkipObj = null; }
  const handoff = buildHandoffs(data.data, book, parseBlock(content), prevSkipObj);
  const skipObj = { refs: skipRefs, handoffs: handoff.handoffs, bestRef: handoff.bestRef };
  const skipBlock = `/*AUTO-SKIP-BEGIN*/\n  "refs": ${JSON.stringify(skipObj.refs)},\n` +
    `  "handoffs": ${JSON.stringify(skipObj.handoffs)},\n` +
    `  "bestRef": ${JSON.stringify(skipObj.bestRef)}\n/*AUTO-SKIP-END*/`;
  const bookSame = sameOrdering(parseBlock(content), book);
  const skipSame = parseSkip(content) === JSON.stringify(skipObj);
  if (bookSame && skipSame) { log(`no change (${lines.length} accounts)`); return; }
  // 只有其中一个块变化时也写：整体替换 content，两个块都用新内容。
  let next = content;
  if (!bookSame) next = next.replace(re, block);
  if (!skipSame) next = next.replace(skipRe, skipBlock);
  try { atomicWrite(PLUGIN, next); } catch (e) { log(`write failed: ${e.message}`); return; }
  log(`synced: ${lines.length} accounts, skip=${skipRefs.length}, handoffs=${handoff.handoffs.length}`);
}

// 提取排序语义签名：r 时刻精确比较；o/d/x 只看存在性，数值不参与排序。
// magpie 的账号匿名 ref：与 internal/middleware/account.go 的 accountRef 一致。
// 读不到 key 时返回 null（首次 onAccount 触发前 key 尚未生成，下一轮再算）。
function readRefKey() {
  try {
    const hex = readFileSync(REF_KEY_PATH, 'utf8').trim();
    const buf = Buffer.from(hex, 'hex');
    return buf.length === 32 ? buf : null;
  } catch { return null; }
}
function accountRef(key, user, plan) {
  const mac = createHmac('sha256', key);
  for (const s of ['magpie account ref v1', refName(), REF_AGENT, String(user).toLowerCase(), String(plan || '').toLowerCase()]) {
    mac.update(Buffer.from(s, 'utf8'));
    mac.update(Buffer.from([0]));
  }
  return mac.digest('hex').slice(0, 32);
}

// nearest-expiry 组列表：每组含成员 provider 集合与模型名集合。
// member 形如 "officeace/deepseek-v4.1-flash"，取 provider id 与模型 id。
function nearestGroupsWithMembers() {
  const groups = [];
  try {
    const d = JSON.parse(readFileSync(PROVIDERS_PATH, 'utf8'));
    for (const g of (Array.isArray(d.groups) ? d.groups : [])) {
      if (g.routing !== ROUTING_ID) continue;
      const providers = new Set(), models = new Set();
      for (const m of (Array.isArray(g.members) ? g.members : [])) {
        const p = typeof m === 'string' ? m.indexOf('/') : -1;
        if (p > 0) { providers.add(m.slice(0, p)); models.add(m.slice(p + 1)); }
      }
      if (providers.size) groups.push({ id: g.id, providers, models: [...models] });
    }
  } catch {}
  return groups;
}
function nearestGroups() { return nearestGroupsWithMembers().map((g) => g.providers); }

// 解析现有 skip 块，供等价判断使用（整体结构比较，含 handoffs/bestRef）
function parseSkip(text) {
  const m = text.match(/\/\*AUTO-SKIP-BEGIN\*\/([\s\S]*?)\/\*AUTO-SKIP-END\*\//);
  if (!m) return null;
  try {
    const o = JSON.parse(`{${m[1].trim().replace(/,$/, '')}}`);
    return JSON.stringify({ refs: o.refs || [], handoffs: o.handoffs || [], bestRef: o.bestRef || '' });
  } catch { return null; }
}

// 生成要跳过的账号 ref。dataRows 是 /v1/magpie/quotas 的 data[]，book 是本次账本。
// 只处理账本写 x（限时额度烧完）且属于 nearest-expiry 组的账号。
// 短窗耗尽交接：对比新旧账本，账号最早窗从短窗(d 或 24h 内 o)变成非短窗时，
// 记一个带时间戳的事件。事件保留 HANDOFF_TTL_MS，过期自动消失。
// 同时算出当前全组最早窗账号的 ref（bestRef），供 onAccount 一次比较判断要不要切走。
const HANDOFF_TTL_MS = 10 * 60 * 1000;
function earliestWindow(rows, now) {
  let best = null;
  if (!Array.isArray(rows)) return null;
  for (const r of rows) {
    if (!r || typeof r.r !== 'number' || r.r <= now) continue;
    if (!best || r.r < best.r) best = r;
  }
  return best;
}
function isShortWindow(e, now) {
  if (!e || typeof e.r !== 'number') return false;
  return !!e.d || (typeof e.o === 'number' && e.r - now <= SMALL_WINDOW_MS);
}
function buildHandoffs(dataRows, book, prevBook, prevSkip) {
  const key = readRefKey();
  if (!key) return { handoffs: [], bestRef: '' };
  const groups = nearestGroups();
  if (!groups.length) return { handoffs: [], bestRef: '' };
  const nearestSet = new Set();
  for (const g of groups) for (const p of g) nearestSet.add(p);
  const now = Date.now();
  const accounts = [];
  for (const row of (Array.isArray(dataRows) ? dataRows : [])) {
    const p = String(row.provider || '');
    if (!nearestSet.has(p)) continue;
    accounts.push({ provider: p, user: row.user, plan: row.plan });
  }
  const firstSeen = new Set();
  const entries = [];
  for (const a of accounts) {
    const first = !firstSeen.has(a.provider);
    firstSeen.add(a.provider);
    const bk = first || !a.user ? a.provider : `${a.provider}@${a.user}`;
    entries.push({ a, bk, ref: accountRef(key, a.user, a.plan) });
  }
  // 保留未过期的旧事件；时间戳稳定，避免每次同步都热重载
  const handoffs = [];
  for (const h of (prevSkip && Array.isArray(prevSkip.handoffs) ? prevSkip.handoffs : [])) {
    if (h && typeof h.at === 'number' && now - h.at <= HANDOFF_TTL_MS) handoffs.push(h);
  }
  const knownRefs = new Set(handoffs.map((h) => h.ref));
  // 检测新发生的短窗耗尽
  for (const e of entries) {
    if (knownRefs.has(e.ref)) continue;
    const prev = earliestWindow(prevBook && prevBook[e.bk], now);
    const cur = earliestWindow(book[e.bk], now);
    if (isShortWindow(prev, now) && cur && !isShortWindow(cur, now)) {
      handoffs.push({ ref: e.ref, key: e.bk, at: now });
    }
  }
  // bestRef：当前全组最早窗账号的 ref
  let bestRef = ''; let bestAt = Infinity;
  for (const e of entries) {
    const w = earliestWindow(book[e.bk], now);
    if (w && w.r < bestAt) { bestAt = w.r; bestRef = e.ref; }
  }
  return { handoffs, bestRef };
}

function buildSkipRefs(dataRows, book, options) {
  const key = readRefKey();
  if (!key) { log('ref key not ready, skip list empty'); return []; }
  const groups = nearestGroups();
  if (!groups.length) return [];
  const nearestSet = new Set();
  for (const g of groups) for (const p of g) nearestSet.add(p);
  // 命中未过期 freeModels 的组+渠道：独立模型免费窗要调用后才显示，
  // x 占位只代表通用积分尾量不足，不能据此跳过账号，否则从未调用过的
  // 账号永远拿不到第一次免费调用。until 过期后豁免自动失效。
  const freeProviders = new Set();
  const freeList = options && Array.isArray(options.freeModels) ? options.freeModels : [];
  const now = Date.now();
  for (const m of freeList) {
    if (!m || typeof m !== 'object' || !m.provider || !m.pool) continue;
    if (m.until) {
      const t = Date.parse(m.until);
      if (!isNaN(t) && now > t) continue;
    }
    if (nearestSet.has(String(m.provider))) freeProviders.add(String(m.provider));
  }
  // 收集每个 provider 的账号：user -> plan
  const accounts = [];
  for (const row of (Array.isArray(dataRows) ? dataRows : [])) {
    const p = String(row.provider || '');
    if (!nearestSet.has(p)) continue;
    accounts.push({ provider: p, user: row.user, plan: row.plan });
  }
  // 账本键对应规则与 sync 写账本时一致：同 provider 第一个账号用裸 id，
  // 其余用 provider@user。裸键只属于第一个账号，不能套到所有账号上。
  const firstSeen = new Set();
  const accountKeys = [];
  for (const a of accounts) {
    const first = !firstSeen.has(a.provider);
    firstSeen.add(a.provider);
    accountKeys.push({ a, keys: first || !a.user ? [a.provider] : [`${a.provider}@${a.user}`] });
  }
  const exhaustedKeys = new Set();
  for (const k of Object.keys(book)) {
    const rows = book[k];
    if (Array.isArray(rows) && rows.length === 1 && rows[0] && rows[0].x === 1) exhaustedKeys.add(k);
  }
  const isExhausted = (ak) => ak.keys.some((k) => exhaustedKeys.has(k));
  const kept = [];
  for (const ak of accountKeys) {
    if (!isExhausted(ak)) continue;
    if (freeProviders.has(ak.a.provider)) continue;
    // 该账号所在的组里若还有别的非耗尽账号，就正常 skip。
    // 只有当它所在的每一个组都全耗尽（组里所有 provider 的所有账号都耗尽），
    // 才不 skip 它，避免整组无候选时请求失败。
    const inGroups = groups.filter((g) => g.has(ak.a.provider));
    const hasAlternative = inGroups.some((g) => accountKeys.some((other) =>
      other !== ak && g.has(other.a.provider) && !isExhausted(other)));
    if (hasAlternative || inGroups.length === 0) kept.push(accountRef(key, ak.a.user, ak.a.plan));
  }
  return [...new Set(kept)];
}

function orderingSig(rows) {
  const parts = [];
  for (const row of rows) {
    if (row && row.f !== undefined) { parts.push(`f${row.r}`); continue; }
    if (row && row.x !== undefined) { parts.push('x'); continue; }
    if (!row || typeof row.r !== 'number') { parts.push('?'); continue; }
    parts.push(`${row.r}:${row.o !== undefined ? 'o' : '-'}${row.d !== undefined ? 'd' : '-'}` +
      `${row.w !== undefined ? 'w' : '-'}${row.s !== undefined ? 's' : '-'}`);
  }
  return parts.join('|');
}

function parseBlock(text) {
  const m = text.match(/\/\*AUTO-BOOK-BEGIN\*\/([\s\S]*?)\/\*AUTO-BOOK-END\*\//);
  if (!m) return null;
  try { return JSON.parse(`{${m[1].trim().replace(/,$/, '')}` + '}'); } catch { return null; }
}

function sameOrdering(oldBook, nextBook) {
  if (!oldBook) return false;
  const ka = Object.keys(oldBook);
  const kb = Object.keys(nextBook);
  if (ka.length !== kb.length) return false;
  for (const k of kb) {
    if (!(k in oldBook)) return false;
    if (orderingSig(oldBook[k]) !== orderingSig(nextBook[k])) return false;
  }
  return true;
}

let busy = false;
const run = async () => {
  if (busy) return;
  busy = true;
  try { await sync(); } catch (e) { log(`error: ${e.message}`); } finally { busy = false; }
};
setTimeout(run, 5 * 1000); // 加载后 5s 先跑一次
setInterval(run, INTERVAL);

export async function onRequest(_body, ctx) {
  // 让定时 sync 用上当前生效的 options（含 freeModels 与其 until）
  if (ctx && ctx.options && typeof ctx.options === 'object') liveOptions = ctx.options;
  return undefined;
}
