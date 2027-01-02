// magpie 路由策略：nearest-expiry —— 会作废的额度最先烧。
// 峰谷价只认 deepseek 系列模型（按小时计费），其他模型是固定倍率，不套峰谷规则。
// 精确到期时刻升序 → 先按到期档（dueBandDays，默认3天）分档，跨档早到期优先；
//       同档内再比峰谷时段偏好 → 再用已用比例决胜 → 无到期数据的垫后 → resting/已用尽（used>=98）垫底。
//       30 天外的窗口按无到期数据处理，长时效额度不抢第一档；used>=98 但账本
//       仍有 30 天内会作废的批次或 48h 内到期的窗口时豁免 spent，先把临期额烧完。
// options.timeRules 可按供应商前缀在指定时段降权（软降权，排到同组末尾仍可兜底）；
//       有效排序键按 UTC+8 自然日算 4 天内到期的账号豁免降权，保持正常使用。
// 峰价时段所有账号统一采用工作日 09:00-12:00、14:00-18:00 口径（opencode-go 口径），
//       不再为 workbuddy 单设每天 08:30-22:00 的例外。
// 峰谷偏好只对 deepseek 模型生效：谷价时段 deepseek 席位优先，
//       峰价时段其他固定倍率席位优先，把按小时计费的额度留到低谷。
// options.paceBufferDays 控制 7d 订阅池的进度追赶：当剩余天数不足以按匀速烧完
//       剩余额度（差超过 paceBufferDays 天）时，账号进入进度落后提权，等同临期保护
//       跨档先烧，但真正的 16h 临期保护优先于它。只对 seat.usedWindow 标明 7 days
//       的订阅池生效，默认缓冲 1 天；设为负数可关闭。
// options.freeModels 列出限时免费的「请求组 + 账号渠道」：
//   [{ "pool": "group/auto-deepseek-v4-1-flash", "provider": "workbuddy-ai",
//      "until": "2026-12-14T16:00:00Z" }]
//   命中时工作日 9 点以后、峰价与周末进第一梯队替代最贵付费，仅工作日凌晨 0-9 点
//   压到队尾把免费额度留到白天；until 到期后自动按收费处理，回到原来的到期排序。
//   模型名带 free 且不带 paid 的端点在 options.freeUntil（默认北京 2027-01-14 全天结束）
//   前同样按免费处理；带 paid 的端点始终是付费端点，不享受免费优先级。
// 数据面：seatJSON 只有 9 个字段（soon 只说何时重置、不说烧它消耗什么），
//   故由 sync-expiry.hooks.js 定时把 /v1/magpie/quotas 的全量窗口账本注入 AUTO_BOOK：
//   真实失效批次（runsOutAt/runsOut）自动升档；计数器型短窗在同步源头排除，
//   账本窗直接按到期排序，仅账本未命中时的 seat.soon 回落仍按供应商跳过假窗。
// seat 字段（points.go seatJSON）：{ key, account, known, learns, used, soon[], pace, weight, resting, tokens }
// 返回：seats 的索引排列，只定顺序；候选集、rest、failover 仍由 magpie 核心处理。

const SOON_SKIP = 2 * 3600 * 1000; // 默认忽略 2 小时内到期的窗口（判定为重置型）
const MIN_RUNSOUT = 10; // 小于此量的过期批次按已烧完处理，避免尾量被粘性反复消耗
const HORIZON_MS = 30 * 86400 * 1000; // 30 天外的长时效窗口不参与第一档，避免快用完的账号被拉到前面
const URGENT_MS = 48 * 3600 * 1000; // 48h 内到期的窗口（含 d 签到）与 o 批次一样豁免 spent
const BAND_MS = 5 * 60 * 1000; // 到期时间相差 5 分钟内视作同一档，档内轮换
const NEAR_DUE_MS = 16 * 3600 * 1000; // 距到期不足 16h 的有峰谷账号无视峰谷、按到期优先烧
const SMALL_WINDOW_MS = 24 * 3600 * 1000; // 带 o 且 24h 内到期的批次算小窗口，与 d 签到窗同等待遇
const DUE_BAND_MS = 3 * 86400 * 1000; // 到期分档宽度：跨档按到期优先，档内才比峰谷偏好
const PACE_WINDOW_MS = 7 * 86400 * 1000; // 订阅池进度追赶的周期长度（7d 窗）
const DEFAULT_PACE_BUFFER_DAYS = 1; // 匀速烧不完的缓冲天数，越小越早提权
// 峰价口径：所有账号统一工作日 09:00-12:00、14:00-18:00（opencode-go 口径）。
const GLOBAL_PEAK_WINDOW = { days: [1, 2, 3, 4, 5], windows: [['09:00', '12:00'], ['14:00', '18:00']] };
const TZ8_MS = 8 * 3600 * 1000; // UTC+8 偏移
// 前缀边界匹配：workbuddy 不能误伤 workbuddy-ai；key 为前缀本身或前缀后跟 @/: 才算命中
function prefixHit(key, prefix) {
  if (typeof key !== 'string' || typeof prefix !== 'string' || !prefix) return false;
  if (key === prefix) return true;
  return key.indexOf(prefix) === 0 && (key[prefix.length] === '@' || key[prefix.length] === '/');
}
// 限时免费判定：按请求组(pool) + 账号渠道(key 的 provider 段)匹配，带 until 自动过期。
// pool 形如 "group/auto-deepseek-v4-1-flash"；provider 取 seat key 的首段。
// model 可选，传入时精确匹配 seat.model（用于同渠道内区分免费端点与 paid 端点）。
function isFreeSeat(pool, key, model, freeModels, now) {
  if (typeof model === 'string' && model.toLowerCase().indexOf('paid') >= 0) return false;
  if (!Array.isArray(freeModels) || !freeModels.length) return false;
  const provider = typeof key === 'string' ? key.split('@')[0].split('/')[0] : '';
  for (let i = 0; i < freeModels.length; i++) {
    const m = freeModels[i];
    if (!m || typeof m !== 'object') continue;
    if (m.pool && String(pool) !== String(m.pool)) continue;
    if (m.provider && provider !== String(m.provider)) continue;
    if (m.model && String(model || '') !== String(m.model)) continue;
    if (m.until) {
      const t = Date.parse(m.until);
      if (!isNaN(t) && now > t) continue; // 过期后按收费处理
    }
    return true;
  }
  return false;
}
// 解析 HH:MM 为当天的分钟数
function hhmm(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ''));
  if (!m) return -1;
  const h = Number(m[1]); const mi = Number(m[2]);
  return (h >= 0 && h < 24 && mi >= 0 && mi < 60) ? h * 60 + mi : -1;
}
// 当前是否落在规则配置的降权时段（UTC+8，左闭右开）
function inWindow(local, rule) {
  const days = rule.days;
  if (Array.isArray(days) && days.length && days.indexOf(local.day) < 0) return false;
  const wins = rule.windows;
  if (!Array.isArray(wins) || !wins.length) return false;
  for (let i = 0; i < wins.length; i++) {
    const w = wins[i];
    if (!Array.isArray(w) || w.length < 2) continue;
    const from = hhmm(w[0]); const to = hhmm(w[1]);
    if (from < 0 || to < 0) continue;
    if (local.min >= from && local.min < to) return true;
  }
  return false;
}
// UTC+8 自然日的天数差（target - today），只按日期取整，不看时刻
function dayDiff8(now, targetMs) {
  if (!(now > 0) || !(targetMs > 0)) return 9999;
  try {
    const today = new Date(now + TZ8_MS);
    const tgt = new Date(targetMs + TZ8_MS);
    const y0 = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
    const y1 = Date.UTC(tgt.getUTCFullYear(), tgt.getUTCMonth(), tgt.getUTCDate());
    return Math.round((y1 - y0) / 86400000);
  } catch (e) { return 9999; }
}
// 当前时刻是否为峰价时段：所有账号统一工作日口径。
function peakHourFor(local) {
  if (local.day < 0) return false;
  return inWindow(local, GLOBAL_PEAK_WINDOW);
}
// 是否启用峰谷规则：仅工作日（周一至周五）。周末全天视为无峰谷，
// 停用峰谷偏好、免费额度置顶，按到期统一排序。
function peakActiveFor(local) {
  return local.day >= 1 && local.day <= 5;
}
// 按 pool 记住档内上一次选中的 key；模块常驻，热重载会清零（额度数据变了本就该重排）。
const cursors = {};
// 计数器/短速率窗在同步侧已排除，账本窗无需 skipMs 二次过滤。
// 但账本未命中时 seat.soon 会带这些假窗，回落路径仍按供应商给跳过时长。
const SOON_SKIP_FIXES = [
  { prefix: 'workbuddy', hours: 36 }, // deepseek tokens (est.) 是用量计数器
  { prefix: 'opencode-go', hours: 6 }, // 5h 速率窗不参与排序
];
const FIXES = [
  // daily: 数据面缺失的每日真蛋糕
  { prefix: 'marvis', daily: true }, // 每日 10M tokens 的额度，00:00 刷新，数据面无 resetsAt
  { prefix: 'amd-cloud', daily: true }, // 每日 5 pts 的 24h 滚动额度，配额无 resetsAt/runsOutAt，按北京 00:00 刷新注入
];
// 全量窗口账本，由 sync-expiry.hooks.js 每 5 分钟从 /v1/magpie/quotas 注入。
// 结构：{ 账号键: [ {r: runsOutAt|resetsAt 的 unix ms, o: runsOut(可选),
//   d: 每日签到限额(可选)} | {x: 耗尽占位}, ... ] }
// 账号键与 seat.key 对齐；命中账本后不再合并 s.soon，避免已耗尽的失效批次
// 从 seat 的 lapse/soon 里回流，绕过同步侧的修正。只带 x 的耗尽占位同样命中
// 账本，但不提供到期时间，账号按无到期数据处理、回落到后段。
const AUTO_BOOK = {
/*AUTO-BOOK-BEGIN*/
/*AUTO-BOOK-END*/
};
// 已耗尽账号的 ref 列表，由 sync-expiry.hooks.js 每 5 分钟写入。
// 只含 nearest-expiry 组里、限时额度烧完的账号；整组耗尽时 hooks 会清空，
// 避免所有候选被 skip 导致请求失败。onAccount 命中即 {skip:true}，让 magpie
// 在同一长回合内也绕过该账号（turn 粘性会把策略排末尾的账号强制提到首位）。
const AUTO_SKIP = {
/*AUTO-SKIP-BEGIN*/
  "refs": [],
  "handoffs": [],
  "bestRef": ""
/*AUTO-SKIP-END*/
};

// 限免到北京 2027-01-14 全天结束（UTC 2027-01-14T15:59:59Z），可用 options.freeUntil 覆盖。
const DEFAULT_FREE_UNTIL = '2027-01-14T15:59:59Z';
function freeUntilMs(options) {
  const cfg = options && typeof options === 'object' ? options : {};
  const raw = typeof cfg.freeUntil === 'string' ? cfg.freeUntil : DEFAULT_FREE_UNTIL;
  const t = Date.parse(raw);
  return isNaN(t) ? 0 : t; // 0 表示不设截止
}
// 模型名带 free 且不带 paid 才是免费端点；paid 端点一律按付费处理。
function isFreeEndpointModel(model, now, untilMs) {
  if (typeof model !== 'string') return false;
  const low = model.toLowerCase();
  if (low.indexOf('free') < 0 || low.indexOf('paid') >= 0) return false;
  if (untilMs && now > untilMs) return false;
  return true;
}
// skip 名单是账号级的（ref 由 user+plan 算出），但 onAccount 是全局钩子：
// 免费模型本身不消耗额度，调用 free 模型时不应被账号级 skip 卡住；
// 付费模型仍按 ref skip，保证限时额度烧完后 turn 快速轮转。
function isFreeModel(model, now, options) {
  return isFreeEndpointModel(model, now, freeUntilMs(options));
}

// 每次实际下发订阅账号前检查：耗尽账号直接跳过，试下一个候选。
// 返回 undefined 表示正常用该账号；返回 null 算失败（fail open），不跳过。
export function onAccount(account, ctx) {
  // 调试开关：options.debugRefs=true 时打印 (provider, ref)，用于首次核对
  // hooks 算出的 ref 与 magpie 实际值是否一致；核对后关闭。
  if (ctx && ctx.options && ctx.options.debugRefs && account && typeof account.ref === 'string' && console && typeof console.log === 'function') {
    console.log(`[nearest-expiry] account provider=${account.provider} name=${account.name} kind=${account.kind} model=${account.model} ref=${account.ref}`);
  }
  let now = 0;
  try { now = Date.now(); } catch (e) { now = 0; }
  const refs = AUTO_SKIP.refs;
  if (!account || typeof account.ref !== 'string') return undefined;
  // 免费模型不消耗额度：粘性留着无所谓，skip 反而会误伤，直接放行。
  if (isFreeModel(account.model, now, ctx && ctx.options)) return undefined;
  if (Array.isArray(refs)) {
    for (let i = 0; i < refs.length; i++) {
      if (refs[i] === account.ref) return { skip: true };
    }
  }
  // 短窗刚耗尽交接：若别人是当前最优、且该账号剩余最早窗不临期(>16h)，
  // 则 skip 一次让它切走；若它自己最优或长窗已临期，放行（短接长，缓存不丢）。
  const handoffs = AUTO_SKIP.handoffs;
  if (Array.isArray(handoffs) && handoffs.length) {
    let matched = null;
    for (let i = 0; i < handoffs.length; i++) {
      if (handoffs[i] && handoffs[i].ref === account.ref) { matched = handoffs[i]; break; }
    }
    if (matched && account.ref !== AUTO_SKIP.bestRef &&
        typeof matched.at === 'number' && now - matched.at <= 10 * 60 * 1000) {
      const rows = typeof matched.key === 'string' ? AUTO_BOOK[matched.key] : null;
      let soonest = Infinity;
      if (Array.isArray(rows)) {
        for (let i = 0; i < rows.length; i++) {
          const e = rows[i];
          if (e && typeof e.r === 'number' && e.r > now && e.r < soonest) soonest = e.r;
        }
      }
      if (soonest === Infinity || soonest - now > NEAR_DUE_MS) return { skip: true };
    }
  }
  return undefined;
}

export const strategies = {
  'nearest-expiry': (pool, seats, options) => {
    let now = 0;
    try { now = Date.now(); } catch (e) { now = 0; }
    // 时段降权的配置与当前 UTC+8 时间
    const cfg = options && typeof options === 'object' ? options : {};
    const timeRules = Array.isArray(cfg.timeRules) ? cfg.timeRules : [];
    const deferDueDays = typeof cfg.deferDueDays === 'number' ? cfg.deferDueDays : 4;
    const dueBandMs = typeof cfg.dueBandDays === 'number' ? cfg.dueBandDays * 86400 * 1000 : DUE_BAND_MS;
    const paceBufferMs = typeof cfg.paceBufferDays === 'number' ?
      cfg.paceBufferDays * 86400 * 1000 : DEFAULT_PACE_BUFFER_DAYS * 86400 * 1000;
    const freeModels = Array.isArray(cfg.freeModels) ? cfg.freeModels : [];
    const freeUntil = freeUntilMs(cfg);
    let localDay = -1; let localMin = -1;
    if (now > 0) {
      try {
        const d = new Date(now + TZ8_MS);
        localDay = d.getUTCDay();
        localMin = d.getUTCHours() * 60 + d.getUTCMinutes();
      } catch (e) { localDay = -1; localMin = -1; }
    }
    const local = { day: localDay, min: localMin };
    const bookKeys = Object.keys(AUTO_BOOK);
    const rank = [];
    for (let i = 0; i < seats.length; i++) {
      const s = seats[i] || {};
      let fix = null;
      let book = null;
      if (typeof s.key === 'string') {
        for (let f = 0; f < FIXES.length; f++) {
          if (s.key.indexOf(FIXES[f].prefix) === 0) { fix = FIXES[f]; break; }
        }
        // 优先按账号键精确命中；新出现的账号回退到最长 provider 前缀
        if (Object.prototype.hasOwnProperty.call(AUTO_BOOK, s.key)) {
          book = AUTO_BOOK[s.key];
        } else {
          let best = '';
          for (let b = 0; b < bookKeys.length; b++) {
            const k = bookKeys[b];
            if (s.key.indexOf(k) === 0 && k.length > best.length) best = k;
          }
          if (best) book = AUTO_BOOK[best];
        }
      }
      let skipMs = SOON_SKIP;
      for (let f = 0; f < SOON_SKIP_FIXES.length; f++) {
        if (s.key.indexOf(SOON_SKIP_FIXES[f].prefix) === 0) {
          skipMs = SOON_SKIP_FIXES[f].hours * 3600 * 1000;
          break;
        }
      }
      let soonMin = 0; // 0 = 无到期数据
      let soonMinKeep = 0; // 不过滤时的最小值（全被过滤则回退用）
      // 账本已经按账号给出可信窗口时，忽略 seat 自带的 soon/lapse：
      // codearts 总积分会把已耗尽的限时批次仍算作即将失效。
      const soon = book ? null : s.soon;
      if (soon && soon.length) {
        for (let j = 0; j < soon.length; j++) {
          const t = soon[j];
          if (typeof t !== 'number' || t <= 0) continue;
          if (now > 0 && t - now > HORIZON_MS) continue; // 长时效窗口：保留但不抢第一档
          if (soonMinKeep === 0 || t < soonMinKeep) soonMinKeep = t;
          if (now > 0 && t - now < SOON_SKIP) continue; // 计数器/重置型短窗口，有更晚窗口时忽略
          if (soonMin === 0 || t < soonMin) soonMin = t;
        }
        if (soonMin === 0) soonMin = soonMinKeep; // 全是短窗口：照常参与排序
      }
      // 账本里的窗口都是同步侧确认过的真实到期/作废窗，不再做 skipMs 二次过滤：
      // 假窗与短速率窗已在源头排除。二次过滤曾漏掉 s 标记，误伤订阅制尾量。
      let liveBatch = false; // 30 天内仍有余额的失效批次或 48h 内到期的窗口
      let sortIsCredit = false; // 有效排序键（最早窗）是否带 o：积分类优先用
      let sortIsWeak = false; // 有效排序键是否带 w：opencode-go 7d 同刻让位其他供应商
      let sortIsZaiShort = false; // 有效排序键是否带 z：zai 5h 作废窗，按精确剩余时间优先于积分类型
      // 限时免费池命中的组+渠道：账本里的 f 窗是独立模型免费额度，
      // 只用 f 窗参与该组排序，账号通用积分窗不越界影响免费组。
      // 模型名带 free（且不带 paid、未过 freeUntil）的端点同样按免费处理；
      // 核心层标为 free=true 的席位（实际下发到 -free 端点，但 seat.model 仍是裸名）
      // 也按免费处理；paid 端点一律走普通排序，不享受免费优先级。
      const seatFree = s.free === true && (!freeUntil || now <= freeUntil);
      const freeSeat = isFreeSeat(pool, s.key, s.model, freeModels, now) ||
        isFreeEndpointModel(s.model, now, freeUntil) || seatFree;
      const freeBook = freeSeat && book ? book.filter((e) => e && e.f) : null;
      const sortBook = freeSeat ? (freeBook && freeBook.length ? freeBook : []) : book;
      if (sortBook && sortBook.length && now > 0) {
        for (let w = 0; w < sortBook.length; w++) {
          const e = sortBook[w];
          if (!e || typeof e.r !== 'number' || e.r <= now) continue;
          if (e.r - now > HORIZON_MS) continue; // 长时效窗口：保留但不抢第一档
          if (e.o && e.o < MIN_RUNSOUT && !e.s) continue; // 订阅制窗(s)的百分比尾量也进排序
          if (e.o || e.z || e.r - now <= URGENT_MS) liveBatch = true;
          if (soonMin === 0 || e.r < soonMin) {
            soonMin = e.r;
            sortIsCredit = !!e.o; // 最早窗带 o 才算积分类；d 签到/重置窗不算
            sortIsWeak = !!e.w;
            sortIsZaiShort = !!e.z;
          }
        }
      }
      if (fix && fix.daily && now > 0) {
        // 每日 00:00 重置的真蛋糕，数据面缺失时注入伪窗口
        try {
          const d = new Date(now);
          const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime();
          if (soonMin === 0 || next < soonMin) soonMin = next;
        } catch (e) { /* moejs 无 Date 构造器则放弃注入 */ }
      }
      // UTC+8 同一天：同日内积分类（最早窗带 o）优先，跨日仍按精确到期排序。
      // 账号随时可用的重置型窗与限额可能用不完的积分窗撞在同一天时，先烧积分。
      let day8 = 0;
      if (soonMin > 0) {
        try {
          const d = new Date(soonMin + 8 * 3600 * 1000);
          day8 = d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
        } catch (e) { day8 = 0; }
      }
      // used>=98 通常意味着整桶快用完；但账本里仍有 48h 内会作废的额度（o 批次、
      // d 签到或临期重置窗）时，它恰恰最该先烧完，不能按 spent 垫底把临期额度留到过期。
      const spent = (s.resting === true) ||
        (!liveBatch && s.known === true && typeof s.used === 'number' && s.used >= 98);
      // 排序键：spent 垫底；有到期数据的在前，按精确时刻升序；无数据的排在其后
      const group = spent ? 2 : soonMin > 0 ? 0 : 1;
      const key = typeof s.key === 'string' ? s.key : `#${i}`;
      // 时段降权：命中规则的供应商在降权时段内排到同组末尾；
      // 有效排序键按 UTC+8 自然日算 deferDueDays 天内到期时豁免（临期照常用）。
      let defer = false;
      if (timeRules.length && local.day >= 0 && group === 0) {
        const dueIn = dayDiff8(now, soonMin);
        const nearDue = dueIn <= deferDueDays;
        if (!nearDue) {
          for (let r = 0; r < timeRules.length; r++) {
            const rule = timeRules[r];
            if (prefixHit(key, rule.prefix) && inWindow(local, rule)) { defer = true; break; }
          }
        }
      }
      // 峰谷价只认 deepseek 系列模型：只有它按小时计费有峰谷，其他模型
      // （如 workbuddy 的 minimax-m4 固定 0.35 倍率）套峰谷规则只会误排序。
      // seat.model 由 magpie 透传（决策日志确认存在）；缺失时不误判为峰谷。
      const modelName = typeof s.model === 'string' ? s.model.toLowerCase() : '';
      const peak = modelName.indexOf('deepseek') >= 0;
      // 峰谷调度：小窗口 = d 签到窗或 24h 内到期的 o 批次；这类额度计价固定，
      // 留到峰价时段用最划算。谷价时段让有峰谷价账号优先，把小窗口压后。
      // 但任何账号距到期不足 NEAR_DUE_MS 时进入临期保护，无视峰谷按到期烧。
      let smallWindow = false;
      const smallBook = freeSeat ? sortBook : book;
      if (smallBook && smallBook.length && now > 0) {
        for (let w = 0; w < smallBook.length; w++) {
          const e = smallBook[w];
          if (!e || typeof e.r !== 'number' || e.r <= now) continue;
          if (e.d || (e.o && e.r - now <= SMALL_WINDOW_MS)) { smallWindow = true; break; }
        }
      }
      const remain = soonMin > 0 && now > 0 ? soonMin - now : Infinity;
      const protect = remain <= NEAR_DUE_MS; // 临期保护：无视峰谷，按到期优先
      const peakNow = peakHourFor(local); // 当前是否峰价时段（所有账号统一口径）
      const peakActive = peakActiveFor(local); // 周末停用峰谷规则，统一按到期排序
      // peakRank 越小越优先，用统一四级尺度反映"当前用这个账号划不划算"：
      //   0 谷价用峰谷账号（最省）/ 临期保护（无视峰谷）/ 周末统一
      //   1 峰价用无峰谷账号
      //   2 谷价用无峰谷账号
      //   3 峰价用峰谷账号（最贵，最该排后）
      //   4 谷价时的小窗口（留到峰价用最划算，压到队尾）
      const free = freeSeat;
      let peakRank;
      if (protect) peakRank = 0; // 临期保护：无视峰谷，按到期优先
      else if (!peakActive) peakRank = 0; // 周末：停用峰谷偏好，所有账号一视同仁
      else if (free && peakNow) peakRank = 0; // 峰价免费账号：成本 0，替代最贵付费
      else if (peakNow) peakRank = peak ? 3 : 1; // 峰价：无峰谷账号优先
      else peakRank = peak ? 0 : (smallWindow ? 4 : 2); // 谷价：峰谷账号优先，小窗口压后
      // 限时免费席位按请求组 + 渠道判定，until 到期自动回退到收费排序：
      // 峰价进第一梯队替代最贵付费，谷价压到 spent 之前，把免费额度留到峰价。
      // 7d 订阅池进度追赶：匀速所需天数 = 剩余额度比例×7，剩余天数不够且差超过缓冲就提权；
      // lagScore 越大越落后，多个落后账号按它排序（同分按到期）。
      // 月度订阅窗（qoder 等 unit=credits、usedWindow 缺失、usedRenews 有值、账本纯 r）
      // 按同一套 7 天基准追赶：剩余 7 天没烧完就提权，避免月底来不及用完。
      // 统一 7 天基准让月度窗与 7d 窗的 score 量级可比，无需归一化。
      // 账本带 o(作废批次)/d(签到)/z(短窗) 的账号已有更优先的作废逻辑，不重复提权；
      // unit 必须是 credits，排除魔粒等非标准订阅单位（魔搭不动）。
      let paceLag = false;
      let lagScore = 0;
      if (paceBufferMs >= 0 && typeof s.used === 'number' &&
          typeof s.usedRenews === 'string' && now > 0) {
        let paceWindowDays = 0;
        if (s.usedWindow === '7 days') paceWindowDays = PACE_WINDOW_MS / 86400000;
        else if (!s.usedWindow && s.unit === 'credits' && book && book.length &&
                 !book.some((e) => e.o !== undefined || e.d || e.z)) paceWindowDays = PACE_WINDOW_MS / 86400000;
        if (paceWindowDays > 0) {
          const end = Date.parse(s.usedRenews);
          if (Number.isFinite(end)) {
            const remainingDays = (end - now) / 86400000;
            const remainingRatio = Math.max(0, 1 - s.used / 100);
            const needDays = remainingRatio * paceWindowDays;
            const score = needDays - remainingDays - (paceBufferMs / 86400000);
            if (remainingDays > 0 && score > 0) { paceLag = true; lagScore = score; }
          }
        }
      }
      // 限时免费账号按时段分三态：
      //   defer  工作日谷价 0-9 点：压后，睡眠时段把额度留到白天
      //   normal 工作日谷价 12-14 点：正常排序，不置顶也不压后，把额度留到 14 点峰价替代最贵付费
      //   top    其余（峰价、工作日 18-24 谷价、周末）：置顶，优先用掉每天刷新的免费额度
      let freeMode = 'top';
      if (free && peakActive && !peakNow) {
        if (local.min >= 0 && local.min < 9 * 60) freeMode = 'defer';
        else if (local.min >= 12 * 60 && local.min < 14 * 60) freeMode = 'normal';
      }
      // normal 模式（工作日 12-14 谷价）下免费账号按普通账号走，完全不享受免费特殊层。
      const freeSpecial = free && freeMode !== 'normal';
      const tier = freeSpecial ? (freeMode === 'defer' ? 2 : 0) : (group === 2 ? 3 : group);
      rank.push({ i: i, group: group, tier: tier, free: free, freeSpecial: freeSpecial, soon: soonMin, day8: day8, credit: sortIsCredit,
        zaiShort: sortIsZaiShort, weak: sortIsWeak, defer: defer, peak: peak, used: typeof s.used === 'number' ? s.used : 0,
        protect: protect, paceLag: paceLag, lagScore: lagScore, peakRank: peakRank, peakActive: peakActive, key: key });
    }
    // 到期分档：以全局最早到期为基准，每 dueBandMs 一档。跨档一律早到期优先，
    // 避免谷价时峰谷偏好把所有有峰谷账号顶到远期账号之前、浪费更早作废的额度；
    // 同档内仍按 peakRank 决胜，保留峰谷省钱效果。无到期数据(soon=0)的账号单独沉底。
    let minSoon = 0;
    for (let i = 0; i < rank.length; i++) {
      const s = rank[i].soon;
      if (s > 0 && (minSoon === 0 || s < minSoon)) minSoon = s;
    }
    for (let i = 0; i < rank.length; i++) {
      const s = rank[i].soon;
      // 限时免费命中且 tier=0（峰价/周末/工作日上午以后）：不受到期分档限制，压过所有付费账号；
      // 工作日凌晨 0-9 点的谷价相反，给一个极大档压到后段，把免费额度留到白天。
      // 工作日 12-14 谷价的 normal 模式不参与，按普通账号的到期数据排序。
      if (rank[i].freeSpecial) rank[i].dueBand = rank[i].tier === 0 ? -1 : 1000000;
      else rank[i].dueBand = s > 0 ? Math.floor((s - minSoon) / dueBandMs) : 1000000;
    }
    rank.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (a.protect !== b.protect) return a.protect ? -1 : 1; // 临期保护：无视峰谷，先烧
      // 进度落后提权：仅次于真正的 16h 临期保护，跨到期档先烧；多个落后账号按落后程度排。
      // 1A 让位：若对手是真正会作废的账号（积分批次 o 或 zai 5h 窗）且到期不晚于追赶账号，
      // 则追赶账号让位，先烧真临期额度。进度追赶只是预测模型，不能抢在确定的作废之前。
      if (a.paceLag !== b.paceLag) {
        const lag = a.paceLag ? a : b, real = a.paceLag ? b : a;
        const realLoss = real.credit || real.zaiShort;
        if (realLoss && real.soon > 0 && lag.soon > 0 && real.soon <= lag.soon) return a.paceLag ? 1 : -1;
        return a.paceLag ? -1 : 1;
      }
      if (a.paceLag && a.lagScore !== b.lagScore) return b.lagScore - a.lagScore;
      if (a.dueBand !== b.dueBand) return a.dueBand - b.dueBand; // 跨档：早到期的先烧
      if (a.peakRank !== b.peakRank) return a.peakRank - b.peakRank; // 档内：峰谷时段偏好
      if (a.defer !== b.defer) return a.defer ? 1 : -1; // 时段降权：非降权者优先
      // 同一天：积分类先用。但 zai 5h 作废窗(z)豁免这条——它的剩余刷新时间比积分
      // 有效期短时应先烧，交给下面的精确 soon 比较决定，只有真正同刻才比 credit。
      if (a.day8 > 0 && a.day8 === b.day8 && a.credit !== b.credit &&
          !a.zaiShort && !b.zaiShort) {
        return a.credit ? -1 : 1;
      }
      if (a.soon !== b.soon) return a.soon - b.soon; // 精确到期时刻升序（zai 短窗靠这里压过积分）
      if (a.soon > 0 && a.weak !== b.weak) return a.weak ? 1 : -1; // 同刻：7d 弱窗让位其他供应商
      if (a.soon > 0 && a.peakActive && a.peak !== b.peak) return a.peak ? -1 : 1; // 同刻：有峰谷价者优先（低谷省钱；周末停用）
      if (a.soon > 0 && a.used !== b.used) return b.used - a.used; // 同刻：快用完的先烧
      return a.i - b.i;
    });

    // 正常候选里，最早到期后 BAND_MS 内的视作同一档，档内轮换一位，避免分钟级
    // 差异把每轮对话钉在同一账号。轮换只在排序键除 soon/used 外都等价的候选间
    // 进行：同日积分类优先(day8/credit)、同刻 7d 弱窗让位(weak)、峰谷价优先(peak)
    // 都比分钟级差异更重要，不能被轮换顶掉。
    // 用 key 作锚点并区分这些维度，容忍候选增减，也避免不同子组的轮换状态互相干扰。
    const normal = rank.filter((r) => r.group === 0 && !r.defer && !r.paceLag);
    if (normal.length > 1) {
      const lead = normal[0];
      const t0 = lead.soon;
      const rot = normal.filter((r) => r.soon >= t0 && r.soon - t0 <= BAND_MS &&
        r.day8 === lead.day8 && r.credit === lead.credit && r.zaiShort === lead.zaiShort &&
        r.weak === lead.weak && (!r.peakActive || r.peak === lead.peak) &&
        r.protect === lead.protect && r.peakRank === lead.peakRank &&
        r.dueBand === lead.dueBand);
      if (rot.length > 1) {
        const p = `${typeof pool === 'string' ? pool : ''}|${lead.peakActive && lead.peak ? 'p' : 'n'}|` +
          `${lead.credit ? 'c' : 'f'}|${lead.zaiShort ? 'z' : '-'}|${lead.weak ? 'w' : 's'}|${lead.day8}|` +
          `${lead.protect ? 't' : '-'}|${lead.peakRank}|${lead.dueBand}`;
        const last = cursors[p];
        let at = -1;
        if (typeof last === 'string') {
          for (let b = 0; b < rot.length; b++) {
            if (rot[b].key === last) { at = b; break; }
          }
        }
        const pick = rot[(at + 1) % rot.length];
        cursors[p] = pick.key;
        const head = rank.indexOf(pick);
        const base = rank.indexOf(rot[0]);
        if (head > base) rank.splice(base, 0, ...rank.splice(head, 1));
      }
    }
    const order = [];
    for (let k = 0; k < rank.length; k++) order.push(rank[k].i);
    return order;
  },
};
