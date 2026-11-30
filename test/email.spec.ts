import { isMailableEmail, normalizeEmail } from '../modules/email';

describe('normalizeEmail', () => {
  it('trims the address and puts it in lower case', () => {
    expect(normalizeEmail('  Jonas.Jonaitis@Example.LT ')).toBe('jonas.jonaitis@example.lt');
  });

  it.each([[''], ['   '], ['\t\n']])('reads %p as no address', (empty) => {
    expect(normalizeEmail(empty)).toBeNull();
  });

  it('leaves what is not text for the check to refuse', () => {
    expect(normalizeEmail(null)).toBeNull();
    expect(normalizeEmail(undefined)).toBeUndefined();
    expect(normalizeEmail(5)).toBe(5);
  });
});

describe('isMailableEmail', () => {
  it.each([
    ['jonas@example.lt'],
    ['jonas.jonaitis@example.lt'],
    ['vardas.pavarde+nllg@pastas.example.lt'],
    ['a_b-c@sub-domain.example.com'],
    ["o'neil@example.org"],
    [`${'a'.repeat(64)}@example.lt`],
    [`a@${'b'.repeat(63)}.lt`],
  ])('accepts %s', (email) => {
    expect(isMailableEmail(email)).toBe(true);
  });

  it.each([
    ['no at sign', 'ne-pastas'],
    ['no domain', 'jonas@'],
    ['no name', '@example.lt'],
    ['no top-level domain', 'jonas@example'],
    ['a one-letter top-level domain', 'jonas@example.l'],
    ['two at signs', 'jonas@jonaitis@example.lt'],
    ['a space', 'jonas jonaitis@example.lt'],
    ['a space around', ' jonas@example.lt'],
    ['upper case', 'Jonas@example.lt'],
    ['two addresses', 'jonas@example.lt,petras@example.lt'],
    ['a comma in the name', 'jonas,petras@example.lt'],
    ['a semicolon in the name', 'jonas;petras@example.lt'],
    ['a display name', 'jonas <jonas@example.lt>'],
    ['quotes', '"jonas"@example.lt'],
    ['a Lithuanian letter in the name', 'ąžuolas@example.lt'],
    ['a Lithuanian letter in the domain', 'jonas@ąžuolas.lt'],
    ['a line break', 'jonas@example.lt\nbcc: kitas@example.lt'],
    ['a carriage return', 'jonas@example.lt\r'],
    ['a zero byte', 'jonas@example.lt\u0000'],
    ['two dots in a row', 'jonas..jonaitis@example.lt'],
    ['a dot first', '.jonas@example.lt'],
    ['a dot before the at sign', 'jonas.@example.lt'],
    ['a dot after the at sign', 'jonas@.example.lt'],
    ['a dot at the end', 'jonas@example.lt.'],
    ['a hyphen at the start of the domain', 'jonas@-example.lt'],
    ['a hyphen at the end of a domain label', 'jonas@example-.lt'],
    ['a name longer than 64 characters', `${'a'.repeat(65)}@example.lt`],
    ['a domain label longer than 63 characters', `a@${'b'.repeat(64)}.lt`],
    ['more than 254 characters', `a@${'b.'.repeat(126)}lt`],
  ])('refuses an address with %s', (_case, email) => {
    expect(isMailableEmail(email)).toBe(false);
  });

  it.each([[null], [undefined], [5], [['jonas@example.lt']], [{ email: 'jonas@example.lt' }]])(
    'refuses %p, which is not text',
    (value) => {
      expect(isMailableEmail(value)).toBe(false);
    },
  );
});
