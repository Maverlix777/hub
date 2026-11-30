// AR-261130-06: negative-path tests for the side-effect-free Hub helpers.
// No network, fetch, credentials, timers or filesystem access. Hosts in endpoint strings are
// only parsed by `new URL`; nothing is ever requested.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { inspect } from 'node:util';

import { COLUMNS, columnForState, parseStatusSince, statusAgeLabel, parseBoard, countColumns, buildBoard } from '../src/board.js';
import { validatePayload, ADDRESSEES } from '../src/outbox.js';
import { validatePresence } from '../src/presence.js';
import { validPushEndpoint, validPushSubscription, validApnsToken, validPublicKey } from '../src/push.js';
import { projectTelemetry } from '../src/telemetry.js';
import { wellKnownResponse, expectedOrigins } from '../src/native-app.js';
import { ownerText } from '../src/messenger.js';
import { issueLabels } from '../src/issues-delivery.js';
import { bearerConfigured } from '../src/bearer.js';

const MB = 1024 * 1024;
const BIG = 'x'.repeat(MB);
const NO_DATA = 'нет данных';
const label = (value) => {
  const text = typeof value === 'string' ? JSON.stringify(value) : inspect(value, { depth: 1, breakLength: Infinity });
  return text.length > 90 ? `${text.slice(0, 90)}… (${text.length} chars)` : text;
};
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

// ---------- fixtures (synthetic, not real keys or tokens) ----------
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/synthetic-test-id';
const pointBytes = Buffer.alloc(65, 1); pointBytes[0] = 4;
const P256DH = pointBytes.toString('base64url');
const AUTH = Buffer.alloc(16, 2).toString('base64url');
const subscription = (over = {}) => ({ endpoint: ENDPOINT, keys: { p256dh: P256DH, auth: AUTH }, ...over });
// Same bytes as P256DH, but the unused trailing bits of the last character are non-zero.
const P256DH_NON_CANONICAL = P256DH.slice(0, -1) + B64URL[B64URL.indexOf(P256DH.at(-1)) + 1];

const UUID = '123e4567-e89b-42d3-a456-426614174000';
const message = (over = {}) => ({ idempotencyKey: UUID, kind: 'message', text: 'hello', ...over });
const TARGET = { sourcePath: 'tasks/board.md', taskId: 'AR-1', revision: 'a'.repeat(40) };
const answer = (over = {}) => ({ idempotencyKey: UUID, kind: 'answer', text: 'hello', target: { ...TARGET }, ...over });

const presence = (over = {}) => ({ owner: 'max', agent: 'claude', machine: 'host-1', state: 'working', ...over });

const NOW = Date.parse('2026-11-30T12:00:00Z');
const AS_OF = '2026-11-30T11:59:00Z';
const telemetry = (over = {}) => ({ telemetry: { schema_version: 1, producer: 'local-manager-telemetry', as_of: AS_OF,
  events: [], gemma: { results: [] }, gpu: { samples: [] }, ...over } });
const event = (over = {}, facts = {}) => ({ id: 'ev-1', stage: 'running', facts: { task_id: 'AR-1', turn_id: 't-1', at_utc: AS_OF, ...facts }, ...over });

// ================= push.js =================

test('validPushEndpoint: sanity — accepts the canonical fixture and the 2048-char boundary', () => {
  assert.equal(validPushEndpoint(ENDPOINT), true);
  const atLimit = 'https://fcm.googleapis.com/' + 'a'.repeat(2048 - 'https://fcm.googleapis.com/'.length);
  assert.equal(atLimit.length, 2048);
  assert.equal(validPushEndpoint(atLimit), true);
});

test('validPushEndpoint: rejects undefined/null/empty and wrong types', () => {
  for (const value of [undefined, null, '', 0, 42, NaN, true, [], [ENDPOINT], {}, { href: ENDPOINT }, new URL(ENDPOINT), Buffer.from(ENDPOINT)]) {
    assert.equal(validPushEndpoint(value), false, label(value));
  }
});

test('validPushEndpoint: rejects malformed and non-allowlisted URLs', () => {
  for (const value of [
    'not a url', '://', 'fcm.googleapis.com/fcm/send/x', '//fcm.googleapis.com/x',
    'http://fcm.googleapis.com/fcm/send/x', 'ftp://fcm.googleapis.com/x', 'javascript:alert(1)',
    'https://fcm.googleapis.com', 'https://fcm.googleapis.com/',
    'https://user:pw@fcm.googleapis.com/x', 'https://user@fcm.googleapis.com/x',
    'https://fcm.googleapis.com:8443/x', 'https://fcm.googleapis.com:443/x',
    'https://fcm.googleapis.com/x#frag',
    'https://FCM.googleapis.com/x', ' https://fcm.googleapis.com/x', 'https://fcm.googleapis.com/x\n',
    'https://fcm.googleapis.com.evil.example/x', 'https://evil.example/fcm.googleapis.com',
    'https://evilpush.apple.com/x', 'https://push.services.mozilla.com.evil.example/x',
    'https://evil.example/x', 'https://localhost/x', 'https://127.0.0.1/x',
  ]) {
    assert.equal(validPushEndpoint(value), false, label(value));
  }
});

test('validPushEndpoint: rejects oversized input (2049, 3000 chars, 1 MB)', () => {
  const base = 'https://fcm.googleapis.com/';
  for (const length of [2049, 3000, MB]) {
    const value = base + 'a'.repeat(length - base.length);
    assert.equal(value.length, length);
    assert.equal(validPushEndpoint(value), false, `${length} chars`);
  }
});

test('validPublicKey: sanity — accepts a canonical 65-byte uncompressed point', () => {
  assert.equal(validPublicKey(P256DH), true);
});

test('validPublicKey: rejects undefined/null/empty, wrong types, bad base64url and oversized input', () => {
  const firstByteNot4 = Buffer.alloc(65, 1).toString('base64url');
  for (const value of [
    undefined, null, '', 0, 65, true, [], [P256DH], {}, pointBytes,
    'not base64!!', P256DH + '=', P256DH.replace(/.$/, '+'), P256DH.replace(/.$/, '/'), ` ${P256DH}`, `${P256DH}\n`,
    firstByteNot4, P256DH_NON_CANONICAL,
    Buffer.alloc(64, 4).toString('base64url'), Buffer.alloc(66, 4).toString('base64url'),
    'A'.repeat(300), 'A'.repeat(MB),
  ]) {
    assert.equal(validPublicKey(value), false, label(value));
  }
});

test('validApnsToken: sanity — accepts 64 and 200 hex characters', () => {
  assert.equal(validApnsToken('a'.repeat(64)), true);
  assert.equal(validApnsToken('A1'.repeat(32)), true);
  assert.equal(validApnsToken('0'.repeat(200)), true);
});

test('validApnsToken: rejects undefined/null/empty, wrong types, non-hex and oversized tokens', () => {
  for (const value of [
    undefined, null, '', 0, 64, true, [], ['a'.repeat(64)], {}, Buffer.alloc(32),
    'a'.repeat(63), 'g'.repeat(64), 'z'.repeat(64), '0x' + 'a'.repeat(62),
    'a'.repeat(32) + ' ' + 'a'.repeat(31), 'a'.repeat(64) + '\n', ' ' + 'a'.repeat(64), 'a'.repeat(32) + '-' + 'a'.repeat(32),
    'a'.repeat(201), 'a'.repeat(300), 'a'.repeat(MB),
  ]) {
    assert.equal(validApnsToken(value), false, label(value));
  }
});

test('validPushSubscription: sanity — a complete subscription returns strict true', () => {
  assert.equal(validPushSubscription(subscription()), true);
});

test('validPushSubscription: regression — falsy input returns strict false, not undefined/null (AR-261129-26 defect)', () => {
  for (const value of [undefined, null, '', 0, NaN, false]) {
    assert.equal(validPushSubscription(value), false, label(value));
  }
  // Falsy `keys` used to leak through the `&&` chain as well.
  for (const keys of [undefined, null, '', 0, false]) {
    assert.equal(validPushSubscription({ endpoint: ENDPOINT, keys }), false, `keys=${label(keys)}`);
  }
});

test('validPushSubscription: rejects wrong types, malformed keys and oversized fields with strict false', () => {
  for (const value of [
    5, 'subscription', true, [], [subscription()], {}, { endpoint: ENDPOINT },
    subscription({ endpoint: undefined }), subscription({ endpoint: 'not a url' }), subscription({ endpoint: 'https://evil.example/x' }),
    subscription({ endpoint: 'https://fcm.googleapis.com/' + 'a'.repeat(3000) }),
    subscription({ keys: [] }), subscription({ keys: {} }), subscription({ keys: 'keys' }), subscription({ keys: 7 }),
    subscription({ keys: { p256dh: P256DH } }), subscription({ keys: { auth: AUTH } }),
    subscription({ keys: { p256dh: 5, auth: AUTH } }), subscription({ keys: { p256dh: [P256DH], auth: AUTH } }),
    subscription({ keys: { p256dh: P256DH, auth: {} } }), subscription({ keys: { p256dh: P256DH, auth: null } }),
    subscription({ keys: { p256dh: 'not base64!!', auth: AUTH } }),
    subscription({ keys: { p256dh: P256DH_NON_CANONICAL, auth: AUTH } }),
    subscription({ keys: { p256dh: Buffer.alloc(65, 1).toString('base64url'), auth: AUTH } }),
    subscription({ keys: { p256dh: P256DH, auth: Buffer.alloc(15, 2).toString('base64url') } }),
    subscription({ keys: { p256dh: P256DH, auth: Buffer.alloc(17, 2).toString('base64url') } }),
    subscription({ keys: { p256dh: P256DH, auth: AUTH + '=' } }),
    subscription({ keys: { p256dh: 'A'.repeat(MB), auth: AUTH } }),
    subscription({ keys: { p256dh: P256DH, auth: 'A'.repeat(300) } }),
  ]) {
    assert.equal(validPushSubscription(value), false, label(value));
  }
});

// ================= outbox.js =================

test('validatePayload: sanity — accepts a minimal message and a targeted answer', () => {
  assert.deepEqual(validatePayload(message()), { idempotencyKey: UUID, kind: 'message', text: 'hello', target: null });
  assert.deepEqual(validatePayload(answer()), { idempotencyKey: UUID, kind: 'answer', text: 'hello', target: TARGET });
  assert.equal(validatePayload(message({ text: 'y'.repeat(8000) })).text.length, 8000);
});

test('validatePayload: rejects undefined/null/empty and non-object input', () => {
  for (const value of [undefined, null, '', 0, 5, true, 'payload', JSON.stringify(message()), [], [message()], {}]) {
    assert.equal(validatePayload(value), null, label(value));
  }
});

test('validatePayload: rejects wrong-type and malformed fields', () => {
  for (const value of [
    message({ extra: 1 }),
    message({ idempotencyKey: undefined }), message({ idempotencyKey: null }), message({ idempotencyKey: '' }),
    message({ idempotencyKey: 5 }), message({ idempotencyKey: [UUID] }), message({ idempotencyKey: {} }),
    message({ idempotencyKey: 'not-a-uuid' }), message({ idempotencyKey: UUID.replaceAll('-', '') }),
    message({ idempotencyKey: `{${UUID}}` }), message({ idempotencyKey: `${UUID}0` }), message({ idempotencyKey: `${UUID}\n` }),
    message({ idempotencyKey: '123e4567-e89b-02d3-a456-426614174000' }), message({ idempotencyKey: '123e4567-e89b-42d3-c456-426614174000' }),
    message({ idempotencyKey: 'zzze4567-e89b-42d3-a456-426614174000' }),
    message({ kind: undefined }), message({ kind: '' }), message({ kind: 'other' }), message({ kind: 'MESSAGE' }),
    message({ kind: 5 }), message({ kind: ['message'] }),
    message({ text: undefined }), message({ text: null }), message({ text: '' }), message({ text: '   \n\t ' }),
    message({ text: 5 }), message({ text: ['hello'] }), message({ text: { toString: () => 'hello' } }),
    message({ text: 'nul\u0000byte' }), message({ text: 'esc\u001bseq' }), message({ text: 'del\u007f' }),
    message({ target: { ...TARGET } }),
    message({ addressee: 'root' }), message({ addressee: 'Claude' }), message({ addressee: ' claude' }), message({ addressee: 'claude\n' }),
    message({ addressee: '' }), message({ addressee: 5 }), message({ addressee: ['claude'] }), message({ addressee: {} }),
    message({ addressee: '__proto__' }), message({ addressee: 'constructor' }),
    answer({ addressee: 'claude' }), answer({ addressee: 'idea' }),
    message({ mode: 'chat' }), message({ mode: 'chat', addressee: 'idea' }),
    message({ mode: 'bogus', addressee: 'claude' }), message({ mode: 5, addressee: 'claude' }), message({ mode: ['chat'], addressee: 'claude' }),
    answer({ target: undefined }), answer({ target: null }), answer({ target: 'tasks/board.md' }), answer({ target: 5 }),
    answer({ target: [] }), answer({ target: [TARGET] }), answer({ target: {} }), answer({ target: { ...TARGET, extra: 1 } }),
    answer({ target: { ...TARGET, sourcePath: 5 } }), answer({ target: { ...TARGET, sourcePath: '' } }),
    answer({ target: { ...TARGET, sourcePath: 'a/../b.md' } }), answer({ target: { ...TARGET, sourcePath: './a.md' } }),
    answer({ target: { ...TARGET, sourcePath: '/abs.md' } }), answer({ target: { ...TARGET, sourcePath: 'a//b.md' } }),
    answer({ target: { ...TARGET, sourcePath: 'a/./b.md' } }), answer({ target: { ...TARGET, sourcePath: 'notes.txt' } }),
    answer({ target: { ...TARGET, sourcePath: 'a b.md' } }), answer({ target: { ...TARGET, sourcePath: 'a\\b.md' } }),
    answer({ target: { ...TARGET, taskId: 5 } }), answer({ target: { ...TARGET, taskId: '' } }),
    answer({ target: { ...TARGET, taskId: 'ar-1' } }), answer({ target: { ...TARGET, taskId: 'AR-' } }), answer({ target: { ...TARGET, taskId: 'AR-1; rm' } }),
    answer({ target: { ...TARGET, revision: 5 } }), answer({ target: { ...TARGET, revision: '' } }),
    answer({ target: { ...TARGET, revision: 'a'.repeat(39) } }), answer({ target: { ...TARGET, revision: 'a'.repeat(41) } }),
    answer({ target: { ...TARGET, revision: 'A'.repeat(40) } }), answer({ target: { ...TARGET, revision: 'g'.repeat(40) } }),
  ]) {
    assert.equal(validatePayload(value), null, label(value));
  }
});

test('validatePayload: rejects oversized text, path, task id and revision', () => {
  for (const value of [
    message({ text: 'y'.repeat(8001) }), message({ text: BIG }),
    message({ idempotencyKey: BIG }), message({ addressee: BIG }), message({ mode: BIG, addressee: 'claude' }),
    answer({ target: { ...TARGET, sourcePath: 'a'.repeat(298) + '.md' } }),
    answer({ target: { ...TARGET, sourcePath: 'a'.repeat(MB) + '.md' } }),
    answer({ target: { ...TARGET, taskId: 'AR-' + '1'.repeat(98) } }),
    answer({ target: { ...TARGET, revision: 'a'.repeat(MB) } }),
  ]) {
    assert.equal(validatePayload(value), null, label(value));
  }
});

test('ADDRESSEES: frozen allowlist; near-miss names are not accepted', () => {
  assert.equal(Object.isFrozen(ADDRESSEES), true);
  assert.throws(() => ADDRESSEES.push('root'), TypeError);
  assert.equal(ADDRESSEES.includes('root'), false);
  for (const name of ADDRESSEES) {
    assert.equal(validatePayload(message({ addressee: name }))?.addressee, name, name);
    for (const bad of [name.toUpperCase(), `${name} `, `${name}\u0000`, `${name},codex`, [name]]) {
      assert.equal(validatePayload(message({ addressee: bad })), null, label(bad));
    }
  }
});

// ================= presence.js =================

test('validatePresence: sanity — accepts a minimal body and boundary lengths', () => {
  assert.deepEqual(validatePresence(presence()), { owner: 'max', agent: 'claude', machine: 'host-1', state: 'working', card: null, note: null });
  assert.equal(validatePresence(presence({ card: 'c'.repeat(80), note: 'n'.repeat(200) })).note.length, 200);
});

test('validatePresence: rejects undefined/null/empty and non-object bodies', () => {
  for (const value of [undefined, null, '', 0, 5, true, 'presence', JSON.stringify(presence()), [], [presence()], {}]) {
    assert.equal(validatePresence(value), null, label(value));
  }
});

test('validatePresence: rejects wrong-type and malformed fields', () => {
  for (const value of [
    presence({ extra: 1 }), presence({ updated_at: 1 }),
    presence({ owner: undefined }), presence({ owner: null }), presence({ owner: '' }), presence({ owner: 5 }),
    presence({ owner: ['max'] }), presence({ owner: {} }), presence({ owner: 'Max' }), presence({ owner: 'max owner' }),
    presence({ owner: 'max\n' }), presence({ owner: '../max' }),
    presence({ agent: undefined }), presence({ agent: '' }), presence({ agent: 7 }), presence({ agent: 'claude!' }),
    presence({ machine: undefined }), presence({ machine: '' }), presence({ machine: 7 }), presence({ machine: 'host/1' }), presence({ machine: 'host 1' }),
    presence({ state: undefined }), presence({ state: '' }), presence({ state: 'sleeping' }), presence({ state: 'WORKING' }),
    presence({ state: 5 }), presence({ state: ['working'] }),
    presence({ card: 5 }), presence({ card: [] }), presence({ card: {} }), presence({ card: 'tab\there' }),
    presence({ note: 5 }), presence({ note: ['note'] }), presence({ note: 'line\nbreak' }), presence({ note: 'c1\u0085control' }),
  ]) {
    assert.equal(validatePresence(value), null, label(value));
  }
});

test('validatePresence: rejects oversized fields', () => {
  for (const value of [
    presence({ owner: 'a'.repeat(33) }), presence({ agent: 'a'.repeat(33) }), presence({ machine: 'a'.repeat(65) }),
    presence({ card: 'c'.repeat(81) }), presence({ note: 'n'.repeat(201) }),
    presence({ owner: 'a'.repeat(MB) }), presence({ state: BIG }), presence({ note: BIG }),
  ]) {
    assert.equal(validatePresence(value), null, label(value));
  }
});

// ================= telemetry.js =================

const assertUnknown = (result, reason, note) => {
  assert.equal(result.status, 'unknown', note);
  assert.equal(result.reason, reason, note);
  assert.equal(result.as_of, null, note);
  assert.deepEqual(result.events, [], note);
  assert.deepEqual(result.runs, [], note);
  assert.deepEqual(result.gpu, { status: 'unknown', samples: [] }, note);
};

test('projectTelemetry: sanity — an empty fresh document is available', () => {
  const result = projectTelemetry(telemetry(), NOW);
  assert.equal(result.status, 'available');
  assert.equal(result.reason, null);
});

test('projectTelemetry: undefined/null/empty and wrong-type documents become unknown(invalid) without throwing', () => {
  for (const value of [
    undefined, null, '', 0, 5, true, 'telemetry', [], {}, { telemetry: null }, { telemetry: '' }, { telemetry: 5 }, { telemetry: [] }, { telemetry: {} },
    telemetry({ schema_version: '1' }), telemetry({ schema_version: 2 }), telemetry({ schema_version: undefined }),
    telemetry({ producer: 'someone-else' }), telemetry({ producer: 5 }),
    telemetry({ events: undefined }), telemetry({ events: null }), telemetry({ events: {} }), telemetry({ events: 'events' }), telemetry({ events: 5 }),
    telemetry({ gemma: undefined }), telemetry({ gemma: null }), telemetry({ gemma: [] }), telemetry({ gemma: { results: {} } }), telemetry({ gemma: { results: 'x' } }),
    telemetry({ gpu: undefined }), telemetry({ gpu: null }), telemetry({ gpu: 5 }), telemetry({ gpu: { samples: {} } }),
  ]) {
    assertUnknown(projectTelemetry(value, NOW), 'invalid', label(value));
  }
});

test('projectTelemetry: malformed rows become unknown(invalid) without throwing', () => {
  for (const value of [
    telemetry({ events: [null] }), telemetry({ events: [undefined] }), telemetry({ events: [5] }), telemetry({ events: ['event'] }), telemetry({ events: [{}] }),
    telemetry({ events: [event({ id: undefined })] }), telemetry({ events: [event({ id: 5 })] }), telemetry({ events: [event({ id: ['ev-1'] })] }),
    telemetry({ events: [event({ id: '' })] }), telemetry({ events: [event({ id: '../secret' })] }), telemetry({ events: [event({ id: 'a..b' })] }),
    telemetry({ events: [event({ id: 'has space' })] }), telemetry({ events: [event({ id: 'C:path' })] }),
    telemetry({ events: [event({ id: 'ghp_synthetic' })] }), telemetry({ events: [event({ id: 'sk-synthetic' })] }),
    telemetry({ events: [event(), event({ stage: 'error' })] }),
    telemetry({ gemma: { results: [null] } }), telemetry({ gemma: { results: [{}] } }), telemetry({ gemma: { results: [{ run_id: 5, model: 5, created_at: 5 }] } }),
    telemetry({ gpu: { samples: [null] } }), telemetry({ gpu: { samples: [{}] } }), telemetry({ gpu: { samples: [{ device_id: 'gpu0', measured_at: 'yesterday' }] } }),
  ]) {
    assertUnknown(projectTelemetry(value, NOW), 'invalid', label(value));
  }
});

test('projectTelemetry: garbage, future and stale timestamps become unknown(stale)', () => {
  for (const asOf of [undefined, null, '', 0, NOW, [], {}, 'garbage', 'yesterday', '2026-11-30', '2026-11-30 11:59:00', '2026-11-30T11:59:00',
    '2026-13-45T99:99:99Z', '2026-11-30T12:00:01Z', '2026-11-30T11:44:59Z', '1970-01-01T00:00:00Z', BIG]) {
    assertUnknown(projectTelemetry(telemetry({ as_of: asOf }), NOW), 'stale', `as_of=${label(asOf)}`);
  }
  for (const now of [NaN, 'now', {}, -Infinity]) {
    assertUnknown(projectTelemetry(telemetry(), now), 'stale', `now=${label(now)}`);
  }
});

test('projectTelemetry: oversized collections and identifiers become unknown(invalid)', () => {
  const many = (count) => Array.from({ length: count }, (_, i) => event({ id: `ev-${i}` }));
  assert.equal(projectTelemetry(telemetry({ events: many(2000) }), NOW).status, 'available');
  for (const value of [
    telemetry({ events: many(2001) }),
    telemetry({ gemma: { results: Array.from({ length: 101 }, (_, i) => ({ run_id: `r-${i}`, created_at: AS_OF })) } }),
    telemetry({ gpu: { samples: Array.from({ length: 17 }, (_, i) => ({ device_id: `gpu${i}`, measured_at: AS_OF })) } }),
    telemetry({ events: [event({ id: 'a'.repeat(161) })] }),
    telemetry({ events: [event({ id: 'a'.repeat(MB) })] }),
  ]) {
    assertUnknown(projectTelemetry(value, NOW), 'invalid', label(value));
  }
});

test('projectTelemetry: wrong-type facts and metrics are nulled, never passed through', () => {
  const result = projectTelemetry(telemetry({
    events: [event({ stage: 'made-up-stage' }, { task_id: '../etc/passwd', turn_id: 5, at_utc: 'garbage' })],
    gemma: { results: [{ run_id: 'run-1', model: 'gemma4:12b', created_at: AS_OF, eval_count: '5', prompt_eval_count: 1.5,
      total_seconds: -1, load_seconds: Infinity, eval_seconds: NaN, prompt_eval_seconds: null, finish_reason: 'exploded' }] },
    gpu: { samples: [{ device_id: 'gpu0', measured_at: AS_OF, status: 'measured', utilization_percent: 150, memory_used_bytes: 1, memory_total_bytes: 2 },
      { device_id: 'gpu1', measured_at: AS_OF, status: 'measured', utilization_percent: '50', memory_used_bytes: -1, memory_total_bytes: 1.5 }] },
  }), NOW);
  assert.equal(result.status, 'available');
  assert.deepEqual(result.events, [{ id: 'ev-1', task_id: null, turn_id: null, observed_at: null, state: 'unknown', producer_claimed_verified: false }]);
  assert.deepEqual(result.runs, [{ run_id: 'run-1', model: 'gemma4:12b', created_at: AS_OF, status: 'unknown', eval_count: null,
    prompt_eval_count: null, total_seconds: null, load_seconds: null, eval_seconds: null, prompt_eval_seconds: null,
    tokens_per_second: null, finish_reason: null }]);
  assert.equal(result.gpu.status, 'unknown');
  for (const sample of result.gpu.samples) {
    assert.equal(sample.status, 'unknown');
    assert.equal(sample.utilization_percent, null);
    assert.equal(sample.memory_used_bytes, null);
    assert.equal(sample.memory_total_bytes, null);
  }
});

// ================= board.js =================

test('columnForState: undefined/null/empty, wrong types, garbage and oversized states map to null', () => {
  for (const value of [undefined, null, '', '   ', '`*_', 0, 42, NaN, true, [], {}, 'garbage', 'DONE!!', 'donee', 'un-done', 'ready?', '|', '\u0000',
    BIG, 'x'.repeat(16000) + ' done']) {
    assert.equal(columnForState(value), null, label(value));
  }
});

test('columnForState: wrong-type or oversized context text does not throw', () => {
  for (const text of [undefined, null, '', 0, 5, [], {}, BIG]) {
    assert.equal(columnForState('blocked', text), 'progress', label(text));
    assert.equal(columnForState('garbage', text), null, label(text));
  }
});

test('parseStatusSince: sanity — parses a valid date and date-time', () => {
  assert.equal(parseStatusSince('Review 2026-10-25'), '2026-10-25T00:00:00.000Z');
  assert.equal(parseStatusSince('2026-10-25 20:30 UTC'), '2026-10-25T20:30:00.000Z');
});

test('parseStatusSince: undefined/null/empty, wrong types, garbage dates and oversized text give an empty string', () => {
  for (const value of [undefined, null, '', 0, 20261025, NaN, true, [], {}, 'not a date', 'yesterday', '26-10-25', '2026/10/25', '2026-1-5',
    '2026-13-01', '2026-00-10', '2026-02-30', '2026-04-31', '2025-02-29', '2026-10-00', '2026-99-99', '0000-01-01',
    '2026-10-25T24:00', '2026-10-25T99:99', '2026-10-25 23:60', BIG, '1'.repeat(MB), '2026-'.repeat(100000)]) {
    assert.equal(parseStatusSince(value), '', label(value));
  }
});

test('statusAgeLabel: sanity — formats hours and days', () => {
  const since = '2026-11-30T00:00:00.000Z';
  const t = Date.parse(since);
  assert.equal(statusAgeLabel(since, t + 3 * 3600000), 'в статусе 3 ч');
  assert.equal(statusAgeLabel(since, new Date(t + 3 * 3600000)), 'в статусе 3 ч');
  assert.equal(statusAgeLabel(since, t + 72 * 3600000), 'в статусе 3 дн');
});

test('statusAgeLabel: undefined/null/empty, wrong types, garbage, future and oversized values give "нет данных"', () => {
  for (const value of [undefined, null, '', NaN, true, [], {}, 'garbage', 'yesterday', '2026-13-45', '2026-11-30T99:99:99Z', '2027-01-01T00:00:00.000Z', BIG]) {
    assert.equal(statusAgeLabel(value, NOW), NO_DATA, label(value));
  }
});

test('statusAgeLabel: regression — a non-finite clock gives "нет данных", not "в статусе NaN дн"', () => {
  for (const now of [NaN, Infinity, -Infinity, 'garbage', {}]) {
    assert.equal(statusAgeLabel('2026-11-30T00:00:00.000Z', now), NO_DATA, `now=${label(now)}`);
  }
});

test('parseBoard: undefined/null/empty, wrong-type and oversized text yield no cards and do not throw', () => {
  for (const value of [undefined, null, '', 0, 5, NaN, true, [], {}, 'garbage', '|', '||||', '| ID |', '|---|---|', '# Heading only', BIG, '|'.repeat(100000), '| x '.repeat(50000)]) {
    assert.deepEqual(parseBoard(value), { cards: [], unmapped: [] }, label(value));
  }
});

test('parseBoard: malformed tables are skipped or reported as unmapped, never thrown', () => {
  const head = '| ID | Task | State |\n|---|---|---|\n';
  assert.equal(parseBoard(head + '| AR-1 | Do it | Ready |').cards[0].column, 'planned');
  // Rows without a header, rows with a bad id and header-only tables produce nothing.
  assert.deepEqual(parseBoard('| AR-1 | Do it | Ready |'), { cards: [], unmapped: [] });
  assert.deepEqual(parseBoard(head), { cards: [], unmapped: [] });
  for (const id of ['../etc', '<script>', '123', 'AR', 'AR-', '-1', 'AR 1', '']) {
    assert.deepEqual(parseBoard(`${head}| ${id} | Do it | Ready |`), { cards: [], unmapped: [] }, label(id));
  }
  // An unknown state is reported, not silently mapped.
  const odd = parseBoard(head + '| AR-2 | Do it | Whatever |');
  assert.equal(odd.cards.length, 0);
  assert.equal(odd.unmapped.length, 1);
  assert.equal(odd.unmapped[0].column, null);
  // Missing cells, an unterminated code span and a 1 MB cell.
  for (const row of ['| AR-3 |', '| AR-4 | `oops | Ready |', `| AR-5 | ${BIG} | Ready |`, '| AR-6 | \\| | \\| |']) {
    const parsed = parseBoard(head + row);
    assert.equal(parsed.cards.length + parsed.unmapped.length, 1, label(row));
  }
  const big = parseBoard(`${head}| AR-5 | ${BIG} | Ready |`).cards[0];
  assert.equal(big.title.length, 240);
  assert.ok(big.description.length <= 16000);
});

test('parseBoard: regression — non-string text with the idea-document adapter does not throw', () => {
  const metadata = { kind: 'idea-document' };
  let parsed;
  assert.doesNotThrow(() => { parsed = parseBoard(['# Title'], 'ideas', metadata); });
  assert.equal(parsed.cards.length, 1);
  assert.equal(parsed.cards[0].id, 'IDEA-DOCUMENT');
  assert.equal(parsed.cards[0].title, 'Title');
  assert.doesNotThrow(() => parseBoard({ toString: () => '# Title' }, 'ideas', metadata));
  for (const value of [undefined, null, '', 0, 5, [], {}, 'no heading', BIG]) {
    assert.deepEqual(parseBoard(value, 'ideas', metadata), { cards: [], unmapped: [] }, label(value));
  }
});

test('parseBoard: null metadata is tolerated', { todo: 'defect: parseBoard(text, source, null) throws TypeError on metadata.kind (recorded in FINDINGS.md)' }, () => {
  assert.doesNotThrow(() => parseBoard('| ID | Task | State |\n| AR-1 | Do it | Ready |', 'board', null));
});

test('countColumns: empty input and unknown or wrong-type columns count nothing', () => {
  const zero = Object.fromEntries(COLUMNS.map((column) => [column, 0]));
  assert.deepEqual(countColumns([]), zero);
  assert.deepEqual(countColumns([{}, { column: undefined }, { column: null }, { column: '' }, { column: 5 }, { column: ['done'].concat('x') }, { column: {} },
    { column: 'bogus' }, { column: 'DONE' }, { column: '__proto__' }, { column: 'constructor' }, { column: 'toString' }, { column: BIG }]), zero);
  const many = countColumns(Array.from({ length: 100000 }, () => ({ column: 'bogus' })));
  assert.deepEqual(many, zero);
});

test('buildBoard: empty, errored, garbage, wrong-type and oversized sources produce no cards and a closed status', () => {
  const zero = Object.fromEntries(COLUMNS.map((column) => [column, 0]));
  assert.deepEqual(buildBoard([], NOW), { counts: zero, cards: [], unmappedCount: 0, sources: [] });
  const board = buildBoard([
    { name: 'empty', text: '' }, { name: 'undefined' }, { name: 'null', text: null }, { name: 'blank', text: ' \n\t ' },
    { name: 'garbage', text: 'garbage' }, { name: 'number', text: 12345 }, { name: 'object', text: {} },
    { name: 'array-idea', text: ['# Title'], kind: 'bogus-kind' }, { name: 'big', text: BIG },
    { name: 'failed', error: 'http_404', text: '| ID | Task | State |\n| AR-1 | Do it | Ready |' },
  ], NaN);
  assert.deepEqual(board.counts, zero);
  assert.deepEqual(board.cards, []);
  assert.equal(board.unmappedCount, 0);
  assert.deepEqual(board.sources.map((source) => [source.name, source.status, source.cardCount]), [
    ['empty', 'empty', 0], ['undefined', 'empty', 0], ['null', 'empty', 0], ['blank', 'empty', 0],
    ['garbage', 'unsupported', 0], ['number', 'unsupported', 0], ['object', 'unsupported', 0],
    ['array-idea', 'unsupported', 0], ['big', 'unsupported', 0], ['failed', 'error', 0],
  ]);
  assert.equal(board.sources.at(-1).error, 'http_404');
  for (const source of board.sources) assert.deepEqual([source.path, source.url, source.revision], ['', '', '']);
});

// ================= native-app.js =================

test('wellKnownResponse: undefined/null/empty, wrong-type, near-miss and oversized paths return null', () => {
  for (const pathname of [undefined, null, '', 0, 5, true, {}, [], '/', '/.well-known', '/.well-known/', '/.well-known/unknown.json',
    '/.well-known/assetlinks.json/', '/.WELL-KNOWN/assetlinks.json', '.well-known/assetlinks.json', '/.well-known/assetlinks.json?x=1',
    '/.well-known/../.well-known/assetlinks.json', BIG]) {
    for (const method of ['GET', 'HEAD', 'POST']) {
      assert.equal(wellKnownResponse(pathname, method), null, `${label(pathname)} ${method}`);
    }
  }
});

test('wellKnownResponse: regression — inherited Object.prototype keys are not well-known paths', () => {
  for (const pathname of ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf']) {
    for (const method of ['GET', 'HEAD', 'POST']) {
      assert.equal(wellKnownResponse(pathname, method), null, `${pathname} ${method}`);
    }
  }
});

test('wellKnownResponse: unknown, empty, wrong-type and oversized methods get 405 with an Allow header', async () => {
  for (const pathname of ['/.well-known/apple-app-site-association', '/.well-known/assetlinks.json']) {
    for (const method of [undefined, null, '', 0, 5, [], {}, 'get', 'head', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'GET ', 'GET,HEAD', BIG]) {
      const response = wellKnownResponse(pathname, method);
      assert.equal(response.status, 405, label(method));
      assert.equal(response.headers.get('allow'), 'GET, HEAD', label(method));
    }
    const head = wellKnownResponse(pathname, 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
  }
});

test('expectedOrigins: undefined/null/empty, wrong-type, malformed and oversized Android origins are ignored', () => {
  const canonical = 'https://hub.example.test';
  const legacy = 'https://legacy.example.test';
  const hash = 'A'.repeat(43);
  for (const value of [undefined, null, '', 0, 5, true, {}, [], 'garbage', ',,,', ' , ', 'https://evil.example.test',
    'android:apk-key-hash:', 'android:apk-key-hash:short', `android:apk-key-hash:${'A'.repeat(42)}`, `android:apk-key-hash:${'A'.repeat(44)}`,
    `android:apk-key-hash:${'A'.repeat(42)}+`, `android:apk-key-hash:${'A'.repeat(42)}=`, `ANDROID:APK-KEY-HASH:${hash}`,
    `x android:apk-key-hash:${hash}`, `android:apk-key-hash:${hash} x`, `android:apk-key-hash:${hash};https://evil.example.test`,
    `android:apk-key-hash:${'A'.repeat(300)}`, BIG, 'garbage,'.repeat(100000)]) {
    assert.deepEqual(expectedOrigins({ LEGACY_ORIGIN: legacy, NATIVE_ANDROID_ORIGINS: value }, canonical), [canonical, legacy], label(value));
  }
  // A valid entry survives next to garbage, trimmed; duplicates collapse.
  assert.deepEqual(expectedOrigins({ LEGACY_ORIGIN: legacy, NATIVE_ANDROID_ORIGINS: `garbage, android:apk-key-hash:${hash} ,android:apk-key-hash:${hash}` }, canonical),
    [canonical, legacy, `android:apk-key-hash:${hash}`]);
  assert.deepEqual(expectedOrigins({ LEGACY_ORIGIN: canonical }, canonical), [canonical]);
});

// ================= messenger.js =================

test('ownerText: undefined/null/empty and wrong types never throw and are never "mine"', () => {
  for (const value of [undefined, null, '', 0, false, NaN]) {
    assert.deepEqual(ownerText(value), { mine: false, text: '' }, label(value));
  }
  assert.deepEqual(ownerText(5), { mine: false, text: '5' });
  assert.deepEqual(ownerText(true), { mine: false, text: 'true' });
  assert.deepEqual(ownerText(['a', 'b']), { mine: false, text: 'a,b' });
  assert.deepEqual(ownerText({}), { mine: false, text: '[object Object]' });
});

test('ownerText: malformed markers are shown as plain text without an author', () => {
  for (const value of ['<!-- hub-outbox:unterminated', '<!-- hub-outbox -->', ' <!-- hub-outbox:x -->\nhi', 'hi\n<!-- hub-reply:x -->',
    '<!-- agent:root -->\nhi', '<!-- agent:CLAUDE -->\nhi', '<!-- agent:claude-->\nhi', '<!-- agent:claude --> hi', '<!-- agent: -->\nhi',
    '<!--agent:claude -->\nhi', 'x<!-- agent:claude -->\nhi', '<!-- snezhana-answer -->hi']) {
    assert.deepEqual(ownerText(value), { mine: false, text: value }, label(value));
  }
  // A Hub marker without a (closed) fence falls back to the stripped body.
  assert.deepEqual(ownerText('<!-- hub-reply:x -->  plain  '), { mine: true, text: 'plain' });
  assert.deepEqual(ownerText('<!-- hub-outbox:x -->\n```text\nabc'), { mine: true, text: '```text\nabc' });
  assert.deepEqual(ownerText('<!-- hub-outbox:x -->'), { mine: true, text: '' });
});

test('ownerText: oversized bodies are truncated to 8000 characters', () => {
  assert.deepEqual(ownerText(BIG), { mine: false, text: 'x'.repeat(8000) });
  assert.deepEqual(ownerText(`<!-- agent:claude -->\n${BIG}`), { mine: false, author: 'Claude', text: 'x'.repeat(8000) });
  assert.deepEqual(ownerText(`<!-- hub-outbox:x -->\n\`\`\`text\n${BIG}\n\`\`\`\n`), { mine: true, text: 'x'.repeat(8000) });
  assert.deepEqual(ownerText(`<!-- hub-outbox:x -->${BIG}`), { mine: true, text: 'x'.repeat(8000) });
  const repeated = ownerText(`<!-- hub-outbox:x -->\n${'```text\n'.repeat(2000)}`);
  assert.equal(repeated.mine, true);
  assert.ok(repeated.text.length <= 8000);
});

// ================= issues-delivery.js =================

test('issueLabels: an absent or empty addressee is a plain idea', () => {
  for (const item of [{}, { addressee: undefined }, { addressee: null }, { addressee: '' }, { addressee: 0 }, { addressee: false }, { kind: 'answer' }, { mode: 'chat' }]) {
    assert.deepEqual(issueLabels(item), ['idea'], label(item));
  }
  assert.deepEqual(issueLabels({ addressee: 'claude', kind: 'message', mode: 'bogus' }), ['worker:claude', 'cloud:ready']);
  assert.deepEqual(issueLabels({ addressee: 'claude', kind: 'message', mode: 5 }), ['worker:claude', 'cloud:ready']);
});

test('issueLabels: unknown, wrong-type, malformed and oversized addressees throw delivery_unavailable', () => {
  for (const item of [
    { addressee: 'root', kind: 'message' }, { addressee: 'Claude', kind: 'message' }, { addressee: 'claude ', kind: 'message' },
    { addressee: 'claude,codex', kind: 'message' }, { addressee: 'idea', kind: 'message' },
    { addressee: '__proto__', kind: 'message' }, { addressee: 'constructor', kind: 'message' },
    { addressee: 5, kind: 'message' }, { addressee: true, kind: 'message' }, { addressee: ['claude'], kind: 'message' }, { addressee: {}, kind: 'message' },
    { addressee: BIG, kind: 'message' },
    { addressee: 'claude' }, { addressee: 'claude', kind: 'answer' }, { addressee: 'claude', kind: 5 }, { addressee: 'claude', kind: ['message'] },
  ]) {
    assert.throws(() => issueLabels(item), { message: 'delivery_unavailable' }, label(item));
  }
});

test('issueLabels: a missing item throws instead of returning labels', () => {
  assert.throws(() => issueLabels(undefined), TypeError);
  assert.throws(() => issueLabels(null), TypeError);
});

// ================= bearer.js =================

test('bearerConfigured: undefined/null/empty, short and wrong-type secrets are not configured', () => {
  for (const value of [undefined, null, '', ' ', 'short', 'x'.repeat(31), 0, 32, 1e40, true, [], Array(32).fill('x'), {}, { length: 64 },
    Buffer.alloc(64, 1), new String('x'.repeat(32))]) {
    assert.equal(bearerConfigured(value), false, label(value));
  }
});

test('bearerConfigured: returns a strict boolean at the boundary and for oversized secrets', () => {
  assert.equal(bearerConfigured('x'.repeat(32)), true);
  // No upper bound by design: only the supplied header is length-limited (in bearerAuthorized).
  assert.equal(bearerConfigured(BIG), true);
});
