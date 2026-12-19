import type { ReactNode } from 'react';
import { Band, Link, SectionHead } from '@ap-town/town-ui';
import { townScene } from '../scenes';
import type { TownData } from '../types';
import { Glyph, Map, ServiceCard } from '../ui';
import { isPlaceKind } from '@ap-town/town-scene';

export function Overview({ t }: { t: TownData }): ReactNode {
  const commons = t.services.filter((s) => s.kind === 'commons');
  const federation = t.services.filter((s) => s.kind === 'federation');
  const apps = t.services.filter((s) => s.kind !== 'commons' && s.kind !== 'federation');
  const naming = t.services.find((s) => s.id === 'naming');
  const up = t.services.filter((s) => s.signals.healthy === 'up' || s.signals.healthy === 'self').length;
  const probed = t.services.filter((s) => s.signals.healthy !== 'unobserved').length;
  const down = t.services.filter((s) => s.signals.healthy === 'down').length;
  // A stopped estate stays on the town's list; this page shows the ones that are running and says how many are not.
  const running = t.estates.filter((e) => e.status !== 'stopped');
  const stopped = t.estates.length - running.length;
  const estateWord = running.length === 1 ? 'estate' : 'estates';
  return (
    <>
      <section className="hero">
        <h1>The {t.town} town.</h1>
        <p className="lede">
          One chain ({t.chain.id}), the {running.length === 1 ? 'estate' : `${running.length} estates`} on it, and the services they
          share: names, the registry, the public graph, skills, key custody. Shared by all, owned by none. Nothing in a town grants anything.
        </p>
        {/* How the town is doing, before a word of it is read. Each figure is shown again in full below. */}
        <Band
          figures={[
            { label: 'Services', value: t.services.length, sub: `${commons.length} commons · ${apps.length} application${apps.length === 1 ? '' : 's'}` },
            down > 0
              ? { label: 'Answering now', value: `${up} of ${probed}`, sub: `${down} not answering`, tone: 'bad' as const }
              : { label: 'Answering now', value: `${up} of ${probed}`, sub: probed < t.services.length ? `${t.services.length - probed} not probed` : 'every probed service', tone: 'ok' as const },
            ...(t.names ? [{ label: 'Names', value: t.names.total, sub: `under ${t.names.roots.filter((r) => r.count > 0).length} endings` }] : []),
            { label: estateWord[0]!.toUpperCase() + estateWord.slice(1), value: running.length, sub: running.map((e) => e.id).join(' · ') + (stopped ? ` · ${stopped} stopped` : '') },
          ]}
        />
      </section>

      <section>
        <Map
          scene={townScene(t)}
          height={540}
          legend={`${running.map((e) => `The ${e.id} estate`).join(', ')} — its Home, its gate and its people — with the commons at the end of the street and the applications beyond. Lit windows: the service answered its probe just now (${up} of ${probed}). Drag to look around and zoom in to read the names; press a building to open it.`}
        />
      </section>

      <section>
        <SectionHead eyebrow="Who lives here" title={running.length === 1 ? 'The estate' : 'Estates'} action={<Link href="/operations/estates">How each estate is doing →</Link>}>
          An estate is one Home, one gate and the people and agents under it, with its own name on the chain and its own
          agent that answers for it. The town lists it; the estate runs itself.
        </SectionHead>
        <div className="cards cards-roomy">
          {running.map((e) => {
            const agent = t.agents?.estates[e.id] ?? null;
            return (
            <Link key={e.id} href={`/estate/${e.id}`} className="card">
              <span className="card-head"><Glyph kind="org" /><span><span className="card-title">{e.id}</span><br /><span className="card-sub">an estate on this chain</span></span></span>
              <dl className="kv">
                <dt>Home</dt><dd className="mono">{new URL(e.home).host}</dd>
                <dt>Gate</dt><dd className="mono">{new URL(e.edge).host}</dd>
                {/* The estate's name on the chain, and the agent that answers for it — the name is the stable
                    one of the two, the card is where its A2A door is named (spec 436 §5.5). */}
                {e.estateName && <><dt>Name on chain</dt><dd className="mono">{e.estateName}</dd></>}
                {agent && <><dt>Answers for it</dt><dd className="mono">{agent.name}</dd></>}
                <dt>Names under</dt><dd>{e.nameRoots.map((r) => `.${r}`).join(' ')}</dd>
                <dt>Repository</dt><dd className="mono">{e.repo}</dd>
              </dl>
            </Link>
            );
          })}
        </div>
      </section>

      {t.names && naming && (
        <section>
          <SectionHead
            eyebrow="What things are called"
            title="Names"
            action={<a href={`https://${naming.hosts[0]}`} rel="noreferrer">Open the naming service →</a>}
          >
            {t.names.total} names on the chain, under {t.names.roots.filter((r) => r.count > 0).length} endings. The ending says what the agent
            is — and the chain, not the ending, is what settles it.
          </SectionHead>
          <div className="cards cards-tight">
            {t.names.roots.filter((r) => r.count > 0).map((r) => (
              <a key={r.tld} href={`https://${naming.hosts[0]}/root/${r.tld}`} rel="noreferrer" className="card">
                <span className="card-head"><Glyph kind={isPlaceKind(r.kind) ? r.kind : 'legacy'} /><span><span className="card-title mono">.{r.tld}</span><br /><span className="card-sub">{r.names ? `names ${r.names}` : 'untyped (legacy)'}</span></span></span>
                <span className="card-foot"><span>{r.count} name{r.count === 1 ? '' : 's'}</span></span>
              </a>
            ))}
          </div>
        </section>
      )}

      <section>
        <SectionHead eyebrow="Shared by every estate" title="The commons" action={<Link href="/operations">The Pulse →</Link>}>
          Services every estate on the chain shares. Listed, probed, and never a permission.
        </SectionHead>
        <div className="cards">{commons.map((s) => <ServiceCard key={s.id} s={s} />)}</div>
      </section>

      {federation.length > 0 && (
        <section>
          <SectionHead eyebrow="Hosted here, run by the federation" title="Federation services" action={<Link href="https://ap-federation.faithnet.io">The federation →</Link>}>
            The universal naming root and the shared key-custody operator live on this chain and answer from these hosts, but they
            serve every town and every estate. They stand on the federation's ground, not among this town's commons.
          </SectionHead>
          <div className="cards">{federation.map((s) => <ServiceCard key={s.id} s={s} />)}</div>
        </section>
      )}

      {apps.length > 0 && (
        <section>
          <SectionHead eyebrow="Built on the town" title="Applications">
            Things people use on the town's identity and names, deployed from their own repositories.
          </SectionHead>
          <div className="cards">{apps.map((s) => <ServiceCard key={s.id} s={s} />)}</div>
        </section>
      )}

      <section className="three">
        <div><h3>A listing is a fact</h3><p>The registry says an agent exists and what it offers. It never says you may use it.</p></div>
        <div><h3>Resolved from the chain</h3><p>A name, a card, an endpoint: each is read from the chain, not trusted from a directory.</p></div>
        <div><h3>Authority stays home</h3><p>What an agent may do for you is a delegation it signs, checked on chain. <Link href="/operations">How the town is run →</Link></p></div>
      </section>
    </>
  );
}
