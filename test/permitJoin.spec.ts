import { createHash } from 'crypto';
import {
  JOIN_CODE_LENGTH,
  JOIN_FAILURE_LIMIT,
  blockedUntil,
  createJoinCode,
  hasControlCharacter,
  isCalendarDay,
  isJoinCode,
  limitedUntil,
} from '../modules/permitJoin';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const NOW = new Date('2026-11-29T12:00:00Z');
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * MINUTE);

describe('hasControlCharacter', () => {
  it.each([['A-Š-3/2014'], ['AV 12 2020'], ['12'], ['Nr. 5 „aptvaras“']])(
    'finds none in %p',
    (permitNumber) => {
      expect(hasControlCharacter(permitNumber)).toBe(false);
    },
  );

  it.each([['A\u0000B'], ['A\tB'], ['A\nB'], ['A\u001fB'], ['A\u007fB']])(
    'finds one in %j',
    (permitNumber) => {
      expect(hasControlCharacter(permitNumber)).toBe(true);
    },
  );
});

describe('isCalendarDay', () => {
  it.each([['2026-01-01'], ['2024-02-29'], ['1999-12-31']])('accepts %s', (day) => {
    expect(isCalendarDay(day)).toBe(true);
  });

  it.each([
    ['2026-02-31'],
    ['2025-02-29'],
    ['2026-13-01'],
    ['2026-00-10'],
    ['2026-1-1'],
    ['01.02.2026'],
    ['2026-01-01T00:00:00Z'],
    ['2026-01-01; DROP TABLE permits'],
    [''],
    // Diena, kurios duomenų bazė nepriima arba kada leidimų dar nebuvo.
    ['0000-01-01'],
    ['1899-12-31'],
  ])('refuses %p', (day) => {
    expect(isCalendarDay(day)).toBe(false);
  });
});

describe('join code', () => {
  it('is a number of the set length, also when it starts with zeros', () => {
    for (let i = 0; i < 200; i++) {
      expect(createJoinCode().code).toMatch(new RegExp(`^\\d{${JOIN_CODE_LENGTH}}$`));
    }
  });

  it('is not the same every time', () => {
    const codes = new Set(Array.from({ length: 50 }, () => createJoinCode().code));

    expect(codes.size).toBeGreaterThan(40);
  });

  it('is stored as a salted digest that only the code itself matches', () => {
    const { code, salt, hash } = createJoinCode();
    const other = code === '000000' ? '000001' : '000000';

    expect(hash).not.toContain(code);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(isJoinCode(code, salt, hash)).toBe(true);
    expect(isJoinCode(other, salt, hash)).toBe(false);
    expect(isJoinCode(code, 'kita-druska', hash)).toBe(false);
    expect(isJoinCode(code, salt, 'ne-santrauka')).toBe(false);
  });

  it('gives the same code a different digest each time', () => {
    const first = createJoinCode();
    const second = createJoinCode();

    expect(first.salt).not.toBe(second.salt);
    expect(isJoinCode(first.code, second.salt, first.hash)).toBe(false);
  });

  // Kas perskaito tik duomenų bazę (druską ir santrauką), kodo perrinkimu neatkuria: santraukai
  // reikia ir serverio paslapties.
  describe('with a server secret', () => {
    const settings = process.env;
    const secret = settings.AUTH_API_KEY;

    afterEach(() => {
      if (secret === undefined) delete settings.AUTH_API_KEY;
      else settings.AUTH_API_KEY = secret;
    });

    it('cannot be checked without the secret the digest was made with', () => {
      settings.AUTH_API_KEY = 'pirma-paslaptis';
      const { code, salt, hash } = createJoinCode();
      expect(isJoinCode(code, salt, hash)).toBe(true);

      settings.AUTH_API_KEY = 'kita-paslaptis';
      expect(isJoinCode(code, salt, hash)).toBe(false);

      delete settings.AUTH_API_KEY;
      expect(isJoinCode(code, salt, hash)).toBe(false);
    });

    // Be paslapties raktas būtų visiems žinomas, todėl kodai tada neišduodami.
    it('is not issued without the secret outside automated tests', () => {
      const environment = settings.NODE_ENV;
      delete settings.AUTH_API_KEY;
      try {
        settings.NODE_ENV = 'production';
        expect(() => createJoinCode()).toThrow('AUTH_API_KEY');

        settings.AUTH_API_KEY = 'pirma-paslaptis';
        expect(createJoinCode().code).toHaveLength(JOIN_CODE_LENGTH);
      } finally {
        settings.NODE_ENV = environment;
      }
    });

    it('is not a plain digest of the salt and the code', () => {
      settings.AUTH_API_KEY = 'pirma-paslaptis';
      const { code, salt, hash } = createJoinCode();
      const plain = createHash('sha256').update(`${salt}:${code}`).digest('hex');

      expect(hash).not.toBe(plain);
    });
  });
});

describe('blockedUntil', () => {
  it('does not block below the limit', () => {
    const failures = [1, 2, 3, 4].map(minutesAgo);

    expect(failures).toHaveLength(JOIN_FAILURE_LIMIT - 1);
    expect(blockedUntil(failures, NOW)).toBeNull();
  });

  it('blocks for an hour from the last of five failures made within an hour', () => {
    const failures = [50, 40, 30, 20, 10].map(minutesAgo);

    expect(blockedUntil(failures, NOW)).toEqual(new Date(minutesAgo(10).getTime() + HOUR));
  });

  it('does not block when the five latest failures do not fit into an hour', () => {
    const failures = [71, 40, 30, 20, 10].map(minutesAgo);

    expect(blockedUntil(failures, NOW)).toBeNull();
  });

  it('looks at the five latest failures in whatever order they are given', () => {
    const failures = [10, 300, 20, 50, 400, 30, 40].map(minutesAgo);

    expect(blockedUntil(failures, NOW)).toEqual(new Date(minutesAgo(10).getTime() + HOUR));
  });

  it('ends an hour after the last failure', () => {
    const failures = [100, 90, 80, 70, 61].map(minutesAgo);

    expect(blockedUntil(failures, NOW)).toBeNull();
    expect(blockedUntil(failures, minutesAgo(2))).toEqual(minutesAgo(1));
  });

  it('counts a failure after a served block together with the old ones only within an hour', () => {
    // Penkios nesėkmės prieš 2 val., pertrauka baigėsi; viena nauja nesėkmė dar neblokuoja.
    const failures = [125, 124, 123, 122, 121, 1].map(minutesAgo);

    expect(blockedUntil(failures, NOW)).toBeNull();
  });
});

describe('limitedUntil', () => {
  it('allows the action below the limit', () => {
    expect(limitedUntil([5, 10].map(minutesAgo), 3, HOUR, NOW)).toBeNull();
  });

  it('holds the action until the oldest of the latest allowed ones leaves the window', () => {
    const times = [5, 10, 50, 59].map(minutesAgo);

    expect(limitedUntil(times, 3, HOUR, NOW)).toEqual(new Date(minutesAgo(50).getTime() + HOUR));
  });

  it('ignores times that are already outside the window', () => {
    expect(limitedUntil([61, 70, 80].map(minutesAgo), 3, HOUR, NOW)).toBeNull();
  });

  it('works as a pause after a single action', () => {
    const sent = [new Date(NOW.getTime() - 20 * 1000)];

    expect(limitedUntil(sent, 1, MINUTE, NOW)).toEqual(new Date(NOW.getTime() + 40 * 1000));
    expect(limitedUntil([minutesAgo(2)], 1, MINUTE, NOW)).toBeNull();
  });
});
