# Balrog

A free, open source desktop proxy for web security testing, where a person and an AI agent drive the same tools.
Every control the agent uses is also a manual control, and the app is fully usable with AI switched off.

![A confirmed finding: the proof rule that passed, with the request and response behind it](docs/finding.png)

![The Research tab: the agent on the left, the map of endpoints and leads on the right](docs/research-graph.png)

## Run it

Needs Node 22.12 or later, and Chrome, Edge or Chromium for the test browser.

```
npm install
npm run dev      # the app, with live reload
npm test         # the core test suite
npm run build && npm start
```

### Try the two-user access test

```
node scripts/demo-target.mjs   # one small shop on :4010
node scripts/vuln-lab.mjs      # two fuller apps to try the agent on: Notes on :4020 (cookie sessions), Desk on :4030 (bearer tokens)
```

1. In **Settings**, add `127.0.0.1:4010` to the scope.
2. In **Access Tester**, open the browser for User A and sign in as alice, then User B as bob (`http://127.0.0.1:4010`).
3. Under "Only User A should see", enter `alice@shop.test`.
4. Press **Replay**. `/api/orders/1001` is confirmed with proof; `/api/invoices/1001`, which checks the owner, is not.

## How it is built

TypeScript throughout: Electron shell, React interface, Node core.

| Path | What it holds |
| --- | --- |
| `src/core/engine.ts` | The action layer. The interface, the built-in agent and outside agents all call `dispatch`. Mode, take over, scope, approval, limits and pins are enforced here, in code, outside any model. |
| `src/core/actions.ts`, `actions2.ts`, `actions3.ts`, `report.ts` | Every action: Traffic, Site Map, Request Sender, Bulk Sender, Access Tester, leads, Decoder, Compare, history and undo; one-call send, WebSocket, saved sign-in, the stored-input and redirect proof rules; report, retest and severity. |
| `src/core/proxy.ts` | Intercepting proxy on [mockttp](https://github.com/httptoolkit/mockttp): HTTPS, HTTP/2, WebSockets, match and replace, intercept. |
| `src/core/rawSender.ts` | A separate HTTP/1 path that writes exactly the bytes typed. |
| `src/core/accessTester.ts` | Three-way replay and the fixed comparison rules. |
| `src/core/bulk.ts` | Bulk Sender planning for the four attack types, and grouping of look-alike responses. |
| `src/core/leads.ts` | Lead status for the research graph, derived from what the log shows ran. |
| `src/core/redact.ts` | Swaps cookies, tokens and authorization values for placeholders before text reaches a model, and restores them on send. |
| `src/core/mcp.ts` | MCP server for outside agents: loopback only, one revocable token per client. |
| `src/core/store.ts` | One SQLite file per project, full-text search, bodies stored once by hash. |
| `src/main/agent.ts` | Built-in agent through OpenRouter or the Claude API, with the tester's own key. |
| `src/renderer` | The interface. |

## What works today

- Proxy with per-profile test browsers. The certificate is trusted only in those windows, and each request is labelled with the profile it came from.
- Traffic history with full-text search, author filter, intercept, and match and replace.
- Request Sender with tabs, raw bytes, and field-level pins: a tester edit to a tab an agent worked on pins that field, and the agent has to work around it.
- Access Tester: two profiles to a proven IDOR. A finding is confirmed only when the other user's response contains the owner's data.
- Agent-first by default. You name a target and confirm you may test it (the first-run prompt, or a one-click card when you mention a new target in chat); the agent then maps it, signs in with the test accounts you give it, tests, and proves what it can, without waiting on you. What it cannot do is enforced in code: it sends only to targets in scope, cannot change the scope, stays inside the request, rate and spend limits (500 requests, 10 a second and $5 unless you change them), and stops at once on take over (F9).
- Requests that may change data are sent without asking by default. Settings has "Ask me before requests that may change data", and endpoints you mark sensitive always ask. Settings can also put the agent back to preparing requests for you to send, or to reading only.
- Three fixed proof rules, all outside the model: the two-user Access Tester run, which the agent can drive itself from sessions it already holds (`access.adoptSession`); reflected input (`findings.proveReflection`), which confirms only when an HTML page returns a tag from the request unchanged; and exposure (`findings.proveExposure`), which confirms when a response holds something a target should never serve: Git data, an environment file, a private key, `/etc/passwd`, a database dump, a directory listing, a server status page, or a database error caused by a quote in the request. One finding per endpoint, however many objects showed it.
- "I verified this" on a lead: where no rule fits, you can confirm a lead yourself. It is shown as "Confirmed by you", outlined rather than filled, and can be taken back. An agent cannot do this.
- Depth, in Settings: Thorough (the default) or Quick pass. On Thorough the agent is not done while endpoints it found have had no request from any lead: the app tells it what is left, up to three times, instead of letting it stop and ask.
- Tokens an agent can reason about. A JWT reaches the model with its header and payload readable and only its signature replaced, so the agent can read the claims but never holds a working token. `decoder.makeJwt` builds unsigned or HMAC-signed tokens to test how a target checks them. Well-known token shapes (GitHub, AWS, Slack, GitLab, `sk-` keys, private key blocks, passwords inside URLs) are replaced wherever they appear, including in files a target leaks.
- When the model declines a step, the agent is told to skip it and carry on; if it declines again, that run is taken back out of the conversation so the next message is not declined with it. The map, leads and findings are kept.
- Projects. Each project is one file with its own traffic, map, findings, scope, limits, source list, chat and test-browser profiles. The header shows the open project; click it to open another, start a new one, rename or delete. One project is open at a time, and opening another stops the agent in the one you leave. The app reopens the last project on launch. The model key and model choice, the proxy port, the certificate and outside-agent tokens belong to the app, not to a project.
- Source code as part of the target. Choose or drop a folder, or paste a GitHub link (cloned with `git`, newest commit only, into the app's data folder). The agent can list, read and search the code (`source.tree`, `source.read`, `source.search`) to find routes and missing checks, then tests them against the running target. It cannot change the code or run anything in it, cannot leave the folder, and is never shown secrets files such as `.env` or keys. Only the tester can add or remove source.
- More fixed proof rules: stored input (`findings.proveStored`, from the request that saved a tag and the later page that shows it unchanged, which also covers an uploaded file served as HTML) and open redirect (`findings.proveRedirect`).
- Reports. "Export report" on the map saves every confirmed finding as Markdown: a summary table, then for each finding what was proved, a curl command for every step and the part of the response that shows it. Sessions are named in the commands, not written out. A finding has a severity (suggested from its kind, yours to change) and a notes field, and both go in the report. "Copy as curl" on a finding gives the command with the real session, for your own terminal.
- Retest. "Retest" on a finding sends its requests again and says "still there", "fixed" or "unclear", for example after a fix. The answer is kept with the finding; the finding itself stays as it was.
- Sessions that expire. `access.saveSignIn` remembers the requests that signed a test user in; Balrog replays them to get a fresh session, on demand (`access.signIn`), and on its own when a two-user check or a retest finds the owner refused. The password never leaves the app.
- One-call send (`sender.request`), optionally as a test user (`as`), so an agent can send as a user without holding the session. WebSockets for agents (`websocket.exchange`): connect, send, and get back what was received, recorded as one request.
- Outside agents are visible. What an agent connected over MCP does shows on the Research tab under its own name, next to the built-in agent's steps, and a pending approval shows as a count on the Research tab from every screen.
- A request that names a host outside scope in its path, query or body waits for your approval, because it may make the target contact that host (reserved names such as example.com are exempt). Bulk Sender waits when the target answers 429 and sends that row again, up to three times, then stops and says which rows were not tested.
- Callbacks. Balrog listens on an address of its own (port 8790) and records whatever contacts it. `callbacks.new` hands out a fresh address to put in a URL parameter, a webhook field, a document or a message to an assistant; the Callbacks screen in Tools shows what arrived. `findings.proveCallback` confirms that a request made the target contact the address (server-side fetch). It answers on this computer only; Settings takes a public address (a tunnel or server you put in front of it) for targets elsewhere.
- Testing AI features inside an app. Endpoints that look like an assistant (a streamed reply, or a POST to a chat or completion path) are labelled "AI feature" on the map, and a streamed reply is shown put back together under the raw stream, for you and the agent. Two fixed proof rules: `findings.proveLeak` confirms that the assistant's reply to a test user contains an image or link on another host carrying that user's marker (as written, URL-encoded, base64 or hex), or that a callback address received it, and can name the earlier request by another user that planted the instruction; `findings.provePromptLeak` confirms that a reply contains text you have said is in the assistant's hidden instructions (Settings). No model judges either.
- Take over and hand back, request and rate limits, action log with undo for settings and tab edits.
- Bulk Sender: marked positions, sniper, battering ram, pitchfork and cluster bomb, payload lists, rate, match rules, and results grouped with the rarest response first. An agent's attack is checked against scope and the request limit before the first byte, and take over stops it mid-run.
- Research tab, the first screen. On the left, the agent: its conclusion so far, its steps (each opens to the actions behind it), and one card for whatever is waiting on you, either an approval or requests it prepared for you to send. On the right, the map: every endpoint seen in scope, including the ones nobody has tested, and the leads on each. It can be read as a graph or as a list, filtered and searched.
- A lead counts as tested only if requests were sent for it, whoever pressed send. What the requests showed is recorded as a claim and shown as "evidence found, not proven". Only a fixed proof rule turns a lead red: "Prove with Access Tester" on a lead ticks the owner's requests for that endpoint and puts the result back on the lead. Requests sent before a lead existed, such as rows of a Bulk Sender sweep, count for it once credited (`leads.credit`). Dead ends stay on the map, dashed, with their reason.
- Decoder (with nested-encoding detection), Compare, Site Map. The Site Map marks hosts whose certificate is not trusted (self-signed, expired); requests are sent to them all the same.
- MCP server and a built-in agent, both calling the same actions. The built-in agent runs on OpenRouter or the Claude API (pick the provider in Settings; `ANTHROPIC_API_KEY` in the environment also works). It was run against the demo shop on `claude-opus-5-6`; the OpenRouter path is untested.

## Not built yet

A hosted callback service (callbacks need an address the target can reach, and for targets on other machines that is yours to provide), DNS callbacks, a conversation view for multi-turn chats, payload libraries for prompt injection, testing an MCP server as a target, Nuclei scanning, Sequencer, plugins, agent control of the browser (clicking and typing through the DevTools protocol), test recipes other than IDOR, pins in Bulk Sender, AI-named groups in the graph (the app groups by status for now), export and import of projects, packaged installers, and the offer to download Chromium when no browser is installed.

## Known limits

- Electron's Node uses BoringSSL, which rejects some of the proxy library's upstream TLS settings. `src/main/tlsCompat.ts` falls back to BoringSSL defaults, so the upstream TLS fingerprint is BoringSSL's. Moving the proxy into a plain Node sidecar process would remove this.
- Only verified on Windows so far. The compatibility checklist in the design (Google sign-in, Cloudflare, 50 varied sites, 100,000-request history, long-lived WebSockets) has not been run.
- Spend limits depend on the cost OpenRouter reports per call; for the Claude API the cost is estimated from token counts and a price table in `agent.ts`.
- Response bodies sent to a model can contain personal data. Secrets in headers, cookies, common token fields, `KEY=value` lines whose name says secret, password or key, and well-known token shapes are replaced; other content is not.
- The check for hosts outside scope reads URLs written out in a request. A host hidden by encoding (a decimal IP, a redirect on a host in scope) is not seen.
- The AI-feature rules were tested against a stand-in assistant that obeys instructions it finds in saved content, not against a real model. They prove what a reply contains; getting a real model to produce that reply is the agent's or the tester's work.
- The built-in agent has not been run since the tools above were added (the test key was out of credit). They were tested as an outside agent over MCP and through the interface.
- The model provider's safety filter can decline steps of a test, most often when a known CVE is named. The app recovers from it but cannot prevent it; a narrower request ("check what is served that should not be") usually goes through.
- The app icon is set on the window (`resources/icon.ico`, drawn by `scripts/make-icon.mjs`). There is no packaged installer yet, so the executable itself still carries Electron's icon.

## Licence

Apache-2.0. The Scanner tab, when built, will be powered by Nuclei (MIT); there is no partnership.
