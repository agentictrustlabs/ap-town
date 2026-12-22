import { describe as d, expect, it } from 'vitest';
import { TOWNS } from '@ap-town/town-model';
import worker, { answer, api, cardFor, publicOrigin, claimedByTown, intentOf, type RosterRead } from '../worker/index';
import toml from '../wrangler.toml?raw';
import type { MessageV1 } from '@agenticprimitives/a2a/standard';

const town = TOWNS.faithchain!;
// THE SECOND TOWN, because the second ESTATE lives there now. `impact-agent` left faithchain on
// 2026-10-14, so every case that needs a town with a different estate in it asks hopenet — asking
// faithchain for an estate it no longer has tests the error path while claiming to test the happy one.
const town2 = TOWNS.hopenet!;
const msg = (parts: MessageV1['parts']): MessageV1 => ({ messageId: 'm', role: 'ROLE_USER', parts });
const up = async () => ({ status: 200 });

d('town agent', () => {
  it('the card is A2A 1.0 with a JSONRPC interface and two skills', () => {
    const c = cardFor(town, 'https://town.example');
    expect(c.supportedInterfaces[0]).toEqual({ url: 'https://town.example/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' });
    expect(c.skills.map((s) => s.id)).toContain('town.describe');
  });

  it('reads intent from a data part, then from text, else describes the town', () => {
    expect(intentOf(msg([{ data: { skill: 'town.service', id: 'skills' } }]), town)).toEqual({ skill: 'town.service', id: 'skills' });
    expect(intentOf(msg([{ data: { skill: 'town.service', id: 'nope' } }]), town)).toEqual({ skill: 'unknown-service', id: 'nope' });
    expect(intentOf(msg([{ text: 'is the chain gateway up?' }]), town)).toEqual({ skill: 'town.service', id: 'chain-gateway' });
    expect(intentOf(msg([{ text: 'what is here?' }]), town)).toEqual({ skill: 'town.describe' });
  });

  it('every service view carries the three signals and says listing is not permission', async () => {
    const parts = await answer(town, msg([{ text: 'what is here?' }]), up, null);
    const data = parts[1]!.data as { services: Array<{ signals: Record<string, unknown>; authorized: string }> };
    expect(data.services.length).toBe(town.services.length);
    for (const s of data.services) {
      expect(Object.keys(s.signals).filter((k) => !k.endsWith('Detail')).sort()).toEqual(['compatible', 'healthy', 'listed']);
      expect(s.authorized).toMatch(/does not grant/);
      expect(s.signals).not.toHaveProperty('authorized');
    }
  });

  it('a probe failure is "down" with its reason; a service without a probe is "unobserved"', async () => {
    const parts = await answer(town, msg([{ text: 'x' }]), async () => ({ error: 'TimeoutError' }), null);
    const services = (parts[1]!.data as { services: Array<{ id: string; signals: { healthy: string; healthDetail?: string } }> }).services;
    expect(services.find((s) => s.id === 'registry')!.signals).toMatchObject({ healthy: 'down', healthDetail: 'TimeoutError' });
    expect(services.find((s) => s.id === 'discovery-mcp')!.signals.healthy).toBe('unobserved');
  });
});

// ── THE ESTATE PAGE AND THE MCP CENSUS (spec 435 §4, §5) ──────────────────────────────────────────────────
// Both routes are read by pages that would look correct while saying the wrong thing, so what is tested here
// is the distinction they exist to keep: a registry that cannot be asked must not render as an empty town.
const OPS = 'ops-token-for-tests';
const envWith = (registry: { fetch(req: Request): Promise<Response> } | undefined, townId = 'faithchain') =>
  ({ TOWN: townId, PUBLIC_ORIGIN: 'https://town.example', TOWN_OPS_TOKEN: OPS, ASSETS: { fetch: async () => new Response('') }, ...(registry ? { REGISTRY: registry } : {}) }) as unknown as Parameters<typeof api>[2];

const rosterOf = (rows: unknown[]) => ({
  async fetch(req: Request) {
    if (new URL(req.url).pathname === '/roster') return new Response(JSON.stringify({ ok: true, returned: rows.length, truncated: false, rows }), { headers: { 'content-type': 'application/json' } });
    return new Response('{}', { headers: { 'content-type': 'application/json' } });
  },
});
const refusing = { async fetch() { return new Response('nope', { status: 502 }); } };

// The probe is INJECTED. A unit test that reaches the live hosts tests the internet, and a red run would then
// mean "a door was down", which is not what any assertion here is about.
// `api()` takes the path ALREADY stripped of its query, the way the fetch handler hands it over. Passing the
// whole thing matched no route and every assertion read `undefined`, which looks like a broken route.
// SIGNED IN BY DEFAULT. The town's reads are behind a sign-in (2026-10-13), so a caller with no credential is
// a 401 everywhere but the three public routes — which is a fact about the gate, tested below, and noise in
// every other assertion. These calls present the ops token unless a case is specifically about who is asking.
const call = async (pathWithQuery: string, registry?: { fetch(req: Request): Promise<Response> }, authorization: string | null = `Bearer ${OPS}`, t = town) => {
  const url = new URL(`https://town.example/api${pathWithQuery}`);
  const path = pathWithQuery.split('?')[0]!;
  const res = await api(path, url, envWith(registry, t.town), t, 'town.example', 'https://town.example', authorization, 'GET', up);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

d('Foundation release defaults (spec 458)', () => {
  it('ships no one-click sign-in, no operator addresses and no public demo handle', async () => {
    expect(/^\s*DEMO_CONNECT\s*=/m.test(toml)).toBe(false);
    for (const shipped of [town, town2]) {
      expect(shipped.operators).toEqual([]);
      const response = await call('/town', rosterOf([]), null, shipped);
      expect(response.status).toBe(200);
      expect(response.body).not.toHaveProperty('demoConnect');
    }
  });

  it('only offers explicitly configured visitor sign-in in a town without operators', async () => {
    const visitor = async (manifest: typeof town, handle: string, mode?: string) => {
      const env = { ...envWith(rosterOf([])), DEMO_CONNECT: handle, TOWN_DEPLOYMENT: mode };
      const response = await api('/town', new URL('https://town.example/api/town'), env, manifest,
        'town.example', 'https://town.example', null, 'GET', up);
      return response.json();
    };
    expect(await visitor(town, 'visitor')).not.toHaveProperty('demoConnect');
    expect(await visitor(town, 'visitor', 'production')).not.toHaveProperty('demoConnect');
    expect(await visitor(town, '  visitor ', 'development')).toHaveProperty('demoConnect', 'visitor');
    expect(await visitor(town, '  ', 'development')).not.toHaveProperty('demoConnect');
    const operators = [{ sa: '0x0000000000000000000000000000000000000001', label: 'Test' }];
    expect(await visitor({ ...town, operators }, 'visitor', 'development')).not.toHaveProperty('demoConnect');
  });
});

d('the estate page', () => {
  it('an estate the town does not know is a 404, not an empty estate', async () => {
    const r = await call('/estate/nowhere', rosterOf([]));
    expect(r.status).toBe(404);
    expect(String(r.body.error)).toMatch(/no estate "nowhere"/);
  });

  it('places agents by their own endpoints and says how each was placed', async () => {
    const r = await call('/estate/faithnet', rosterOf([
      { name: 'alice.me', smartAgent: '0xa1', kind: 'PersonAgent', a2aEndpoint: 'https://alice.faithnet.ai/api/a2a' },
      { name: 'x.svc', smartAgent: '0xb2', kind: 'ServiceAgent', a2aEndpoint: 'https://a2a.faithnet.io', mcpEndpoint: 'https://x.example/mcp' },
      { name: 'far.me', smartAgent: '0xc3', kind: 'PersonAgent', a2aEndpoint: 'https://imb-runtime.richardpedersen3.workers.dev' },
      { name: 'none.me', smartAgent: '0xd4', kind: 'PersonAgent' },
    ]));
    const agents = r.body.agents as { agents: Array<{ name: string; how: string }>; byKind: Record<string, number>; withMcp: number };
    expect(agents.agents.map((a) => [a.name, a.how])).toEqual([['alice.me', 'agent-zone'], ['x.svc', 'estate-a2a']]);
    expect(agents.byKind).toEqual({ person: 1, org: 0, service: 1, undeclared: 0 });
    expect(agents.withMcp).toBe(1);
  });

  it('an unreachable registry is said, and is NOT an estate with no agents', async () => {
    const r = await call('/estate/faithnet', refusing);
    expect(r.status).toBe(200);
    expect(r.body.agents).toHaveProperty('unavailable');
    expect(String((r.body.agents as { unavailable: string }).unavailable)).toMatch(/unknown rather than none/);
    // The estate's own declared facts still render: they come from the manifest, not from the registry.
    expect((r.body.mcpServers as unknown[]).length).toBe(2);
  });

  it('carries the estate’s MCP servers and its own declared facts', async () => {
    const r = await call('/estate/impact-agent', rosterOf([]), undefined, town2);
    const e = r.body.estate as { id: string; estateName: string; namingGate: string; agentZone?: string };
    expect(e.id).toBe('impact-agent');
    expect(e.estateName).toBe('imbnet.estate');
    // ITS OWN ZONE SINCE 2026-10-13 (`impact-agent.ai`). This asserted `undefined` while impact-agent was on
    // workers.dev; the estate page's job is to say what the manifest says, so it now names the zone.
    expect(e.agentZone).toBe('impact-agent.ai');
    expect((r.body.mcpServers as Array<{ id: string; estate: string }>).map((m) => m.id)).toEqual(['vault', 'home']);
    // The estate page probes the same doors the census does. Two pages disagreeing about one door — "answers"
    // on /mcp and "not probed" here — is worse than neither saying anything, and that is what shipped first.
    expect((r.body.mcpServers as Array<{ up: boolean | null }>).map((m) => m.up)).toEqual([true, true]);
  });
});

d('the MCP census', () => {
  it('lists the town’s and every estate’s, and probes only where a probe is declared', async () => {
    const r = await call('/mcp', rosterOf([]));
    const servers = r.body.servers as Array<{ id: string; scale: string; estate?: string; up: boolean | null; probe?: string }>;
    expect(servers.filter((m) => m.scale === 'town').map((m) => m.id).sort()).toEqual(['discovery-connector', 'discovery-mcp', 'people-groups', 'skills', 'town-mcp']);
    expect(servers.filter((m) => m.estate === 'faithnet').map((m) => m.id)).toEqual(['vault', 'home']);
    // A binding-only server has no door to knock on: `null`, never false, which would read as down.
    expect(servers.find((m) => m.id === 'town-mcp')!.up).toBeNull();
    for (const m of servers) if (!m.probe) expect(m.up).toBeNull();
    // And where a probe IS declared, the injected probe's answer is reported rather than invented.
    expect(servers.find((m) => m.id === 'discovery-connector')!.up).toBe(true);
  });

  it('lists only the agents whose own records name a door', async () => {
    const r = await call('/mcp', rosterOf([
      { name: 'a.svc', smartAgent: '0x1', mcpEndpoint: 'https://a.example/mcp', a2aEndpoint: 'https://a.faithnet.ai' },
      { name: 'b.me', smartAgent: '0x2', a2aEndpoint: 'https://b.faithnet.ai' },
    ]));
    const doors = r.body.agentDoors as { rows: Array<{ name: string; estate: string | null }>; read: number };
    expect(doors.rows.map((x) => x.name)).toEqual(['a.svc']);
    expect(doors.rows[0]!.estate).toBe('faithnet');
    expect(doors.read).toBe(2);
  });

  it('an unreachable registry leaves the agents unknown while the manifest half still answers', async () => {
    const r = await call('/mcp', refusing);
    expect(r.body.agentDoors).toHaveProperty('unavailable');
    expect((r.body.servers as unknown[]).length).toBeGreaterThan(0);
  });
});

// ── THE TOWN AGENT'S OWN SKILLS (spec 435 §7) ─────────────────────────────────────────────────────────────
const ROWS = [
  { name: 'alice.me', smartAgent: '0xa1', kind: 'PersonAgent', a2aEndpoint: 'https://alice.faithnet.ai/api/a2a' },
  { name: 'pg.svc', smartAgent: '0xb2', kind: 'ServiceAgent', a2aEndpoint: 'https://a2a.faithnet.io', mcpEndpoint: 'https://pg.example/mcp' },
  { name: 'far.me', smartAgent: '0xc3', kind: 'PersonAgent', a2aEndpoint: 'https://imb-runtime.richardpedersen3.workers.dev' },
];
const withRoster: { roster: RosterRead } = { roster: async () => ({ rows: ROWS, truncated: false }) };
const dataMsg = (data: Record<string, unknown>) => msg([{ data }]);
const partsOf = async (m: Parameters<typeof answer>[1], deps: { roster: RosterRead } = withRoster, t = town) => answer(t, m, up, null, deps);
const textOf = (ps: Awaited<ReturnType<typeof answer>>) => String(ps[0]!.text ?? '');
const dataOf = (ps: Awaited<ReturnType<typeof answer>>) => ps[1]!.data as Record<string, unknown>;

d('the card advertises the two new skills and not a third it cannot keep', () => {
  it('lists town.estate and town.mcp, and NOT town.standing', () => {
    const ids = cardFor(town, 'https://town.example').skills.map((s) => s.id);
    expect(ids).toEqual(['town.describe', 'town.service', 'town.estate', 'town.mcp']);
    // `town.standing` would report an attestation that does not exist yet (435 W1). A skill that can only
    // answer "none" is worse than no skill: a caller cannot tell it from a town where nobody has standing.
    expect(ids).not.toContain('town.standing');
  });
});

d('intentOf — the collisions decide the order', () => {
  it('a service whose own id ends in -mcp still reaches the service answer', () => {
    expect(intentOf(msg([{ text: 'is discovery-mcp up?' }]), town)).toEqual({ skill: 'town.service', id: 'discovery-mcp' });
    expect(intentOf(msg([{ text: 'what about town-mcp' }]), town)).toEqual({ skill: 'town.service', id: 'town-mcp' });
  });
  it('the word mcp reaches the census, and an estate beside it scopes rather than changes the question', () => {
    expect(intentOf(msg([{ text: 'which mcp servers are here?' }]), town)).toEqual({ skill: 'town.mcp' });
    expect(intentOf(msg([{ text: 'what mcp does faithnet run?' }]), town)).toEqual({ skill: 'town.mcp', estate: 'faithnet' });
  });
  it('an estate id on its own reaches the estate answer', () => {
    expect(intentOf(msg([{ text: 'tell me about impact-agent' }]), town2)).toEqual({ skill: 'town.estate', id: 'impact-agent' });
  });
  it('a data part wins, and names an estate this town does not have as unknown rather than guessing', () => {
    expect(intentOf(dataMsg({ skill: 'town.estate', id: 'impact-agent' }), town2)).toEqual({ skill: 'town.estate', id: 'impact-agent' });
    expect(intentOf(dataMsg({ skill: 'town.estate', id: 'nowhere' }), town)).toEqual({ skill: 'unknown-estate', id: 'nowhere' });
    expect(intentOf(dataMsg({ skill: 'town.mcp', id: 'faithnet' }), town)).toEqual({ skill: 'town.mcp', estate: 'faithnet' });
  });
});

d('town.estate answers from the manifest and the chain, and never promotes an inference', () => {
  it('places agents by their endpoints and says the placement is inferred', async () => {
    const ps = await partsOf(dataMsg({ skill: 'town.estate', id: 'faithnet' }));
    const v = dataOf(ps) as { agents: { agents: Array<{ name: string; how: string }>; byKind: Record<string, number>; read: number } };
    expect(v.agents.agents.map((a) => a.name)).toEqual(['alice.me', 'pg.svc']);
    expect(v.agents.read).toBe(3);
    expect(textOf(ps)).toMatch(/INFERRED from the agent's own on-chain endpoint/);
    expect(textOf(ps)).not.toMatch(/attested|verified member/i);
  });

  it('says what the estate may name and who holds its keys, and that none of it is permission', async () => {
    const t = textOf(await partsOf(dataMsg({ skill: 'town.estate', id: 'faithnet' })));
    expect(t).toMatch(/\.me/);
    expect(t).toMatch(/authorized by the gate 0x/);
    expect(t).toMatch(/a key is a delegate, never an identity/);
    expect(t).toMatch(/None of this says what anybody may do here/);
  });

  it('an estate with no zone of its own says so rather than omitting it', async () => {
    // impact-agent WAS this test's subject until it got `impact-agent.ai` (2026-10-13), and no estate of this town
    // is zoneless now. The behaviour under test is the WORDING — an absent zone is stated, not omitted — so
    // the subject is injected rather than the coverage dropped: deleting the case would have retired a
    // sentence nothing else asserts, on the day the only estate that produced it stopped producing it.
    const zoneless = { ...town2, estates: town2.estates.map((e) => (e.id === 'impact-agent' ? { ...e, agentZone: undefined } : e)) };
    const ps = await answer(zoneless, dataMsg({ skill: 'town.estate', id: 'impact-agent' }), up, null, withRoster);
    expect(textOf(ps)).toMatch(/serves no agent zone of its own/);
  });

  it('an estate WITH a zone of its own names it', async () => {
    expect(textOf(await partsOf(dataMsg({ skill: 'town.estate', id: 'impact-agent' }), withRoster, town2))).toMatch(/impact-agent\.ai/);
  });

  it('an unreachable registry leaves the agents unknown, never none', async () => {
    const ps = await partsOf(dataMsg({ skill: 'town.estate', id: 'faithnet' }), { roster: async () => null });
    expect(textOf(ps)).toMatch(/could not be read/);
    expect(textOf(ps)).not.toMatch(/No agent was placed/);
    expect(dataOf(ps).agents).toHaveProperty('unavailable');
  });

  it('refuses an estate this town does not have, and names the ones it does', async () => {
    expect(textOf(await partsOf(dataMsg({ skill: 'town.estate', id: 'nowhere' })))).toMatch(/not an estate of the .* town.*faithnet/);
  });
});

d('town.mcp says what is here, what is deliberately not, and that a door is not an invitation', () => {
  it('lists the town’s and the estates’ declared servers with their exposure', async () => {
    const ps = await partsOf(dataMsg({ skill: 'town.mcp' }));
    const v = dataOf(ps) as { servers: Array<{ id: string; scale: string }> };
    expect(v.servers.filter((m) => m.scale === 'town').map((m) => m.id).sort()).toEqual(['discovery-connector', 'discovery-mcp', 'people-groups', 'skills', 'town-mcp']);
    expect(v.servers.some((m) => m.scale === 'estate' && m.id === 'vault')).toBe(true);
    expect(textOf(ps)).toMatch(/no door — only a Worker bound to it can reach it/);
  });

  it('scopes to one estate when one was named', async () => {
    const v = dataOf(await partsOf(dataMsg({ skill: 'town.mcp', id: 'impact-agent' }), withRoster, town2)) as { estate: string; servers: Array<{ id: string }>; agentDoors: { rows: unknown[] } };
    expect(v.estate).toBe('impact-agent');
    expect(v.servers.map((m) => m.id)).toEqual(['vault', 'home']);
    expect(v.agentDoors.rows).toEqual([]);
  });

  it('names the agents whose own records carry a door, from the chain', async () => {
    const t = textOf(await partsOf(dataMsg({ skill: 'town.mcp' })));
    expect(t).toMatch(/pg\.svc at https:\/\/pg\.example\/mcp/);
  });

  it('states the two absences rather than leaving them to be read as none', async () => {
    const t = textOf(await partsOf(dataMsg({ skill: 'town.mcp' })));
    expect(t).toMatch(/ATTACHED is not here and cannot be/);
    expect(t).toMatch(/No tool lists/);
    expect(t).toMatch(/never a statement that you may use it/);
  });
});

d('the portal routes a question to whichever agent knows the answer', () => {
  it('claims every question that says mcp — no pulse record holds one such fact', () => {
    expect(claimedByTown('which mcp servers are here', town)).toEqual({ skill: 'town.mcp' });
    expect(claimedByTown('what MCP does faithnet run', town)).toEqual({ skill: 'town.mcp', estate: 'faithnet' });
  });

  it('DOES NOT claim a pulse question that happens to name an estate', () => {
    // The twin this router exists to get right: the estate names live in both agents' worlds, and these are
    // the context agent's questions. Claiming them would answer a shape question nobody asked.
    for (const q of ['how is faithnet doing this week', 'is anything broken in faithnet', 'how many runs failed in faithnet']) {
      expect(claimedByTown(q, town), q).toBeNull();
    }
    for (const q of ['what did impact-agent spend', 'how is impact-agent doing this week']) {
      expect(claimedByTown(q, town2), q).toBeNull();
    }
  });

  it('claims an estate question that asks about its shape', () => {
    for (const q of ['which agents are in faithnet', 'what name roots does faithnet have', 'who holds faithnet’s keys']) {
      expect(claimedByTown(q, town)?.skill, q).toBe('town.estate');
    }
    for (const q of ['who is in impact-agent', 'where does impact-agent live']) {
      expect(claimedByTown(q, town2)?.skill, q).toBe('town.estate');
    }
  });

  it('reads the keywords AROUND the estate name, never through it', () => {
    // `impact-agent` carries the word `agent`, which is one of the shape keywords. Before the fix, naming
    // the estate was enough to claim ANY question about it — the narrow claim became unconditional for one
    // estate because of how its operator spelled its id. Both halves are asserted: a pulse question that
    // names it is still not the town's, and a shape question that names it still is.
    expect(claimedByTown('what did impact-agent spend', town2)).toBeNull();
    expect(claimedByTown('how is impact-agent doing', town2)).toBeNull();
    expect(claimedByTown('which agents are in impact-agent', town2)?.skill).toBe('town.estate');
    expect(claimedByTown('what mcp does impact-agent run', town2)).toEqual({ skill: 'town.mcp', estate: 'impact-agent' });
  });

  it('claims nothing it was not asked', () => {
    for (const q of ['how is the town doing', 'how many people are named here', 'is the registry up']) {
      expect(claimedByTown(q, town), q).toBeNull();
    }
  });
});

d('what serves an endpoint (spec 437 I4)', () => {
  it('attributes an agent’s A2A door to its estate’s Worker, with the repository', async () => {
    const r = await call('/endpoint?url=https%3A%2F%2Falice.faithnet.ai%2Fapi%2Fa2a', rosterOf([]));
    const a = r.body.attribution as { how: string; worker: string; estate: string; repo: string };
    expect(a).toMatchObject({ how: 'estate-zone', worker: 'demo-a2a-faithnet', estate: 'faithnet', repo: 'agentictrustlabs/ap-home' });
    expect(r.body.source).toBe('https://github.com/agentictrustlabs/ap-home');
  });

  it('says UNATTRIBUTED, and reads nothing, for a host the manifest never declared', async () => {
    const r = await call('/endpoint?url=https%3A%2F%2Fdemo-gc-pg-staging.r-pedersen.workers.dev%2Fmcp', rosterOf([]));
    expect((r.body.attribution as { how: string }).how).toBe('unattributed');
    expect(r.body.reading).toBeNull();
    expect(r.body.source).toBeNull();
  });

  // Until 2026-10-13 this read answered a stranger with the attribution and withheld only the numbers. The town's
  // reads are behind a sign-in now, so the stranger's case is a refusal that NAMES what to do — and the shape that
  // withholds numbers without zeroing them still has to hold for a reader who is signed in but not an operator
  // (`readAsOperator`, covered in steward.test.ts where a credential can be minted).
  it('a stranger is told to connect, by name, and is never handed a zero instead', async () => {
    const r = await call('/endpoint?url=https%3A%2F%2Fmcp.faithnet.io', rosterOf([]), null);
    expect(r.status).toBe(401);
    expect(r.body).toMatchObject({ ok: false, error: 'connect' });
    expect(r.body.reading).toBeUndefined();
    expect(r.body.attribution).toBeUndefined();
  });

  it('answers the attribution and the numbers to a reader the town knows', async () => {
    const r = await call('/endpoint?url=https%3A%2F%2Fmcp.faithnet.io', rosterOf([]));
    expect(r.body.attribution).toMatchObject({ how: 'mcp-server', mcpServerId: 'vault', worker: 'demo-mcp-faithnet' });
  });

  it('the three public routes stay open, because closing them would lock the door from the inside', async () => {
    // /health is what every prober calls; /home-for is how a person finds WHERE to sign in; /town is what the
    // connect gate needs to offer a door at all. A gate whose key is inside the house is not a gate.
    for (const path of ['/health', '/home-for?name=alice.me', '/town']) {
      const r = await call(path, rosterOf([]), null);
      expect(r.status, `${path} must answer a stranger`).not.toBe(401);
    }
  });

  it('refuses an empty url rather than attributing nothing to nothing', async () => {
    expect((await call('/endpoint', rosterOf([]))).status).toBe(400);
  });

  it('a town service’s own host carries its app directory into the source link', async () => {
    const r = await call('/endpoint?url=https%3A%2F%2Fdiscovery-connector.faithnet.io', rosterOf([]));
    expect(r.body.source).toBe('https://github.com/agentictrustlabs/ap-town/tree/HEAD/apps/discovery-connector');
  });
});

d('/sso-logout (a Home sign-out passes through)', () => {
  const env = () => envWith(undefined) as unknown as Parameters<typeof worker.fetch>[1];

  it('the Worker answers it ahead of the built app', () => {
    expect(/^run_worker_first = .*"\/sso-logout"/m.test(toml)).toBe(true);
  });

  it("names this app's keys and returns to the town's Home only", async () => {
    const page = async (ret: string) => (await worker.fetch(new Request(`https://town.faithnet.io/sso-logout?return=${encodeURIComponent(ret)}`), env())).text();
    const good = await page('https://www.faithnet.me/logout');
    expect(good).toContain('location.replace("https://www.faithnet.me/logout")');
    expect(good).toContain('"ap-town.signed-out"');
    expect(good).toContain('["ap-town.home-session","ap-town.connecting"]');
    expect(await page('https://www.faithnet.me.evil.test/logout')).toContain('location.replace("/")');
  });
});

d('the public origin', () => {
  const withHosts = (hosts: string[]) => ({ ...town, services: town.services.map((s) => (s.id === 'town-agent' ? { ...s, hosts } : s)) });
  it('is the domain listed first in the stored manifest when the deploy-time host is listed after it', () => {
    expect(publicOrigin(withHosts(['commons.example.org', 't-town-agent.acct.workers.dev']), 'https://t-town-agent.acct.workers.dev/')).toBe('https://commons.example.org');
  });
  it('is PUBLIC_ORIGIN otherwise', () => {
    expect(publicOrigin(withHosts(['town.example']), 'https://town.example')).toBe('https://town.example');
    expect(publicOrigin(withHosts(['other.example', 'more.example']), 'https://town.example/')).toBe('https://town.example');
    expect(publicOrigin(withHosts([]), 'https://town.example')).toBe('https://town.example');
  });
});
