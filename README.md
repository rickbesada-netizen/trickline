# TrickLine

Run your own virtual phone number business. You buy numbers from a telecom provider (Twilio),
rent them to clients at your own price, and each client gets a phone app in their browser
(on a phone or a PC) to make and take calls and send and receive texts on their number.

- **Phone app** (`/phone`): keypad, recents, messages, account and balance, plus "get a number" self-serve. Installable as an app on phones.
- **Admin panel** (`/admin`): buy numbers, set your cost and price, add and verify clients, assign numbers, see billing and activity.
- **Billing ledger**: monthly rent plus per-text and per-minute charges, recorded per client. You record payments (Stripe is the next step).
- **Test mode**: runs with no Twilio account. Numbers are simulated, texts get an auto-reply, and you can ring a client from **Test tools**.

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

1. Create a Twilio account and upgrade it (trial accounts can't buy most numbers).
2. **Australian numbers need a Regulatory Bundle.** In the Twilio Console, go to *Phone Numbers → Regulatory Compliance*, create a bundle for AU mobile (and/or local) numbers with your business ID and address, and wait for approval. Put the bundle SID and address SID in `.env`.
3. For browser calling, create:
   - an **API Key** (Console → Account → API keys), and
   - a **TwiML App** with Voice Request URL `https://YOUR-DOMAIN/webhooks/twilio/voice/outgoing` (HTTP POST).
4. Copy `.env.example` to `.env`, fill it in, and set `PROVIDER=twilio`.
5. Deploy somewhere with a public HTTPS address (see below). Twilio needs to reach `/webhooks/...`.
   `PUBLIC_URL` must be exactly that address, because webhook signatures are checked against it.

Numbers bought from the admin panel are automatically pointed at your webhooks.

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
