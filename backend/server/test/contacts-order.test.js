/**
 * Emergency-contact ordering tests (node --test, loopback only).
 *
 * What this pins:
 *  - at least five contacts can be saved, and their saved priority order
 *    survives a read (it is stored on the record, not inferred from array order
 *    that a restart could change);
 *  - a duplicate phone number is refused rather than silently double-alerted;
 *  - a partial or foreign reorder is refused, so a half-applied order can never
 *    look like it succeeded;
 *  - the order is per-account.
 *
 * No SMS is sent: these endpoints only touch the contact store.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, describe, it } from 'node:test';

import { buildApp } from '../src/app.js';
import { createStore } from '../src/util/store.js';

const servers = [];

async function startServer(env = {}) {
  const store = createStore({ file: null });
  const app = buildApp({ store, env });
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const { port } = server.address();
  return { base: `http://127.0.0.1:${port}`, store };
}

after(() => {
  for (const server of servers) server.close();
});

async function call(base, method, path, body, token) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function register(base, email) {
  const response = await call(base, 'POST', '/auth/register', {
    email,
    password: 'CorrectHorseBattery9!',
    name: 'Order Tester',
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.token;
}

async function addContacts(base, token, count) {
  const created = [];
  for (let i = 1; i <= count; i += 1) {
    const response = await call(
      base,
      'POST',
      '/contacts',
      { name: `Contact ${i}`, phone: `+91900000000${i}` },
      token,
    );
    assert.equal(response.status, 201, JSON.stringify(response.body));
    created.push(response.body.contact);
  }
  return created;
}

describe('contact priority order', () => {
  it('saves five contacts with 1..5 priority and returns them in that order', async () => {
    const { base } = await startServer();
    const token = await register(base, 'order1@example.test');
    const created = await addContacts(base, token, 5);

    assert.deepEqual(
      created.map((c) => c.priority),
      [1, 2, 3, 4, 5],
    );

    const listed = await call(base, 'GET', '/contacts', undefined, token);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.contacts.length, 5);
    assert.deepEqual(
      listed.body.contacts.map((c) => c.name),
      ['Contact 1', 'Contact 2', 'Contact 3', 'Contact 4', 'Contact 5'],
    );
  });

  it('persists a reorder and renumbers densely', async () => {
    const { base } = await startServer();
    const token = await register(base, 'order2@example.test');
    const created = await addContacts(base, token, 5);

    const order = [created[2].id, created[0].id, created[4].id, created[1].id, created[3].id];
    const reordered = await call(base, 'POST', '/contacts/reorder', { order }, token);
    assert.equal(reordered.status, 200, JSON.stringify(reordered.body));
    assert.deepEqual(
      reordered.body.contacts.map((c) => c.name),
      ['Contact 3', 'Contact 1', 'Contact 5', 'Contact 2', 'Contact 4'],
    );
    assert.deepEqual(
      reordered.body.contacts.map((c) => c.priority),
      [1, 2, 3, 4, 5],
    );

    // A fresh read (what a restart or another device sees) keeps the order.
    const listed = await call(base, 'GET', '/contacts', undefined, token);
    assert.deepEqual(
      listed.body.contacts.map((c) => c.name),
      ['Contact 3', 'Contact 1', 'Contact 5', 'Contact 2', 'Contact 4'],
    );
  });

  it('renumbers after a delete instead of leaving a gap', async () => {
    const { base } = await startServer();
    const token = await register(base, 'order3@example.test');
    const created = await addContacts(base, token, 4);

    const removed = await call(base, 'DELETE', `/contacts/${created[1].id}`, undefined, token);
    assert.equal(removed.status, 200);

    const listed = await call(base, 'GET', '/contacts', undefined, token);
    assert.deepEqual(
      listed.body.contacts.map((c) => c.priority),
      [1, 2, 3],
    );
  });

  it('refuses a duplicate phone number rather than alerting it twice', async () => {
    const { base } = await startServer();
    const token = await register(base, 'order4@example.test');
    await addContacts(base, token, 1);

    const duplicate = await call(
      base,
      'POST',
      '/contacts',
      { name: 'Same person', phone: '+919000000001' },
      token,
    );
    assert.equal(duplicate.status, 409);
    assert.match(duplicate.body.error, /already an emergency contact/i);
  });

  it('refuses a partial or foreign reorder', async () => {
    const { base } = await startServer();
    const token = await register(base, 'order5@example.test');
    const created = await addContacts(base, token, 3);

    const partial = await call(
      base,
      'POST',
      '/contacts/reorder',
      { order: [created[0].id] },
      token,
    );
    assert.equal(partial.status, 400);

    const foreign = await call(
      base,
      'POST',
      '/contacts/reorder',
      { order: [created[0].id, created[1].id, 'c_not_mine'] },
      token,
    );
    assert.equal(foreign.status, 400);

    const listed = await call(base, 'GET', '/contacts', undefined, token);
    assert.deepEqual(
      listed.body.contacts.map((c) => c.name),
      ['Contact 1', 'Contact 2', 'Contact 3'],
    );
  });

  it('keeps one account’s order out of another account', async () => {
    const { base } = await startServer();
    const mine = await register(base, 'order6a@example.test');
    const theirs = await register(base, 'order6b@example.test');
    const created = await addContacts(base, mine, 2);

    // Another user's ids are not accepted.
    const attempt = await call(
      base,
      'POST',
      '/contacts/reorder',
      { order: [created[1].id, created[0].id] },
      theirs,
    );
    assert.equal(attempt.status, 400);

    const theirList = await call(base, 'GET', '/contacts', undefined, theirs);
    assert.equal(theirList.body.contacts.length, 0);
  });
});
