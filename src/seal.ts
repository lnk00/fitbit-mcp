// Authenticated encryption for everything this server hands out (client ids,
// OAuth state, authorization codes, access and refresh tokens). Because every
// value carries its own data, the server needs no database: it can run on any
// stateless host and restart freely.

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

export type Purpose = 'client' | 'pending' | 'code' | 'access' | 'refresh';

const VERSION = 'v1';

export class Sealer {
  private readonly key: Buffer;

  constructor(secret: string) {
    if (secret.length < 32) throw new Error('secret must be at least 32 characters');
    this.key = Buffer.from(hkdfSync('sha256', secret, 'fitbit-health-mcp', 'seal-v1', 32));
  }

  /** Encrypts payload. The purpose is bound in, so a token sealed for one use can't be replayed as another. */
  seal(purpose: Purpose, payload: object): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(`${VERSION}:${purpose}`));
    const body = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${VERSION}.${Buffer.concat([iv, tag, body]).toString('base64url')}`;
  }

  /**
   * Decrypts a value sealed for the same purpose. Returns null when the value
   * is malformed, tampered with, sealed for another purpose, or past its `exp`
   * (seconds since epoch), if it has one.
   */
  open<T extends object>(purpose: Purpose, value: string, nowSeconds = Math.floor(Date.now() / 1000)): T | null {
    if (typeof value !== 'string' || !value.startsWith(`${VERSION}.`)) return null;
    try {
      const raw = Buffer.from(value.slice(VERSION.length + 1), 'base64url');
      if (raw.length < 29) return null;
      const decipher = createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12));
      decipher.setAAD(Buffer.from(`${VERSION}:${purpose}`));
      decipher.setAuthTag(raw.subarray(12, 28));
      const json = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
      const payload = JSON.parse(json) as T & { exp?: number };
      if (typeof payload.exp === 'number' && payload.exp <= nowSeconds) return null;
      return payload;
    } catch {
      return null;
    }
  }
}
