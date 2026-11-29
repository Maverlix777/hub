import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { issueLabels } from '../src/issues-delivery.js';
import { ownerText, readThread } from '../src/messenger.js';
import { ADDRESSEES } from '../src/outbox.js';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const workflow = name => read(`.github/workflows/${name}.yml`);

test('F-01 DNS inspection prints record metadata without content', () => {
  const inspect = workflow('worker-inspect');
  const dnsCommands = inspect.split('\n').filter(line => line.includes('/dns_records?'));
  assert.equal(dnsCommands.length, 2);
  for (const command of dnsCommands) {
    assert.doesNotMatch(command, /\bcontent\b/);
    assert.match(command, /r\.get\("name"\).*r\.get\("type"\).*r\.get\("proxied"\)/);
  }
  assert.match(inspect, /^# DNS record names, types and proxy status\./m);
});

test('F-02 production deploy uses the canonical main ref and CI checks', () => {
  const deploy = workflow('deploy-worker');
  const ci = workflow('ci');
  assert.match(deploy, /^  deploy:\n    if: github\.repository == 'Maverlix777\/hub' && github\.ref == 'refs\/heads\/main'$/m);
  const runner = ci.match(/^  checks:\n    runs-on: (ubuntu-\d+\.\d+)/m)?.[1];
  assert.ok(runner);
  assert.equal(deploy.match(/^    runs-on: (\S+)$/m)?.[1], runner);
  const audit = ci.match(/^        run: npm audit --audit-level=high$/m)?.[0];
  assert.ok(audit);
  const installAndAudit = deploy.slice(deploy.indexOf('        run: npm ci'), deploy.indexOf('        run: npm test'));
  assert.ok(installAndAudit.split('\n').includes(audit));
});

test('F-04 notification pushes use main and reusable secrets match job references', () => {
  const notify = workflow('push-notifications');
  assert.match(notify, /^on:\n  push:\n    branches: \[main\]\n  workflow_dispatch:$/m);
  const [triggers, jobs] = notify.split(/^jobs:\n/m);
  const declared = [...triggers.matchAll(/^      ([A-Z_]+):\n        required: false$/gm)].map(match => match[1]);
  const referenced = new Set([...jobs.matchAll(/\bsecrets\.([A-Z_]+)\b/g)].map(match => match[1]));
  assert.ok(referenced.size > 0);
  assert.deepEqual(declared.sort(), [...referenced].sort());
});

test('F-05 prepared migrations require explicit deploy opt-in', () => {
  for (const migration of ['0002_owner_outbox', '0003_owner_issues']) {
    assert.match(read(`migrations/${migration}.sql`).split('\n')[0], /^-- Prepared only\b.*\brollout\b/);
  }
  const deploy = workflow('deploy-worker');
  assert.match(deploy, /^      apply_migrations:\n        description: .*\n        type: boolean\n        default: false$/m);
  assert.match(deploy, /^      - name: Apply D1 migrations\n        if: \$\{\{ inputs\.apply_migrations \}\}$/m);
});

test('F-10 outbox addressees match messenger markers and Hub docs', () => {
  for (const addressee of ADDRESSEES) {
    const rendered = ownerText(`<!-- agent:${addressee} -->\nReply`);
    assert.equal(rendered.text, 'Reply', addressee);
    assert.ok(rendered.author, addressee);
    assert.deepEqual(issueLabels({ kind: 'message', addressee }), [`worker:${addressee}`, 'cloud:ready']);
    assert.deepEqual(issueLabels({ kind: 'message', addressee, mode: 'chat' }), [`worker:${addressee}`, 'chat']);
  }
  assert.equal(ownerText('<!-- agent:mazila -->\nReply').author, 'Мазила');
  const unknown = '<!-- agent:unknown -->\nReply';
  assert.deepEqual(ownerText(unknown), { mine: false, text: unknown });
  for (const doc of ['CONTRACT', 'QA']) {
    const markerList = read(`docs/hub/${doc}.md`).match(/Supported addressees and markers are ([^.]+)\./)?.[1] || '';
    assert.deepEqual([...markerList.matchAll(/`([^`]+)`/g)].map(match => match[1]), ADDRESSEES);
  }
});

const issue = 21;
function readFixtureThread(fetchImpl) {
  const db = { prepare: () => ({ bind: () => ({ all: async () => ({
    results: [{ payload_json: JSON.stringify({ addressee: 'codex', mode: 'chat' }) }],
  }) }) }) };
  const env = { HUB_ISSUES_ENABLED: 'true', HUB_ISSUES_GITHUB_TOKEN: 'synthetic-test-placeholder' };
  return readThread(db, env, 'owner', issue, fetchImpl);
}

test('F-11 messenger rejects an oversized streamed JSON response', async () => {
  const encode = new TextEncoder();
  const chunks = [`{"number":${issue},"body":"${'x'.repeat(600 * 1024)}`, `${'x'.repeat(600 * 1024)}"}`];
  let canceled = false;
  const body = new ReadableStream({
    pull(controller) {
      if (chunks.length) controller.enqueue(encode.encode(chunks.shift()));
      else controller.close();
    },
    cancel() { canceled = true; },
  }, { highWaterMark: 0 });
  await assert.rejects(readFixtureThread(async url => url.endsWith(`/issues/${issue}`)
    ? new Response(body) : Response.json([])), { code: 'delivery_unavailable_malformed' });
  assert.equal(canceled, true);
});

test('F-11 messenger maps upstream failures to closed error codes', async () => {
  for (const [status, subtype] of [
    [401, '401'], [403, '403'], [404, '404'], [429, '429'], [503, '5xx'], [302, 'other_http'], [418, 'other_http'],
  ]) {
    const code = `delivery_unavailable_github_${subtype}`;
    await assert.rejects(readFixtureThread(async () => new Response('upstream detail', { status })), { code, message: code });
  }
});

test('F-11 messenger flags a full final comments page and stops at two pages', async () => {
  for (const finalPageSize of [17, 100]) {
    const pages = [];
    const thread = await readFixtureThread(async url => {
      const request = new URL(url);
      if (request.pathname.endsWith(`/issues/${issue}`)) return Response.json({ number: issue, body: 'Issue body' });
      const page = Number(request.searchParams.get('page'));
      pages.push(page);
      return Response.json(Array.from({ length: page === 1 ? 100 : finalPageSize }, (_, index) => ({
        id: (page - 1) * 100 + index + 1, body: 'Comment',
      })));
    });
    assert.equal(thread.truncated, finalPageSize === 100);
    assert.deepEqual(pages, [1, 2]);
    assert.equal(thread.messages.length, 1 + 100 + finalPageSize);
  }
});
