import type { ChatMessage } from '@tomato/shared';

export type PiiType = 'EMAIL' | 'PHONE' | 'AADHAAR' | 'PAN' | 'PHONE_HI' | 'AADHAAR_HI';

export interface PiiRedactionResult {
  text: string;
  count: number;
  types: PiiType[];
}

const DEVANAGARI_DIGITS: Record<string, string> = {
  '०': '0',
  '१': '1',
  '२': '2',
  '३': '3',
  '४': '4',
  '५': '5',
  '६': '6',
  '७': '7',
  '८': '8',
  '९': '9',
};

function devanagariToAscii(str: string): string {
  return str.replace(/[०-९]/g, (ch) => DEVANAGARI_DIGITS[ch] ?? ch);
}

// Patterns ordered from most specific to least specific to avoid partial collisions
const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PAN_REGEX = /\b[A-Z]{5}[0-9]{4}[A-Z]\b/g;
// Aadhaar: 12 digits starting with 2-9, optionally spaced/hyphenated in 4-4-4 groups
const AADHAAR_REGEX = /(?<![A-Za-z0-9-])([2-9]\d{3}[\s-]\d{4}[\s-]\d{4}|[2-9]\d{11})(?![A-Za-z0-9-])/g;
// Indian & international phone numbers (+91 / 0 / plain 10-digit starting 6-9)
const PHONE_REGEX = /(?<![A-Za-z0-9-])(?:\+91[\s-]?\d{5}[\s-]?\d{5}|\+91[\s-]?\d{10}|\+\d{1,3}[\s-]?\d{3,4}[\s-]?\d{3,4}[\s-]?\d{3,4}|0[6-9]\d{9}|[6-9]\d{4}[\s-]\d{5}|[6-9]\d{9})(?![A-Za-z0-9-])/g;

// Hindi / Devanagari PII patterns (Devanagari digits ०-९)
const AADHAAR_HI_REGEX = /(?<![०-९])([२-९][०-९]{3}[\s-]?[०-९]{4}[\s-]?[०-९]{4})(?![०-९])/g;
const PHONE_HI_REGEX = /(?<![०-९])((?:\+९१[\s-]?)?[६-९][०-९]{4}[\s-]?[०-९]{5})(?![०-९])/g;

// Contextual Hindi PII phrases where digits may be ASCII or Devanagari
const HI_AADHAAR_CONTEXT_REGEX = /(आधार(?:\s*(?:नंबर|संख्या|कार्ड|नं\.?))?[\s:ः=-]*)([०-९2-9][\d०-९\s-]{10,14})/gi;
const HI_PHONE_CONTEXT_REGEX = /((?:फ़ोन|फोन|मोबाइल|नंबर|दूरभाष|संपर्क)(?:\s*(?:नंबर|संख्या|नं\.?))?[\s:ः=-]*)(\+?[\d०-९][\d०-९\s-]{8,14})/gi;

export function redactPii(input: string): PiiRedactionResult {
  if (!input) return { text: input, count: 0, types: [] };

  let text = input;
  let count = 0;
  const types = new Set<PiiType>();

  // 1. Emails
  text = text.replace(EMAIL_REGEX, () => {
    count++;
    types.add('EMAIL');
    return '[REDACTED_EMAIL]';
  });

  // 2. PAN cards
  text = text.replace(PAN_REGEX, () => {
    count++;
    types.add('PAN');
    return '[REDACTED_PAN]';
  });

  // 3. Contextual Hindi Aadhaar
  text = text.replace(HI_AADHAAR_CONTEXT_REGEX, (match, prefix: string, value: string) => {
    const normalized = devanagariToAscii(value).replace(/[\s-]/g, '');
    if (normalized.length === 12 && /^[2-9]\d{11}$/.test(normalized)) {
      count++;
      types.add('AADHAAR_HI');
      return `${prefix}[REDACTED_AADHAAR]`;
    }
    return match;
  });

  // 4. Standalone Devanagari-digit Aadhaar
  text = text.replace(AADHAAR_HI_REGEX, () => {
    count++;
    types.add('AADHAAR_HI');
    return '[REDACTED_AADHAAR]';
  });

  // 5. Standard Aadhaar (12 digits)
  text = text.replace(AADHAAR_REGEX, () => {
    count++;
    types.add('AADHAAR');
    return '[REDACTED_AADHAAR]';
  });

  // 6. Contextual Hindi phone numbers
  text = text.replace(HI_PHONE_CONTEXT_REGEX, (match, prefix: string, value: string) => {
    const normalized = devanagariToAscii(value).replace(/[\s-]/g, '');
    if (normalized.length >= 10 && normalized.length <= 13) {
      count++;
      types.add('PHONE_HI');
      return `${prefix}[REDACTED_PHONE]`;
    }
    return match;
  });

  // 7. Standalone Devanagari-digit Indian phone numbers
  text = text.replace(PHONE_HI_REGEX, () => {
    count++;
    types.add('PHONE_HI');
    return '[REDACTED_PHONE]';
  });

  // 8. Standard phone numbers
  text = text.replace(PHONE_REGEX, () => {
    count++;
    types.add('PHONE');
    return '[REDACTED_PHONE]';
  });

  return { text, count, types: Array.from(types) };
}

export function redactMessages(messages: ChatMessage[]): {
  messages: ChatMessage[];
  count: number;
  types: PiiType[];
} {
  let totalCount = 0;
  const allTypes = new Set<PiiType>();

  const redacted = messages.map((msg) => {
    if (typeof msg.content === 'string') {
      const res = redactPii(msg.content);
      totalCount += res.count;
      res.types.forEach((t) => allTypes.add(t));
      return { ...msg, content: res.text };
    }
    if (Array.isArray(msg.content)) {
      const newParts = msg.content.map((part) => {
        if (part.type === 'text' && typeof part.text === 'string') {
          const res = redactPii(part.text);
          totalCount += res.count;
          res.types.forEach((t) => allTypes.add(t));
          return { ...part, text: res.text };
        }
        return part;
      });
      return { ...msg, content: newParts };
    }
    return msg;
  });

  return {
    messages: redacted,
    count: totalCount,
    types: Array.from(allTypes),
  };
}
