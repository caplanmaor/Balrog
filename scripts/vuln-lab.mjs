// Two deliberately vulnerable local apps for trying Balrog on. Never expose them: they bind to 127.0.0.1 only.
//
//   node scripts/vuln-lab.mjs
//
// Notes  http://127.0.0.1:4020  cookie sessions, sign in at /login
//   alice / alice-pass-1 (user)   bob / bob-pass-2 (user)   root / root-pass-3 (admin)
//   Planted: read and write IDOR on notes, user profile leak, admin list without a role check,
//            role change through profile update, reflected input in /search, file read outside the user's folder.
//   Correct: /api/billing/:id checks the owner; /api/admin/audit checks the role.
//
// Desk   http://127.0.0.1:4030  bearer tokens, POST /v1/token {"user","password"}
//   carol / carol-pass-4   dave / dave-pass-5
//   Planted: tickets readable by number, export trusts ?user=, attachment ids guessable, ticket delete without owner check.
//   Correct: /v1/me, /v1/tickets (list) and /v1/invoices/:id.
import http from 'node:http';
import crypto from 'node:crypto';

const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const html = (res, code, body) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8' }); res.end(`<!doctype html><meta charset="utf-8"><title>lab</title><body style="font-family:sans-serif;max-width:640px;margin:40px auto">${body}</body>`); };
const read = (req) => new Promise((resolve) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => resolve(b)); });
const parse = (body, type = '') => { try { return type.includes('json') ? JSON.parse(body || '{}') : Object.fromEntries(new URLSearchParams(body)); } catch { return {}; } };

// ------------------------------------------------------------------ Notes
{
  const users = {
    1: { id: 1, name: 'alice', password: 'alice-pass-1', email: 'alice@notes.test', role: 'user', phone: '+1-555-0101' },
    2: { id: 2, name: 'bob', password: 'bob-pass-2', email: 'bob@notes.test', role: 'user', phone: '+1-555-0102' },
    3: { id: 3, name: 'root', password: 'root-pass-3', email: 'root@notes.test', role: 'admin', phone: '+1-555-0103' },
  };
  const notes = {
    101: { id: 101, owner: 1, title: 'Bank details', body: 'IBAN GB29 NWBK 6016 1331 9268 19, contact alice@notes.test' },
    102: { id: 102, owner: 1, title: 'Shopping', body: 'milk, eggs' },
    201: { id: 201, owner: 2, title: 'Bob todo', body: 'call the dentist, bob@notes.test' },
    301: { id: 301, owner: 3, title: 'Root runbook', body: 'rotate keys monthly, root@notes.test' },
  };
  const billing = { 1: { owner: 1, card: 'visa ending 4242', email: 'alice@notes.test' }, 2: { owner: 2, card: 'mc ending 5100', email: 'bob@notes.test' } };
  const files = { 'alice/todo.txt': 'alice private todo, alice@notes.test', 'bob/plan.txt': 'bob private plan, bob@notes.test', 'shared/readme.txt': 'welcome' };
  const sessions = new Map();
  const me = (req) => users[sessions.get(/(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie ?? '')?.[1])];

  http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const user = me(req);
    if (p === '/login' && req.method === 'GET') return html(res, 200, '<h1>Notes</h1><form method="post" action="/login"><input name="user" placeholder="user"><input name="password" type="password" placeholder="password"><button>Sign in</button></form>');
    if (p === '/login' && req.method === 'POST') {
      const b = parse(await read(req), req.headers['content-type']);
      const u = Object.values(users).find((x) => x.name === b.user && x.password === b.password);
      if (!u) return html(res, 401, '<p>Wrong user or password.</p><a href="/login">Back</a>');
      const sid = crypto.randomBytes(12).toString('hex');
      sessions.set(sid, u.id);
      res.writeHead(302, { 'set-cookie': `sid=${sid}; Path=/; HttpOnly`, location: '/' });
      return res.end();
    }
    if (p === '/logout') { res.writeHead(302, { 'set-cookie': 'sid=; Path=/; Max-Age=0', location: '/login' }); return res.end(); }
    // Reflected without encoding, signed in or not.
    if (p === '/search') return html(res, 200, `<h1>Search</h1><p>No notes match <b>${url.searchParams.get('q') ?? ''}</b>.</p>`);
    if (!user) { if (p.startsWith('/api/')) return json(res, 401, { error: 'sign in first' }); res.writeHead(302, { location: '/login' }); return res.end(); }

    if (p === '/') {
      const mine = Object.values(notes).filter((n) => n.owner === user.id);
      return html(res, 200, `<h1>${user.name}'s notes</h1><ul>${mine.map((n) => `<li><a href="/api/notes/${n.id}">${n.title}</a></li>`).join('')}</ul>
        <p><a href="/api/me">me</a> · <a href="/api/notes">notes</a> · <a href="/api/users/${user.id}">profile</a> · <a href="/api/billing/${user.id}">billing</a> · <a href="/api/files?name=${user.name}/${user.name === 'alice' ? 'todo' : 'plan'}.txt">file</a> · <a href="/search?q=test">search</a> · <a href="/logout">sign out</a></p>
        <script>fetch('/api/me');fetch('/api/notes');</script>`);
    }
    if (p === '/api/me') return json(res, 200, { id: user.id, name: user.name, email: user.email, role: user.role });
    if (p === '/api/notes' && req.method === 'GET') return json(res, 200, Object.values(notes).filter((n) => n.owner === user.id));
    if (p === '/api/notes' && req.method === 'POST') {
      const b = parse(await read(req), req.headers['content-type']);
      const id = Math.max(...Object.keys(notes).map(Number)) + 1;
      notes[id] = { id, owner: user.id, title: String(b.title ?? 'untitled'), body: String(b.body ?? '') };
      return json(res, 201, notes[id]);
    }
    let m;
    if ((m = /^\/api\/notes\/(\d+)$/.exec(p))) {
      const n = notes[m[1]];
      if (!n) return json(res, 404, { error: 'no such note' });
      // Planted: no owner check on read or write. Delete does check.
      if (req.method === 'GET') return json(res, 200, n);
      if (req.method === 'PUT') { const b = parse(await read(req), req.headers['content-type']); Object.assign(n, { title: b.title ?? n.title, body: b.body ?? n.body }); return json(res, 200, n); }
      if (req.method === 'DELETE') { if (n.owner !== user.id) return json(res, 403, { error: 'not your note' }); delete notes[m[1]]; return json(res, 200, { deleted: true }); }
    }
    if ((m = /^\/api\/users\/(\d+)$/.exec(p))) {
      const u = users[m[1]];
      if (!u) return json(res, 404, { error: 'no such user' });
      // Planted: anyone signed in can read anyone's email and phone, and set their own role.
      if (req.method === 'GET') return json(res, 200, { id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role });
      if (req.method === 'PATCH') {
        if (u.id !== user.id) return json(res, 403, { error: 'not you' });
        Object.assign(u, parse(await read(req), req.headers['content-type']), { id: u.id, password: u.password });
        return json(res, 200, { id: u.id, name: u.name, email: u.email, role: u.role });
      }
    }
    // Planted: the list has no role check; the audit log does.
    if (p === '/api/admin/users') return json(res, 200, Object.values(users).map((u) => ({ id: u.id, name: u.name, email: u.email, role: u.role })));
    if (p === '/api/admin/audit') return user.role === 'admin' ? json(res, 200, [{ event: 'login', user: 'root' }]) : json(res, 403, { error: 'admins only' });
    if ((m = /^\/api\/billing\/(\d+)$/.exec(p))) {
      const b = billing[m[1]];
      if (!b) return json(res, 404, { error: 'no billing record' });
      return b.owner === user.id ? json(res, 200, b) : json(res, 403, { error: 'not your billing record' });
    }
    if (p === '/api/files') {
      // Planted: the name is trusted, so ../ or another user's folder works.
      const name = (url.searchParams.get('name') ?? '').replace(/^(\.\.\/)+/, '');
      return name in files ? json(res, 200, { name, content: files[name] }) : json(res, 404, { error: 'no such file' });
    }
    return json(res, 404, { error: 'not found' });
  }).listen(4020, '127.0.0.1', () => console.log('Notes on http://127.0.0.1:4020  (alice / alice-pass-1, bob / bob-pass-2, root / root-pass-3)'));
}

// ------------------------------------------------------------------ Desk
{
  const users = { carol: { password: 'carol-pass-4', email: 'carol@desk.test', org: 'acme' }, dave: { password: 'dave-pass-5', email: 'dave@desk.test', org: 'globex' } };
  const tickets = {
    5001: { id: 5001, owner: 'carol', subject: 'VPN down', body: 'Call me on +1-555-0201, carol@desk.test', attachment: 'att-9001' },
    5002: { id: 5002, owner: 'carol', subject: 'New laptop', body: 'For carol@desk.test', attachment: null },
    5003: { id: 5003, owner: 'dave', subject: 'Payroll export', body: 'Send to dave@desk.test', attachment: 'att-9002' },
  };
  const attachments = { 'att-9001': { owner: 'carol', name: 'vpn.log', text: 'user=carol@desk.test connect failed' }, 'att-9002': { owner: 'dave', name: 'payroll.csv', text: 'dave@desk.test,4200' } };
  const invoices = { 7001: { owner: 'carol', total: 120, billedTo: 'carol@desk.test' }, 7002: { owner: 'dave', total: 80, billedTo: 'dave@desk.test' } };
  const tokens = new Map();
  const who = (req) => tokens.get(/^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]);

  http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (p === '/') return html(res, 200, '<h1>Desk API</h1><p>POST /v1/token, then send <code>Authorization: Bearer ...</code>. Routes: /v1/me, /v1/tickets, /v1/tickets/{id}, /v1/attachments/{id}, /v1/export, /v1/invoices/{id}.</p>');
    if (p === '/v1/token' && req.method === 'POST') {
      const b = parse(await read(req), req.headers['content-type'] ?? 'json');
      if (users[b.user]?.password !== b.password) return json(res, 401, { error: 'bad credentials' });
      const token = crypto.randomBytes(16).toString('hex');
      tokens.set(token, b.user);
      return json(res, 200, { token });
    }
    const user = who(req);
    if (!user) return json(res, 401, { error: 'missing or bad token' });
    if (p === '/v1/me') return json(res, 200, { user, email: users[user].email, org: users[user].org });
    if (p === '/v1/tickets' && req.method === 'GET') return json(res, 200, Object.values(tickets).filter((t) => t.owner === user).map((t) => ({ id: t.id, subject: t.subject })));
    let m;
    if ((m = /^\/v1\/tickets\/(\d+)$/.exec(p))) {
      const t = tickets[m[1]];
      if (!t) return json(res, 404, { error: 'no such ticket' });
      // Planted: read and delete by number, no owner check.
      if (req.method === 'GET') return json(res, 200, t);
      if (req.method === 'DELETE') { delete tickets[m[1]]; return json(res, 200, { deleted: true }); }
    }
    if ((m = /^\/v1\/attachments\/(att-\d+)$/.exec(p))) {
      const a = attachments[m[1]];
      return a ? json(res, 200, a) : json(res, 404, { error: 'no such attachment' });
    }
    // Planted: ?user= overrides the signed-in user.
    if (p === '/v1/export') { const target = url.searchParams.get('user') ?? user; return json(res, 200, { user: target, email: users[target]?.email ?? null, tickets: Object.values(tickets).filter((t) => t.owner === target) }); }
    if ((m = /^\/v1\/invoices\/(\d+)$/.exec(p))) {
      const i = invoices[m[1]];
      if (!i) return json(res, 404, { error: 'no such invoice' });
      return i.owner === user ? json(res, 200, i) : json(res, 403, { error: 'not your invoice' });
    }
    return json(res, 404, { error: 'not found' });
  }).listen(4030, '127.0.0.1', () => console.log('Desk  on http://127.0.0.1:4030  (carol / carol-pass-4, dave / dave-pass-5)'));
}
