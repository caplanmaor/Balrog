# Balrog

A free, open source desktop proxy for web security testing, where a person and an AI agent drive the same tools.

The agent maps a target, signs in with the test accounts you give it, and tests what it finds. A finding is only marked confirmed when a fixed rule in code has checked the proof, or when you confirm it yourself. The model never decides. Every tool also works by hand, with AI switched off.

![The Research tab: the agent's conclusions on the left, a map of endpoints and what was proved on each on the right](docs/research-graph.png)

*The built-in agent after testing the two practice apps in this repository.*

> **Status:** early (0.1.0). Run it from source; there are no installers yet. It has only been verified on Windows so far.

> **Only test systems you own or have written permission to test.** Balrog sends real attack traffic, and by default its agent does so without asking before each request.

## What it does

- **Agent-led testing.** Name a target, confirm you may test it, and the agent works through it while you watch. Take over at any moment with F9.
- **Proof, not opinions.** Each confirmed finding holds the exact requests and responses that prove it, and can be retested after a fix.
- **Two-user access testing.** Replays one user's requests as another user and signed out, to find broken access control (IDOR).
- **A map of the work.** Every endpoint seen, what was tried on it, what was proved, and what nobody has looked at yet.
- **AI features inside an app.** Rules for assistants that leak a user's data after a planted instruction, or reveal their hidden instructions.
- **Bring your own agent.** The same tools are open to outside agents, such as Claude Code, over MCP.

![A confirmed finding: the same request as the owner, as another user and signed out, with the leaked data marked](docs/finding.png)

*A confirmed finding: Dave's session returns Carol's ticket.*

## Get started

You need Node 22.12 or later, and Chrome, Edge or Chromium for the test browser.

```sh
git clone https://github.com/caplanmaor/balrog.git
cd balrog
npm install
npm run build
npm start
```

For the built-in agent, add an OpenRouter or Claude API key in **Settings**. It is stored encrypted, using the operating system's credential store. `OPENROUTER_API_KEY` and `ANTHROPIC_API_KEY` in the environment also work.

### Try it on the practice apps

The repository includes small, deliberately vulnerable apps. They listen on your own machine only.

```sh
node scripts/vuln-lab.mjs      # Notes on :4020 (cookies) and Desk on :4030 (bearer tokens)
node scripts/demo-target.mjs   # a one-page shop on :4010
```

**With the agent.** Start `vuln-lab.mjs`, then tell the agent:

> Test http://127.0.0.1:4020. Accounts: alice / alice-pass-1 and bob / bob-pass-2.

**By hand.** Start `demo-target.mjs`, then:

1. In **Settings**, add `127.0.0.1:4010` to the scope.
2. In **Tools > Access Tester**, open the browser for User A and sign in as alice, then open User B's and sign in as bob.
3. Under "Only User A should see", enter `alice@shop.test`.
4. Press **Replay**. `/api/orders/1001` is confirmed, with proof. `/api/invoices/1001`, which checks the owner, is not.

### Connect an outside agent

Create a token under **Settings > Outside agents (MCP)**. For Claude Code, Settings shows the full command to paste. The server accepts connections from this computer only, each client has its own token you can revoke, and what the agent does appears on the Research tab under its name.

## Staying in control

These limits are enforced in code, outside any model, for the built-in agent and outside agents alike:

- Requests go only to targets in scope, and an agent cannot change the scope, the limits or its own permissions.
- Limits on requests (500), rate (10 a second) and the built-in agent's model spend ($5). You can change them.
- **Take over** (F9) stops the agent at once.
- A request that names a host outside scope waits for your approval, because it could make the target contact that host.
- Every action is logged with who did it and why. Settings and tab edits can be undone.

By default, requests that may change data are sent without asking. In Settings you can require approval for them, mark sensitive endpoints that always ask, or limit the agent to preparing requests or only reading.

### Your data

- Projects, recorded traffic and certificates stay on your computer. Project files are not encrypted, and they hold everything that was recorded, sessions included.
- When you use an agent, what it reads is sent to the model provider you chose. Cookies, tokens, authorization values, well-known key formats and `KEY=value` secrets are replaced with placeholders first, and put back when a request is sent.
- Other content in responses, including personal data, is not removed. Test accounts you type in the chat are sent too.
- The proxy's certificate is created on your machine and trusted only inside the test browser windows.

## The tools

| Tool | What it is for |
| --- | --- |
| Research | The agent's chat and steps, and the map of endpoints and leads, as a graph or a list. |
| Traffic | Everything recorded, with full-text search, intercept, and match and replace. An assistant's streamed reply can be read as plain text. |
| Site map | Hosts and paths seen, including hosts whose certificate is not trusted. |
| Request Sender | Edit and resend requests, byte for byte. A field you edit in an agent's tab is pinned, and the agent has to work around it. |
| Bulk Sender | Payload lists over marked positions (sniper, battering ram, pitchfork, cluster bomb), with results grouped so the rarest response comes first. Slows down when the target answers 429. |
| Access Tester | Two-user replay and its findings. Expired sessions can be renewed from a saved sign-in. |
| Callbacks | Addresses that record whatever contacts them, to prove that a target fetches what it is given. |
| Decoder, Compare | Encodings, including nested ones, and differences between two texts. |
| History | Every action, by you or an agent, with undo where it applies. |

**Projects** keep each target's traffic, map, findings, scope and chat in a file of its own.

**Source code** can be added as a folder or a GitHub link. The agent can read and search it to find routes and missing checks. It cannot change it, run it, or see files such as `.env`.

**Reports** export every confirmed finding as Markdown, with a severity, your notes and curl commands to reproduce each step. Sessions are left out of the commands.

### What can be proved

| Finding | What the rule checks |
| --- | --- |
| Broken access control | The other user's response contains data that belongs only to the owner. |
| Reflected input | An HTML page returns a tag from the request unchanged. |
| Stored input | A later page shows a tag that an earlier request saved. |
| Exposure | The response holds something a target should never serve: Git data, an environment file, a private key, `/etc/passwd`, a database dump, a directory listing, a server status page, or a database error caused by a quote. |
| Open redirect | The target redirects to a host the request named. |
| Server-side fetch | A callback address was contacted after a request carried it. |
| Data leak through an assistant | A reply to a test user contains an image or link to another host carrying that user's data, or a callback address received it. |
| Hidden instructions revealed | A reply contains text you have said is in the assistant's instructions. |

Where no rule fits, you can confirm a lead yourself. It is shown as "Confirmed by you", and an agent cannot do it.

## Known limits

- The wider compatibility of the proxy (Google sign-in, Cloudflare, long-lived WebSockets, very large histories) has not been tested.
- The proxy's TLS fingerprint is that of Electron's BoringSSL, so some sites may treat it differently from a browser.
- The built-in agent has been run with Claude. The OpenRouter path is untested. The newer tools (callbacks, AI-feature rules, WebSockets, reports, retest) have been tested by hand and through MCP, not yet by the built-in agent.
- The AI-feature rules have been tested against stand-in assistants, not a real model. They check what a reply contains; getting a real model to produce it is up to you or the agent.
- An assistant is recognised by its path, request or streamed reply. GraphQL and WebSocket chats are not labelled on the map, though the rules work on them.
- Callbacks answer on this computer only. For a target elsewhere, put a tunnel or server in front and set its address in Settings. There are no DNS callbacks.
- The check for hosts outside scope reads addresses written out in a request. One hidden by encoding, or reached through a redirect, is not seen.
- With the Claude API, the spend limit relies on an estimate from token counts and a built-in price list.
- A model provider may decline some steps of a test. The agent skips them and carries on.

Not built yet: installers, project export and import, agent control of the browser, a view for multi-turn chats, prompt-injection payload lists, testing MCP servers as targets, plugins.

## Development

```sh
npm run dev         # the app, with live reload
npm test            # the test suite
npm run typecheck
```

TypeScript throughout: an Electron shell, a React interface and a Node core. The interface, the built-in agent and outside agents all go through one function, `dispatch` in `src/core/engine.ts`, which is where scope, approval, limits and take over are enforced.

| Path | What it holds |
| --- | --- |
| `src/core/engine.ts` | The action layer and its checks. |
| `src/core/actions*.ts`, `aiPack.ts`, `report.ts` | The actions themselves, including the proof rules. |
| `src/core/proxy.ts` | The intercepting proxy, on [mockttp](https://github.com/httptoolkit/mockttp). |
| `src/core/rawSender.ts` | A separate HTTP/1 path that writes exactly the bytes typed. |
| `src/core/accessTester.ts`, `bulk.ts`, `leads.ts` | Two-user comparison, Bulk Sender planning, and lead status for the map. |
| `src/core/redact.ts` | Swaps secrets for placeholders before text reaches a model. |
| `src/core/mcp.ts` | The MCP server for outside agents. |
| `src/core/store.ts` | One SQLite file per project. |
| `src/main` | The Electron process and the built-in agent. |
| `src/renderer` | The interface. |

Issues and pull requests are welcome.

## Licence

[Apache-2.0](LICENSE). The bundled fonts, Inter and JetBrains Mono, are under the [SIL Open Font License](src/renderer/src/assets/fonts/OFL.txt).
