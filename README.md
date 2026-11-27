# اوراکل کوانت ۲ — bainri-apshn-koi-2

> ترمینال تحلیل و ثبت سیگنال کندل ۵ دقیقه‌ای باینری آپشن با موتور الگوریتمی ۸ لایه، پیشینه ابری سیگنال‌ها روی **Turso** و استقرار روی **Cloudflare Workers** — کد به‌صورت کامل روی **GitHub** مدیریت می‌شود.

|                                                    |                                          |
| -------------------------------------------------- | ---------------------------------------- |
| نسخه                                               | `2.0.0`                                  |
| پشته (Stack)                                       | GitHub + Cloudflare Workers + Turso      |
| فرانت‌اند                                          | React 19 + Vite + Tailwind 4 (RTL، فونت داخلی) |
| بک‌اند                                             | Hono روی Cloudflare Worker               |
| دیتابیس                                            | Turso (libSQL) — `bainri-apshn-koi-2`    |
| تسویه خودکار                                       | کلاینت (همیشگی) + Cron سرور-سمت (اختیاری — به‌دلیل سقف ۵ کرونِ پلن رایگان فعلاً خاموش) |

## ⚖️ هشدار ریسک (مهم)

این ابزار یک **کمک‌تحلیلگر آموزشی/پژوهشی** است؛ هیچ خروجی آن توصیه سرمایه‌گذاری یا تضمین سود نیست. معامله در باینری آپشن ریسک از دست رفتن کامل سرمایه دارد. اعداد «نرخ برد» صرفاً آمار تاریخیِ ثبت‌شده در همین سیستم هستند و هیچ ادعایی درباره عملکرد آینده ندارند.

---

## معماری

```mermaid
flowchart LR
  subgraph Browser
    UI[React SPA - RTL]
    WS[Binance WebSocket]
    ENG[موتور کوانت ۸ لایه]
  end
  subgraph Cloudflare["Cloudflare Worker (bainri-apshn-koi-2)"]
    API[Hono /api/*]
    CRON[Cron Trigger - هر ۱ دقیقه]
  end
  DB[(Turso libSQL)]
  Binance[REST Binance / Yahoo FX]

  UI -->|/api/klines - /api/tickers| API
  UI -->|ذخیره/همگام‌سازی سیگنال| API
  WS -.->|قیمت لحظه‌ای| UI
  ENG --- UI
  API --> DB
  CRON -->|تسویه PENDING| DB
  API --> Binance
  CRON --> Binance
```

**تفکیک مسئولیت:** موتور ۸ لایه (`src/engine/quantEngine.ts`) دقیقاً مثل نسخه قبلی **سمت مرورگر** اجرا می‌شود؛ Worker فقط پروکسی دیتای بازار + لایه ذخیره‌سازی + تسویه است.

## تغییرات نسخه ۲ نسبت به نسخه ۱ (مهاجرت)

| قبل (AI Studio + Express)                    | بعد (Cloudflare + Turso)                          |
| -------------------------------------------- | ------------------------------------------------- |
| سرور Express + tsx (روی Workers اجرا نمی‌شد) | Worker Hono — بدون Node API                       |
| پیشینه سیگنال‌ها فقط localStorage (سقف ۱۰۰، تک‌دستگاه) | جدول `signals` در Turso + آینه localStorage؛ پیشینه بین دستگاه‌ها مشترک است |
| تسویه فقط وقتی مرورگر باز است                | **تسویه سرور-سمت با Cron هر دقیقه** (مستقل از مرورگر) |
| فونت از Google Fonts (در ایران مسدود)        | فونت Vazirmatn/JetBrains Mono **داخلی** (public/fonts) |
| وابستگی‌های بلااستفاده (@google/genai، express، dotenv) | حذف شد؛ کلاینت Turso با `fetch` خالص (صفر وابستگی) |
| آمار فقط محلی                                | `GET /api/stats` — آمار تجمیعی سرور-محور          |

## پیش‌نیازها

- Node.js ≥ 20
- یک حساب Cloudflare با **Workers** (پلن رایگان کافی است)
- یک دیتابیس Turso (موجود: `bainri-apshn-koi-2`)
- `npm i -g wrangler` (یا استفاده از wrangler محلی پروژه)

## راه‌اندازی محلی

```bash
npm install

# ۱) مقادیر واقعی را در .env.example → کپی به .env قرار دهید (برای db:init)
npm run db:init          # ساخت اسکیمای جدول signals در Turso (idempotent)

# ۲) مقادیر واقعی را در .dev.vars.example → کپی به .dev.vars قرار دهید (برای wrangler dev)
npm run dev:worker       # ترمینال ۱: Worker + API روی :8787
npm run dev              # ترمینال ۲: Vite روی :5173 (پروکسی /api → :8787)
```

ساخت نسخه تولید:

```bash
npm run build            # typecheck (app + worker) + vite build → dist/
```

## استقرار روی Cloudflare

```bash
# احراز هویت (یکی از دو روش):
wrangler login
# یا: CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... در .env

npm run deploy
# سپس اسرار را تنظیم کنید (اگر .dev.vars ندارید):
wrangler secret put TURSO_DATABASE_URL
wrangler secret put TURSO_AUTH_TOKEN
```

تسویه خودکار سرور-سمت (Cron) به‌صورت پیش‌فرض **غیرفعال** است چون حساب شما به سقف ۵ کرونِ پلن رایگان Workers رسیده است (کد ۱۰۰۷۲). سیستم بدون کرون همگرا است: کلاینت سیگنال‌های PENDING را در باز شدن اپ تسویه می‌کند و با `PATCH /api/signals/:id` در دیتابیس ثبت می‌کند. برای فعال‌سازی کرون بعداً:

```jsonc
// wrangler.jsonc → "triggers": { "crons": ["* * * * *"] }   سپس: npm run deploy
```

### دامنه سفارشی (برای دسترسی از ایران)

آدرس `*.workers.dev` در ایران معمولاً مسدود است؛ یک دامنه سفارشی به Worker وصل کنید:

```jsonc
// wrangler.jsonc → بعد از "name":
"routes": [
  { "pattern": "quant.YOUR-DOMAIN.TLD", "custom_domain": true }
]
```

سپس `npm run deploy`. دامنه باید زونِ فعال روی همان حساب Cloudflare باشد.

## اسکیمای دیتابیس

جدول `signals` (در Turso ساخته می‌شود با `npm run db:init`):

| ستون               | نوع        | توضیح                                  |
| ------------------ | ---------- | -------------------------------------- |
| id                 | TEXT PK    | `${assetId}-${issuedAt}` از کلاینت     |
| asset_id           | TEXT       | مثل `BTCUSDT`                          |
| asset_label        | TEXT       | برچسب فارسی/لاتین                      |
| direction          | TEXT       | `CALL` یا `PUT`                        |
| confidence         | REAL       | ۰ تا ۱۰۰                                |
| entry_price        | REAL       | قیمت ورود (قیمت open کندل هدف)         |
| close_price        | REAL?      | قیمت تسویه                              |
| candle_open_time   | INTEGER    | شروع کندل هدف (ms)                     |
| candle_close_time  | INTEGER    | پایان کندل هدف (ms)                    |
| status             | TEXT       | `PENDING` / `WIN` / `LOSS`             |
| reasons            | TEXT(JSON) | تا ۲۴ دلیل موتور                        |
| issued_at          | INTEGER    | زمان صدور (ms، ساعت کلاینت)            |
| created_at/settled_at | TEXT    | UTC ISO                                 |

**قاعده تسویه باینری آپشن:** `CALL` برنده است اگر `close > entry`؛ `PUT` برنده است اگر `close < entry`؛ تساوی دقیق = `LOSS`. سیگنال‌های `PENDING` که کندل‌شان بسته شده توسط Cron یا PATCH تسویه می‌شوند. سیگنال‌های EURUSD در تعطیلی بازار FX معلق می‌مانند تا بازار باز شود.

## مرجع API

| متد و مسیر                 | توضیح                                            |
| -------------------------- | ------------------------------------------------ |
| `GET /api/health`          | وضعیت Worker + اتصال DB                          |
| `GET /api/klines/:assetId` | ۲۲۰ کندل ۵m (Binance vision → Binance → Yahoo FX برای EURUSD) |
| `GET /api/tickers`         | قیمت/تغییر ۲۴ساعت همه دارایی‌ها                  |
| `GET /api/signals?limit=&assetId=&status=` | پیشینه سیگنال‌ها                  |
| `POST /api/signals`        | ثبت/به‌روزرسانی سیگنال (upsert بر اساس id)       |
| `PATCH /api/signals/:id`   | تسویه دستی: `{status, closePrice, entryPrice?}`  |
| `GET /api/stats`           | نرخ برد کلی، استریک جاری، آمار هر دارایی         |

## ساخت در سیستم شما (Build on your system — English)

### Prerequisites
- Node.js ≥ 20, npm
- A Cloudflare account (free plan works) and a Turso database
- `npm install` inside this folder

### Local development
```bash
cp .env.example .env            # fill TURSO_DATABASE_URL + TURSO_AUTH_TOKEN
cp .dev.vars.example .dev.vars  # same values, used by `wrangler dev`
npm run db:init                 # creates the schema in Turso (idempotent)
npm run dev:worker              # terminal 1 — API on :8787
npm run dev                     # terminal 2 — SPA on :5173 (proxies /api)
```

### Production build
```bash
npm run build   # type-checks app + worker, then bundles the SPA into dist/
```

### Deploy to Cloudflare
```bash
wrangler login          # or set CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID
npm run deploy          # builds + uploads worker + static assets + cron trigger
wrangler secret put TURSO_DATABASE_URL   # paste the libsql:// URL
wrangler secret put TURSO_AUTH_TOKEN     # paste the JWT
```

### Push to GitHub
```bash
git add -A && git commit -m "feat: v2 — Cloudflare Workers + Turso migration" && git push origin main
```

### Verify
- `GET https://<your-worker>/api/health` → `"db": true`
- Record a signal in the UI, then: `GET /api/signals?limit=5`
- Cloudflare dashboard → Workers → **bainri-apshn-koi-2** → Logs/Cron to see `[cron] settle:` lines.

### CI auto-deploy (optional)
```yaml
# .github/workflows/deploy.yml
name: Deploy
on: { push: { branches: [main] } }
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 20 }
      - run: npm ci && npm run build
      - run: npx wrangler deploy
        env:
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
```
(به GitHub Secrets اضافه کنید: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`)

## عیب‌یابی

| نشانه | علت/راه‌حل |
| --- | --- |
| نشانگر «ذخیره محلی» در هدر | Worker یا Turso در دسترس نیست — `GET /api/health` را بگیرید؛ اسرار را با `wrangler secret put` تنظیم کنید |
| `db:false` در health | `npm run db:init` اجرا نشده یا توکن نامعتبر است |
| کندل‌ها نمی‌آیند | زنجیره منابع: کش لبه → Binance → OKX → Bybit → fallback مستقیم مرورگر → شبیه‌ساز؛ منبع مؤثر در فیلد `source` پاسخ است |
| سایت از ایران باز نمی‌شود | `workers.dev` مسدود است — بخش «دامنه سفارشی» را ببینید |
| سیگنال EURUSD معلق ماند | بازار FX تعطیل است؛ پس از باز شدن توسط Cron تسویه می‌شود |
| TON کندل/قیمت ندارد | تون‌کوین روی OKX/Bybit/MEXC/KuCoin لیست نیست و Binance از IPهای Workers مسدود است؛ در مرورگر با fallback مستقیم Binance (نیازمند VPN) یا شبیه‌ساز نمایش داده می‌شود |
