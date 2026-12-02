/* MicinLens — Solana micin screener with a decision log.
 * Original code, written Dec 2026 for the Long Tail hackathon (CoinGecko API x Superteam).
 * Data: CoinGecko onchain API (with key) or GeckoTerminal public API (same
 * CoinGecko onchain feed, no key) + RugCheck + Solana RPC. No build step.
 */
'use strict';

/* ---------------- settings & data providers ---------------- */
const SETTINGS_KEY = 'micinlens-settings-v1';
const HISTORY_KEY = 'micinlens-history-v1';
const CACHE_TTL_MS = 60_000;
const cache = new Map();

function loadSettings() {
  try { return Object.assign({ apiKey: '', apiPlan: 'pro', rpcUrl: 'https://api.mainnet-beta.solana.com' }, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')); }
  catch { return { apiKey: '', apiPlan: 'pro', rpcUrl: 'https://api.mainnet-beta.solana.com' }; }
}
function saveSettings(s) { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); }
let settings = loadSettings();

function hasKey() { return Boolean(settings.apiKey && settings.apiKey.trim()); }
function providerLabel() {
  return hasKey()
    ? `Data source: CoinGecko API (${settings.apiPlan === 'pro' ? 'Pro/Analyst' : 'Demo'} key)`
    : 'Data source: GeckoTerminal (public)';
}
function onchainBase() {
  if (!hasKey()) return 'https://api.geckoterminal.com/api/v2';
  return settings.apiPlan === 'pro'
    ? 'https://pro-api.coingecko.com/api/v3/onchain'
    : 'https://api.coingecko.com/api/v3/onchain';
}
function onchainHeaders() {
  if (!hasKey()) return {};
  return settings.apiPlan === 'pro'
    ? { 'x-cg-pro-api-key': settings.apiKey.trim() }
    : { 'x-cg-demo-api-key': settings.apiKey.trim() };
}

async function fetchJson(url, headers = {}, timeoutMs = 15000) {
  const key = url + JSON.stringify(headers);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < CACHE_TTL_MS) return hit.v;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} ${url.split('?')[0]} ${text.slice(0, 120)}`);
    }
    const json = await res.json();
    cache.set(key, { t: Date.now(), v: json });
    return json;
  } finally { clearTimeout(timer); }
}

/* CoinGecko onchain endpoints (same paths on api/pro-api under /onchain and on
 * api.geckoterminal.com/api/v2). See docs.coingecko.com "Querying onchain data". */
async function cgOnchain(path, params = {}) {
  const q = new URLSearchParams(params);
  const url = `${onchainBase()}${path}${q.toString() ? '?' + q : ''}`;
  return fetchJson(url, onchainHeaders());
}
/* Public CoinGecko API v3 endpoints that work without a key (demo limits). */
async function cgPublic(path, params = {}) {
  const q = new URLSearchParams(params);
  const url = `https://api.coingecko.com/api/v3${path}${q.toString() ? '?' + q : ''}`;
  return fetchJson(url);
}
async function rugcheck(mint) {
  return fetchJson(`https://api.rugcheck.xyz/v1/tokens/${mint}/report`);
}
/* Solana RPC, best effort: cross-checks mint/freeze authority against RugCheck. */
async function solanaMintInfo(mint) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getAccountInfo',
    params: [mint, { encoding: 'jsonParsed', commitment: 'confirmed' }] });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(settings.rpcUrl || 'https://api.mainnet-beta.solana.com',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: ctrl.signal });
    const json = await res.json();
    const info = json?.result?.value?.data?.parsed?.info;
    if (!info) return { ok: false, note: 'RPC returned no mint data' };
    return { ok: true, mintAuthority: info.mintAuthority ?? null, freezeAuthority: info.freezeAuthority ?? null };
  } catch (e) {
    return { ok: false, note: `RPC unreachable (${e.name === 'AbortError' ? 'timeout' : 'rate limit / network'})` };
  } finally { clearTimeout(timer); }
}

/* ---------------- formatting ---------------- */
const fmtUsd = (n, digits = 0) => n == null || !isFinite(n) ? '—'
  : '$' + Number(n).toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits });
const fmtNum = (n, digits = 2) => n == null || !isFinite(n) ? '—'
  : Number(n).toLocaleString('en-US', { maximumFractionDigits: digits });
const fmtPct = (n, digits = 1) => n == null || !isFinite(n) ? '—' : `${Number(n).toFixed(digits)}%`;
const fmtPrice = (p) => {
  if (p == null || !isFinite(p) || p === 0) return '—';
  if (p >= 1) return '$' + p.toLocaleString('en-US', { maximumFractionDigits: 4 });
  return '$' + p.toPrecision(3);
};
const timeAgo = (iso) => {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};
const shortAddr = (a) => a ? `${a.slice(0, 4)}…${a.slice(-4)}` : '—';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------------- scoring: 5-layer micin checklist ----------------
 * Source of truth: ~/workspace/solana-micin/checklist-analisa-micin.md
 * Each layer is worth 20 points (5 layers = 100). Layer 1 is a hard gate:
 * any critical safety check failing forces verdict SKIP, whatever the score.
 * Verdict: >=80 WORTH IT, 60-79 LOTTERY, <60 SKIP (checklist rules). */
const LAYERS = [
  { id: 1, title: 'Layer 1 — Safety (gate: 1 fail = SKIP)', max: 20 },
  { id: 2, title: 'Layer 2 — Market', max: 20 },
  { id: 3, title: 'Layer 3 — Holders distribution', max: 20 },
  { id: 4, title: 'Layer 4 — Narrative & social', max: 20 },
  { id: 5, title: 'Layer 5 — Timing & risk', max: 20 },
];

function check(status, label, value, source, points, maxPoints, manual = false) {
  return { status, label, value, source, points, maxPoints, manual };
}

/* manual = user-ticked narrative judgements, stored per analysis */
function buildLayers(d, manual) {
  const t = d.token, p = d.pool, rc = d.rugcheck, coin = d.coin;
  const liq = p ? Number(p.attributes.reserve_in_usd) : null;
  const vol24 = p ? Number(p.attributes.volume_usd?.h24) : null;
  const mc = t ? Number(t.attributes.market_cap_usd || t.attributes.fdv_usd) : null;
  const chg = p ? p.attributes.price_change_percentage : {};
  const tx = p ? p.attributes.transactions?.h24 : null;
  const topHolderss = rc?.topHolderss || [];
  const top10 = topHolderss.slice(0, 10).reduce((s, h) => s + (Number(h.pct) || 0), 0);
  const top1 = topHolderss.length ? Number(topHolderss[0].pct) || 0 : null;
  const holders = rc?.totalHolderss ?? null;
  const creatorBal = rc?.creatorBalance ?? null;
  const supply = rc?.token?.supply ? Number(rc.token.supply) / Math.pow(10, rc.token.decimals || 0) : null;
  const lp = rc?.markets?.[0]?.mintLPAccount;
  const lpBurned = lp ? Number(lp.supply) === 0 : false;
  const lpLocked = rc?.lockers && Object.keys(rc.lockers).length > 0;
  const transferFee = rc?.transferFee;
  const feePct = transferFee == null ? null
    : typeof transferFee === 'number' ? transferFee
    : Number(transferFee.pct ?? transferFee.transferFee ?? 0);
  const risks = rc?.risks || [];

  const layers = [];

  layers.push({ ...LAYERS[0], gate: true, checks: [
    check(rc?.token?.mintAuthority === null ? 'pass' : 'fail',
      'Mint authority revoked',
      rc?.token?.mintAuthority == null ? 'Revoked (null)' : `Still set: ${shortAddr(rc.token.mintAuthority)}`,
      'RugCheck', rc?.token?.mintAuthority === null ? 5 : 0, 5),
    check(rc?.token?.freezeAuthority === null ? 'pass' : 'fail',
      'Freeze authority revoked',
      rc?.token?.freezeAuthority == null ? 'Revoked (null)' : `Still set: ${shortAddr(rc.token.freezeAuthority)}`,
      'RugCheck', rc?.token?.freezeAuthority === null ? 5 : 0, 5),
    check(lpBurned || lpLocked ? 'pass' : 'fail',
      'LP burned / locked',
      lpBurned ? 'LP supply 0 — burned' : lpLocked ? `Locked (${Object.keys(rc.lockers).length} locker)` : 'LP not burned/locked',
      'RugCheck', lpBurned || lpLocked ? 5 : 0, 5),
    check(!rc?.rugged && risks.length === 0 && (feePct == null || feePct === 0) ? 'pass' : 'fail',
      'Not a honeypot / fair sell tax',
      feePct != null && feePct > 0 ? `Transfer fee: ${feePct}%` : risks.length ? `RugCheck risks: ${risks.map((r) => r.name || r.level).join(', ')}` : rc?.rugged ? 'Flagged as rugged' : 'No risks detected · 0% transfer fee',
      'RugCheck', !rc?.rugged && risks.length === 0 && (feePct == null || feePct === 0) ? 5 : 0, 5),
  ]});

  layers.push({ ...LAYERS[1], checks: [
    check(liq != null && liq >= 20000 ? 'pass' : 'fail',
      'Liquidity ≥ $20,000', `Pool liquidity: ${fmtUsd(liq)}`, 'CoinGecko onchain', liq >= 20000 ? 5 : 0, 5),
    check(mc && vol24 != null && vol24 / mc >= 0.2 ? 'pass' : 'fail',
      '24h volume ≥ 20% of market cap',
      mc && vol24 != null ? `24h vol ${fmtUsd(vol24)} / MC ${fmtUsd(mc)} = ${fmtPct(vol24 / mc * 100)}` : 'Incomplete data',
      'CoinGecko onchain', mc && vol24 != null && vol24 / mc >= 0.2 ? 5 : 0, 5),
    check(tx && tx.buys > tx.sells ? 'pass' : 'fail',
      'Buys > sells (24h)',
      tx ? `${fmtNum(tx.buys, 0)} buys vs ${fmtNum(tx.sells, 0)} sells` : 'Incomplete data',
      'CoinGecko onchain', tx && tx.buys > tx.sells ? 5 : 0, 5),
    check(tx && (tx.buyers + tx.sellers) >= 100 ? 'pass' : 'fail',
      '24h trader activity ≥ 100 (proxy for growing holders)',
      tx ? `${fmtNum(tx.buyers + tx.sellers, 0)} unique traders in 24h` : 'Incomplete data',
      'CoinGecko onchain', tx && (tx.buyers + tx.sellers) >= 100 ? 5 : 0, 5),
  ]});

  layers.push({ ...LAYERS[2], checks: [
    check(topHolderss.length && top10 < 25 ? 'pass' : 'fail',
      'Top 10 holders < 25%',
      topHolderss.length ? `Top 10 hold ${fmtPct(top10)} of supply` : 'Holders data unavailable',
      'RugCheck (onchain Solana)', topHolderss.length && top10 < 25 ? 7 : 0, 7),
    check(top1 != null && top1 < 10 ? 'pass' : 'fail',
      'Largest holder < 10% (proxy for bundler/insider)',
      top1 != null ? `Largest holder: ${fmtPct(top1)}${topHolderss[0]?.insider ? ' (flagged insider)' : ''}` : 'Data unavailable',
      'RugCheck (onchain Solana)', top1 != null && top1 < 10 ? 6 : 0, 6),
    check(creatorBal === 0 || (supply && creatorBal / supply < 0.01) ? 'pass' : 'fail',
      'Dev holds little / already sold',
      creatorBal == null ? 'Creator data unavailable' : creatorBal === 0 ? 'Creator balance 0 — already sold' : `Creator holds ${fmtNum(creatorBal, 0)} tokens`,
      'RugCheck', creatorBal === 0 || (supply && creatorBal / supply < 0.01) ? 4 : 0, 4),
    check(holders != null && holders >= 500 ? 'pass' : 'fail',
      'Holderss ≥ 500',
      holders != null ? `${fmtNum(holders, 0)} holders` : 'Data unavailable',
      'RugCheck', holders != null && holders >= 500 ? 3 : 0, 3),
  ]});

  const links = coin?.links || {};
  const hasSite = Boolean((links.homepage || []).find(Boolean));
  const hasX = Boolean(links.twitter_screen_name);
  const hasTg = Boolean(links.telegram_channel_identifier);
  layers.push({ ...LAYERS[3], checks: [
    check(hasSite ? 'pass' : 'fail', 'Has a website',
      hasSite ? String((links.homepage || []).find(Boolean)) : 'No website listed on CoinGecko',
      'CoinGecko', hasSite ? 4 : 0, 4),
    check(hasX ? 'pass' : 'fail', 'Official X/Twitter account',
      hasX ? `@${links.twitter_screen_name}` : 'No X account listed',
      'CoinGecko', hasX ? 4 : 0, 4),
    check(hasTg ? 'pass' : 'fail', 'Telegram / community',
      hasTg ? `t.me/${links.telegram_channel_identifier}` : 'No Telegram listed',
      'CoinGecko', hasTg ? 3 : 0, 3),
    check(manual.meme ? 'pass' : 'fail', 'Meme understood in 1 second',
      manual.meme ? 'Ticked by user' : 'Not rated yet — tick if the meme clicks instantly',
      'User judgement', manual.meme ? 3 : 0, 3, true),
    check(manual.organic ? 'pass' : 'fail', 'Organic social activity (not just bot calls)',
      manual.organic ? 'Ticked by user' : 'Not rated yet — check X/Telegram: organic posts or just bot calls?',
      'User judgement', manual.organic ? 3 : 0, 3, true),
    check(manual.cto ? 'pass' : 'fail', 'CTO / strong community / organic KOLs',
      manual.cto ? 'Ticked by user' : 'Not rated yet — is there a CTO/community building, or just the dev?',
      'User judgement', manual.cto ? 3 : 0, 3, true),
  ]});

  const chg24 = chg ? Number(chg.h24) : null;
  const chg1 = chg ? Number(chg.h1) : null;
  const poolAgeH = p?.attributes?.pool_created_at ? (Date.now() - new Date(p.attributes.pool_created_at).getTime()) / 3.6e6 : null;
  layers.push({ ...LAYERS[4], checks: [
    check(chg24 != null && chg24 <= 70 ? 'pass' : 'fail',
      'Not at the top of a pump (24h ≤ +70%)',
      chg24 != null ? `24h change: ${fmtPct(chg24)}` : 'Data unavailable',
      'CoinGecko onchain', chg24 != null && chg24 <= 70 ? 7 : 0, 7),
    check(chg24 != null && chg24 >= -50 ? 'pass' : 'fail',
      'Not down > 50% in 24h',
      chg24 != null ? `24h change: ${fmtPct(chg24)}` : 'Data unavailable',
      'CoinGecko onchain', chg24 != null && chg24 >= -50 ? 4 : 0, 4),
    check(chg1 != null && Math.abs(chg1) <= 30 ? 'pass' : 'fail',
      'Sane 1h move (±30%)',
      chg1 != null ? `1h change: ${fmtPct(chg1)}` : 'Data unavailable',
      'CoinGecko onchain', chg1 != null && Math.abs(chg1) <= 30 ? 4 : 0, 4),
    check(poolAgeH != null && poolAgeH >= 24 ? 'pass' : 'fail',
      'Pool age ≥ 24 hours',
      poolAgeH != null ? `Pool created ${timeAgo(p.attributes.pool_created_at)}` : 'Data unavailable',
      'CoinGecko onchain', poolAgeH != null && poolAgeH >= 24 ? 5 : 0, 5),
  ]});

  return layers;
}

function scoreLayers(layers) {
  let score = 0, gateFail = false;
  for (const l of layers) {
    l.earned = l.checks.reduce((s, c) => s + c.points, 0);
    score += l.earned;
    if (l.gate && l.checks.some((c) => c.status === 'fail')) gateFail = true;
  }
  return { score, gateFail };
}
function verdictFor(score, gateFail) {
  if (gateFail) return { key: 'skip', label: 'SKIP', note: 'Layer 1 (Safety) failed — checklist rule: 1 fail = SKIP, whatever the score.' };
  if (score >= 80) return { key: 'layak', label: 'WORTH IT', note: 'Score ≥ 80% and Layer 1 passed — small buy allowed (max 2% of bankroll).' };
  if (score >= 60) return { key: 'lotre', label: 'LOTTERY', note: 'Score 60–79% — lottery ticket only, 0.5–1% of bankroll, sell the stake at 2–3x.' };
  return { key: 'skip', label: 'SKIP', note: 'Score < 60% — stay out.' };
}

/* ---------------- state ---------------- */
let current = null; // { mint, token, pool, rugcheck, coin, layers, score, verdict, manual, fetchedAt }

const $ = (id) => document.getElementById(id);
function showError(msg) { const e = $('searchError'); e.hidden = !msg; e.textContent = msg || ''; }
function showStatus(msg) { const e = $('searchStatus'); e.hidden = !msg; e.textContent = msg || ''; }

/* ---------------- analysis ---------------- */
async function analyse(mint, opts = {}) {
  mint = mint.trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) {
    showError('Invalid Solana contract address (32–44 base58 characters).');
    return;
  }
  showError(''); showStatus('Fetching CoinGecko onchain + RugCheck + Solana RPC data…');
  $('analyseBtn').disabled = true;
  try {
    const [tokenRes, rcRes, rpcRes] = await Promise.allSettled([
      cgOnchain(`/networks/solana/tokens/${mint}`, { include: 'top_pools' }),
      rugcheck(mint),
      solanaMintInfo(mint),
    ]);
    if (tokenRes.status === 'rejected') throw new Error('CoinGecko onchain: ' + tokenRes.reason.message + '. Try again, or add an API key in Settings.');
    const tokenData = tokenRes.value.data;
    if (!tokenData) throw new Error('Token not found in CoinGecko onchain (no Solana pool yet?).');
    const pools = (tokenRes.value.included || []).filter((x) => x.type === 'pool');
    const pool = pools.sort((a, b) => Number(b.attributes.reserve_in_usd) - Number(a.attributes.reserve_in_usd))[0] || null;
    const rc = rcRes.status === 'fulfilled' ? rcRes.value : null;
    const rpc = rpcRes.status === 'fulfilled' ? rpcRes.value : { ok: false, note: 'RPC failed' };
    let coin = null;
    const coinId = tokenData.attributes.coingecko_coin_id;
    if (coinId) {
      try { coin = await cgPublic(`/coins/${encodeURIComponent(coinId)}`, { localization: 'false', tickers: 'false', market_data: 'false', community_data: 'false', developer_data: 'false', sparkline: 'false' }); }
      catch { coin = null; }
    }
    const d = { token: tokenData, pool, rugcheck: rc, coin, rpc, fetchedAt: new Date().toISOString() };
    current = { mint, ...d, manual: { meme: false, organic: false, cto: false } };
    recompute();
    renderTokenHead();
    renderStats();
    saveHistory();
    renderHistory();
    $('result').hidden = false;
    $('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (pool) { loadChartAndTrades(pool.attributes.address); }
    showStatus('');
  } catch (e) {
    showError(e.message || String(e));
  } finally { $('analyseBtn').disabled = false; }
}

function recompute() {
  if (!current) return;
  current.layers = buildLayers(current, current.manual);
  const { score, gateFail } = scoreLayers(current.layers);
  current.score = score; current.gateFail = gateFail;
  current.verdict = verdictFor(score, gateFail);
  renderLayers();
  renderVerdict();
  renderPlan();
}

function renderVerdict() {
  $('scoreNum').textContent = `${current.score}%`;
  $('scoreRing').style.setProperty('--score', current.score);
  const v = $('verdictBadge');
  v.className = 'verdict ' + current.verdict.key;
  v.textContent = current.verdict.label;
  $('verdictNote').textContent = current.verdict.note;
}

function renderTokenHead() {
  const t = current.token.attributes;
  $('tokenName').textContent = t.name || '—';
  $('tokenSymbol').textContent = t.symbol ? `($${t.symbol})` : '';
  $('tokenCa').textContent = current.mint;
  const img = $('tokenImg');
  if (t.image_url) { img.src = t.image_url; img.hidden = false; } else img.hidden = true;
  const links = [];
  if (current.coin?.links?.homepage?.find(Boolean)) links.push(`<a href="${esc(current.coin.links.homepage.find(Boolean))}" target="_blank" rel="noopener">Website</a>`);
  if (current.coin?.links?.twitter_screen_name) links.push(`<a href="https://x.com/${esc(current.coin.links.twitter_screen_name)}" target="_blank" rel="noopener">X @${esc(current.coin.links.twitter_screen_name)}</a>`);
  if (current.coin?.links?.telegram_channel_identifier) links.push(`<a href="https://t.me/${esc(current.coin.links.telegram_channel_identifier)}" target="_blank" rel="noopener">Telegram</a>`);
  links.push(`<a href="https://www.geckoterminal.com/solana/pools/${esc(current.pool?.attributes?.address || '')}" target="_blank" rel="noopener">GeckoTerminal</a>`);
  links.push(`<a href="https://solscan.io/token/${esc(current.mint)}" target="_blank" rel="noopener">Solscan</a>`);
  $('tokenLinks').innerHTML = links.join(' · ');
}

function statCard(k, v, s) {
  return `<div class="stat"><div class="k">${esc(k)}</div><div class="v">${v}</div><div class="s">${s || ''}</div></div>`;
}
function renderStats() {
  const t = current.token.attributes;
  const pool = current.pool;
  const p = pool?.attributes; // attributes object (bukan pool object)
  const price = Number(t.price_usd);
  const chg24 = p ? Number(p.price_change_percentage?.h24) : null;
  const chgCls = chg24 == null ? '' : chg24 >= 0 ? 'up' : 'down';
  $('statsGrid').innerHTML = [
    statCard('Price', fmtPrice(price), p ? `Pool: ${esc(p.name || '')}` : ''),
    statCard('Market cap / FDV', fmtUsd(Number(t.market_cap_usd || t.fdv_usd)), `FDV ${fmtUsd(Number(t.fdv_usd))}`),
    statCard('Pool liquidity', fmtUsd(p ? Number(p.reserve_in_usd) : null), pool ? `DEX: ${esc(pool.relationships?.dex?.data?.id || '—')}` : ''),
    statCard('24h volume', fmtUsd(p ? Number(p.volume_usd?.h24) : null), p ? `${fmtNum(p.transactions?.h24?.buys || 0, 0)} buys / ${fmtNum(p.transactions?.h24?.sells || 0, 0)} sells` : ''),
    statCard('24h change', `<span class="${chgCls}">${fmtPct(chg24)}</span>`, p ? `1j: ${fmtPct(Number(p.price_change_percentage?.h1))} · 6j: ${fmtPct(Number(p.price_change_percentage?.h6))}` : ''),
    statCard('Holders', current.rugcheck?.totalHolderss != null ? fmtNum(current.rugcheck.totalHolderss, 0) : '—', 'RugCheck · onchain Solana'),
  ].join('');
}

const MARK = { pass: '✅', fail: '❌', warn: '⚠️', na: '➖' };
function renderLayers() {
  const wrap = $('layers');
  wrap.innerHTML = current.layers.map((l, li) => `
    <div class="layer">
      <div class="layer-head" data-layer="${li}" role="button" tabindex="0">
        <h4>${esc(l.title)}</h4>
        <span class="pts ${l.gate && l.checks.some((c) => c.status === 'fail') ? 'gate-fail' : ''}">${l.earned}/${l.max} points${l.gate && l.checks.some((c) => c.status === 'fail') ? ' — GATE FAILED' : ''}</span>
      </div>
      <div class="layer-body">
        ${l.checks.map((c, ci) => `
          <div class="check ${c.status}">
            <span class="mark" aria-hidden="true">${MARK[c.status] || '➖'}</span>
            <div>
              ${c.manual
                ? `<label class="manual"><input type="checkbox" data-manual="${['meme', 'organic', 'cto'][[0, 1, 2].find((k) => c.label.includes(['Meme', 'Sosial', 'CTO'][k]))] ?? ''}" ${c.status === 'pass' ? 'checked' : ''}> <span class="c-label">${esc(c.label)}</span></label>`
                : `<div class="c-label">${esc(c.label)}</div>`}
              <div class="c-value">${esc(c.value)}</div>
              <div class="c-src">Source: ${esc(c.source)}</div>
            </div>
            <span class="c-pts">${c.points}/${c.maxPoints}</span>
          </div>`).join('')}
      </div>
    </div>`).join('')
    + (current.rpc
      ? `<p class="small muted">Solana RPC cross-check (${esc(settings.rpcUrl || '')}): ${current.rpc.ok
        ? `mintAuthority=${current.rpc.mintAuthority === null ? 'revoked' : 'STILL SET'}, freezeAuthority=${current.rpc.freezeAuthority === null ? 'revoked' : 'STILL SET'} — ${current.rpc.mintAuthority === null && current.rpc.freezeAuthority === null ? 'matches RugCheck ✅' : 'DIFFERS from RugCheck — treat as dangerous ⚠️'}`
        : esc(current.rpc.note || 'RPC tidak menjawab') + ' — Layer 1 uses RugCheck.'}</p>`
      : '');
  wrap.querySelectorAll('input[type=checkbox][data-manual]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const key = cb.dataset.manual;
      if (key) { current.manual[key] = cb.checked; recompute(); }
    });
  });
  wrap.querySelectorAll('.layer-head').forEach((h) => {
    const toggle = () => { const b = h.nextElementSibling; b.style.display = b.style.display === 'none' ? '' : 'none'; };
    h.addEventListener('click', toggle);
    h.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
  });
}

/* ---------------- chart & trades ---------------- */
function drawChart(points) {
  const canvas = $('chart');
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#171b22'; ctx.fillRect(0, 0, W, H);
  if (!points || points.length < 2) { ctx.fillStyle = '#9aa7b8'; ctx.font = '16px sans-serif'; ctx.fillText('OHLCV data unavailable.', 20, H / 2); return; }
  const closes = points.map((p) => Number(p[4]));
  const min = Math.min(...closes), max = Math.max(...closes);
  const range = max - min || 1;
  const up = closes[closes.length - 1] >= closes[0];
  ctx.strokeStyle = up ? '#14f195' : '#ff5c7a';
  ctx.lineWidth = 2; ctx.beginPath();
  closes.forEach((c, i) => {
    const x = (i / (closes.length - 1)) * (W - 40) + 20;
    const y = H - 20 - ((c - min) / range) * (H - 40);
    i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  });
  ctx.stroke();
  ctx.fillStyle = '#9aa7b8'; ctx.font = '13px sans-serif';
  ctx.fillText(`High ${fmtPrice(max)}`, 10, 16);
  ctx.fillText(`Low ${fmtPrice(min)}`, 10, H - 8);
}

async function loadChartAndTrades(poolAddr) {
  try {
    const ohlcv = await cgOnchain(`/networks/solana/pools/${poolAddr}/ohlcv/hour`, { aggregate: '1', limit: '48', currency: 'usd' });
    const list = ohlcv?.data?.attributes?.ohlcv_list || [];
    drawChart(list);
    $('chartNote').textContent = list.length
      ? `${list.length} 1h candles · closing price · Data by CoinGecko API`
      : 'OHLCV unavailable for this pool.';
  } catch (e) { $('chartNote').textContent = 'Chart failed to load: ' + e.message; }
  try {
    const trades = await cgOnchain(`/networks/solana/pools/${poolAddr}/trades`, {});
    const items = (trades?.data || []).slice(0, 10);
    const rows = items.map((tr) => {
      const a = tr.attributes || {};
      // buy: token diterima (to_token) -> price_to_in_usd; sell: token dilepas (from_token) -> price_from_in_usd
      const side = (a.kind || '').toLowerCase();
      const price = Number(side === 'sell' ? a.price_from_in_usd : a.price_to_in_usd);
      const usd = Number(a.volume_in_usd);
      const when = a.block_timestamp ? timeAgo(a.block_timestamp) : '—';
      return `<tr><td>${when}</td><td class="${side === 'buy' ? 'up' : side === 'sell' ? 'down' : ''}">${esc(a.kind || '—')}</td><td>${fmtPrice(price)}</td><td>${fmtUsd(usd, 2)}</td></tr>`;
    }).join('');
    $('tradesTable').querySelector('tbody').innerHTML = rows || '<tr><td colspan="4" class="muted">No trades yet.</td></tr>';
    $('poolNote').textContent = `Pool: ${poolAddr} · Data by CoinGecko API`;
  } catch (e) { $('poolNote').textContent = 'Trades failed to load: ' + e.message; }
}

/* ---------------- position sizer ---------------- */
function renderPlan() {
  const capital = Number($('capitalInput').value) || 0;
  const verdict = current.verdict.key;
  let pct = Number($('sizePctInput').value) || 1;
  if (verdict === 'layak') pct = Math.min(2, Math.max(pct, 0.5));
  if (verdict === 'lotre') pct = Math.min(1, Math.max(pct, 0.5));
  if (verdict === 'skip') pct = 0;
  $('sizePctInput').disabled = verdict === 'skip';
  $('sizePctInput').value = verdict === 'skip' ? 0.5 : pct;
  $('sizePctLabel').textContent = verdict === 'skip' ? '0% — SKIP, stay out' : `${pct}% of bankroll`;
  const size = capital * pct / 100;
  const price = Number(current.token.attributes.price_usd);
  const qty = price > 0 ? size / price : 0;
  const rows = verdict === 'skip'
    ? [['—', '—', 'Do not buy. Verdict: SKIP.', '—']]
    : [
      ['Buy now', fmtPrice(price), `Buy ${fmtNum(qty, 0)} ${esc(current.token.attributes.symbol || '')}`, fmtUsd(size, 2)],
      ['Sell the stake (2x)', fmtPrice(price * 2), 'Sell 50% of position — stake back', fmtUsd(size, 2)],
      ['Sell the rest (3x)', fmtPrice(price * 3), 'Sell the remaining 50%', fmtUsd(size * 1.5, 2)],
      ['Maximum loss', '—', 'Token to zero = position gone', `−${fmtUsd(size, 2)}`],
    ];
  $('planTable').querySelector('tbody').innerHTML = rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('');
}

/* ---------------- export decision log ---------------- */
function decisionLogObject() {
  return {
    tool: 'MicinLens',
    generated_at: new Date().toISOString(),
    contract_address: current.mint,
    token: { name: current.token.attributes.name, symbol: current.token.attributes.symbol, price_usd: current.token.attributes.price_usd },
    score: current.score,
    verdict: current.verdict.label,
    verdict_note: current.verdict.note,
    gate_failed: current.gateFail,
    data_sources: { market: providerLabel(), safety: 'RugCheck API', rpc_crosscheck: current.rpc?.ok ? 'Solana RPC' : 'Solana RPC (tidak menjawab)' },
    layers: current.layers.map((l) => ({
      layer: l.title, earned: l.earned, max: l.max,
      checks: l.checks.map((c) => ({ check: c.label, status: c.status, value: c.value, source: c.source, points: `${c.points}/${c.maxPoints}` })),
    })),
  };
}
function download(filename, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function toCsv(log) {
  const rows = [['layer', 'check', 'status', 'value', 'source', 'points']];
  log.layers.forEach((l) => l.checks.forEach((c) => rows.push([l.layer, c.check, c.status, c.value, c.source, c.points])));
  return rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
}

/* ---------------- history ---------------- */
function loadHistory() {
  try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); } catch { return []; }
}
function saveHistory() {
  const h = loadHistory().filter((x) => x.mint !== current.mint);
  h.unshift({ mint: current.mint, symbol: current.token.attributes.symbol, name: current.token.attributes.name, score: current.score, verdict: current.verdict.label, at: new Date().toISOString() });
  localStorage.setItem(HISTORY_KEY, JSON.stringify(h.slice(0, 20)));
}
function renderHistory() {
  const h = loadHistory();
  $('historyList').innerHTML = h.length ? h.map((x) => `
    <li><button type="button" data-ca="${esc(x.mint)}">${esc(x.name || '')} ($${esc(x.symbol || '')})</button>
    <span class="t-meta">${esc(x.verdict)} · ${x.score}% · ${timeAgo(x.at)}</span></li>`).join('')
    : '<li class="muted">Belum ada analisa.</li>';
  $('historyList').querySelectorAll('button[data-ca]').forEach((b) =>
    b.addEventListener('click', () => { $('caInput').value = b.dataset.ca; analyse(b.dataset.ca); }));
}

/* ---------------- trending & new pools ---------------- */
function poolRow(item) {
  const a = item.attributes || {};
  const base = (item.relationships?.base_token?.data?.id || '').replace('solana_', '');
  const name = a.name || '—';
  const chg24 = Number(a.price_change_percentage?.h24);
  return `<li><button type="button" data-ca="${esc(base)}">${esc(name)}</button>
    <span class="t-meta">${fmtPrice(Number(a.base_token_price_usd))} · <span class="${chg24 >= 0 ? 'up' : 'down'}">${fmtPct(chg24)}</span> · Vol ${fmtUsd(Number(a.volume_usd?.h24))} · Liq ${fmtUsd(Number(a.reserve_in_usd))}</span></li>`;
}
async function loadLists() {
  try {
    const t = await cgOnchain('/networks/trending_pools', { include: 'base_token,quote_token,dex', page: '1' });
    const sol = (t.data || []).filter((p) => String(p.id || '').startsWith('solana_')).slice(0, 12);
    $('trendingList').innerHTML = sol.length ? sol.map(poolRow).join('') : '<li class="muted">No trending data.</li>';
  } catch (e) { $('trendingList').innerHTML = `<li class="muted">Failed to load trending: ${esc(e.message)}</li>`; }
  try {
    const n = await cgOnchain('/networks/solana/new_pools', { include: 'base_token,quote_token,dex', page: '1' });
    const items = (n.data || []).slice(0, 12);
    $('newList').innerHTML = items.length ? items.map(poolRow).join('') : '<li class="muted">No new pools.</li>';
  } catch (e) { $('newList').innerHTML = `<li class="muted">Failed to load new pools: ${esc(e.message)}</li>`; }
  document.querySelectorAll('#trendingList button[data-ca], #newList button[data-ca]').forEach((b) =>
    b.addEventListener('click', () => { $('caInput').value = b.dataset.ca; analyse(b.dataset.ca); }));
}

/* ---------------- wiring ---------------- */
function refreshSourceBadge() { $('sourceBadge').textContent = providerLabel(); }

document.addEventListener('DOMContentLoaded', () => {
  refreshSourceBadge();
  renderHistory();
  loadLists();

  // Deep link: micinlens.../index.html?ca=<mint> or #ca=<mint> — analyses on load.
  const deepCa = new URLSearchParams(location.search).get('ca')
    || (location.hash.match(/ca=([1-9A-HJ-NP-Za-km-z]{32,44})/) || [])[1];
  if (deepCa) { $('caInput').value = deepCa; analyse(deepCa); }

  $('analyseBtn').addEventListener('click', () => analyse($('caInput').value));
  $('caInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') analyse($('caInput').value); });
  document.querySelectorAll('.chip[data-ca]').forEach((c) =>
    c.addEventListener('click', () => { $('caInput').value = c.dataset.ca; analyse(c.dataset.ca); }));

  $('capitalInput').addEventListener('input', () => { if (current) renderPlan(); });
  $('sizePctInput').addEventListener('input', () => { if (current) renderPlan(); });
  $('clearHistoryBtn').addEventListener('click', () => { localStorage.removeItem(HISTORY_KEY); renderHistory(); });

  $('exportJsonBtn').addEventListener('click', () => {
    if (!current) return;
    download(`micinlens-${current.token.attributes.symbol || 'token'}-${current.score}.json`, JSON.stringify(decisionLogObject(), null, 2), 'application/json');
  });
  $('exportCsvBtn').addEventListener('click', () => {
    if (!current) return;
    download(`micinlens-${current.token.attributes.symbol || 'token'}-${current.score}.csv`, toCsv(decisionLogObject()), 'text/csv');
  });
  $('copyLogBtn').addEventListener('click', async () => {
    if (!current) return;
    const log = decisionLogObject();
    const text = [`MicinLens — ${log.token.name} ($${log.token.symbol})`, `Score: ${log.score}% · Verdict: ${log.verdict}`, `CA: ${log.contract_address}`, '']
      .concat(log.layers.flatMap((l) => [`${l.layer} (${l.earned}/${l.max})`, ...l.checks.map((c) => `  ${c.status === 'pass' ? '✅' : '❌'} ${c.check} — ${c.value} [${c.source}]`), '']))
      .join('\n');
    try { await navigator.clipboard.writeText(text); $('copyLogBtn').textContent = '✅ Copied'; setTimeout(() => { $('copyLogBtn').textContent = '📋 Copy log'; }, 2000); }
    catch { alert(text); }
  });

  const dlg = $('settingsDialog');
  $('settingsBtn').addEventListener('click', () => {
    $('apiKeyInput').value = settings.apiKey || '';
    $('apiPlanInput').value = settings.apiPlan || 'pro';
    $('rpcInput').value = settings.rpcUrl || '';
    dlg.showModal();
  });
  $('clearKeyBtn').addEventListener('click', () => { $('apiKeyInput').value = ''; });
  dlg.addEventListener('close', () => {
    settings = {
      apiKey: $('apiKeyInput').value.trim(),
      apiPlan: $('apiPlanInput').value,
      rpcUrl: $('rpcInput').value.trim() || 'https://api.mainnet-beta.solana.com',
    };
    saveSettings(settings);
    cache.clear();
    refreshSourceBadge();
    showStatus('Settings saved. Data source: ' + providerLabel() + '. Analyse again to use the new source.');
  });
});
