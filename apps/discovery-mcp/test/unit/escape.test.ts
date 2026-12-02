import { describe, expect, it } from 'vitest';
import { esc } from '../../src/graphdb.js';

describe('esc: text can never leave its string literal (audit P9-8)', () => {
  it('escapes quotes, backslashes and every control character', () => {
    const out = esc('a"b\\c\nd\re\tf\u0000g"""} ; DROP ALL ; { "');
    expect(out).not.toMatch(/(?<!\\)"/);        // every quote is preceded by a backslash
    // eslint-disable-next-line no-control-regex
    expect(out).not.toMatch(/[\u0000-\u001f]/);
    expect(out).toContain('\\n');
  });
});
