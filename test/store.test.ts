import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@libsql/client';
import { sqliteStore, opaque } from '../src/store.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';

test('independent SQLite clients share encrypted records and consume only once', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wynn-'));
  const url = 'file:' + join(dir, 'oauth.db');
  const db = createClient({ url }),
    other = createClient({ url });
  t.after(() => {
    db.close();
    other.close();
    rmSync(dir, { recursive: true });
  });
  const key = opaque();
  const a = sqliteStore(db, key),
    b = sqliteStore(other, key);
  await a.put('code', 'wynn-private', 60);
  const value = (await db.execute('select value from oauth')).rows[0]!.value;
  assert.ok(!String(value).includes('wynn-private'));
  await db.execute("update oauth set id='wrong'");
  await assert.rejects(b.get('wrong'));
  await db.execute("update oauth set id='code'");
  assert.equal(await b.get('code'), 'wynn-private');
  const takes = await Promise.all([a.take('code'), b.take('code')]);
  assert.deepEqual(takes.sort(), ['wynn-private', undefined]);
  await a.put('expired', 'secret', 0);
  assert.equal(await b.get('expired'), undefined);
  assert.equal(await b.take('expired'), undefined);
  assert.equal(await b.rotate('expired', 0, 'new', 60), false);
  assert.equal((await db.execute('select count(*) as n from oauth')).rows[0]!.n, 0);
  await a.put('family', 'start', 60);
  assert.deepEqual(
    (
      await Promise.all([a.rotate('family', 0, 'one', 60), b.rotate('family', 0, 'two', 60)])
    ).sort(),
    [false, true],
  );
  await b.delete('family');
  assert.equal(await a.rotate('family', 1, 'new', 60), false);
});

test('hosted OAuth requires the Network database binding', () => {
  const env = {
    PUBLIC_URL: 'https://mcp.example',
    WYNNCRAFT_OAUTH_CLIENT_ID: 'id',
    OAUTH_ENCRYPTION_KEY: opaque(),
  };
  assert.throws(() => loadConfig(env), /GIGADRIVE_DATABASE/);
  assert.deepEqual(
    loadConfig({
      ...env,
      GIGADRIVE_DATABASE_OAUTH_URL: 'https://db.example',
      GIGADRIVE_DATABASE_OAUTH_TOKEN: 'token',
    }).oauth?.database,
    { url: 'https://db.example', authToken: 'token' },
  );
});
