import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';
import type { Client } from '@libsql/client';

export type Store = ReturnType<typeof sqliteStore>;
export const opaque = () => randomBytes(32).toString('base64url');
export const digest = (value: string) => createHash('sha256').update(value).digest('base64url');

export function sqliteStore(db: Client, encryptionKey: string) {
  const key = Buffer.from(encryptionKey, 'base64');
  if (key.length !== 32) throw new Error('OAUTH_ENCRYPTION_KEY must be 32 random bytes in base64');
  function seal(value: unknown, id: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(id));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
  }
  function open<T>(value: unknown, id: string): T | undefined {
    if (value === null) return undefined;
    if (typeof value !== 'string') throw new Error('Invalid OAuth storage response');
    const buffer = Buffer.from(value, 'base64');
    if (buffer.length < 29) throw new Error('Invalid encrypted OAuth record');
    const decipher = createDecipheriv('aes-256-gcm', key, buffer.subarray(0, 12), {
      authTagLength: 16,
    });
    decipher.setAAD(Buffer.from(id));
    decipher.setAuthTag(buffer.subarray(12, 28));
    return JSON.parse(
      Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]).toString('utf8'),
    ) as T;
  }

  let ready: Promise<unknown> | undefined;
  function initialize() {
    return (ready ??= db
      .batch(
        [
          'CREATE TABLE IF NOT EXISTS oauth (id TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 0, rotated_at REAL)',
          'CREATE INDEX IF NOT EXISTS oauth_expiry ON oauth(expires)',
        ],
        'write',
      )
      .catch((error) => {
        ready = undefined;
        throw error;
      }));
  }
  const cleanup =
    'DELETE FROM oauth WHERE id IN (SELECT id FROM oauth WHERE expires <= unixepoch() LIMIT 64)';
  return {
    async get<T>(id: string) {
      await initialize();
      const { rows } = await db.execute(
        'SELECT value FROM oauth WHERE id = ? AND expires > unixepoch()',
        [id],
      );
      return open<T>(rows[0]?.value ?? null, id);
    },
    // Use the writer's clock for both the update and the retry check.
    async readRotation<T>(id: string, windowSeconds: number) {
      await initialize();
      const { rows } = await db.execute(
        "SELECT value, rotated_at > unixepoch('subsec') - ? AS recent FROM oauth WHERE id=? AND expires>unixepoch()",
        [windowSeconds, id],
      );
      return { value: open<T>(rows[0]?.value ?? null, id), recent: rows[0]?.recent === 1 };
    },
    async take<T>(id: string) {
      await initialize();
      const { rows } = await db.execute(
        'DELETE FROM oauth WHERE id = ? AND expires > unixepoch() RETURNING value',
        [id],
      );
      return open<T>(rows[0]?.value ?? null, id);
    },
    async put(id: string, value: unknown, ttl: number) {
      await initialize();
      await db.batch(
        [
          cleanup,
          {
            sql: 'INSERT INTO oauth (id,value,expires) VALUES (?,?,unixepoch()+?)',
            args: [id, seal(value, id), ttl],
          },
        ],
        'write',
      );
    },
    async touch(id: string, ttl: number) {
      await initialize();
      const result = await db.execute(
        'UPDATE oauth SET expires=unixepoch()+? WHERE id=? AND expires>unixepoch()',
        [ttl, id],
      );
      return result.rowsAffected === 1;
    },
    // Never recreate a revoked family or allow two rotations of one generation.
    async rotate(id: string, version: number, value: unknown, ttl: number) {
      await initialize();
      const [, result] = await db.batch(
        [
          cleanup,
          {
            sql: "UPDATE oauth SET value=?, expires=unixepoch()+?, version=version+1, rotated_at=unixepoch('subsec') WHERE id=? AND version=? AND expires>unixepoch()",
            args: [seal(value, id), ttl, id, version],
          },
        ],
        'write',
      );
      return result!.rowsAffected === 1;
    },
    async delete(id: string) {
      await initialize();
      await db.execute('DELETE FROM oauth WHERE id=?', [id]);
    },
  };
}
