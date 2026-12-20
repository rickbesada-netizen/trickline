# TrickLine

Run your own virtual phone number business. You buy numbers from a telecom provider (Twilio),
rent them to clients at your own price, and each client gets a phone app in their browser
(on a phone or a PC) to make and take calls and send and receive texts on their number.

- **Phone app** (`/phone`): keypad, recents, messages, account and balance, plus "get a number" self-serve. Installable as an app on phones.
- **Admin panel** (`/admin`): buy numbers, set your cost and price, add and verify clients, assign numbers, see billing and activity.
- **Billing ledger**: monthly rent plus per-text and per-minute charges, recorded per client. You record payments (Stripe is the next step).
- **Test mode**: runs with no Twilio account. Numbers are simulated, texts get an auto-reply, and you can ring a client from **Test tools**.

## How it's hosted (free)

TrickLine runs online for free, with no PC needing to stay on:

- **Website** (`public/`) on **Netlify**. `netlify.toml` forwards `/api/*` and `/webhooks/*` to the backend, so the browser and Twilio only ever see one address.
- **Backend** (`supabase/functions/trickline/`) is a **Supabase Edge Function** (Deno). It handles sign-in, the admin and phone-app APIs, billing and Twilio webhooks, and talks to Twilio over its REST API.
- **Database:** Supabase Postgres, in a private `tl` schema (`supabase/migrations/`) that Supabase's public API can't reach.
- **First admin:** the sign-in page asks for a **setup code**, stored as the `SETUP_CODE` secret on the function, so nobody else can claim the site.

**Android / iPhone:** open the site in Chrome (or Safari) and choose **Install app** / **Add to Home Screen**. It opens full-screen with its own icon.

The older Windows desktop edition (`server/`, `build/`) is kept for reference but is no longer built or updated.

## Windows app (easiest)

**[⬇ Download TrickLine.exe](https://github.com/rickbesada-netizen/trickline/releases/latest/download/TrickLine.exe)**, then double-click it. You don't need to install anything.

- It opens TrickLine in your browser. Keep the black window open while you use it, and close it to stop.
- The first time it opens, it asks you to **create your admin account** (your name, email and password).
- Clients can **create their own account** from the sign-in page. New accounts start unverified, and you verify them in Admin → Clients. You can turn sign-ups off in Settings.
- Your data is kept in `%LOCALAPPDATA%\TrickLine`.
- To go live, put a `.env` file (see `.env.example`) in the same folder as `TrickLine.exe`.
- Windows may show "Windows protected your PC" because the app isn't code-signed yet. Click **More info → Run anyway**.

A new exe is built automatically every time code is pushed to `main`. TrickLine checks for new versions on its own. When one is out, the admin panel shows **Install update**: click it and TrickLine downloads the new version, restarts and reopens by itself. You can also check from **Settings → Updates**.

## Run from source (test mode)

Needs [Node.js 22.5+](https://nodejs.org).

```bash
npm install
npm start
```

Open http://localhost:3000. The first visit asks you to create your admin account. (On a server, set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env` instead; setup is only offered on the computer TrickLine runs on.)

Test mode also creates a demo client: `demo@trickline.local` / `demo12345`.

## Go live with Twilio

1. Create a Twilio account, upgrade it, and add credit.
2. In the Twilio Console, create an **Australian regulatory bundle** (Phone Numbers → Regulatory Compliance → Bundles: Australia, Mobile, Business) and submit it. Approval usually takes up to 3 business days.
3. In TrickLine, open **Admin → Settings → Phone service**, paste your **Account SID** and **Auth Token** (Twilio Console home page → Account Info), and click **Connect Twilio**.

TrickLine then sets up everything else itself:
- creates the API key and calling app it needs for calls from the phone app,
- finds your approved Australian bundle and address (click **Check approval again** while it's pending),
- opens a secure **built-in tunnel** (Cloudflare quick tunnel) so Twilio can reach TrickLine on your PC, and points your numbers at it every time it starts,
- collects texts that arrived while TrickLine was closed.

The built-in tunnel only works while TrickLine is open. For an always-on service, host TrickLine (see below) and set its address with **Use my own address**. Numbers bought in the Twilio Console can be added with **Import numbers from Twilio**, and **Remove test data** clears the simulated numbers and demo client.

Servers can still use `.env` (`PROVIDER=twilio` plus the `TWILIO_*` keys and `PUBLIC_URL`) instead of the Settings page.

## Deploying

The app is one Node process with a SQLite database in `data/`. Any host with a **persistent disk** works:

- **Render**: `render.yaml` is included (web service plus a 1 GB disk).
- **Railway / Fly.io / a VPS**: use the `Dockerfile`, and mount a volume at `/app/data`.

Vercel and Netlify won't work as-is: they don't keep a disk or long-lived connections.

## Before you take paying clients

- **Know your clients.** Verify each client's identity and business before marking them *Verified* (only verified clients can rent numbers themselves). Rented numbers attract spam and fraud, and your provider will shut you down if your clients abuse them.
- **Emergency calls (000/112/911) are blocked** in the app, because this VoIP line passes no location data. Tell your clients they need a normal phone for emergencies.
- **Australian rules.** Reselling phone services probably makes you a carriage service provider. That likely means obligations such as membership of the Telecommunications Industry Ombudsman, ID checks, and consumer protection rules. Check with ACMA or a telecom lawyer.
- Comply with Twilio's acceptable use policy and the spam laws where your clients send messages.

## Project layout

```
server/
  index.js            app setup, login, first-run admin
  db.js               SQLite schema and settings
  auth.js             passwords (scrypt), sessions
  core.js             numbers, messaging, calls, billing, live updates
  providers/mock.js   test-mode provider
  providers/twilio.js Twilio numbers, SMS, voice tokens
  routes/admin.js     admin API
  routes/client.js    phone-app API
  routes/webhooks.js  Twilio webhooks
public/
  index.html          sign in
  phone/              client phone app
  admin/              admin panel
```

## Roadmap

- Stripe card payments and auto-charging monthly invoices
- Voicemail and call recording
- Contacts and MMS (pictures)
- Number porting in (clients bring their existing number)
- Native Android/iOS wrapper with push notifications for incoming calls
- Registering as a carriage service provider and connecting your own number ranges
