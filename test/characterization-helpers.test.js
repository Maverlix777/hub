import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  COLUMNS,
  buildBoard,
  columnForState,
  countColumns,
  parseBoard,
  parseStatusSince,
  statusAgeLabel,
} from '../src/board.js';
import { bearerConfigured } from '../src/bearer.js';
import { issueLabels } from '../src/issues-delivery.js';
import { ownerText } from '../src/messenger.js';
import { expectedOrigins, wellKnownResponse } from '../src/native-app.js';
import { ADDRESSEES, validatePayload } from '../src/outbox.js';
import { validatePresence } from '../src/presence.js';
import {
  validApnsToken,
  validPublicKey,
  validPushEndpoint,
  validPushSubscription,
} from '../src/push.js';
import { projectTelemetry } from '../src/telemetry.js';

const NOW = Date.parse('2026-10-25T12:00:00.000Z');
const p256dh = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64url');
const auth = Buffer.alloc(16, 2).toString('base64url');
const telemetryFixture = JSON.parse(
  readFileSync(new URL('./fixtures/telemetry-v1.synthetic.json', import.meta.url), 'utf8'),
);

test('board: COLUMNS is the frozen six-column order', () => {
  assert.deepEqual([...COLUMNS], ['ideas', 'planned', 'progress', 'review', 'done', 'questions']);
  assert.ok(Object.isFrozen(COLUMNS));
});

test('board: columnForState empty, wrong-type, unknown and blocked boundary', () => {
  assert.equal(columnForState(undefined), null);
  assert.equal(columnForState(null), null);
  assert.equal(columnForState(''), null);
  assert.equal(columnForState(42), null);
  assert.equal(columnForState('Ready'), 'planned');
  assert.equal(columnForState('Blocked', 'CI waiting'), 'progress');
  assert.equal(columnForState('Blocked', 'нужно слово владельца'), 'questions');
});

test('board: parseStatusSince empty, malformed and valid boundaries', () => {
  assert.equal(parseStatusSince(undefined), '');
  assert.equal(parseStatusSince(null), '');
  assert.equal(parseStatusSince(''), '');
  assert.equal(parseStatusSince('not-a-date'), '');
  assert.equal(parseStatusSince('2026-13-40'), '');
  assert.equal(parseStatusSince('2026-10-25'), '2026-10-25T00:00:00.000Z');
  assert.equal(parseStatusSince('2026-10-25T20:30Z'), '2026-10-25T20:30:00.000Z');
  assert.equal(parseStatusSince('state 2026-10-25 23:59 UTC'), '2026-10-25T23:59:00.000Z');
});

test('board: statusAgeLabel with explicit now — empty, future, hours and days', () => {
  assert.equal(statusAgeLabel(undefined, NOW), 'нет данных');
  assert.equal(statusAgeLabel(null, NOW), 'нет данных');
  assert.equal(statusAgeLabel('', NOW), 'нет данных');
  assert.equal(statusAgeLabel('bogus', NOW), 'нет данных');
  assert.equal(statusAgeLabel(new Date(NOW + 6 * 60000).toISOString(), NOW), 'нет данных');
  assert.equal(statusAgeLabel(new Date(NOW - 3 * 3600000).toISOString(), NOW), 'в статусе 3 ч');
  assert.equal(statusAgeLabel(new Date(NOW - 48 * 3600000).toISOString(), NOW), 'в статусе 2 дн');
});

test('board: parseBoard / countColumns / buildBoard empty and malformed sources', () => {
  assert.deepEqual(parseBoard(undefined), { cards: [], unmapped: [] });
  assert.deepEqual(parseBoard(null), { cards: [], unmapped: [] });
  assert.deepEqual(parseBoard(''), { cards: [], unmapped: [] });
  assert.deepEqual(parseBoard('plain text without tables'), { cards: [], unmapped: [] });
  assert.deepEqual(countColumns([]), {
    ideas: 0, planned: 0, progress: 0, review: 0, done: 0, questions: 0,
  });
  assert.deepEqual(countColumns([{ column: 'ideas' }, { column: 'weird' }, { column: 'ideas' }]), {
    ideas: 2, planned: 0, progress: 0, review: 0, done: 0, questions: 0,
  });
  const emptyBoard = buildBoard([], NOW);
  assert.deepEqual(emptyBoard, {
    counts: { ideas: 0, planned: 0, progress: 0, review: 0, done: 0, questions: 0 },
    cards: [],
    unmappedCount: 0,
    sources: [],
  });
  const errored = buildBoard([{ name: 'x', text: '', error: 'network' }], NOW);
  assert.equal(errored.sources[0].status, 'error');
  assert.equal(errored.sources[0].error, 'network');
  assert.equal(errored.cards.length, 0);
});

test('outbox: validatePayload and ADDRESSEES reject empty and malformed', () => {
  assert.ok(Object.isFrozen(ADDRESSEES));
  assert.deepEqual([...ADDRESSEES], ['claude', 'codex', 'snezhana', 'pedro', 'mazila']);
  assert.equal(validatePayload(undefined), null);
  assert.equal(validatePayload(null), null);
  assert.equal(validatePayload(''), null);
  assert.equal(validatePayload([]), null);
  assert.equal(validatePayload({}), null);
  const key = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  assert.equal(validatePayload({
    idempotencyKey: key, kind: 'message', text: ' ', target: null, addressee: null, mode: null,
  }), null);
  assert.equal(validatePayload({
    idempotencyKey: 'not-uuid', kind: 'message', text: 'hi', target: null, addressee: null, mode: null,
  }), null);
  assert.deepEqual(validatePayload({
    idempotencyKey: key.toUpperCase(), kind: 'message', text: 'hello', target: null, addressee: null, mode: null,
  }), {
    idempotencyKey: key, kind: 'message', text: 'hello', target: null,
  });
});

test('presence: validatePresence empty, wrong-type and boundary', () => {
  assert.equal(validatePresence(undefined), null);
  assert.equal(validatePresence(null), null);
  assert.equal(validatePresence([]), null);
  assert.equal(validatePresence('working'), null);
  assert.equal(validatePresence({ owner: 'a', agent: 'b', machine: 'm', state: 'busy' }), null);
  assert.equal(validatePresence({
    owner: 'Owner', agent: 'b', machine: 'm', state: 'idle',
  }), null);
  assert.deepEqual(validatePresence({
    owner: 'max', agent: 'claude', machine: 'host-1', state: 'working',
  }), {
    owner: 'max', agent: 'claude', machine: 'host-1', state: 'working', card: null, note: null,
  });
});

test('push: validators empty, malformed and accepted shapes', () => {
  assert.equal(validPushEndpoint(undefined), false);
  assert.equal(validPushEndpoint(null), false);
  assert.equal(validPushEndpoint(''), false);
  assert.equal(validPushEndpoint('http://fcm.googleapis.com/a'), false);
  assert.equal(validPushEndpoint('https://fcm.googleapis.com/fcm/send/x'), true);
  // Current short-circuit: falsy value is returned as-is (not boolean false).
  assert.equal(validPushSubscription(undefined), undefined);
  assert.equal(validPushSubscription(null), null);
  assert.equal(validPushSubscription({}), false);
  assert.equal(validPushSubscription({
    endpoint: 'https://fcm.googleapis.com/fcm/send/x',
    keys: { p256dh, auth },
  }), true);
  assert.equal(validApnsToken(undefined), false);
  assert.equal(validApnsToken(''), false);
  assert.equal(validApnsToken('zz'), false);
  assert.equal(validApnsToken('ab'.repeat(32)), true);
  assert.equal(validPublicKey(undefined), false);
  assert.equal(validPublicKey(''), false);
  assert.equal(validPublicKey(p256dh), true);
});

test('push: validPushSubscription should return false for nullish input', { todo: 'defect: returns undefined/null instead of false' }, () => {
  assert.equal(validPushSubscription(undefined), false);
  assert.equal(validPushSubscription(null), false);
});

test('telemetry: projectTelemetry fixture and invalid inputs with explicit now', () => {
  const telemetryNow = Date.parse('2026-10-25T06:00:00.000Z');
  const unknown = {
    status: 'unknown',
    reason: 'invalid',
    as_of: null,
    producer: 'local-manager-telemetry',
    verification: 'producer_report_only',
    events: [],
    runs: [],
    gpu: { status: 'unknown', samples: [] },
  };
  assert.deepEqual(projectTelemetry(undefined, telemetryNow), unknown);
  assert.deepEqual(projectTelemetry(null, telemetryNow), unknown);
  assert.deepEqual(projectTelemetry({}, telemetryNow), unknown);
  assert.deepEqual(projectTelemetry({ telemetry: null }, telemetryNow), unknown);
  assert.deepEqual(projectTelemetry(telemetryFixture, NOW), {
    ...unknown,
    reason: 'stale',
  });
  const available = projectTelemetry(telemetryFixture, telemetryNow);
  assert.equal(available.status, 'available');
  assert.equal(available.as_of, '2026-10-25T06:00:00Z');
  assert.equal(available.events.length, 1);
  assert.equal(available.events[0].state, 'running');
  assert.equal(available.runs.length, 1);
  assert.equal(available.runs[0].tokens_per_second, 10);
  assert.equal(available.gpu.status, 'unknown');
});

test('native-app: wellKnownResponse and expectedOrigins empty/malformed', async () => {
  assert.equal(wellKnownResponse('/nope', 'GET'), null);
  assert.equal(wellKnownResponse(undefined, 'GET'), null);
  const denied = wellKnownResponse('/.well-known/assetlinks.json', 'POST');
  assert.equal(denied.status, 405);
  const head = wellKnownResponse('/.well-known/apple-app-site-association', 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  const get = wellKnownResponse('/.well-known/apple-app-site-association', 'GET');
  assert.equal(get.status, 200);
  const body = JSON.parse(await get.text());
  assert.deepEqual(body.webcredentials.apps, ['S9VUV87V4M.org.kolobovdjp.hub']);
  assert.deepEqual(expectedOrigins({}, 'https://hub.test'), [
    'https://hub.test', 'https://kolobovdjp.org',
  ]);
  assert.deepEqual(expectedOrigins({ NATIVE_ANDROID_ORIGINS: '' }, 'https://hub.test'), [
    'https://hub.test', 'https://kolobovdjp.org',
  ]);
  assert.deepEqual(expectedOrigins({ NATIVE_ANDROID_ORIGINS: 'bad,,,x' }, 'https://hub.test'), [
    'https://hub.test', 'https://kolobovdjp.org',
  ]);
  const hash = 'A'.repeat(43);
  assert.ok(expectedOrigins(
    { NATIVE_ANDROID_ORIGINS: `android:apk-key-hash:${hash}` },
    'https://hub.test',
  ).includes(`android:apk-key-hash:${hash}`));
});

test('messenger: ownerText empty, null and marker shapes', () => {
  assert.deepEqual(ownerText(undefined), { mine: false, text: '' });
  assert.deepEqual(ownerText(null), { mine: false, text: '' });
  assert.deepEqual(ownerText(''), { mine: false, text: '' });
  assert.deepEqual(ownerText('plain note'), { mine: false, text: 'plain note' });
  assert.deepEqual(ownerText('<!-- agent:codex -->\nreply'), {
    mine: false, author: 'Codex', text: 'reply',
  });
  assert.deepEqual(ownerText('<!-- hub-reply:x -->\n```text\nответ\n```\n'), {
    mine: true, text: 'ответ',
  });
});

test('issues-delivery: issueLabels idea, worker and invalid addressee', () => {
  assert.deepEqual(issueLabels({}), ['idea']);
  assert.deepEqual(issueLabels({ kind: 'message' }), ['idea']);
  assert.deepEqual(issueLabels({ kind: 'message', addressee: 'claude' }), [
    'worker:claude', 'cloud:ready',
  ]);
  assert.deepEqual(issueLabels({ kind: 'message', addressee: 'claude', mode: 'chat' }), [
    'worker:claude', 'chat',
  ]);
  assert.throws(() => issueLabels({ kind: 'message', addressee: 'idea' }));
  assert.throws(() => issueLabels({ kind: 'answer', addressee: 'codex' }));
  assert.throws(() => issueLabels({ kind: 'message', addressee: 'unknown' }));
});

test('bearer: bearerConfigured empty, short and long secrets', () => {
  assert.equal(bearerConfigured(undefined), false);
  assert.equal(bearerConfigured(null), false);
  assert.equal(bearerConfigured(''), false);
  assert.equal(bearerConfigured(12), false);
  assert.equal(bearerConfigured('x'.repeat(31)), false);
  assert.equal(bearerConfigured('x'.repeat(32)), true);
});
