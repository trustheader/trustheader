import { describe, expect, it } from 'vitest';

import { parseDkimRecord } from '../../../../src/assessment/checks/dkim/record';

describe('DKIM key record parsing', () => {
  it('parses every standard key-record tag', () => {
    const parsed = parseDkimRecord(
      'v=DKIM1; k=ed25519; p=MTAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDA=; t=y:s; h=sha256:sha1; s=email:*; n=rotation=20key',
    );

    expect(parsed).toMatchObject({
      valid: true,
      revoked: false,
      tags: {
        v: 'DKIM1',
        k: 'ed25519',
        p: 'MTAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDA=',
        t: ['y', 's'],
        h: ['sha256', 'sha1'],
        s: ['email', '*'],
        n: 'rotation key',
      },
    });
    expect(parsed.errors).toEqual([]);
  });

  it('preserves and rejects an unsupported version without misreporting its position', () => {
    const parsed = parseDkimRecord('v=DKIM2; p=; T=y');

    expect(parsed.tags.v).toBe('DKIM2');
    expect(parsed.unknownTags).toEqual({ T: 'y' });
    expect(parsed.errors).toContain('The DKIM version DKIM2 is unsupported.');
    expect(parsed.errors).not.toContain(
      'The v tag must be first when present.',
    );
  });
});
