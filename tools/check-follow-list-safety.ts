/**
 * Follow must never publish a kind 3 built from a list it could not read.
 * Relays are faked in-process; nothing here touches the network.
 */
import assert from 'node:assert/strict';
import { schnorr } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/curves/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { EventTemplate, NostrEvent, SignetSession } from 'signet-login';

const { followUser, FOLLOW_LIST_UNREADABLE } = await import('../src/social.js');

const key = schnorr.utils.randomSecretKey();
const pubkey = bytesToHex(schnorr.getPublicKey(key));
const target = 'd'.repeat(64);

function sign(input: EventTemplate & { created_at?: number }, sk = key): NostrEvent {
  const pk = bytesToHex(schnorr.getPublicKey(sk));
  const created_at = input.created_at ?? 1_700_000_000;
  const hash = sha256(new TextEncoder().encode(JSON.stringify([0, pk, created_at, input.kind, input.tags, input.content])));
  return { kind: input.kind, content: input.content, tags: input.tags, created_at, pubkey: pk, id: bytesToHex(hash), sig: bytesToHex(schnorr.sign(hash, sk)) };
}

let signCalls = 0;
const signed: NostrEvent[] = [];
const session = {
  pubkey, method: 'bunker',
  authEvent: { pubkey, id: '', sig: '', kind: 21236, created_at: 1, tags: [], content: '' },
  signer: {
    pubkey, method: 'bunker', capabilities: { canSignEvents: true, hasNip44: false },
    async close() {},
    async signEvent(input: EventTemplate): Promise<NostrEvent> { signCalls++; const e = sign(input); signed.push(e); return e; },
  },
} as unknown as SignetSession;

type Mode = 'silent' | 'error' | 'closed-auth' | 'eose-empty' | 'event' | 'silent-read';
const modes = new Map<string, Mode>();
const stored = new Map<string, NostrEvent>();
let eventFrames = 0;
let sockets = 0;

class FakeWebSocket {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) {
    sockets++;
    setTimeout(() => {
      if (modes.get(url) === 'error') { this.onerror?.(); this.onclose?.(); return; }
      this.onopen?.();
    }, 0);
  }
  send(raw: string): void {
    const msg = JSON.parse(raw) as unknown[];
    const mode = modes.get(this.url);
    const reply = (m: unknown[]): void => { setTimeout(() => this.onmessage?.({ data: JSON.stringify(m) }), 0); };
    if (msg[0] === 'EVENT') {
      eventFrames++;
      reply(['OK', (msg[1] as NostrEvent).id, true, '']);
    } else if (msg[0] === 'REQ') {
      if (mode === 'closed-auth') reply(['CLOSED', msg[1], 'auth-required: this relay requires authentication']);
      else if (mode === 'eose-empty') reply(['EOSE', msg[1]]);
      else if (mode === 'event') {
        const e = stored.get(this.url);
        if (e) reply(['EVENT', msg[1], e]);
        reply(['EOSE', msg[1]]);
      }
      // silent and silent-read never answer the query
    }
  }
  close(): void { /* nothing to tear down */ }
}
Object.assign(globalThis, { WebSocket: FakeWebSocket });

function reset(): void {
  modes.clear(); stored.clear();
  signCalls = 0; signed.length = 0; eventFrames = 0; sockets = 0;
}
const run = (relays: string[]) => followUser(session, target, relays, { queryTimeoutMs: 60 });

// (a) every relay times out or errors
reset();
modes.set('wss://a.test', 'silent'); modes.set('wss://b.test', 'error'); modes.set('wss://c.test', 'silent');
let res = await run(['wss://a.test', 'wss://b.test', 'wss://c.test']);
assert.equal(res.status, 'unreadable');
assert.equal(res.status === 'unreadable' && res.message, FOLLOW_LIST_UNREADABLE);
assert.equal(signCalls, 0, 'nothing may be signed when the list is unreadable');
assert.equal(eventFrames, 0, 'nothing may be published when the list is unreadable');
console.log('PASS timeouts and socket errors on every relay: nothing signed or published, failure reported');

// (b) CLOSED auth-required from every relay is not an answer
reset();
modes.set('wss://a.test', 'closed-auth'); modes.set('wss://b.test', 'closed-auth');
res = await run(['wss://a.test', 'wss://b.test']);
assert.equal(res.status, 'unreadable');
assert.equal(signCalls, 0);
assert.equal(eventFrames, 0);
console.log('PASS CLOSED auth-required from every relay is unknown: nothing published');

// CLOSED plus timeouts is still unknown
reset();
modes.set('wss://a.test', 'closed-auth'); modes.set('wss://b.test', 'silent');
res = await run(['wss://a.test', 'wss://b.test']);
assert.equal(res.status, 'unreadable');
assert.equal(signCalls + eventFrames, 0);
console.log('PASS CLOSED mixed with timeouts is unknown');

// (c) found: other tags and content preserved, new p tag appended
reset();
const legacyContent = '{"wss://relay.example":{"read":true,"write":true}}';
const existingTags = [['p', 'a'.repeat(64), 'wss://hint.example', 'petname'], ['t', 'nostr'], ['p', 'b'.repeat(64)], ['relay', 'wss://x.example']];
const older = sign({ kind: 3, content: 'old', tags: [['p', 'c'.repeat(64)]], created_at: 1_600_000_000 });
const newer = sign({ kind: 3, content: legacyContent, tags: existingTags, created_at: 1_700_000_500 });
modes.set('wss://a.test', 'event'); stored.set('wss://a.test', older);
modes.set('wss://b.test', 'event'); stored.set('wss://b.test', newer);
modes.set('wss://c.test', 'silent-read');
res = await run(['wss://a.test', 'wss://b.test', 'wss://c.test']);
assert.equal(res.status, 'followed');
assert.equal(signed.length, 1);
assert.equal(signed[0].kind, 3);
assert.equal(signed[0].content, legacyContent);
assert.deepEqual(signed[0].tags, [...existingTags, ['p', target]]);
assert(eventFrames >= 1);
console.log('PASS found: latest list kept exactly, new p tag appended');

// found and already following: short-circuit, nothing signed
reset();
const following = sign({ kind: 3, content: '', tags: [['p', target]] });
modes.set('wss://a.test', 'event'); stored.set('wss://a.test', following);
res = await run(['wss://a.test']);
assert.equal(res.status, 'already');
assert.equal(signCalls + eventFrames, 0);
console.log('PASS already following short-circuits without signing');

// a forged or foreign list is ignored, so it is never republished
reset();
const other = schnorr.utils.randomSecretKey();
const foreign = sign({ kind: 3, content: '', tags: [['p', 'e'.repeat(64)]] }, other);
const tampered = { ...newer, content: 'tampered' };
modes.set('wss://a.test', 'event'); stored.set('wss://a.test', foreign);
modes.set('wss://b.test', 'event'); stored.set('wss://b.test', tampered);
res = await run(['wss://a.test', 'wss://b.test']);
assert.equal(res.status, 'followed', 'both relays completed with EOSE and no valid event');
assert.deepEqual(signed[0].tags, [['p', target]]);
console.log('PASS events from another author or with a bad id/signature are ignored');

// (d) two relays EOSE with no event, no failures, one refusing: new list created
reset();
modes.set('wss://a.test', 'eose-empty'); modes.set('wss://b.test', 'eose-empty'); modes.set('wss://c.test', 'closed-auth');
res = await run(['wss://a.test', 'wss://b.test', 'wss://c.test']);
assert.equal(res.status, 'followed');
assert.equal(signed.length, 1);
assert.equal(signed[0].content, '');
assert.deepEqual(signed[0].tags, [['p', target]]);
assert(eventFrames >= 1);
console.log('PASS confirmed absent (2 EOSE, 1 CLOSED ignored): a new list is created with just this follow');

// one EOSE-empty plus a timeout is not enough
reset();
modes.set('wss://a.test', 'eose-empty'); modes.set('wss://b.test', 'silent');
res = await run(['wss://a.test', 'wss://b.test']);
assert.equal(res.status, 'unreadable');
assert.equal(signCalls + eventFrames, 0);
console.log('PASS EOSE-empty plus a timeout is unknown: nothing published');

// two EOSE-empty are overruled by a relay that errored
reset();
modes.set('wss://a.test', 'eose-empty'); modes.set('wss://b.test', 'eose-empty'); modes.set('wss://c.test', 'error');
res = await run(['wss://a.test', 'wss://b.test', 'wss://c.test']);
assert.equal(res.status, 'unreadable');
assert.equal(signCalls + eventFrames, 0);
console.log('PASS two EOSE-empty plus a socket error is unknown');

// a single EOSE-empty with the rest refusing is not enough
reset();
modes.set('wss://a.test', 'eose-empty'); modes.set('wss://b.test', 'closed-auth'); modes.set('wss://c.test', 'closed-auth');
res = await run(['wss://a.test', 'wss://b.test', 'wss://c.test']);
assert.equal(res.status, 'unreadable');
assert.equal(signCalls + eventFrames, 0);
console.log('PASS a lone EOSE-empty with the others CLOSED is unknown');

// found still wins over failures
reset();
modes.set('wss://a.test', 'event'); stored.set('wss://a.test', newer);
modes.set('wss://b.test', 'silent'); modes.set('wss://c.test', 'closed-auth');
res = await run(['wss://a.test', 'wss://b.test', 'wss://c.test']);
assert.equal(res.status, 'followed');
assert.deepEqual(signed[0].tags, [...existingTags, ['p', target]]);
console.log('PASS found still wins when other relays time out or refuse');

// a relay that no longer answers is dropped from saved settings, or it would
// keep every read of a player without a list "unknown" for good
{
  const store = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  store.set('pallasite:relays:v2', JSON.stringify({
    known: ['wss://relay.nostr.band/', 'wss://nos.lol', 'wss://custom.example'],
    active: ['wss://relay.nostr.band', 'wss://custom.example'],
  }));
  const { getActiveRelays, getKnownRelays } = await import('../src/relays.js');
  assert.deepEqual([...getActiveRelays()], ['wss://custom.example']);
  assert(!getKnownRelays().some(u => u.includes('nostr.band')));
  assert(getKnownRelays().includes('wss://custom.example'));
  console.log('PASS a retired relay is dropped from saved relay settings');
}

assert(sockets > 0);
console.log('All follow-list safety checks passed');
