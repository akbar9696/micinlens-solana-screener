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
    ? `Sumber data: CoinGecko API (${settings.apiPlan === 'pro' ? 'Pro/Analyst' : 'Demo'} key)`
    : 'Sumber data: GeckoTerminal (publik)';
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
    if (!info) return { ok: false, note: 'RPC tidak mengembalikan data mint' };
    return { ok: true, mintAuthority: info.mintAuthority ?? null, freezeAuthority: info.freezeAuthority ?? null };
  } catch (e) {
    return { ok: false, note: `RPC tidak bisa dihubungi (${e.name === 'AbortError' ? 'timeout' : 'rate limit / jaringan'})` };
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
  if (s < 60) return `${Math.floor(s)} dtk lalu`;
  if (s < 3600) return `${Math.floor(s / 60)} mnt lalu`;
  if (s < 86400) return `${Math.floor(s / 3600)} jam lalu`;
  return `${Math.floor(s / 86400)} hari lalu`;
};
const shortAddr = (a) => a ? `${a.slice(0, 4)}…${a.slice(-4)}` : '—';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------------- scoring: 5-layer micin checklist ----------------
 * Source of truth: ~/workspace/solana-micin/checklist-analisa-micin.md
 * Each layer is worth 20 points (5 layers = 100). Layer 1 is a hard gate:
 * any critical safety check failing forces verdict SKIP, whatever the score.
 * Verdict: >=80 LAYAK, 60-79 LOTRE, <60 SKIP (checklist rules). */
const LAYERS = [
  { id: 1, title: 'Layer 1 — Safety (gate: gagal 1 = SKIP)', max: 20 },
  { id: 2, title: 'Layer 2 — Market', max: 20 },
  { id: 3, title: 'Layer 3 — Distribusi holder', max: 20 },
  { id: 4, title: 'Layer 4 — Narasi & sosial', max: 20 },
  { id: 5, title: 'Layer 5 — Timing & risiko', max: 20 },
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
  const topHolders = rc?.topHolders || [];
  const top10 = topHolders.slice(0, 10).reduce((s, h) => s + (Number(h.pct) || 0), 0);
  const top1 = topHolders.length ? Number(topHolders[0].pct) || 0 : null;
  const holders = rc?.totalHolders ?? null;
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
      'Mint authority dicabut',
      rc?.token?.mintAuthority == null ? 'Dicabut (null)' : `Masih ada: ${shortAddr(rc.token.mintAuthority)}`,
      'RugCheck', rc?.token?.mintAuthority === null ? 5 : 0, 5),
    check(rc?.token?.freezeAuthority === null ? 'pass' : 'fail',
      'Freeze authority dicabut',
      rc?.token?.freezeAuthority == null ? 'Dicabut (null)' : `Masih ada: ${shortAddr(rc.token.freezeAuthority)}`,
      'RugCheck', rc?.token?.freezeAuthority === null ? 5 : 0, 5),
    check(lpBurned || lpLocked ? 'pass' : 'fail',
      'LP di-burn / di-lock',
      lpBurned ? 'LP supply 0 — burned' : lpLocked ? `Locked (${Object.keys(rc.lockers).length} locker)` : 'LP tidak burn/lock',
      'RugCheck', lpBurned || lpLocked ? 5 : 0, 5),
    check(!rc?.rugged && risks.length === 0 && (feePct == null || feePct === 0) ? 'pass' : 'fail',
      'Bukan honeypot / pajak jual wajar',
      feePct != null && feePct > 0 ? `Transfer fee: ${feePct}%` : risks.length ? `Risiko RugCheck: ${risks.map((r) => r.name || r.level).join(', ')}` : rc?.rugged ? 'Ditandai rugged' : 'Tidak ada risiko terdeteksi · transfer fee 0%',
      'RugCheck', !rc?.rugged && risks.length === 0 && (feePct == null || feePct === 0) ? 5 : 0, 5),
  ]});

  layers.push({ ...LAYERS[1], checks: [
    check(liq != null && liq >= 20000 ? 'pass' : 'fail',
      'Likuiditas ≥ $20.000', `Likuiditas pool: ${fmtUsd(liq)}`, 'CoinGecko onchain', liq >= 20000 ? 5 : 0, 5),
    check(mc && vol24 != null && vol24 / mc >= 0.2 ? 'pass' : 'fail',
      'Volume 24j ≥ 20% market cap',
      mc && vol24 != null ? `Vol 24j ${fmtUsd(vol24)} / MC ${fmtUsd(mc)} = ${fmtPct(vol24 / mc * 100)}` : 'Data tidak lengkap',
      'CoinGecko onchain', mc && vol24 != null && vol24 / mc >= 0.2 ? 5 : 0, 5),
    check(tx && tx.buys > tx.sells ? 'pass' : 'fail',
      'Buys > sells (24j)',
      tx ? `${fmtNum(tx.buys, 0)} beli vs ${fmtNum(tx.sells, 0)} jual` : 'Data tidak lengkap',
      'CoinGecko onchain', tx && tx.buys > tx.sells ? 5 : 0, 5),
    check(tx && (tx.buyers + tx.sellers) >= 100 ? 'pass' : 'fail',
      'Aktivitas trader 24j ≥ 100 (proxy holder naik)',
      tx ? `${fmtNum(tx.buyers + tx.sellers, 0)} trader unik 24j` : 'Data tidak lengkap',
      'CoinGecko onchain', tx && (tx.buyers + tx.sellers) >= 100 ? 5 : 0, 5),
  ]});

  layers.push({ ...LAYERS[2], checks: [
    check(topHolders.length && top10 < 25 ? 'pass' : 'fail',
      'Top 10 holder < 25%',
      topHolders.length ? `Top 10 pegang ${fmtPct(top10)} dari supply` : 'Data holder tidak tersedia',
      'RugCheck (onchain Solana)', topHolders.length && top10 < 25 ? 7 : 0, 7),
    check(top1 != null && top1 < 10 ? 'pass' : 'fail',
      'Holder terbesar < 10% (proxy bundler/insider)',
      top1 != null ? `Holder terbesar: ${fmtPct(top1)}${topHolders[0]?.insider ? ' (ditandai insider)' : ''}` : 'Data tidak tersedia',
      'RugCheck (onchain Solana)', top1 != null && top1 < 10 ? 6 : 0, 6),
    check(creatorBal === 0 || (supply && creatorBal / supply < 0.01) ? 'pass' : 'fail',
      'Dev pegang kecil / sudah jual',
      creatorBal == null ? 'Data creator tidak tersedia' : creatorBal === 0 ? 'Creator balance 0 — sudah jual' : `Creator pegang ${fmtNum(creatorBal, 0)} token`,
      'RugCheck', creatorBal === 0 || (supply && creatorBal / supply < 0.01) ? 4 : 0, 4),
    check(holders != null && holders >= 500 ? 'pass' : 'fail',
      'Holder ≥ 500',
      holders != null ? `${fmtNum(holders, 0)} holder` : 'Data tidak tersedia',
      'RugCheck', holders != null && holders >= 500 ? 3 : 0, 3),
  ]});

  const links = coin?.links || {};
  const hasSite = Boolean((links.homepage || []).find(Boolean));
  const hasX = Boolean(links.twitter_screen_name);
  const hasTg = Boolean(links.telegram_channel_identifier);
  layers.push({ ...LAYERS[3], checks: [
    check(hasSite ? 'pass' : 'fail', 'Punya website',
      hasSite ? String((links.homepage || []).find(Boolean)) : 'Tidak ada website terdaftar di CoinGecko',
      'CoinGecko', hasSite ? 4 : 0, 4),
    check(hasX ? 'pass' : 'fail', 'Akun X/Twitter resmi',
      hasX ? `@${links.twitter_screen_name}` : 'Tidak ada akun X terdaftar',
      'CoinGecko', hasX ? 4 : 0, 4),
    check(hasTg ? 'pass' : 'fail', 'Telegram / komunitas',
      hasTg ? `t.me/${links.telegram_channel_identifier}` : 'Tidak ada Telegram terdaftar',
      'CoinGecko', hasTg ? 3 : 0, 3),
    check(manual.meme ? 'pass' : 'fail', 'Meme dimengerti dalam 1 detik',
      manual.meme ? 'Dicentang oleh user' : 'Belum dinilai — centang kalau memenya langsung ngerti',
      'Penilaian user', manual.meme ? 3 : 0, 3, true),
    check(manual.organic ? 'pass' : 'fail', 'Sosial organik aktif (bukan cuma bot call)',
      manual.organic ? 'Dicentang oleh user' : 'Belum dinilai — cek X/Telegram: postingan organik atau cuma call bot?',
      'Penilaian user', manual.organic ? 3 : 0, 3, true),
    check(manual.cto ? 'pass' : 'fail', 'CTO / komunitas kuat / KOL organik',
      manual.cto ? 'Dicentang oleh user' : 'Belum dinilai — ada CTO/komunitas yang bangun, atau cuma dev?',
      'Penilaian user', manual.cto ? 3 : 0, 3, true),
  ]});

  const chg24 = chg ? Number(chg.h24) : null;
  const chg1 = chg ? Number(chg.h1) : null;
  const poolAgeH = p?.attributes?.pool_created_at ? (Date.now() - new Date(p.attributes.pool_created_at).getTime()) / 3.6e6 : null;
  layers.push({ ...LAYERS[4], checks: [
    check(chg24 != null && chg24 <= 70 ? 'pass' : 'fail',
      'Bukan di puncak pompa (24j ≤ +70%)',
      chg24 != null ? `Perubahan 24j: ${fmtPct(chg24)}` : 'Data tidak tersedia',
      'CoinGecko onchain', chg24 != null && chg24 <= 70 ? 7 : 0, 7),
    check(chg24 != null && chg24 >= -50 ? 'pass' : 'fail',
      'Tidak ambruk > 50% dalam 24j',
      chg24 != null ? `Perubahan 24j: ${fmtPct(chg24)}` : 'Data tidak tersedia',
      'CoinGecko onchain', chg24 != null && chg24 >= -50 ? 4 : 0, 4),
    check(chg1 != null && Math.abs(chg1) <= 30 ? 'pass' : 'fail',
      'Pergerakan 1 jam wajar (±30%)',
      chg1 != null ? `Perubahan 1j: ${fmtPct(chg1)}` : 'Data tidak tersedia',
      'CoinGecko onchain', chg1 != null && Math.abs(chg1) <= 30 ? 4 : 0, 4),
    check(poolAgeH != null && poolAgeH >= 24 ? 'pass' : 'fail',
      'Pool berumur ≥ 24 jam',
      poolAgeH != null ? `Pool dibuat ${timeAgo(p.attributes.pool_created_at)}` : 'Data tidak tersedia',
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
  if (gateFail) return { key: 'skip', label: 'SKIP', note: 'Layer 1 (Safety) gagal — checklist: gagal 1 = SKIP, apa pun skornya.' };
  if (score >= 80) return { key: 'layak', label: 'LAYAK', note: 'Skor ≥ 80% dan Layer 1 lolos — boleh beli kecil (max 2% modal).' };
  if (score >= 60) return { key: 'lotre', label: 'LOTRE', note: 'Skor 60–79% — boleh main receh 0,5–1% modal, jual modal di 2–3x.' };
  return { key: 'skip', label: 'SKIP', note: 'Skor < 60% — jangan masuk.' };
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
    showError('Contract address Solana tidak valid (32–44 karakter base58).');
    return;
  }
  showError(''); showStatus('Mengambil data CoinGecko onchain + RugCheck + Solana RPC…');
  $('analyseBtn').disabled = true;
  try {
    const [tokenRes, rcRes, rpcRes] = await Promise.allSettled([
      cgOnchain(`/networks/solana/tokens/${mint}`, { include: 'top_pools' }),
      rugcheck(mint),
      solanaMintInfo(mint),
    ]);
    if (tokenRes.status === 'rejected') throw new Error('CoinGecko onchain: ' + tokenRes.reason.message + '. Coba lagi, atau isi API key di Pengaturan.');
    const tokenData = tokenRes.value.data;
    if (!tokenData) throw new Error('Token tidak ditemukan di CoinGecko onchain (belum ada pool Solana?).');
    const pools = (tokenRes.value.included || []).filter((x) => x.type === 'pool');
    const pool = pools.sort((a, b) => Number(b.attributes.reserve_in_usd) - Number(a.attributes.reserve_in_usd))[0] || null;
    const rc = rcRes.status === 'fulfilled' ? rcRes.value : null;
    const rpc = rpcRes.status === 'fulfilled' ? rpcRes.value : { ok: false, note: 'RPC gagal' };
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
    statCard('Harga', fmtPrice(price), p ? `Pool: ${esc(p.name || '')}` : ''),
    statCard('Market cap / FDV', fmtUsd(Number(t.market_cap_usd || t.fdv_usd)), `FDV ${fmtUsd(Number(t.fdv_usd))}`),
    statCard('Likuiditas pool', fmtUsd(p ? Number(p.reserve_in_usd) : null), pool ? `DEX: ${esc(pool.relationships?.dex?.data?.id || '—')}` : ''),
    statCard('Volume 24j', fmtUsd(p ? Number(p.volume_usd?.h24) : null), p ? `${fmtNum(p.transactions?.h24?.buys || 0, 0)} beli / ${fmtNum(p.transactions?.h24?.sells || 0, 0)} jual` : ''),
    statCard('Perubahan 24j', `<span class="${chgCls}">${fmtPct(chg24)}</span>`, p ? `1j: ${fmtPct(Number(p.price_change_percentage?.h1))} · 6j: ${fmtPct(Number(p.price_change_percentage?.h6))}` : ''),
    statCard('Holder', current.rugcheck?.totalHolders != null ? fmtNum(current.rugcheck.totalHolders, 0) : '—', 'RugCheck · onchain Solana'),
  ].join('');
}

const MARK = { pass: '✅', fail: '❌', warn: '⚠️', na: '➖' };
function renderLayers() {
  const wrap = $('layers');
  wrap.innerHTML = current.layers.map((l, li) => `
    <div class="layer">
      <div class="layer-head" data-layer="${li}" role="button" tabindex="0">
        <h4>${esc(l.title)}</h4>
        <span class="pts ${l.gate && l.checks.some((c) => c.status === 'fail') ? 'gate-fail' : ''}">${l.earned}/${l.max} poin${l.gate && l.checks.some((c) => c.status === 'fail') ? ' — GATE GAGAL' : ''}</span>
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
              <div class="c-src">Sumber: ${esc(c.source)}</div>
            </div>
            <span class="c-pts">${c.points}/${c.maxPoints}</span>
          </div>`).join('')}
      </div>
    </div>`).join('')
    + (current.rpc
      ? `<p class="small muted">Cross-check Solana RPC (${esc(settings.rpcUrl || '')}): ${current.rpc.ok
        ? `mintAuthority=${current.rpc.mintAuthority === null ? 'dicabut' : 'MASIH ADA'}, freezeAuthority=${current.rpc.freezeAuthority === null ? 'dicabut' : 'MASIH ADA'} — ${current.rpc.mintAuthority === null && current.rpc.freezeAuthority === null ? 'cocok dengan RugCheck ✅' : 'BEDA dengan RugCheck — anggap berbahaya ⚠️'}`
        : esc(current.rpc.note || 'RPC tidak menjawab') + ' — Layer 1 memakai RugCheck.'}</p>`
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
  if (!points || points.length < 2) { ctx.fillStyle = '#9aa7b8'; ctx.font = '16px sans-serif'; ctx.fillText('Data OHLCV tidak tersedia.', 20, H / 2); return; }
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
  ctx.fillText(`Tertinggi ${fmtPrice(max)}`, 10, 16);
  ctx.fillText(`Terendah ${fmtPrice(min)}`, 10, H - 8);
}

async function loadChartAndTrades(poolAddr) {
  try {
    const ohlcv = await cgOnchain(`/networks/solana/pools/${poolAddr}/ohlcv/hour`, { aggregate: '1', limit: '48', currency: 'usd' });
    const list = ohlcv?.data?.attributes?.ohlcv_list || [];
    drawChart(list);
    $('chartNote').textContent = list.length
      ? `${list.length} candle 1 jam · harga penutupan · Data by CoinGecko API`
      : 'OHLCV tidak tersedia untuk pool ini.';
  } catch (e) { $('chartNote').textContent = 'Grafik gagal dimuat: ' + e.message; }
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
    $('tradesTable').querySelector('tbody').innerHTML = rows || '<tr><td colspan="4" class="muted">Belum ada trade.</td></tr>';
    $('poolNote').textContent = `Pool: ${poolAddr} · Data by CoinGecko API`;
  } catch (e) { $('poolNote').textContent = 'Trade gagal dimuat: ' + e.message; }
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
  $('sizePctLabel').textContent = verdict === 'skip' ? '0% — SKIP, jangan masuk' : `${pct}% modal`;
  const size = capital * pct / 100;
  const price = Number(current.token.attributes.price_usd);
  const qty = price > 0 ? size / price : 0;
  const rows = verdict === 'skip'
    ? [['—', '—', 'Jangan beli. Verdict SKIP.', '—']]
    : [
      ['Beli sekarang', fmtPrice(price), `Beli ${fmtNum(qty, 0)} ${esc(current.token.attributes.symbol || '')}`, fmtUsd(size, 2)],
      ['Jual modal (2x)', fmtPrice(price * 2), 'Jual 50% posisi — modal kembali', fmtUsd(size, 2)],
      ['Jual sisa (3x)', fmtPrice(price * 3), 'Jual 50% sisanya', fmtUsd(size * 1.5, 2)],
      ['Kerugian maksimal', '—', 'Token ke nol = posisi hangus', `−${fmtUsd(size, 2)}`],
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
    $('trendingList').innerHTML = sol.length ? sol.map(poolRow).join('') : '<li class="muted">Tidak ada data trending.</li>';
  } catch (e) { $('trendingList').innerHTML = `<li class="muted">Gagal memuat trending: ${esc(e.message)}</li>`; }
  try {
    const n = await cgOnchain('/networks/solana/new_pools', { include: 'base_token,quote_token,dex', page: '1' });
    const items = (n.data || []).slice(0, 12);
    $('newList').innerHTML = items.length ? items.map(poolRow).join('') : '<li class="muted">Tidak ada pool baru.</li>';
  } catch (e) { $('newList').innerHTML = `<li class="muted">Gagal memuat pool baru: ${esc(e.message)}</li>`; }
  document.querySelectorAll('#trendingList button[data-ca], #newList button[data-ca]').forEach((b) =>
    b.addEventListener('click', () => { $('caInput').value = b.dataset.ca; analyse(b.dataset.ca); }));
}

/* ---------------- wiring ---------------- */
function refreshSourceBadge() { $('sourceBadge').textContent = providerLabel(); }

document.addEventListener('DOMContentLoaded', () => {
  refreshSourceBadge();
  renderHistory();
  loadLists();

  // Deep link: micinlens.../index.html?ca=<mint> or #ca=<mint> — langsung analisa.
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
    const text = [`MicinLens — ${log.token.name} ($${log.token.symbol})`, `Skor: ${log.score}% · Verdict: ${log.verdict}`, `CA: ${log.contract_address}`, '']
      .concat(log.layers.flatMap((l) => [`${l.layer} (${l.earned}/${l.max})`, ...l.checks.map((c) => `  ${c.status === 'pass' ? '✅' : '❌'} ${c.check} — ${c.value} [${c.source}]`), '']))
      .join('\n');
    try { await navigator.clipboard.writeText(text); $('copyLogBtn').textContent = '✅ Disalin'; setTimeout(() => { $('copyLogBtn').textContent = '📋 Salin log'; }, 2000); }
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
    showStatus('Pengaturan disimpan. Sumber data: ' + providerLabel() + '. Analisa ulang untuk memakai sumber baru.');
  });
});
