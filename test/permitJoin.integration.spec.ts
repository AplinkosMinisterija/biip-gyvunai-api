'use strict';

import { ServiceBroker } from 'moleculer';
import { AddressInfo } from 'net';
import path from 'path';
import { createTestBroker, knex, mailbox, resetDomainTables } from './helpers/testBroker';

// AAD sprendimas (#85, 22–24 kl.): turėtojas prie esamo leidimo prisijungia įvedęs leidimo numerį
// ir datą bei kodą, išsiųstą leidime nurodytu turėtojo el. paštu. Užklausos siunčiamos per tikrą
// API gateway (HTTP).
process.env.PORT = '0';

type AuthUser = { id: number; type: 'USER' | 'ADMIN'; firstName: string; lastName: string };

const AUTH_USERS: Record<string, AuthUser> = {
  holder: { id: 990201, type: 'USER', firstName: 'Jonas', lastName: 'Turėtojas' },
  other: { id: 990202, type: 'USER', firstName: 'Petras', lastName: 'Kitas' },
  employee: { id: 990203, type: 'USER', firstName: 'Ona', lastName: 'Darbuotoja' },
  colleague: { id: 990204, type: 'USER', firstName: 'Rasa', lastName: 'Kolegė' },
  admin: { id: 990205, type: 'ADMIN', firstName: 'Testas', lastName: 'Administratorius' },
};

const HOLDER_EMAIL = 'turetojas@example.lt';
const PERMIT_NUMBER = 'A-Š-3/2014';
// Leidimų datos saugomos vidurnakčiu: 2026-03-10 00:00 Vilniuje yra 2026-03-09 22:00 UTC.
const ISSUED_AT = new Date('2026-03-09T22:00:00Z');
const ISSUE_DAY = '2026-03-10';
const MUNICIPALITY = { id: 13, name: 'Vilniaus m. sav.' };

const MINUTE = 60 * 1000;
const insertId = (row: any) => Number(typeof row === 'object' ? row.id : row);

describe('joining an existing permit (integration)', () => {
  let broker: ServiceBroker;
  let baseUrl: string;
  let tenant: number;
  const localUserId: Record<string, number> = {};

  const request = async (
    method: string,
    url: string,
    token?: keyof typeof AUTH_USERS,
    body?: unknown,
    profile?: number,
  ) => {
    const response = await fetch(`${baseUrl}/gyvunai/api${url}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'Content-Type': 'application/json',
        ...(profile ? { 'x-profile': String(profile) } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };

  const askCode = (
    token: keyof typeof AUTH_USERS | undefined,
    body: Record<string, unknown> = { permitNumber: PERMIT_NUMBER, issueDate: ISSUE_DAY },
    profile?: number,
  ) => request('POST', '/permits/joins', token, body, profile);

  const confirm = (
    token: keyof typeof AUTH_USERS,
    body: { id: unknown; code: unknown },
    profile?: number,
  ) => request('POST', '/permits/joins/confirm', token, body, profile);

  const createPermit = async (fields: Record<string, unknown> = {}): Promise<number> => {
    const [row] = await knex('permits')
      .insert({
        permitNumber: PERMIT_NUMBER,
        issueDate: ISSUED_AT,
        issuerId: 1,
        type: 'AVIARY',
        holderEmail: HOLDER_EMAIL,
        municipality: JSON.stringify(MUNICIPALITY),
        createdAt: new Date(),
        ...fields,
      })
      .returning('id');
    return insertId(row);
  };

  const permitRow = (id: number) => knex('permits').where({ id }).first();
  const failuresOf = (user: string) =>
    knex('permitJoinFailures').where({ userId: localUserId[user] }).orderBy('id');
  const lastCode = () => mailbox.codes[mailbox.codes.length - 1].code;
  const wrongCode = () => (lastCode() === '000000' ? '000001' : '000000');
  // „Laikas praėjo“: visi ligšioliniai kodai ir nesėkmės nukeliami į praeitį.
  const passTime = async (ms: number) => {
    const ago = knex.raw(`? * interval '1 millisecond'`, [ms]);
    await knex('permitJoinRequests').update({
      createdAt: knex.raw('created_at - ?', [ago]),
      expiresAt: knex.raw('expires_at - ?', [ago]),
    });
    await knex('permitJoinFailures').update({ createdAt: knex.raw('created_at - ?', [ago]) });
  };

  beforeAll(async () => {
    await resetDomainTables();
    broker = await createTestBroker();
    broker.createService({
      name: 'auth.users',
      actions: {
        resolveToken: {
          visibility: 'public',
          handler: (ctx) => AUTH_USERS[(ctx.meta as { authToken: string }).authToken],
        },
      },
    });
    const api = broker.loadService(path.join(__dirname, '../services/api.service.ts'));
    await broker.waitForServices(['api', 'auth.users']);
    const { port } = (api as any).server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;

    for (const [key, authUser] of Object.entries(AUTH_USERS)) {
      const user: { id: number } = await broker.call('users.findOrCreate', { authUser });
      localUserId[key] = user.id;
    }

    const [tenantRow] = await knex('tenants')
      .insert({ name: 'UAB „Testinis aptvaras“', createdAt: new Date() })
      .returning('id');
    tenant = insertId(tenantRow);
    await knex('tenantUsers').insert(
      ['employee', 'colleague'].map((member) => ({
        tenantId: tenant,
        userId: localUserId[member],
        role: 'USER',
        createdAt: new Date(),
      })),
    );
  });

  afterAll(async () => {
    await broker.stop();
    await resetDomainTables();
    await knex('tenantUsers').where({ tenantId: tenant }).delete();
    await knex('tenants').where({ id: tenant }).delete();
    await knex('users').whereIn('id', Object.values(localUserId)).delete();
    await knex.destroy();
  });

  beforeEach(async () => {
    await resetDomainTables();
    mailbox.codes.length = 0;
    mailbox.notices.length = 0;
    mailbox.failNextCode = false;
    mailbox.failNextNotice = false;
  });

  describe('asking for a code', () => {
    it('sends a code to the holder e-mail of the permit and tells neither to the caller', async () => {
      const permitId = await createPermit();

      const response = await askCode('holder');

      expect(response.status).toBe(200);
      expect(Object.keys(response.body).sort()).toEqual(['expiresAt', 'id', 'resendAt']);
      expect(mailbox.codes).toEqual([
        {
          email: HOLDER_EMAIL,
          code: expect.stringMatching(/^\d{6}$/),
          permitNumber: PERMIT_NUMBER,
          requestedBy: 'Jonas Turėtojas',
          validMinutes: 15,
        },
      ]);
      expect(JSON.stringify(response.body)).not.toContain(HOLDER_EMAIL);
      expect(JSON.stringify(response.body)).not.toContain(lastCode());

      const stored = await knex('permitJoinRequests').where({ id: response.body.id }).first();
      expect(stored).toMatchObject({
        permitId,
        userId: localUserId.holder,
        tenantId: null,
        email: HOLDER_EMAIL,
        confirmedAt: null,
      });
      expect(JSON.stringify(stored)).not.toContain(lastCode());
      expect(new Date(response.body.expiresAt).getTime() - Date.now()).toBeGreaterThan(14 * MINUTE);
      expect(new Date(response.body.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(
        15 * MINUTE,
      );
    });

    it('names the company when the caller acts for one', async () => {
      await createPermit();

      const response = await askCode('employee', undefined, tenant);

      expect(response.status).toBe(200);
      expect(mailbox.codes[0].requestedBy).toBe('UAB „Testinis aptvaras“ (Ona Darbuotoja)');
    });

    it.each([
      ['in another letter case', 'a-š-3/2014'],
      ['with spaces around', `  ${PERMIT_NUMBER}  `],
    ])('finds the permit by its number written %s', async (_case, permitNumber) => {
      await createPermit();

      const response = await askCode('holder', { permitNumber, issueDate: ISSUE_DAY });

      expect(response.status).toBe(200);
      expect(mailbox.codes).toHaveLength(1);
    });

    it('finds a number with spaces however many spaces are typed', async () => {
      await createPermit({ permitNumber: 'AV  12 2020' });

      const response = await askCode('holder', {
        permitNumber: 'av 12   2020',
        issueDate: ISSUE_DAY,
      });

      expect(response.status).toBe(200);
    });

    // Tarpai ir raidžių dydis abiejose pusėse suvienodinami ta pačia duomenų bazės išraiška.
    it.each([
      ['a non-breaking space in the stored number', 'AB\u00a012', 'ab 12'],
      ['a non-breaking space in the typed number', 'AB 12', 'ab\u00a012'],
      ['Lithuanian letters in another case', 'ĄŽ-Š/5', 'ąž-š/5'],
    ])('finds the permit despite %s', async (_case, stored, typed) => {
      await createPermit({ permitNumber: stored });

      const response = await askCode('holder', { permitNumber: typed, issueDate: ISSUE_DAY });

      expect(response.status).toBe(200);
    });

    it.each([
      ['another number', { permitNumber: 'A-Š-4/2014', issueDate: ISSUE_DAY }],
      ['a part of the number', { permitNumber: 'A-Š-3', issueDate: ISSUE_DAY }],
      ['a pattern instead of the number', { permitNumber: '%', issueDate: ISSUE_DAY }],
      [
        'the day before (the same day in UTC)',
        { permitNumber: PERMIT_NUMBER, issueDate: '2026-03-09' },
      ],
      ['the day after', { permitNumber: PERMIT_NUMBER, issueDate: '2026-03-11' }],
    ])('does not find the permit by %s and counts a failed attempt', async (_case, body) => {
      await createPermit();

      const response = await askCode('holder', body);

      expect(response.status).toBe(404);
      expect(response.body.type).toBe('PERMIT_NOT_FOUND');
      expect(mailbox.codes).toHaveLength(0);
      expect(await failuresOf('holder')).toHaveLength(1);
    });

    it('does not find a revoked permit', async () => {
      await createPermit({ deletedAt: new Date() });

      const response = await askCode('holder');

      expect(response.body.type).toBe('PERMIT_NOT_FOUND');
      expect(mailbox.codes).toHaveLength(0);
    });

    it.each([
      ['a day that does not exist', { permitNumber: PERMIT_NUMBER, issueDate: '2026-02-31' }],
      ['a date in another form', { permitNumber: PERMIT_NUMBER, issueDate: '10.03.2026' }],
      ['no date', { permitNumber: PERMIT_NUMBER }],
      ['an empty number', { permitNumber: '   ', issueDate: ISSUE_DAY }],
      ['no number', { issueDate: ISSUE_DAY }],
      ['a number that is not text', { permitNumber: { $ne: '' }, issueDate: ISSUE_DAY }],
      ['a control character in the number', { permitNumber: 'A\u0000B', issueDate: ISSUE_DAY }],
      ['a day before any permit', { permitNumber: PERMIT_NUMBER, issueDate: '0000-01-01' }],
    ])('refuses %s without counting a failed attempt', async (_case, body) => {
      await createPermit();

      const response = await askCode('holder', body);

      expect(response.status).toBe(422);
      expect(mailbox.codes).toHaveLength(0);
      expect(await failuresOf('holder')).toHaveLength(0);
    });

    it('tells the holder that the permit is already theirs', async () => {
      await createPermit({ users: JSON.stringify([localUserId.holder]) });

      const response = await askCode('holder');

      expect(response.status).toBe(409);
      expect(response.body.type).toBe('PERMIT_ALREADY_JOINED');
      expect(mailbox.codes).toHaveLength(0);
    });

    it('tells a company member that the permit is already the company`s', async () => {
      await createPermit({ tenantId: tenant });

      const response = await askCode('employee', undefined, tenant);

      expect(response.body.type).toBe('PERMIT_ALREADY_JOINED');
    });

    it.each([
      ['another person', 'holder' as const, () => ({ users: JSON.stringify([localUserId.other]) })],
      ['a company', 'holder' as const, () => ({ tenantId: tenant })],
      // Darbuotojas asmeniškai nėra savo įmonės leidimo turėtojas.
      [
        'the caller`s company, when the caller acts personally',
        'employee' as const,
        () => ({ tenantId: tenant }),
      ],
    ])('does not send a code for a permit held by %s', async (_case, caller, holder) => {
      await createPermit(holder());

      const response = await askCode(caller);

      expect(response.status).toBe(409);
      expect(response.body.type).toBe('PERMIT_HAS_HOLDER');
      expect(mailbox.codes).toHaveLength(0);
      expect(await failuresOf(caller)).toHaveLength(0);
    });

    it('does not send a code to a company for a permit its member holds personally', async () => {
      await createPermit({ users: JSON.stringify([localUserId.employee]) });

      const response = await askCode('employee', undefined, tenant);

      expect(response.body.type).toBe('PERMIT_HAS_HOLDER');
    });

    it('sends the caller to the agency when the permit has no holder e-mail', async () => {
      await createPermit({ holderEmail: null });

      const response = await askCode('holder');

      expect(response.status).toBe(409);
      expect(response.body.type).toBe('PERMIT_HOLDER_EMAIL_MISSING');
      expect(mailbox.codes).toHaveLength(0);
      expect(await failuresOf('holder')).toHaveLength(0);
    });

    it('does not guess between two permits with the same number and date', async () => {
      await createPermit();
      await createPermit({ holderEmail: 'kitas@example.lt', issuerId: 2 });

      const response = await askCode('holder');

      expect(response.status).toBe(409);
      expect(response.body.type).toBe('PERMIT_NOT_UNIQUE');
      expect(mailbox.codes).toHaveLength(0);
    });

    it('holds a second code for the same permit for a minute', async () => {
      await createPermit();
      const first = await askCode('holder');
      const firstCode = lastCode();

      const tooSoon = await askCode('holder');

      expect(tooSoon.status).toBe(429);
      expect(tooSoon.body.type).toBe('JOIN_CODE_RECENTLY_SENT');
      expect(tooSoon.body.data.retryAt).toBe(first.body.resendAt);
      expect(mailbox.codes).toHaveLength(1);

      await passTime(61 * 1000);
      const again = await askCode('holder');

      expect(again.status).toBe(200);
      expect(mailbox.codes).toHaveLength(2);
      // Galioja tik naujausias kodas.
      const withOldCode = await confirm('holder', { id: first.body.id, code: firstCode });
      expect(withOldCode.body.type).toBe('JOIN_REQUEST_EXPIRED');
    });

    it('sends one person no more than 10 codes an hour', async () => {
      for (let i = 0; i < 10; i++) {
        await createPermit({ permitNumber: `RIBA-${i}` });
        const response = await askCode('holder', {
          permitNumber: `RIBA-${i}`,
          issueDate: ISSUE_DAY,
        });
        expect(response.status).toBe(200);
      }
      await createPermit();

      const eleventh = await askCode('holder');

      expect(eleventh.status).toBe(429);
      expect(eleventh.body.type).toBe('TOO_MANY_ATTEMPTS');
      expect(mailbox.codes).toHaveLength(10);

      await passTime(61 * MINUTE);
      expect((await askCode('holder')).status).toBe(200);
    });

    it('sends one person no more than 3 codes an hour for the same permit', async () => {
      await createPermit();
      for (let i = 0; i < 3; i++) {
        expect((await askCode('holder')).status).toBe(200);
        await passTime(61 * 1000);
      }

      const fourth = await askCode('holder');

      expect(fourth.status).toBe(429);
      expect(fourth.body.type).toBe('TOO_MANY_ATTEMPTS');
      expect(mailbox.codes).toHaveLength(3);
      // Vienas žmogus neišnaudoja leidimui skirtų kodų: kitas naudotojas savąjį gauna.
      expect((await askCode('other')).status).toBe(200);
    });

    it('forgets codes and failed attempts older than 30 days', async () => {
      await createPermit();
      await askCode('holder', { permitNumber: 'NERA-TOKIO', issueDate: ISSUE_DAY });
      await askCode('holder');
      expect(await knex('permitJoinRequests')).toHaveLength(1);
      expect(await failuresOf('holder')).toHaveLength(1);

      await passTime(30 * 24 * 60 * MINUTE + MINUTE);
      await askCode('other');

      expect(await knex('permitJoinRequests').where({ userId: localUserId.holder })).toHaveLength(
        0,
      );
      expect(await failuresOf('holder')).toHaveLength(0);
    });

    it('sends no more than 10 codes an hour for one permit, whoever asks', async () => {
      const permitId = await createPermit();
      await knex('permitJoinRequests').insert(
        Array.from({ length: 10 }, (_item, index) => ({
          permitId,
          userId: 880000 + index,
          email: HOLDER_EMAIL,
          codeHash: 'x',
          codeSalt: 'x',
          expiresAt: new Date(),
          createdAt: new Date(Date.now() - 5 * MINUTE),
        })),
      );

      const response = await askCode('holder');

      expect(response.status).toBe(429);
      expect(response.body.type).toBe('TOO_MANY_ATTEMPTS');
      expect(mailbox.codes).toHaveLength(0);
    });

    // Laiškų tarnybos klaidoje būna pats adresas — kviečiantysis jo gauti neturi.
    it('says only that the code was not sent when the e-mail service refuses the address', async () => {
      await createPermit();
      mailbox.failNextCode = true;

      const failed = await askCode('holder');

      expect(failed.status).toBe(424);
      expect(failed.body.type).toBe('JOIN_CODE_NOT_SENT');
      expect(JSON.stringify(failed.body)).not.toContain(HOLDER_EMAIL);
      expect(JSON.stringify(failed.body)).not.toContain('inactive');
    });

    it('leaves nothing behind when the e-mail could not be sent', async () => {
      await createPermit();
      mailbox.failNextCode = true;

      await askCode('holder');
      expect(await knex('permitJoinRequests')).toHaveLength(0);

      const retried = await askCode('holder');
      expect(retried.status).toBe(200);
      expect(mailbox.codes).toHaveLength(1);
    });

    it.each([
      ['an administrator', 'admin' as const],
      ['a caller without login', undefined],
    ])('is not open to %s', async (_case, token) => {
      await createPermit();

      const response = await askCode(token);

      expect(response.status).toBe(401);
      expect(mailbox.codes).toHaveLength(0);
    });
  });

  describe('failed attempts', () => {
    const wrongNumber = { permitNumber: 'NERA-TOKIO', issueDate: ISSUE_DAY };

    it('block the user for an hour after the fifth one within an hour', async () => {
      await createPermit();
      for (let i = 0; i < 4; i++) {
        expect((await askCode('holder', wrongNumber)).body.type).toBe('PERMIT_NOT_FOUND');
      }

      const fifth = await askCode('holder', wrongNumber);

      expect(fifth.status).toBe(429);
      expect(fifth.body.type).toBe('TOO_MANY_ATTEMPTS');
      const retryAt = new Date(fifth.body.data.retryAt).getTime();
      expect(retryAt - Date.now()).toBeGreaterThan(59 * MINUTE);
      expect(retryAt - Date.now()).toBeLessThanOrEqual(60 * MINUTE);

      // Kol trunka pertrauka, nepriimamas ir teisingas numeris, o nesėkmių nebedaugėja.
      const correct = await askCode('holder');
      expect(correct.status).toBe(429);
      expect(correct.body.data.retryAt).toBe(fifth.body.data.retryAt);
      expect(mailbox.codes).toHaveLength(0);
      expect(await failuresOf('holder')).toHaveLength(5);

      // Kitam naudotojui tai netrukdo.
      expect((await askCode('other')).status).toBe(200);
    });

    it('stop blocking when the hour has passed', async () => {
      await createPermit();
      for (let i = 0; i < 5; i++) await askCode('holder', wrongNumber);

      await passTime(59 * MINUTE);
      expect((await askCode('holder')).status).toBe(429);

      await passTime(2 * MINUTE);
      expect((await askCode('holder')).status).toBe(200);
    });

    it('are counted together for wrong permit data and wrong codes', async () => {
      await createPermit();
      for (let i = 0; i < 3; i++) await askCode('holder', wrongNumber);
      const asked = await askCode('holder');

      const fourth = await confirm('holder', { id: asked.body.id, code: wrongCode() });
      const fifth = await confirm('holder', { id: asked.body.id, code: wrongCode() });

      expect(fourth.status).toBe(422);
      expect(fourth.body.type).toBe('JOIN_CODE_INVALID');
      expect(fifth.status).toBe(429);
      expect(fifth.body.type).toBe('TOO_MANY_ATTEMPTS');
      expect((await failuresOf('holder')).map((failure) => failure.kind)).toEqual([
        'PERMIT',
        'PERMIT',
        'PERMIT',
        'CODE',
        'CODE',
      ]);
    });

    it('keep a blocked user from confirming even the right code', async () => {
      const permitId = await createPermit();
      const asked = await askCode('holder');
      for (let i = 0; i < 5; i++) await askCode('holder', wrongNumber);

      const response = await confirm('holder', { id: asked.body.id, code: lastCode() });

      expect(response.status).toBe(429);
      expect(response.body.type).toBe('TOO_MANY_ATTEMPTS');
      expect((await permitRow(permitId)).users).toBeNull();
    });

    // Vienu metu vykdomas tik vienas naudotojo bandymas; kiti tuo metu išsiųsti atmetami iškart.
    it('are not exceeded by sending many guesses at once', async () => {
      const permitId = await createPermit();
      const asked = await askCode('holder');
      const guesses = Array.from({ length: 12 }, (_item, index) =>
        String(index).padStart(6, '0'),
      ).filter((code) => code !== lastCode());

      const responses = await Promise.all(
        guesses.map((code) => confirm('holder', { id: asked.body.id, code })),
      );

      const wrong = responses.filter((response) => response.body.type === 'JOIN_CODE_INVALID');
      const refused = responses.filter((response) => response.status === 429);
      const failures = await failuresOf('holder');
      expect(wrong.length + refused.length).toBe(guesses.length);
      expect(wrong.length).toBeLessThanOrEqual(4);
      expect(failures.length).toBeGreaterThanOrEqual(1);
      expect(failures.length).toBeLessThanOrEqual(5);
      expect((await permitRow(permitId)).users).toBeNull();
    });
  });

  describe('confirming with the code', () => {
    it('gives the permit to the person who asked', async () => {
      const permitId = await createPermit();
      const asked = await askCode('holder');
      expect((await request('GET', '/permits', 'holder')).body.rows).toHaveLength(0);

      const response = await confirm('holder', { id: asked.body.id, code: lastCode() });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ permit: permitId });
      const permit = await permitRow(permitId);
      expect(permit.users).toEqual([localUserId.holder]);
      expect(permit.tenantId).toBeNull();
      expect(permit.updatedBy).toBe(localUserId.holder);
      expect(permit.holderEmail).toBe(HOLDER_EMAIL);

      const mine = await request('GET', '/permits', 'holder');
      expect(mine.body.rows.map((row: { id: number }) => Number(row.id))).toEqual([permitId]);
      expect((await request('GET', '/permits', 'other')).body.rows).toHaveLength(0);
    });

    it('writes the join to the permit history and tells the officers', async () => {
      const permitId = await createPermit();
      const asked = await askCode('holder');

      await confirm('holder', { id: asked.body.id, code: lastCode() });

      const history = await knex('permitHistories').where({ permitId });
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({ type: 'JOINED', createdBy: localUserId.holder });
      expect(mailbox.notices).toEqual([
        {
          permitId,
          permitNumber: PERMIT_NUMBER,
          municipalityId: MUNICIPALITY.id,
          joinedBy: 'Jonas Turėtojas',
        },
      ]);
      const shown = await request('GET', `/permits/${permitId}/history`, 'admin');
      expect(shown.body.rows.map((row: { type: string }) => row.type)).toEqual(['JOINED']);
    });

    it('shows the new holder in the public search by cadastral number', async () => {
      const cadastralNumber = '4400-9999-0001';
      const shown = () => knex('publicPermitsByCadastralIds').where({ cadastralNumber }).first();
      const permitId = await createPermit({
        cadastralIds: JSON.stringify([{ cadastral_number: cadastralNumber }]),
      });
      const asked = await askCode('holder');
      expect(await shown()).toBeUndefined();

      await confirm('holder', { id: asked.body.id, code: lastCode() });

      expect((await shown()).permits).toEqual([
        expect.objectContaining({
          id: permitId,
          issuedToUsers: [{ firstName: 'Jonas', lastName: 'Turėtojas' }],
        }),
      ]);
    });

    it('gives the permit to the company when the caller acts for one', async () => {
      const permitId = await createPermit();
      const asked = await askCode('employee', undefined, tenant);

      const response = await confirm('employee', { id: asked.body.id, code: lastCode() }, tenant);

      expect(response.status).toBe(200);
      const permit = await permitRow(permitId);
      expect(permit.tenantId).toBe(tenant);
      expect(permit.users).toBeNull();
      expect(mailbox.notices[0].joinedBy).toBe('UAB „Testinis aptvaras“ (Ona Darbuotoja)');

      const forColleague = await request('GET', '/permits', 'colleague', undefined, tenant);
      expect(forColleague.body.rows).toHaveLength(1);
      expect((await request('GET', '/permits', 'employee')).body.rows).toHaveLength(0);
    });

    it('refuses a wrong code and leaves the permit without a holder', async () => {
      const permitId = await createPermit();
      const asked = await askCode('holder');

      const response = await confirm('holder', { id: asked.body.id, code: wrongCode() });

      expect(response.status).toBe(422);
      expect(response.body.type).toBe('JOIN_CODE_INVALID');
      expect((await permitRow(permitId)).users).toBeNull();
      expect(await failuresOf('holder')).toHaveLength(1);

      // Suklydus kodas nesudega: teisingas dar tinka.
      const second = await confirm('holder', { id: asked.body.id, code: lastCode() });
      expect(second.status).toBe(200);
    });

    it.each([['12345'], ['1234567'], ['12a456'], [''], [123456]])(
      'refuses %p, which is not a code, without counting a failed attempt',
      async (code) => {
        await createPermit();
        const asked = await askCode('holder');

        const response = await confirm('holder', { id: asked.body.id, code });

        expect(response.status).toBe(422);
        expect(response.body.type).toBe('VALIDATION_ERROR');
        expect(await failuresOf('holder')).toHaveLength(0);
      },
    );

    it('does not accept a code twice', async () => {
      await createPermit();
      const asked = await askCode('holder');
      const code = lastCode();
      await confirm('holder', { id: asked.body.id, code });

      const again = await confirm('holder', { id: asked.body.id, code });

      expect(again.status).toBe(410);
      expect(again.body.type).toBe('JOIN_REQUEST_EXPIRED');
    });

    it('does not accept a code after 15 minutes', async () => {
      const permitId = await createPermit();
      const asked = await askCode('holder');

      await passTime(15 * MINUTE + 1000);
      const response = await confirm('holder', { id: asked.body.id, code: lastCode() });

      expect(response.status).toBe(410);
      expect(response.body.type).toBe('JOIN_REQUEST_EXPIRED');
      expect((await permitRow(permitId)).users).toBeNull();
    });

    it('does not accept a code from anyone but the person who asked for it', async () => {
      const permitId = await createPermit();
      const asked = await askCode('holder');

      const response = await confirm('other', { id: asked.body.id, code: lastCode() });

      expect(response.status).toBe(410);
      expect(response.body.type).toBe('JOIN_REQUEST_EXPIRED');
      expect((await permitRow(permitId)).users).toBeNull();
      expect(await failuresOf('other')).toHaveLength(0);
    });

    it.each([
      ['asked personally, confirmed for the company', undefined, 'company'],
      ['asked for the company, confirmed personally', 'company', undefined],
    ])('does not accept a code under another profile (%s)', async (_case, asking, confirming) => {
      const permitId = await createPermit();
      const profileOf = (who?: string) => (who ? tenant : undefined);
      const asked = await askCode('employee', undefined, profileOf(asking));

      const response = await confirm(
        'employee',
        { id: asked.body.id, code: lastCode() },
        profileOf(confirming),
      );

      expect(response.body.type).toBe('JOIN_REQUEST_EXPIRED');
      const permit = await permitRow(permitId);
      expect(permit.users).toBeNull();
      expect(permit.tenantId).toBeNull();
    });

    it('gives the permit to only one of two people who confirm at the same moment', async () => {
      const permitId = await createPermit();
      const first = await askCode('holder');
      const firstCode = lastCode();
      const second = await askCode('other');
      const secondCode = lastCode();

      const responses = await Promise.all([
        confirm('holder', { id: first.body.id, code: firstCode }),
        confirm('other', { id: second.body.id, code: secondCode }),
      ]);

      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      expect(responses.find((response) => response.status === 409).body.type).toBe(
        'PERMIT_HAS_HOLDER',
      );
      expect((await permitRow(permitId)).users).toHaveLength(1);
      expect(await knex('permitHistories').where({ permitId })).toHaveLength(1);
      expect(mailbox.notices).toHaveLength(1);
    });

    it('does not accept the code when the agency has changed the holder e-mail meanwhile', async () => {
      const permitId = await createPermit();
      const asked = await askCode('holder');
      await knex('permits').where({ id: permitId }).update({ holderEmail: 'naujas@example.lt' });

      const response = await confirm('holder', { id: asked.body.id, code: lastCode() });

      expect(response.status).toBe(410);
      expect(response.body.type).toBe('JOIN_REQUEST_EXPIRED');
      expect((await permitRow(permitId)).users).toBeNull();
    });

    it('does not accept the code when the permit has been revoked meanwhile', async () => {
      const permitId = await createPermit();
      const asked = await askCode('holder');
      await knex('permits').where({ id: permitId }).update({ deletedAt: new Date() });

      const response = await confirm('holder', { id: asked.body.id, code: lastCode() });

      expect(response.body.type).toBe('JOIN_REQUEST_EXPIRED');
      expect((await permitRow(permitId)).users).toBeNull();
    });

    it('keeps the join when the officers could not be notified', async () => {
      const permitId = await createPermit();
      const asked = await askCode('holder');
      mailbox.failNextNotice = true;

      const response = await confirm('holder', { id: asked.body.id, code: lastCode() });

      expect(response.status).toBe(200);
      expect(mailbox.notices).toHaveLength(0);
      expect((await permitRow(permitId)).users).toEqual([localUserId.holder]);
    });
  });
});
