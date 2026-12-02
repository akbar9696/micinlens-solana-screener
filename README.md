# MicinLens — Solana Memecoin Screener with a Decision Log

A Solana memecoin screener that answers one question honestly:
**is this token WORTH IT, LOTTERY, or SKIP — and why?**

Paste a contract address and get a verdict plus a 0–100% score and a
**complete decision log**: every layer of the checklist shows its value,
pass/fail, and data source, so every number can be traced by the judges.
Not financial advice — memecoins are lottery tickets.

> **Data by CoinGecko API** — price, volume, liquidity, pools, trades, and OHLCV
> come from the CoinGecko onchain API. Token safety & holder distribution come
> from RugCheck and the public Solana RPC.

Built for the **Long Tail hackathon (CoinGecko API × Superteam)**,
**Trading & Financial Markets** track, 1–15 Dec 2026.
Submitted via Superteam Earn on 2 Dec 2026 (results 22 Dec).

## Live demo

**https://akbar9696.github.io/micinlens-solana-screener/**

Demo video (2:08): https://www.youtube.com/watch?v=3jlmcUGd2jc

Try it directly: `?ca=B4v7fATuSdtNsJximsbLXZ5wMenSvujfED71xe5ZxrPk` ($DEPCAT example
from the memecoin checklist).

## Run it (judge flow)

No build step, no dependencies. Clone and open:

```bash
git clone https://github.com/akbar9696/micinlens-solana-screener.git
cd micinlens-solana-screener
python3 -m http.server 8000
# open http://localhost:8000
```

Or open `index.html` directly in a browser (file:// works too).

**Try one real token:**
1. Paste a CA, e.g. `B4v7fATuSdtNsJximsbLXZ5wMenSvujfED71xe5ZxrPk` ($DEPCAT),
   or click BONK / WIF / POPCAT, or click a pool in the Trending list.
2. See the verdict, score, 24h chart, latest trades, and the 5-layer decision log.
3. Layer 4 (Narrative) needs your judgement — tick the boxes and the score recomputes.
4. Enter your bankroll in the position sizer to see position size + the 2x/3x sell plan.
5. Export the decision log as JSON / CSV, or copy it as text.

## Checklist & scoring (from `checklist-analisa-micin.md`)

| Layer | Content | Weight |
|---|---|---|
| 1 — Safety (**gate**) | Mint authority revoked, freeze authority revoked, LP burned/locked, not a honeypot | 20 |
| 2 — Market | Liquidity ≥ $20k, 24h vol ≥ 20% of MC, buys > sells, ≥100 unique traders in 24h | 20 |
| 3 — Distribution | Top 10 holders < 25%, largest holder < 10%, dev already sold, holders ≥ 500 | 20 |
| 4 — Narrative & social | Website, X, Telegram (CoinGecko data) + 3 manual user ratings | 20 |
| 5 — Timing & risk | 24h ≤ +70% (not chasing a pump), not down > 50%, sane 1h move, pool age ≥ 24h | 20 |

**Verdict:** if Layer 1 fails even one check → **SKIP** (whatever the score).
Score ≥ 80% → **WORTH IT** (max 2% of bankroll). 60–79% → **LOTTERY** (0.5–1% of bankroll).
< 60% → **SKIP**. Position 0.5–2% of bankroll, assume it goes to zero, sell the stake at 2–3x.

An honest note on proxies: a few checklist numbers are not served raw by any API,
so the tool uses proxies that are clearly labelled in the log — e.g. "unique traders
in 24h" as a proxy for growing holders, and "largest holder < 10%" as a proxy for
bundler/insider concentration. A proxy is always labelled as a proxy, never presented
as a fact that does not exist.

## How CoinGecko API is used

| Need | Endpoint | Notes |
|---|---|---|
| Token + main pool | `GET /onchain/networks/solana/tokens/{address}?include=top_pools` | Price, MC/FDV, pool, liquidity, volume, buys/sells |
| Trending Solana | `GET /onchain/networks/trending_pools?include=base_token,quote_token,dex` | Trending list (filtered to `solana_`) |
| New pools | `GET /onchain/networks/solana/new_pools` | Pools from the last 48 hours |
| 24h chart | `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour?aggregate=1&limit=48` | 48 one-hour candles |
| Latest trades | `GET /onchain/networks/solana/pools/{pool}/trades` | Last 10 trades on the main pool |
| Token info & socials | `GET /api/v3/coins/{coin_id}` | Website, X, Telegram |

**Two data modes (chosen automatically):**
- **With an API key** (⚙️ API settings button): calls
  `pro-api.coingecko.com/api/v3/onchain` (Pro/Analyst key) or
  `api.coingecko.com/api/v3/onchain` (Demo key) with the
  `x-cg-pro-api-key` / `x-cg-demo-api-key` header. The key is stored only in
  the browser's localStorage and never sent anywhere except CoinGecko.
- **Without a key:** uses `api.geckoterminal.com/api/v2` — GeckoTerminal is
  CoinGecko's own onchain terminal, with the same endpoints and data format as
  the CoinGecko onchain API, so the demo works end to end with no key.

The data-source badge in the top-right corner always shows the active mode,
and every data card carries the "Data by CoinGecko API" attribution.

## How Solana is used

- **Solana onchain data is the core of the product**, not an add-on: every token
  analysed is an SPL token on Solana, and its pools are Solana DEX pools
  (Raydium, Orca, Meteora, Pump.fun AMM, etc.).
- **Holder distribution** is computed from onchain data via RugCheck
  (`topHolders` + `totalHolders` + `creatorBalance`).
- **Token safety** (mint/freeze authority, LP burn/lock, transfer fee,
  risks) comes from RugCheck, then is **cross-checked against the public Solana
  RPC** (`getAccountInfo` with `jsonParsed`) — if the RPC and RugCheck disagree,
  the log shows a warning.
- Deep links to Solscan & GeckoTerminal for every token.

## API key

Copy `.env.example` to `.env` for local development (optional), or enter the key
in the app's Settings panel. **NEVER commit an API key to the repo**
— a leaked key disqualifies the entry from the hackathon. `.env` is in `.gitignore`.

```bash
cp .env.example .env   # then fill in COINGECKO_API_KEY
```

## Structure

```
index.html   — UI (no framework)
styles.css   — styling (dark, mobile-friendly)
app.js       — all logic: fetching, 5-layer scoring, chart, sizer, export
.env.example — example config (no real values)
```

## Screenshots

![$DEPCAT analysis](screenshots/analysis-depcat.png)
![Trending & new Solana pools](screenshots/trending.png)

## Known limitations

- The public Solana RPC often rate-limits (429) — when it does, Layer 1 uses
  RugCheck and the log says so plainly.
- Layer 4 is partly manual: meme quality, organic social, and CTO strength cannot
  be honestly scored by a machine, so the user rates them via checkboxes and the log
  records them as "User judgement".
- RugCheck holder data is cached for a few minutes; tokens younger than ~1 hour
  may not have complete data yet.

## License

MIT — see `LICENSE`.
