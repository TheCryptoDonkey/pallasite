/**
 * Nostr social actions — follow (NIP-02), share (kind 1), endorse (NIP-85).
 *
 * All three are signed by the active SignetSession and published to the same
 * relay set. Follow fetches the player's existing kind 3 first so we append
 * rather than overwrite, and refuses to publish when it cannot read it. Endorse uses kind 30382 per nostr-veil's NIP-85
 * builder convention.
 */

import type { SignetSession, NostrEvent } from 'signet-login';
import { schnorr } from '@noble/curves/secp256k1.js';
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { getActiveRelays } from './relays.js';

export interface PublishResult {
  event: NostrEvent;
  publishedTo: string[];
  failed: string[];
}

// ── Relay primitives ─────────────────────────────────────────────────────────

function publishToRelay(url: string, event: NostrEvent, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error('relay-timeout'));
    }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify(['EVENT', event]));
    ws.onmessage = ev => {
      try {
        const msg: unknown = JSON.parse(typeof ev.data === 'string' ? ev.data : '');
        if (Array.isArray(msg) && msg[0] === 'OK' && msg[1] === event.id) {
          clearTimeout(timer);
          try { ws.close(); } catch { /* ignore */ }
          if (msg[2] === true) resolve();
          else reject(new Error(typeof msg[3] === 'string' ? msg[3] : 'rejected'));
        }
      } catch { /* ignore parse errors */ }
    };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('relay-error')); };
  });
}

async function publishAll(event: NostrEvent, relays: readonly string[]): Promise<PublishResult> {
  const publishedTo: string[] = [];
  const failed: string[] = [];
  await Promise.all(relays.map(url => publishToRelay(url, event).then(
    () => publishedTo.push(url),
    () => failed.push(url),
  )));
  return { event, publishedTo, failed };
}

/**
 * What one relay told us about a query.
 *
 *   found    a valid matching event arrived (the latest one is returned)
 *   absent   the relay completed the query with EOSE and sent no matching event
 *   unknown  no answer: timeout, socket error or close, CLOSED (including
 *            auth-required), or only malformed events
 *
 * A relay that sends CLOSED has refused the question, not answered it, so it
 * never counts as `absent`.
 */
export type RelayRead =
  | { status: 'found'; event: NostrEvent }
  | { status: 'absent' }
  | { status: 'unknown' };

/** Verify id and signature so a relay cannot hand us a forged list to republish. */
function isValidEvent(e: unknown, filter: { kinds?: number[]; authors?: string[] }): e is NostrEvent {
  if (!e || typeof e !== 'object') return false;
  const ev = e as Partial<NostrEvent>;
  if (typeof ev.id !== 'string' || typeof ev.pubkey !== 'string' || typeof ev.sig !== 'string') return false;
  if (typeof ev.kind !== 'number' || typeof ev.created_at !== 'number' || typeof ev.content !== 'string') return false;
  if (!Array.isArray(ev.tags) || !ev.tags.every(t => Array.isArray(t) && t.every(x => typeof x === 'string'))) return false;
  if (filter.kinds && !filter.kinds.includes(ev.kind)) return false;
  if (filter.authors && !filter.authors.includes(ev.pubkey)) return false;
  try {
    const hash = sha256(new TextEncoder().encode(JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content])));
    if (bytesToHex(hash) !== ev.id) return false;
    return schnorr.verify(hexToBytes(ev.sig), hash, hexToBytes(ev.pubkey));
  } catch {
    return false;
  }
}

/** Ask one relay for the latest event matching a filter. Never rejects. */
function queryLatest(url: string, filter: { kinds?: number[]; authors?: string[]; limit?: number }, timeoutMs = 4000): Promise<RelayRead> {
  return new Promise((resolve) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      resolve({ status: 'unknown' });
      return;
    }
    const subId = 'q' + Math.random().toString(36).slice(2, 10);
    let latest: NostrEvent | null = null;
    let done = false;
    // An event we already hold is a real answer even if EOSE never arrives;
    // without one, silence is unknown rather than absent.
    const finish = (eose: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      if (latest) resolve({ status: 'found', event: latest });
      else resolve({ status: eose ? 'absent' : 'unknown' });
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify(['REQ', subId, filter]));
    ws.onmessage = ev => {
      try {
        const msg: unknown = JSON.parse(typeof ev.data === 'string' ? ev.data : '');
        if (!Array.isArray(msg) || msg[1] !== subId) return;
        if (msg[0] === 'EVENT') {
          if (isValidEvent(msg[2], filter) && (!latest || msg[2].created_at > latest.created_at)) latest = msg[2];
        } else if (msg[0] === 'EOSE') {
          finish(true);
        } else if (msg[0] === 'CLOSED') {
          finish(false);
        }
      } catch { /* ignore */ }
    };
    ws.onerror = () => finish(false);
    ws.onclose = () => finish(false);
  });
}

/**
 * Query every relay and combine the answers. `found` wins (latest event);
 * otherwise `absent` needs at least one relay to have answered with EOSE;
 * otherwise the outcome is `unknown` and callers must not treat it as empty.
 */
async function fetchLatestFromAny(
  filter: { kinds?: number[]; authors?: string[]; limit?: number },
  relays: readonly string[],
  timeoutMs?: number,
): Promise<RelayRead> {
  const results = await Promise.all(relays.map(r => queryLatest(r, filter, timeoutMs)));
  let latest: NostrEvent | null = null;
  let anyAbsent = false;
  for (const r of results) {
    if (r.status === 'found' && (!latest || r.event.created_at > latest.created_at)) latest = r.event;
    else if (r.status === 'absent') anyAbsent = true;
  }
  if (latest) return { status: 'found', event: latest };
  return { status: anyAbsent ? 'absent' : 'unknown' };
}

// ── Follow (NIP-02 kind 3) ───────────────────────────────────────────────────

export const FOLLOW_LIST_UNREADABLE =
  "Couldn't read your follow list, so nothing was changed. Try again.";

export type FollowResult =
  | { status: 'unreadable'; message: string }
  | (PublishResult & { status: 'followed' | 'already'; alreadyFollowing: boolean });

/**
 * Append `targetPubkey` to the player's contact list and re-publish kind 3.
 *
 * Kind 3 replaces the whole list, so we only sign when we know what it holds:
 *   - found: append to the latest list, keeping every other tag and the
 *     content string (often legacy relay JSON) exactly as they were.
 *   - confirmed absent (a relay answered EOSE with no kind 3): start a fresh
 *     list with just this entry.
 *   - unknown (timeouts, socket errors, CLOSED/auth-required): sign and
 *     publish nothing, so a failed read can never wipe the real list.
 */
export async function followUser(
  session: SignetSession,
  targetPubkey: string,
  relays: readonly string[] = getActiveRelays(),
  opts: { queryTimeoutMs?: number } = {},
): Promise<FollowResult> {
  const read = await fetchLatestFromAny(
    { kinds: [3], authors: [session.pubkey], limit: 1 },
    relays,
    opts.queryTimeoutMs,
  );
  if (read.status === 'unknown') {
    return { status: 'unreadable', message: FOLLOW_LIST_UNREADABLE };
  }

  let tags: string[][] = [];
  let content = '';
  if (read.status === 'found') {
    const existing = read.event;
    tags = existing.tags.map(t => [...t]);
    content = existing.content;
    const alreadyFollowing = tags.some(t => t[0] === 'p' && t[1] === targetPubkey);
    if (alreadyFollowing) {
      return { event: existing, publishedTo: [], failed: [], alreadyFollowing: true, status: 'already' };
    }
  }
  tags.push(['p', targetPubkey]);

  const signed = await session.signer.signEvent({ kind: 3, content, tags });
  const result = await publishAll(signed, relays);
  return { ...result, alreadyFollowing: false, status: 'followed' };
}

// ── Share (kind 1 note) ──────────────────────────────────────────────────────

export async function shareCompletion(
  session: SignetSession,
  data: { score: number; sats: number; wave: number; runTimeSec: number },
  relays: readonly string[] = getActiveRelays(),
): Promise<PublishResult> {
  const min = Math.floor(data.runTimeSec / 60);
  const sec = data.runTimeSec % 60;
  const timeStr = `${min}:${sec.toString().padStart(2, '0')}`;
  const isComplete = data.wave >= 25;

  const headline = isComplete
    ? `Pallasite — completed all 24 specimens + Event Horizon in ${timeStr}.`
    : `Pallasite — wave ${data.wave}, score ${data.score.toLocaleString()}, ${data.sats} sats in ${timeStr}.`;

  const body = `${headline}\n\nShoot rocks. Stack sats.\n\n#pallasite`;

  const signed = await session.signer.signEvent({
    kind: 1,
    content: body,
    tags: [
      ['t', 'pallasite'],
      ['t', 'arcade'],
      ['t', 'lightning'],
      ['t', 'nostr'],
    ],
  });
  return publishAll(signed, relays);
}

// ── Endorse (NIP-85 kind 30382 user assertion) ───────────────────────────────

/**
 * Publish a NIP-85 user assertion endorsing `subjectPubkey`.
 *
 * Tag layout matches nostr-veil's `buildUserAssertion`: d-tag and p-tag both
 * point to the subject pubkey, plus metric tags. The signer is the provider.
 *
 * @param rank 0-100 score; mapped from player's furthest wave reached
 * @param endorsementContext free-form tag describing why (e.g. 'pallasite-complete')
 */
export async function endorseSubject(
  session: SignetSession,
  subjectPubkey: string,
  rank: number,
  endorsementContext: string,
  relays: readonly string[] = getActiveRelays(),
): Promise<PublishResult> {
  const clampedRank = Math.max(0, Math.min(100, Math.round(rank)));
  const signed = await session.signer.signEvent({
    kind: 30382,
    content: '',
    tags: [
      ['d', subjectPubkey],
      ['p', subjectPubkey],
      ['rank', clampedRank.toString()],
      ['context', endorsementContext],
      ['t', 'pallasite'],
    ],
  });
  return publishAll(signed, relays);
}

/**
 * Convert the player's furthest wave reached into a rank score 0-100.
 * Reaching wave 25 (boss) caps at 100; lower waves scale linearly.
 */
export function rankFromWave(wave: number): number {
  if (wave >= 25) return 100;
  if (wave <= 0) return 0;
  return Math.round((wave / 25) * 95);  // 95 max if not completed; full 100 only on completion
}
