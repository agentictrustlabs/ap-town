import { describe, expect, it } from 'vitest';
import { peersOf } from '../worker/peers';
import type { TownManifest } from '@ap-town/town-model';

// A town made as data (AP Studio) is not compiled into this build: its own record names its root's naming service
// (`chain.namesRoot`), and a root made as data names the tables it asks (`chain.namesTables`). Spec 440 §C1, 430 §3.2a.
const town = (chain: Partial<TownManifest['chain']>, id = 'front-range-town'): TownManifest =>
  ({ town: id, status: 'live', chain: { id: 3432062, generation: '5', rpc: 'https://rpc.example', deployment: 'x', ...chain }, estates: [], services: [] }) as unknown as TownManifest;

describe('peers from data', () => {
  const commons = { town: 'ap-commons', chainId: 3431798, host: 'commons-names.example.dev' };

  it('a town rooted at a data town knows its root, and asks it by binding when it has one', async () => {
    const seen: string[] = [];
    const peers = peersOf(town({ namesRootedAt: 'ap-commons', namesRoot: commons }), {
      PEER_AP_COMMONS: { fetch: async (r: Request) => { seen.push(r.url); return Response.json({ ok: 1 }); } },
    });
    const root = peers.find((p) => p.town === 'ap-commons');
    expect(root).toMatchObject({ town: 'ap-commons', chainId: 3431798, host: 'commons-names.example.dev' });
    expect(root?.manifest).toBeUndefined();
    expect(await root!.get('/name/alice.me')).toEqual({ ok: true, data: { ok: 1 } });
    expect(seen).toEqual(['https://commons-names.example.dev/api/name/alice.me']);
  });

  it('a root made as data asks the tables it names, and never itself', () => {
    const peers = peersOf(town({ namesTables: [{ town: 'front-range-town', chainId: 3432062, host: 'n.example.dev' }, { ...commons }] }, 'ap-commons'), {});
    expect(peers.filter((p) => !p.manifest).map((p) => p.town)).toEqual(['front-range-town']);
  });

  it('an answer it cannot get is "could not be asked", never free', async () => {
    const peers = peersOf(town({ namesRootedAt: 'ap-commons', namesRoot: commons }), {
      PEER_AP_COMMONS: { fetch: async () => new Response('no', { status: 503 }) },
    });
    const r = await peers.find((p) => p.town === 'ap-commons')!.get('/name/alice.me');
    expect(r.ok).toBe(false);
  });
});
