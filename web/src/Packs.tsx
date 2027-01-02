/**
 * The launcher's pack choice (docs/architecture.md, section 9). Each pack says where it comes from (verified
 * against Hangar's pinned hash, or a development folder, not verified), what it adds, and every part of it that
 * runs as code. A pack that can't be used shows why and can't be chosen. Pack text is plain text, never HTML.
 */
import { forSessions, namespacedName, packOrder, type PackView } from '../../src/protocol/packs.ts';

/** The packs a choice brings in, requirements first (as the coordinator will apply them), or why it can't. */
export function packChoice(packs: readonly PackView[], chosen: readonly string[]): { ok: true; order: string[] } | { ok: false; error: string } {
  const byName = new Map(packs.map((p) => [p.name, p]));
  return packOrder(chosen, (name) => byName.get(name)?.requires);
}

/** A pack's own text as a sentence, so the notes after it read on. */
const sentence = (text: string): string => (text === '' || /[.!?…]$/.test(text) ? text : `${text}.`);

export function packSourceText(pack: PackView): string {
  if (pack.source.kind === 'development') return `Development folder, not verified: ${pack.source.folder}`;
  return `${pack.source.package}@${pack.source.version} from npm${pack.verified ? ', verified against the hash in Hangar' : ''}`;
}

/** `agents`: the agents a pack item is renamed in (section 9: OpenCode and pi key them by name alone). */
function Items({ title, items, pack, agents }: { title: string; items: PackView['skills']; pack: string; agents: string }) {
  if (items.length === 0) return null;
  return (
    <>
      <dt>{title}</dt>
      {items.map((i) => {
        const renamed = namespacedName(pack, i.name);
        return (
          <dd key={i.name}>
            <code>{i.name}</code>
            {renamed !== i.name && (
              <>
                {' '}
                (in {agents}: <code>{renamed}</code>)
              </>
            )}
            {i.description !== '' && ` — ${i.description}`}
            {i.note !== undefined && <span className="note"> {i.note}</span>}
          </dd>
        );
      })}
    </>
  );
}

export function PackDetails({ pack }: { pack: PackView }) {
  return (
    <details className="pack-details">
      <summary>What {pack.name} adds</summary>
      <dl>
        <dt>Source</dt>
        <dd>{packSourceText(pack)}</dd>
        {pack.contentHash !== '' && (
          <>
            <dt>Content hash</dt>
            <dd>
              <code>sha256 {pack.contentHash.slice(0, 16)}…</code>
            </dd>
          </>
        )}
        <Items title="Skills" items={pack.skills} pack={pack.name} agents="OpenCode and pi" />
        <Items title="Commands" items={pack.commands} pack={pack.name} agents="OpenCode and pi" />
        <Items title="Agents" items={pack.agents} pack={pack.name} agents="OpenCode" />
        <dt>Runs as code</dt>
        {pack.executables.length === 0 ? (
          <dd>Nothing: no scripts, shell in its text, hooks or MCP servers.</dd>
        ) : (
          <>
            {pack.source.kind === 'development' && <dd>Your own unverified scripts, allowed by runUnverifiedDevelopmentScripts in your settings:</dd>}
            {pack.executables.map((e) => (
              <dd key={e.path}>
                <code>{e.path}</code> {e.kind === 'inline-shell' ? '(runs shell commands from its text before the prompt is sent)' : e.kind === 'usage-provider' ? '(a usage provider Hangar runs only once you turn it on in Account usage)' : '(a skill script the agent can run)'}
              </dd>
            ))}
          </>
        )}
      </dl>
    </details>
  );
}

export function PackPicker(props: { packs: PackView[] | undefined; chosen: string[]; onChange: (chosen: string[]) => void; unsupported: string | undefined; agentLabel: string }) {
  const { chosen } = props;
  // A pack that only adds usage providers is turned on in Account usage, not in a session.
  const packs = props.packs?.filter(forSessions);
  if (packs === undefined) return <p className="note">Loading packs…</p>;
  if (packs.length === 0) return null;
  const choice = packChoice(packs, chosen);
  const brought = choice.ok ? choice.order.filter((n) => !chosen.includes(n)) : [];
  const disabled = props.unsupported !== undefined;
  return (
    <fieldset className="packs" aria-describedby="packs-note">
      <legend>Packs (optional)</legend>
      {packs.map((pack) => {
        const checked = !disabled && (chosen.includes(pack.name) || brought.includes(pack.name));
        const required = brought.includes(pack.name);
        return (
          <div key={pack.name} className="pack">
            <label>
              <input
                type="checkbox"
                checked={checked}
                disabled={disabled || pack.error !== undefined || required}
                onChange={(e) => props.onChange(e.target.checked ? [...chosen, pack.name] : chosen.filter((n) => n !== pack.name))}
                aria-describedby={`pack-${pack.name}-note`}
              />
              {pack.name} {pack.version}
              {pack.source.kind === 'development' && <span className="badge warn"> development, not verified</span>}
            </label>
            <p id={`pack-${pack.name}-note`} className={`note${pack.error !== undefined ? ' warn' : ''}`}>
              {pack.error !== undefined
                ? `Can't be used: ${pack.error}`
                : [sentence(pack.description), pack.requires.length > 0 ? `Requires ${pack.requires.join(', ')}.` : '', required ? 'Added because a chosen pack requires it.' : ''].filter((t) => t !== '').join(' ')}
            </p>
            {pack.error === undefined && pack.lastRefusal !== undefined && (
              <p className="note warn" data-testid={`pack-${pack.name}-refusal`}>The last session with it wasn't started: {pack.lastRefusal}</p>
            )}
            {pack.error === undefined && <PackDetails pack={pack} />}
          </div>
        );
      })}
      <p id="packs-note" className={`note${disabled || !choice.ok ? ' warn' : ''}`} aria-live="polite">
        {disabled
          ? props.unsupported
          : !choice.ok
            ? choice.error
            : `Added to this session only, in Hangar's own folder for it: nothing in the project or your ${props.agentLabel} settings changes.`}
      </p>
    </fieldset>
  );
}
