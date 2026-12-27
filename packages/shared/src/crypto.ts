import crypto from 'node:crypto';

export function generateId(prefix = 'id'): string {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

export function generateApiKey(teamSlug = 'team'): { rawKey: string; keyPrefix: string; keyHash: string } {
  const cleanSlug = teamSlug.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'team';
  const secret = crypto.randomBytes(20).toString('base64url');
  const rawKey = `tm_${cleanSlug}_${secret}`;
  const keyPrefix = rawKey.slice(0, 14) + '...';
  const keyHash = hashApiKey(rawKey);
  return { rawKey, keyPrefix, keyHash };
}

export function hashApiKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

export function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
