import { describe, expect, it } from 'vitest';
import {
  buildSchemaRepairMessages,
  checkBlockedTopics,
  redactMessages,
  redactPii,
  validateJsonAgainstSchema,
} from '../../packages/guardrails/src/index.js';

describe('Guardrails: PII redaction (EN + Hindi)', () => {
  it('redacts Indian phone, email, Aadhaar, and PAN', () => {
    const input = 'Call +91 98765-43210 or email user@tomato.in. Aadhaar 2345 6789 0123 and PAN ABCDE1234F.';
    const res = redactPii(input);
    expect(res.count).toBe(4);
    expect(res.text).toContain('[REDACTED_PHONE]');
    expect(res.text).toContain('[REDACTED_EMAIL]');
    expect(res.text).toContain('[REDACTED_AADHAAR]');
    expect(res.text).toContain('[REDACTED_PAN]');
    expect(res.text).not.toContain('98765');
    expect(res.text).not.toContain('user@tomato.in');
    expect(res.text).not.toContain('2345 6789 0123');
    expect(res.text).not.toContain('ABCDE1234F');
  });

  it('redacts Hindi / Devanagari phone numbers and Aadhaar numbers', () => {
    const input = 'मेरा नंबर ९८७६५४३२१० है और आधार संख्या २३४५ ६७८९ ०१२३ है।';
    const res = redactPii(input);
    expect(res.count).toBe(2);
    expect(res.text).toContain('[REDACTED_PHONE]');
    expect(res.text).toContain('[REDACTED_AADHAAR]');
    expect(res.types).toContain('PHONE_HI');
    expect(res.types).toContain('AADHAAR_HI');
  });

  it('redacts across chat messages array', () => {
    const out = redactMessages([
      { role: 'system', content: 'You are Tomato support.' },
      { role: 'user', content: 'My email is rohan@example.com and phone 9811122233' },
    ]);
    expect(out.count).toBe(2);
    expect(out.messages[1].content).toBe('My email is [REDACTED_EMAIL] and phone [REDACTED_PHONE]');
  });
});

describe('Guardrails: Blocked topics policy', () => {
  it('blocks disallowed topics case-insensitively', () => {
    const res = checkBlockedTopics(
      [{ role: 'user', content: 'Tell me about competitor pricing secrets' }],
      ['crypto', 'competitor pricing']
    );
    expect(res.blocked).toBe(true);
    expect(res.topic).toBe('competitor pricing');
  });

  it('allows normal support queries', () => {
    const res = checkBlockedTopics(
      [{ role: 'user', content: 'Where is my biryani order ORD-1001?' }],
      ['crypto', 'politics']
    );
    expect(res.blocked).toBe(false);
  });
});

describe('Guardrails: JSON schema validation & repair builder', () => {
  const schema = {
    type: 'object',
    required: ['decision', 'refund_inr'],
    properties: {
      decision: { type: 'string', enum: ['APPROVE', 'DENY'] },
      refund_inr: { type: 'number', minimum: 0 },
    },
  };

  it('accepts valid JSON matching schema (including fenced JSON)', () => {
    const res = validateJsonAgainstSchema('```json\n{"decision":"APPROVE","refund_inr":250}\n```', schema);
    expect(res.valid).toBe(true);
  });

  it('rejects invalid output and builds repair prompt with exact errors', () => {
    const res = validateJsonAgainstSchema('{"decision":"MAYBE"}', schema);
    expect(res.valid).toBe(false);
    expect(res.errors.length).toBeGreaterThanOrEqual(2);
    const repairMsgs = buildSchemaRepairMessages([{ role: 'user', content: 'Refund?' }], '{"decision":"MAYBE"}', schema, res.errors);
    expect(repairMsgs).toHaveLength(3);
    expect(String(repairMsgs[2].content)).toContain('failed JSON Schema validation');
  });
});
