const MAX_EMAIL_LENGTH = 254;
const MAX_NAME_LENGTH = 64;

// Vardo dalyje — tik raidės, skaitmenys ir ženklai, kurie adrese leidžiami be kabučių, todėl
// reikšmėje negali būti nei kelių adresų (kablelio, kabliataškio), nei antraštės dalių; taškas
// tik skiria vardo dalis (ne pradžioje, ne pabaigoje ir ne du iš eilės).
// Tik lotyniškos raidės: adresų su kitomis laiškų siuntimo paslauga (Postmark) nepriima.
const NAME_PART = "[a-z0-9!#$%&'*+/=?^_`{|}~-]+";
const DOMAIN_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const EMAIL_PATTERN = new RegExp(
  `^(${NAME_PART}(?:\\.${NAME_PART})*)@(?:${DOMAIN_LABEL}\\.)+[a-z]{2,63}$`,
);

// Įvestas adresas saugomas be tarpų kraštuose ir mažosiomis raidėmis; tuščias reiškia „nėra“.
// Ne tekstas grąžinamas nepakeistas — jį atmeta `isMailableEmail`.
export const normalizeEmail = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;

  return value.trim().toLowerCase() || null;
};

// Vienas įprastas adresas, kuriuo laiškas tikrai gali būti išsiųstas (jau sutvarkytas
// `normalizeEmail`).
export const isMailableEmail = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length > MAX_EMAIL_LENGTH) return false;

  const [, name] = EMAIL_PATTERN.exec(value) ?? [];
  return !!name && name.length <= MAX_NAME_LENGTH;
};
