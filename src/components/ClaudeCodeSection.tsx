// Settings → Agents: connect Claude Code and Codex to ManimUI (MCP). One button per agent writes
// ManimUI into that agent's user config; the command / config snippet is there to copy for setups
// the button can't reach.
import { useEffect, useState } from 'react';
import { Check, Copy, X } from 'lucide-react';
import type { McpStatus } from '../types';

type Agent = 'claude' | 'codex';

export default function ClaudeCodeSection() {
  const api = window.studio.mcp;
  const [s, setS] = useState<McpStatus | null>(null);
  const [busy, setBusy] = useState<Agent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<Agent | null>(null);

  useEffect(() => { api?.status().then(setS).catch(() => {}); }, []);
  if (!api || !s) return null;

  const add = async (who: Agent) => {
    setBusy(who);
    setError(null);
    try {
      const r = await (who === 'claude' ? api.addToClaude() : api.addToCodex());
      setS(r);
      if (!r.ok) setError(r.error || 'Could not add it.');
    } finally {
      setBusy(null);
    }
  };
  const copy = async (who: Agent) => {
    await navigator.clipboard.writeText(who === 'claude' ? s.command : s.codex.toml);
    setCopied(who);
    setTimeout(() => setCopied(null), 1500);
  };

  const row = (who: Agent, name: string, reg: { added: boolean; current: boolean }, copyTitle: string) => (
    <div className="set-line" data-testid={`mcp-row-${who}`}>
      <span className="mcp-agent">{name}</span>
      {reg.added && reg.current ? (
        <span className="set-test ok" data-testid={`mcp-linked-${who}`}><Check size={12} /> Connected</span>
      ) : (
        <button className="btn small primary" disabled={!!busy || !s.enabled} onClick={() => add(who)} data-testid={`mcp-add-${who}`}>
          {busy === who ? 'Adding…' : reg.added ? 'Update' : 'Connect'}
        </button>
      )}
      <span className="spacer" />
      <button className="btn small ghost" onClick={() => copy(who)} title={copyTitle} data-testid={`mcp-copy-${who}`}>
        {copied === who ? <Check size={12} /> : <Copy size={12} />} {copied === who ? 'Copied' : who === 'claude' ? 'Command' : 'Config'}
      </button>
    </div>
  );

  return (
    <>
      <label>Agents</label>
      <div className="set-cell" data-testid="settings-claude-code">
        {!s.enabled && <span className="set-test bad"><X size={12} /> Off (MANIMUI_MCP=0)</span>}
        {row('claude', 'Claude Code', s, s.command)}
        {row('codex', 'Codex', s.codex, `Add to ${s.codex.file}:\n\n${s.codex.toml}`)}
        {error && <div className="set-test bad" data-testid="mcp-error"><X size={12} /> {error}</div>}
        <div className="faint small">Lets the agent use ManimUI over MCP: build scenes, use the interface, see screenshots. Restart open agent sessions after connecting. If ManimUI is closed, the agent opens it.</div>
      </div>
    </>
  );
}
