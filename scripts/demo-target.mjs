// A deliberately vulnerable shop for trying Balrog on your own machine.
// Run: node scripts/demo-target.mjs   then sign in at http://127.0.0.1:4010/login?user=alice (and bob in the other profile).
// /api/orders/:id has no ownership check (an IDOR). /api/invoices/:id checks the owner correctly.
import http from 'node:http';

const users = { alice: { email: 'alice@shop.test', orders: ['1001'] }, bob: { email: 'bob@shop.test', orders: ['2002'] } };
const orders = { 1001: { owner: 'alice', item: 'Copper kettle', total: 48 }, 2002: { owner: 'bob', item: 'Desk lamp', total: 31 } };
const page = (body) => `<!doctype html><meta charset=utf-8><title>Demo shop</title><body style="font:16px system-ui;margin:40px">${body}`;

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const user = users[/(?:^|; )user=(\w+)/.exec(req.headers.cookie ?? '')?.[1]];
  const name = user && Object.keys(users).find((k) => users[k] === user);
  const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (url.pathname === '/login') {
    const who = url.searchParams.get('user');
    if (!users[who]) return json(400, { error: 'user must be alice or bob' });
    res.writeHead(302, { 'set-cookie': `user=${who}; Path=/; HttpOnly`, location: '/' });
    return res.end();
  }
  if (url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html' });
    if (!user) return res.end(page('<h1>Demo shop</h1><a href="/login?user=alice">Sign in as alice</a> · <a href="/login?user=bob">Sign in as bob</a>'));
    return res.end(page(`<h1>Hello ${name}</h1><ul id=o></ul><script>
      for (const id of ${JSON.stringify(user.orders)}) for (const kind of ['orders','invoices'])
        fetch('/api/'+kind+'/'+id).then(r=>r.json()).then(j=>{o.innerHTML+='<li>'+kind+' '+id+': '+j.item+'</li>'});
      fetch('/api/me'); fetch('/api/catalog');</script>`));
  }
  if (url.pathname === '/api/catalog') return json(200, { items: ['Copper kettle', 'Desk lamp', 'Wool blanket'] });
  if (!user) return json(401, { error: 'sign in first' });
  if (url.pathname === '/api/me') return json(200, { name, email: user.email });
  const m = /^\/api\/(orders|invoices)\/(\d+)$/.exec(url.pathname);
  const order = m && orders[m[2]];
  if (!order) return json(404, { error: 'not found' });
  if (m[1] === 'invoices' && order.owner !== name) return json(403, { error: 'not your invoice' });
  json(200, { id: m[2], ...order, billedTo: users[order.owner].email });
}).listen(4010, '127.0.0.1', () => console.log('Demo shop on http://127.0.0.1:4010'));
