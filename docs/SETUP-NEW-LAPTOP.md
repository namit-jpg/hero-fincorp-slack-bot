# Setting up the demo on a new laptop

About 15 minutes, most of it downloads. Do it **the day before** if you can, not ten minutes before the call.

The demo runs entirely on the laptop: a local Convex backend (no Convex account needed), plus a bridge that connects the existing **Hero FinCorp Bot** Slack app (Socket Mode) to it. Salesforce is the WarpDrive sandbox.

---

## 1. Bring two files from the old laptop

These are git-ignored, so they don't come with the code.

| File on the old laptop | Put it on the new laptop at | What's in it |
|---|---|---|
| `env/demo.env` | `env/demo.env` | Slack bot + app tokens, Salesforce consumer key + username, all demo settings |
| `demo/server.key` | `demo/server.key` | Private key for the Salesforce connected app (JWT login) |

Move them **encrypted**, never over Slack or plain email. For example, on the old laptop:
```bash
cd ~/Dev/hero-fincorp-slack-bot
zip -e ~/Desktop/hfc-demo-secrets.zip env/demo.env demo/server.key    # asks for a password
```
Then AirDrop or USB the zip, and share the password separately.

**If the old laptop isn't available:**
- `server.key` can't be recreated. Generate a new key pair (`openssl req -x509 -newkey rsa:2048 -nodes -days 730 -keyout demo/server.key -out server.crt -subj "/CN=HFC Demo"`), then upload `server.crt` in Salesforce: Setup → App Manager → *Hero FinCorp Bot API* → Edit → Use digital signatures.
- For `env/demo.env`, start from `env/demo.env.example` and fill in the lines marked `[SECRET]`. Each comment says where in Slack or Salesforce to find the value.

---

## 2. Prerequisites

- **macOS or Linux.** On Windows, use WSL (Ubuntu). The scripts call `npx` directly.
- **Node.js 22 or newer**: `node -v`. Install from nodejs.org, or `brew install node@22`, or `nvm install 22`.
- **git**, plus access to the GitHub fork `namit-jpg/hero-fincorp-slack-bot`.
- **Network access** to `slack.com`, `*.salesforce.com`, `registry.npmjs.org` and `github.com` (the Convex backend binary downloads from GitHub on first run). Corporate VPNs sometimes block the Slack websocket; if the bridge won't connect, try without the VPN.

---

## 3. Install

```bash
git clone https://github.com/namit-jpg/hero-fincorp-slack-bot.git
cd hero-fincorp-slack-bot
git checkout connected-journeys
npm install
```
Copy in the two files from step 1, then:
```bash
npm run demo:setup
```

`demo:setup` does the following, and tells you exactly what's wrong if anything is:
1. checks Node and both files
2. generates the local signing secret and writes `.env.demo.local` for the bridge
3. creates the local Convex backend and deploys the app (the first run downloads about 100 MB)
4. loads the settings into it
5. runs the health check: Slack token and scopes, the three channels, the Salesforce login, the approval process, and the field mappings

It ends with **"Ready."** One warning about "Decision identity" is expected. It's safe to re-run at any time.

---

## 4. On the day of the demo

> **Make sure nothing else is running `npm run demo` for this Slack app**, including the old laptop and the old Python demo. Slack splits events between every connected client, so half the clicks would go missing.

Terminal 1 (leave it running for the whole call):
```bash
npm run demo
```
Wait for `[bridge …] connected to Slack` and `Convex functions ready!`.

Terminal 2:
```bash
npm run demo:seed
```
This seeds the data for **today's date**, so run it on the day. It removes everything the demo posted before, allocates 5 visits to the presenter, and resubmits 3 credit deviation approvals in the Salesforce sandbox. Expect `routed: 3` and "Sent the visit list".

Then sign in to Slack as **Vance**, and to the Salesforce sandbox in a browser, and follow **[DEMO.md](DEMO.md)**.

Keep the laptop awake for the call: `caffeinate -d` in a third terminal on macOS.

---

## Commands

| Command | What it does |
|---|---|
| `npm run demo:setup` | One-time setup on this laptop (safe to repeat) |
| `npm run demo` | Starts the local backend and the Slack bridge. Ctrl-C stops both |
| `npm run demo:seed` | Resets and seeds the demo data for today |
| `npm run demo:reset` | Removes demo data and the messages it posted, without re-seeding |
| `npm run health` | Health check (needs `npm run demo` running) |
| `npm test` | Automated tests, no Slack or Salesforce needed |

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Node … found — Node 22 or newer is required` | Install Node 22+ and open a new terminal |
| `env/demo.env is missing: …` | Fill in those lines (see the comments in `env/demo.env.example`) |
| `Salesforce key not found` | Copy `server.key` to `demo/server.key` |
| Health check: `invalid_grant` from Salesforce | The key doesn't match the connected app's certificate. Use the original `server.key`, or upload a new certificate (step 1) |
| Health check: Slack `invalid_auth` | Bot token is wrong or was revoked. Copy it again from app settings → OAuth & Permissions |
| Bridge says `apps.connections.open: invalid_auth` | App token (`xapp-…`) is wrong. App settings → Basic Information → App-Level Tokens |
| Bridge never connects | VPN or firewall is blocking `wss://wss-primary.slack.com`. Try another network |
| Clicks sometimes do nothing | Another copy of the bridge is connected (old laptop, old Python demo). Stop it |
| `npm run demo` says port 3210 is in use | A previous run is still alive: `lsof -ti:3210,3211 \| xargs kill`, then start again |
| Approval cards say "Not available" | They're from an earlier seed: `npm run demo:seed` |
