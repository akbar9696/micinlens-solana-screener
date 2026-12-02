# MicinLens — Screener Micin Solana dengan Decision Log

Screener token Solana yang menjawab satu pertanyaan dengan jujur:
**token ini LAYAK, LOTRE, atau SKIP — dan kenapa?**

Paste contract address, dapatkan verdict + skor 0–100% + **decision log lengkap**:
tiap lapisan checklist menampilkan nilai, lolos/gagal, dan sumber datanya, jadi
semua angka bisa ditelusuri juri. Bukan saran finansial — micin itu lotre.

> **Data by CoinGecko API** — harga, volume, likuiditas, pool, trade, dan OHLCV
> diambil dari CoinGecko onchain API. Keamanan token & distribusi holder dari
> RugCheck dan Solana RPC publik.

Dibangun untuk hackathon **Long Tail (CoinGecko API × Superteam)**,
track **Trading & Financial Markets**, 1–15 Des 2026.
Submit via Superteam Earn paling lambat **15 Des 2026 23:59 UTC**.

## Live demo

**https://akbar9696.github.io/micinlens-solana-screener/**

Demo video (2:08): https://www.youtube.com/watch?v=bRvr2KZFN3c

Coba langsung: `?ca=B4v7fATuSdtNsJximsbLXZ5wMenSvujfED71xe5ZxrPk` (contoh $DEPCAT
dari checklist micin).

## Cara jalanin (juri-flow)

Tidak ada build step, tidak ada dependency. Clone lalu buka:

```bash
git clone https://github.com/akbar9696/micinlens-solana-screener.git
cd micinlens-solana-screener
python3 -m http.server 8000
# buka http://localhost:8000
```

Atau buka `index.html` langsung di browser (file:// juga jalan).

**Coba satu token beneran:**
1. Paste CA, misal `B4v7fATuSdtNsJximsbLXZ5wMenSvujfED71xe5ZxrPk` ($DEPCAT),
   atau klik BONK / WIF / POPCAT, atau klik salah satu pool di daftar Trending.
2. Lihat verdict, skor, grafik 24 jam, trade terakhir, dan decision log 5 layer.
3. Layer 4 (Narasi) butuh penilaianmu — centang kotaknya, skor dihitung ulang.
4. Isi modal di kalkulator posisi untuk melihat ukuran posisi + rencana jual 2x/3x.
5. Export decision log sebagai JSON / CSV, atau salin sebagai teks.

## Checklist & scoring (dari `checklist-analisa-micin.md`)

| Layer | Isi | Bobot |
|---|---|---|
| 1 — Safety (**gate**) | Mint authority dicabut, freeze authority dicabut, LP burn/lock, bukan honeypot | 20 |
| 2 — Market | Likuiditas ≥ $20rb, vol 24j ≥ 20% MC, buys > sells, ≥100 trader unik 24j | 20 |
| 3 — Distribusi | Top 10 holder < 25%, holder terbesar < 10%, dev sudah jual, holder ≥ 500 | 20 |
| 4 — Narasi & sosial | Website, X, Telegram (data CoinGecko) + 3 penilaian manual user | 20 |
| 5 — Timing & risiko | 24j ≤ +70% (bukan puncak pompa), tidak ambruk > 50%, 1j wajar, pool ≥ 24 jam | 20 |

**Verdict:** Layer 1 gagal 1 saja → **SKIP** (apa pun skornya).
Skor ≥ 80% → **LAYAK** (max 2% modal). 60–79% → **LOTRE** (0,5–1% modal).
< 60% → **SKIP**. Posisi 0,5–2% modal, anggap hangus, jual modal di 2–3x.

Catatan jujur soal proxy: beberapa angka checklist tidak disediakan mentah oleh
API mana pun, jadi tool memakai proxy yang dilabeli jelas di log — misal
"trader unik 24j" sebagai proxy holder naik, dan "holder terbesar < 10%"
sebagai proxy bundler/insider. Proxy selalu ditulis sebagai proxy, bukan
sebagai fakta yang tidak ada.

## How CoinGecko API is used

| Kebutuhan | Endpoint | Keterangan |
|---|---|---|
| Token + pool utama | `GET /onchain/networks/solana/tokens/{address}?include=top_pools` | Harga, MC/FDV, pool, likuiditas, volume, buys/sells |
| Trending Solana | `GET /onchain/networks/trending_pools?include=base_token,quote_token,dex` | Daftar trending (difilter `solana_`) |
| Pool baru | `GET /onchain/networks/solana/new_pools` | Pool 48 jam terakhir |
| Grafik 24j | `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour?aggregate=1&limit=48` | 48 candle 1 jam |
| Trade terakhir | `GET /onchain/networks/solana/pools/{pool}/trades` | 10 trade terakhir pool utama |
| Info & sosial token | `GET /api/v3/coins/{coin_id}` | Website, X, Telegram |

**Dua mode data (dipilih otomatis):**
- **Dengan API key** (tombol ⚙️ Pengaturan API): memanggil
  `pro-api.coingecko.com/api/v3/onchain` (key Pro/Analyst) atau
  `api.coingecko.com/api/v3/onchain` (key Demo) dengan header
  `x-cg-pro-api-key` / `x-cg-demo-api-key`. Key hanya disimpan di
  localStorage browser dan tidak pernah dikirim ke mana pun kecuali CoinGecko.
- **Tanpa key:** memakai `api.geckoterminal.com/api/v2` — GeckoTerminal adalah
  terminal onchain milik CoinGecko, endpoint dan format datanya sama dengan
  CoinGecko onchain API, jadi demo tetap jalan end-to-end tanpa key.

Badge sumber data di pojok kanan atas selalu menunjukkan mode yang aktif,
dan tiap kartu data menampilkan atribusi "Data by CoinGecko API".

## How Solana is used

- **Data onchain Solana adalah inti produk**, bukan tempelan: semua token yang
  dianalisa adalah token SPL di Solana, pool-nya pool DEX Solana (Raydium,
  Orca, Meteora, Pump.fun AMM, dll).
- **Distribusi holder** dihitung dari data onchain via RugCheck
  (`topHolders` + `totalHolders` + `creatorBalance`).
- **Keamanan token** (mint/freeze authority, LP burn/lock, transfer fee,
  risiko) dari RugCheck, lalu **di-cross-check dengan Solana RPC publik**
  (`getAccountInfo` dengan `jsonParsed`) — kalau RPC dan RugCheck beda,
  log menampilkan peringatan.
- Deep link ke Solscan & GeckoTerminal untuk tiap token.

## API key

Salin `.env.example` ke `.env` untuk development lokal (opsional), atau isi
key di panel Pengaturan di aplikasi. **JANGAN PERNAH commit API key ke repo**
— leaked key = gugur dari hackathon. `.env` sudah ada di `.gitignore`.

```bash
cp .env.example .env   # lalu isi COINGECKO_API_KEY
```

## Struktur

```
index.html   — UI (tanpa framework)
styles.css   — styling (dark, mobile-friendly)
app.js       — semua logika: fetch, scoring 5 layer, chart, sizer, export
.env.example — contoh config (tanpa nilai asli)
```

## Screenshots

![Hasil analisa $DEPCAT](screenshots/analysis-depcat.png)
![Trending & pool baru Solana](screenshots/trending.png)

## Batasan yang diketahui

- Solana RPC publik sering rate-limit (429) — kalau begitu, Layer 1 memakai
  RugCheck dan log menulisnya apa adanya.
- Layer 4 sebagian manual: meme, organik, dan CTO tidak bisa dinilai mesin
  dengan jujur, jadi dinilai user lewat checkbox dan dicatat sebagai
  "Penilaian user" di log.
- Data holder dari RugCheck di-cache beberapa menit; token yang baru lahir
  (< 1 jam) bisa belum punya data lengkap.

## Lisensi

MIT — lihat `LICENSE`.
