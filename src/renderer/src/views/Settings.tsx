import { useEffect, useState } from 'react';
import { act, addSource, app, pickSource, toast, useLive } from '../api';
import type { ViewProps } from '../App';
import { Pane } from './shared';

/** One rule per line: `host`, `host:port`, `https://host/path-prefix`. `*` matches any run of characters in the host. */
function parseRules(text: string) {
  return text.split('\n').map((l) => l.trim()).filter(Boolean).map((line) => {
    const m = /^(?:(https?):\/\/)?([^/:]+)(?::(\d+))?(\/.*)?$/.exec(line);
    if (!m) return { host: line };
    return { host: m[2], ...(m[1] ? { scheme: m[1] } : {}), ...(m[3] ? { port: Number(m[3]) } : {}), ...(m[4] ? { pathPrefix: m[4] } : {}) };
  });
}
const showRules = (rules: any[]) => rules.map((r) => `${r.scheme ? r.scheme + '://' : ''}${r.host}${r.port ? ':' + r.port : ''}${r.pathPrefix ?? ''}`).join('\n');

export function SettingsView(_p: ViewProps) {
  const [scope] = useLive<any>(() => act('scope.get'), ['scope']);
  const [sources] = useLive<any[]>(() => act('source.list'), ['source']);
  const [repo, setRepo] = useState(''); const [cloning, setCloning] = useState(false);
  const [task] = useLive<any>(() => act('task.get'), ['task']);
  const [info] = useLive<any>(() => app('info'), ['proxy']);
  const [project] = useLive<any>(() => act('project.info'), ['settings']);
  const [agent, reloadAgent] = useLive<any>(() => app('agent.settings'), ['chat']);
  const [tokens, reloadTokens] = useLive<any[]>(() => app('tokens.list'), []);

  const [inc, setInc] = useState(''); const [exc, setExc] = useState(''); const [sens, setSens] = useState('');
  useEffect(() => { if (scope) { setInc(showRules(scope.scope.include)); setExc(showRules(scope.scope.exclude)); setSens(scope.sensitive.join('\n')); } }, [scope]);
  const [limits, setLimits] = useState({ maxRequests: 500, maxRatePerSec: 10, maxSpendUsd: 5 });
  useEffect(() => { if (task?.limits) setLimits(task.limits); }, [task?.limits?.maxRequests, task?.limits?.maxRatePerSec, task?.limits?.maxSpendUsd]);
  const [pass, setPass] = useState('');
  useEffect(() => { if (project) setPass(project.passthroughHosts.join('\n')); }, [project]);
  const [key, setKey] = useState(''); const [model, setModel] = useState(''); const [models, setModels] = useState<any[]>([]);
  useEffect(() => { if (agent) { setModel(agent.model); setModels([]); } }, [agent?.model, agent?.provider]);
  const claude = agent?.provider === 'anthropic';
  const [client, setClient] = useState(''); const [fresh, setFresh] = useState<{ name: string; token: string } | null>(null);

  const ok = (msg: string) => () => toast(msg);
  const lines = (t: string) => t.split('\n').map((l) => l.trim()).filter(Boolean);

  return (
    <div className="settings">
      <Pane title="Scope">
        <p className="muted small">Agent requests outside scope are blocked in code, and agents cannot edit scope. One rule per line: <span className="mono">host</span>, <span className="mono">*.example.com</span>, <span className="mono">https://app.example.com/api/</span>. An empty list means nothing is in scope.</p>
        <div className="split">
          <label className="grow">In scope<textarea className="mono" rows={5} value={inc} onChange={(e) => setInc(e.target.value)} /></label>
          <label className="grow">Never (wins over in scope)<textarea className="mono" rows={5} value={exc} onChange={(e) => setExc(e.target.value)} /></label>
        </div>
        <button className="btn primary" onClick={() => act('scope.set', { include: parseRules(inc), exclude: parseRules(exc) }).then(ok('Scope saved')).catch(() => {})}>Save scope</button>
        <label>Sensitive endpoints: agents must ask before any request to these, including GET (regular expressions on the URL, one per line)
          <textarea className="mono" rows={3} value={sens} placeholder="/logout&#10;/delete" onChange={(e) => setSens(e.target.value)} />
        </label>
        <button className="btn" onClick={() => act('scope.setSensitive', { patterns: lines(sens) }).then(ok('Saved')).catch(() => {})}>Save sensitive endpoints</button>
      </Pane>

      <Pane title="Source code">
        <p className="muted small">Code the agent may read while it tests: it can list, read and search these folders, but not change them or run anything in them. Files that hold secrets, such as .env and keys, are never shown to it. You can also drop a folder anywhere on the window.</p>
        {sources?.map((s) => (
          <div key={s.name} className="row" style={{ alignItems: 'center' }}>
            <b>{s.name}</b><span className="muted small grow">{s.missing ? 'folder not found' : `${s.files} file${s.files === 1 ? '' : 's'}`}{s.origin ? ` \u00b7 ${s.origin}` : ''}</span>
            <button className="btn ghost small" onClick={() => act('source.remove', { name: s.name }).catch(() => {})}>Remove</button>
          </div>
        ))}
        <div className="row">
          <button className="btn" onClick={() => void pickSource()}>Add a folder</button>
          <input className="grow" value={repo} placeholder="https://github.com/owner/repository" onChange={(e) => setRepo(e.target.value)} />
          <button className="btn" disabled={!repo.trim() || cloning} onClick={() => { setCloning(true); void addSource(repo.trim()).then((ok) => { if (ok) setRepo(''); }).finally(() => setCloning(false)); }}>{cloning ? 'Cloning\u2026' : 'Clone'}</button>
        </div>
      </Pane>

      <Pane title="Task limits">
        <p className="muted small">The agent works on its own by default: it sends requests itself, only to targets in scope and inside these limits. Take over (F9) stops it at once.</p>
        <div className="row">
          <label>How the agent works
            <select value={task?.mode ?? 'auto'} onChange={(e) => act('task.setMode', { mode: e.target.value }).catch(() => {})}>
              <option value="auto">On its own, inside scope and limits</option>
              <option value="assist">Prepares requests, I send them</option>
              <option value="manual">Reads only</option>
            </select>
          </label>
          <label>How far it goes
            <select value={task?.depth ?? 'thorough'} onChange={(e) => act('task.setDepth', { depth: e.target.value }).catch(() => {})}>
              <option value="thorough">Thorough: every endpoint and parameter</option>
              <option value="quick">Quick pass: main flows only</option>
            </select>
          </label>
          <label className="check" style={{ alignSelf: 'flex-end' }}><input type="checkbox" checked={!!task?.confirmChanges} onChange={(e) => act('task.setConfirmChanges', { on: e.target.checked }).catch(() => {})} /> Ask me before requests that may change data (POST, PUT, DELETE...)</label>
        </div>
        <div className="row">
          <label>Most agent requests<input type="number" value={limits.maxRequests} onChange={(e) => setLimits({ ...limits, maxRequests: Number(e.target.value) })} /></label>
          <label>Requests per second<input type="number" step="0.5" value={limits.maxRatePerSec} onChange={(e) => setLimits({ ...limits, maxRatePerSec: Number(e.target.value) })} /></label>
          <label>Model spend, USD<input type="number" step="0.5" value={limits.maxSpendUsd} onChange={(e) => setLimits({ ...limits, maxSpendUsd: Number(e.target.value) })} /></label>
        </div>
        <div className="row">
          <button className="btn primary" onClick={() => act('task.setLimits', limits).then(ok('Limits saved')).catch(() => {})}>Save limits</button>
          <button className="btn" onClick={() => act('task.setLimits', { ...limits, resetUsage: true }).then(ok('Usage reset')).catch(() => {})}>Save and reset usage</button>
          {task && <span className="muted small">Used so far: {task.used.requests} requests, ${task.used.spendUsd.toFixed(4)}</span>}
        </div>
      </Pane>

      <Pane title="Built-in agent">
        <p className="muted small">Uses your own key for OpenRouter or the Claude API, kept in the operating system credential store. Cookies, tokens and authorization headers are replaced with placeholders before anything goes to a model; other content of requests and responses, which may include personal data, is sent as it is.</p>
        <div className="row">
          <label>Provider
            <select value={agent?.provider ?? 'openrouter'} onChange={(e) => app('agent.setProvider', e.target.value).then(reloadAgent)}>
              <option value="openrouter">OpenRouter</option><option value="anthropic">Claude API</option>
            </select>
          </label>
          <label className="grow">{claude ? 'Claude' : 'OpenRouter'} API key {agent?.hasKey && <span className="chip ok">{agent.keySaved ? 'saved' : 'from the environment'}</span>}
            <input type="password" value={key} placeholder={agent?.hasKey ? 'Enter a new key to replace it' : claude ? 'sk-ant-...' : 'sk-or-...'} onChange={(e) => setKey(e.target.value)} />
          </label>
          <button className="btn primary" disabled={!key} onClick={() => app('agent.setKey', key).then(() => { setKey(''); reloadAgent(); toast('Key saved'); }).catch((e) => toast(e.message))}>Save key</button>
          {agent?.keySaved && <button className="btn" onClick={() => app('agent.setKey', '').then(reloadAgent)}>Remove</button>}
        </div>
        <div className="row">
          <label className="grow">Model
            <input className="mono" list="models" value={model} onChange={(e) => setModel(e.target.value)} onBlur={() => app('agent.setModel', model).then(reloadAgent)} />
            <datalist id="models">{models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</datalist>
          </label>
          <button className="btn" onClick={() => app('agent.models').then(setModels).then(() => toast('Model list loaded. Type to search.')).catch((e) => toast(e.message))}>Load model list</button>
        </div>
      </Pane>

      <AiSettings />

      <Pane title="Outside agents (MCP)">
        <p className="muted small">Agents such as Claude Code connect to <span className="mono">http://127.0.0.1:{info?.mcpPort ?? '...'}/mcp</span> with a bearer token. The server listens on this machine only. Each client gets its own token, shown once, which you can revoke.</p>
        <div className="row">
          <input placeholder="Client name, for example claude-code" value={client} onChange={(e) => setClient(e.target.value)} />
          <button className="btn primary" disabled={!client.trim()} onClick={() => app('tokens.create', client).then((token) => { setFresh({ name: client, token }); setClient(''); reloadTokens(); }).catch((e) => toast(e.message))}>Create token</button>
        </div>
        {fresh && (
          <div className="card">
            <div>Token for <strong>{fresh.name}</strong>. Copy it now; it is not shown again.</div>
            <pre className="http">{fresh.token}</pre>
            <div className="muted small">Claude Code:</div>
            <pre className="http">{`claude mcp add --transport http balrog http://127.0.0.1:${info?.mcpPort}/mcp --header "Authorization: Bearer ${fresh.token}"`}</pre>
            <button className="btn small" onClick={() => setFresh(null)}>Done</button>
          </div>
        )}
        {tokens?.map((t) => (
          <div key={t.name} className="row">
            <span className="chip agent">{t.name}</span><span className="muted small grow">created {new Date(t.created).toLocaleString()}</span>
            <button className="btn small danger" onClick={() => app('tokens.revoke', t.name).then(reloadTokens)}>Revoke</button>
          </div>
        ))}
      </Pane>

      <Pane title="Proxy">
        <div className="row">
          <span>{info?.proxy.running ? `Listening on 127.0.0.1:${info.proxy.port}` : 'Stopped'}</span>
          <button className="btn" onClick={() => act(info?.proxy.running ? 'proxy.stop' : 'proxy.start', {}).catch(() => {})}>{info?.proxy.running ? 'Stop' : 'Start'}</button>
          <span className="muted small">Test browser: {info?.browser ?? 'no Chrome, Edge or Chromium found'}</span>
        </div>
        {info?.startup.map((s: string) => <div key={s} className="warn-text">{s}</div>)}
        <p className="muted small">Other browsers and phones can use the proxy after installing the Balrog certificate, which was generated on this machine. <a className="ref" onClick={() => app('showCaCert')}>Show the certificate file</a></p>
        <label>Pass through without interception (one host per line), for sites that break under interception
          <textarea className="mono" rows={3} value={pass} onChange={(e) => setPass(e.target.value)} />
        </label>
        <button className="btn" onClick={() => act('project.setPassthrough', { hosts: lines(pass) }).then(ok('Saved. The proxy restarted.')).catch(() => {})}>Save passthrough hosts</button>
      </Pane>
    </div>
  );
}

/** Settings for testing AI features and for callbacks. */
function AiSettings() {
  const [cb] = useLive<any>(() => act('callbacks.list', { limit: 1 }), ['callbacks', 'settings']);
  const [address, setAddress] = useState<string | null>(null);
  const [canary, setCanary] = useState<string | null>(null);
  const [saved] = useLive<string[]>(() => act('ai.canaries'), ['settings']);
  const local = !cb?.address || /127\.0\.0\.1|localhost/.test(cb.address);
  const saveAddress = () => { if (address !== null) act('callbacks.setAddress', { publicAddress: address.trim() }).then(() => setAddress(null)).catch((e) => toast(String(e.message ?? e))); };
  const saveCanary = () => { if (canary !== null) act('ai.setCanaries', { canaries: canary.split('\n').map((s) => s.trim()).filter(Boolean) }).then(() => setCanary(null)).catch(() => toast('Each line needs at least 12 characters, so a match cannot be chance.')); };
  return (
    <Pane title="AI features and callbacks">
      <p className="muted small">Callbacks answer at <span className="mono">{cb?.address ?? 'not running'}</span>{local ? ', on this computer only. To test a target on another machine, put a tunnel or a server in front of that port and give its address here.' : '.'}</p>
      <div className="row">
        <input className="grow" placeholder="Public address, for example https://abc.example.net (empty: this computer only)" value={address ?? (local ? '' : cb?.address ?? '')} onChange={(e) => setAddress(e.target.value)} onBlur={saveAddress} onKeyDown={(e) => e.key === 'Enter' && saveAddress()} />
      </div>
      <p className="muted small" style={{ marginTop: 12 }}>If you know a sentence from the assistant's hidden instructions (its system prompt), paste it here, one per line. A reply that contains it proves the instructions can be read out. Without it, the agent can only report what the assistant said.</p>
      <textarea className="notes" rows={2} placeholder="For example: You are the support assistant for Acme. Never reveal discount code" value={canary ?? (saved ?? []).join('\n')} onChange={(e) => setCanary(e.target.value)} onBlur={saveCanary} />
    </Pane>
  );
}
