import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'crypto';

// AAD sprendimas (#85, 22 kl.): prie esamo leidimo turėtojas prisijungia pats — įveda leidimo
// numerį ir išdavimo datą, o sistema leidime nurodytu turėtojo el. paštu išsiunčia vienkartinį
// kodą. Čia surašytos šios eigos taisyklės, kurioms nereikia duomenų bazės.

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

export const JOIN_CODE_LENGTH = 6;
export const JOIN_CODE_VALID_MINUTES = 15;

// AAD nurodyta riba: ne daugiau kaip 5 nesėkmingi bandymai per valandą (neteisingas leidimo
// numeris ar data, neteisingas kodas); ją pasiekus bandyti negalima valandą.
export const JOIN_FAILURE_LIMIT = 5;
const JOIN_FAILURE_WINDOW_MS = HOUR_MS;
const JOIN_BLOCK_MS = HOUR_MS;

// Kodų siuntimo ribos (AAD jų nenurodė): kad turėtojo pašto dėžutės nebūtų galima užversti
// laiškais, tam pačiam leidimui naudotojas kito kodo gali prašyti po minutės, o per valandą
// vienas naudotojas ir vienas leidimas gauna ne daugiau kaip 10 kodų. Vienam leidimui vienas
// naudotojas gauna dar mažiau, kad pats neišnaudotų visų leidimui skirtų kodų.
export const JOIN_RESEND_AFTER_MS = MINUTE_MS;
export const JOIN_CODES_PER_HOUR = 10;
export const JOIN_CODES_PER_HOUR_BY_USER_FOR_PERMIT = 3;
export const JOIN_CODES_WINDOW_MS = HOUR_MS;

// Kiek laikomi išsiųstų kodų ir nesėkmingų bandymų įrašai.
export const JOIN_RECORDS_KEPT_MS = 30 * 24 * HOUR_MS;

const FIRST_ISSUE_DAY = '1900-01-01';

// Diena `YYYY-MM-DD` pavidalu, kuri kalendoriuje iš tikrųjų yra (ne 2026-02-31) ir kada leidimas
// galėjo būti išduotas.
export const isCalendarDay = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < FIRST_ISSUE_DAY) return false;

  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
};

// Valdymo ženklų (tarp jų ir nulinio baito, kurio duomenų bazė nepriima) leidimo numeryje nebūna.
export const hasControlCharacter = (text: string): boolean =>
  Array.from(text).some((character) => character < ' ' || character === '\u007f');

// Šešių skaitmenų kodą iš paprastos santraukos atkurti perrinkimu galima akimirksniu, todėl
// santrauka skaičiuojama su raktu, kurio duomenų bazėje nėra: vien perskaičius lentelę (pvz. iš
// atsarginės kopijos) kodo sužinoti negalima. Atskiros paslapties šiam reikalui aplinkose nėra,
// todėl raktas išvedamas iš tos, kuria programa jungiasi prie autentifikacijos serviso. Be jos
// raktas būtų visiems žinomas, todėl kodai tada neišduodami (išskyrus automatinius testus).
const codeKey = (): Buffer => {
  const secret = process.env.AUTH_API_KEY || '';
  if (!secret && process.env.NODE_ENV !== 'test') {
    throw new Error('AUTH_API_KEY is required to issue permit join codes');
  }

  return createHmac('sha256', secret).update('permit-join-code').digest();
};

const hashJoinCode = (code: string, salt: string): string =>
  createHmac('sha256', codeKey()).update(`${salt}:${code}`).digest('hex');

// Duomenų bazėje saugomas ne kodas, o jo santrauka su atsitiktine druska.
export const createJoinCode = (): { code: string; salt: string; hash: string } => {
  const code = String(randomInt(0, 10 ** JOIN_CODE_LENGTH)).padStart(JOIN_CODE_LENGTH, '0');
  const salt = randomBytes(16).toString('hex');

  return { code, salt, hash: hashJoinCode(code, salt) };
};

export const isJoinCode = (code: string, salt: string, hash: string): boolean => {
  const actual = Buffer.from(hashJoinCode(code, salt), 'hex');
  const expected = Buffer.from(hash, 'hex');

  return actual.length === expected.length && timingSafeEqual(actual, expected);
};

const newestFirst = (times: Date[]): number[] =>
  times.map((time) => time.getTime()).sort((a, b) => b - a);

// Iki kada naudotojas negali bandyti: kai penki paskutiniai nesėkmingi bandymai telpa į vieną
// valandą, pertrauka trunka valandą nuo paskutiniojo. Kol ji trunka, bandymai nepriimami, todėl
// naujų nesėkmių neatsiranda ir pakanka žiūrėti į penkis paskutinius.
export const blockedUntil = (failures: Date[], now: Date): Date | null => {
  const latest = newestFirst(failures).slice(0, JOIN_FAILURE_LIMIT);
  if (latest.length < JOIN_FAILURE_LIMIT) return null;
  if (latest[0] - latest[latest.length - 1] > JOIN_FAILURE_WINDOW_MS) return null;

  const until = latest[0] + JOIN_BLOCK_MS;
  return until > now.getTime() ? new Date(until) : null;
};

// Nuo kada vėl galima tai, ko per `windowMs` leidžiama ne daugiau kaip `limit` kartų
// (`times` — ankstesnių kartų laikai); `null` — galima jau dabar.
export const limitedUntil = (
  times: Date[],
  limit: number,
  windowMs: number,
  now: Date,
): Date | null => {
  const latest = newestFirst(times);
  if (latest.length < limit) return null;

  const until = latest[limit - 1] + windowMs;
  return until > now.getTime() ? new Date(until) : null;
};
