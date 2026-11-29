'use strict';

import { ServiceBroker } from 'moleculer';
import { AddressInfo } from 'net';
import path from 'path';
import {
  adminMeta,
  createPermitFixture,
  createTestBroker,
  knex,
  resetDomainTables,
  userMeta,
} from './helpers/testBroker';

// AAD sprendimas (#85, 22 ir 31 kl.): leidimo turėtojo el. paštą įveda ir mato tik AAD
// administratorius. Užklausos siunčiamos per tikrą API gateway (HTTP), nes dalis apsaugos yra jame.
process.env.PORT = '0';

type AuthUser = { id: number; type: 'USER' | 'ADMIN'; firstName: string; lastName: string };

const AUTH_USERS: Record<string, AuthUser> = {
  holder: { id: 990101, type: 'USER', firstName: 'Testas', lastName: 'Turėtojas' },
  employee: { id: 990102, type: 'USER', firstName: 'Testas', lastName: 'Darbuotojas' },
  admin: { id: 990103, type: 'ADMIN', firstName: 'Testas', lastName: 'Administratorius' },
};

const PERMIT_FILE = [{ url: 'https://example.test/leidimas.pdf', name: 'leidimas.pdf', size: 1 }];
const SECRET_EMAIL = 'slaptas@example.lt';

const insertId = (row: any) => Number(typeof row === 'object' ? row.id : row);
const uniqueNumber = (prefix: string) => `${prefix}-${Math.random().toString(36).slice(2, 8)}`;

describe('permit holder e-mail (integration)', () => {
  let broker: ServiceBroker;
  let baseUrl: string;
  let tenant: number;
  const localUserId: Record<string, number> = {};

  const request = async (
    method: string,
    url: string,
    token: keyof typeof AUTH_USERS,
    body?: unknown,
    profile?: number,
  ) => {
    const response = await fetch(`${baseUrl}/gyvunai/api${url}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(profile ? { 'x-profile': String(profile) } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };

  const storedEmail = async (id: number): Promise<string | null> =>
    (await knex('permits').where({ id }).first()).holderEmail;

  const permitWithEmail = async (holderEmail: string | null, owner: object = {}) => {
    const id = await createPermitFixture({ permitNumber: uniqueNumber('EML'), ...owner });
    await knex('permits').where({ id }).update({ holderEmail });
    return id;
  };

  const newPermit = (extra: Record<string, unknown> = {}) => ({
    permitNumber: uniqueNumber('NEW'),
    issueDate: '2026-02-01',
    issuer: 1,
    type: 'ZOO',
    file: PERMIT_FILE,
    ...extra,
  });

  const listedIds = (response: { body: { rows: { id: number }[] } }) =>
    response.body.rows.map((row) => Number(row.id));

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
      .insert({ name: 'Testinė el. pašto įmonė', createdAt: new Date() })
      .returning('id');
    tenant = insertId(tenantRow);
    await knex('tenantUsers').insert({
      tenantId: tenant,
      userId: localUserId.employee,
      role: 'USER',
      createdAt: new Date(),
    });
  });

  afterAll(async () => {
    await broker.stop();
    await knex('tenantUsers').where({ tenantId: tenant }).delete();
    await knex('tenants').where({ id: tenant }).delete();
    await knex('users').whereIn('id', Object.values(localUserId)).delete();
    await knex.destroy();
  });

  beforeEach(async () => {
    await resetDomainTables();
  });

  describe('an administrator', () => {
    it('saves the e-mail with a new permit, trimmed and in lower case', async () => {
      const response = await request(
        'POST',
        '/permits',
        'admin',
        newPermit({ holderEmail: '  Jonas.Jonaitis@Example.LT ' }),
      );

      expect(response.status).toBe(200);
      expect(response.body.holderEmail).toBe('jonas.jonaitis@example.lt');
      expect(await storedEmail(Number(response.body.id))).toBe('jonas.jonaitis@example.lt');
    });

    it('creates a permit without an e-mail', async () => {
      const response = await request('POST', '/permits', 'admin', newPermit());

      expect(response.status).toBe(200);
      expect(await storedEmail(Number(response.body.id))).toBeNull();
    });

    it('enters, changes and reads the e-mail of an existing permit', async () => {
      const id = await permitWithEmail(null);

      const entered = await request('PATCH', `/permits/${id}`, 'admin', {
        holderEmail: 'pirmas@example.lt',
      });
      expect(entered.status).toBe(200);
      expect(await storedEmail(id)).toBe('pirmas@example.lt');

      await request('PATCH', `/permits/${id}`, 'admin', { holderEmail: 'antras@example.lt' });
      expect(await storedEmail(id)).toBe('antras@example.lt');

      const read = await request('GET', `/permits/${id}`, 'admin');
      expect(read.body.holderEmail).toBe('antras@example.lt');
    });

    it.each([[''], ['   '], [null]])('clears the e-mail with %p', async (empty) => {
      const id = await permitWithEmail('buvo@example.lt');

      const response = await request('PATCH', `/permits/${id}`, 'admin', { holderEmail: empty });

      expect(response.status).toBe(200);
      expect(await storedEmail(id)).toBeNull();
    });

    it('keeps the e-mail when another field is changed', async () => {
      const id = await permitWithEmail('lieka@example.lt');

      await request('PATCH', `/permits/${id}`, 'admin', { note: 'Pastaba' });

      expect(await storedEmail(id)).toBe('lieka@example.lt');
    });

    it.each([
      ['no at sign', 'ne-pastas'],
      ['no domain', 'jonas@'],
      ['no name', '@example.lt'],
      ['no top-level domain', 'jonas@example'],
      ['a space inside', 'jonas jonaitis@example.lt'],
      ['two addresses', 'jonas@example.lt,petras@example.lt'],
      ['a name with a comma', 'jonas,petras@example.lt'],
      ['a display name', 'Jonas <jonas@example.lt>'],
      ['a Lithuanian letter', 'ąžuolas@example.lt'],
      ['a line break', 'jonas@example.lt\nBcc: kitas@example.lt'],
      ['more than 254 characters', `${'a'.repeat(250)}@example.lt`],
    ])('refuses an e-mail with %s', async (_case, holderEmail) => {
      const id = await permitWithEmail('buvo@example.lt');

      const response = await request('PATCH', `/permits/${id}`, 'admin', { holderEmail });

      expect(response.status).toBe(422);
      expect(await storedEmail(id)).toBe('buvo@example.lt');
    });

    // Atmestas adresas gali būti tikras, tik su klaida — jis negrąžinamas ir nepatenka į
    // klaidų stebėjimo sistemą; atsakyme lieka tik lauko vardas.
    it('is told which field is wrong without the refused value', async () => {
      const id = await permitWithEmail(null);

      const response = await request('PATCH', `/permits/${id}`, 'admin', {
        holderEmail: 'jonas.jonaitis@example',
      });

      expect(response.body).toMatchObject({
        code: 422,
        type: 'VALIDATION_ERROR',
        data: { field: 'holderEmail' },
      });
      expect(JSON.stringify(response.body)).not.toContain('jonas.jonaitis');
    });

    it('finds permits by the e-mail', async () => {
      const wanted = await permitWithEmail(SECRET_EMAIL);
      await permitWithEmail('kitas@example.lt');

      const response = await request(
        'GET',
        `/permits?query=${encodeURIComponent(JSON.stringify({ holderEmail: SECRET_EMAIL }))}`,
        'admin',
      );

      expect(listedIds(response)).toEqual([wanted]);
    });
  });

  describe('a holder', () => {
    let permitId: number;

    beforeEach(async () => {
      permitId = await permitWithEmail(SECRET_EMAIL, { users: [localUserId.holder] });
    });

    it('does not get the e-mail with the permit, the list or a chosen set of fields', async () => {
      const one = await request('GET', `/permits/${permitId}`, 'holder');
      const list = await request('GET', '/permits', 'holder');
      const chosen = await request('GET', '/permits?fields=id,holderEmail', 'holder');

      expect(one.status).toBe(200);
      expect(Number(one.body.id)).toBe(permitId);
      for (const body of [one.body, list.body.rows[0], chosen.body.rows[0]]) {
        expect(body).not.toHaveProperty('holderEmail');
        expect(JSON.stringify(body)).not.toContain(SECRET_EMAIL);
      }
    });

    it('does not get the e-mail of a company permit either', async () => {
      const companyPermit = await permitWithEmail(SECRET_EMAIL, { tenant });

      const response = await request(
        'GET',
        `/permits/${companyPermit}`,
        'employee',
        undefined,
        tenant,
      );

      expect(response.status).toBe(200);
      expect(response.body).not.toHaveProperty('holderEmail');
    });

    it('cannot change the e-mail while updating the fencing data', async () => {
      const response = await request('PATCH', `/permits/${permitId}`, 'holder', {
        holderEmail: 'mano@example.lt',
        fencedArea: 5,
      });

      expect(response.status).toBe(200);
      expect(response.body).not.toHaveProperty('holderEmail');
      expect(await storedEmail(permitId)).toBe(SECRET_EMAIL);
      expect(Number((await knex('permits').where({ id: permitId }).first()).fencedArea)).toBe(5);
    });

    it('cannot set the e-mail of a permit they create', async () => {
      const response = await request(
        'POST',
        '/permits',
        'holder',
        newPermit({ holderEmail: 'mano@example.lt' }),
      );

      expect(response.status).toBe(200);
      expect(Number(response.body.id)).not.toBe(permitId);
      expect(await storedEmail(Number(response.body.id))).toBeNull();
    });

    // Jei sąlyga būtų pritaikyta, leidimas (jo paštas kitoks) į sąrašą nepatektų — taip paštą
    // būtų galima atspėti po raidę.
    it.each([
      ['query', { holderEmail: 'kitas@example.lt' }],
      ['query', { holder_email: 'kitas@example.lt' }],
      ['query', { $or: [{ holderEmail: { $like: 'k%' } }] }],
      ['filter', { holderEmail: 'kitas@example.lt' }],
    ])('cannot pick permits by the e-mail (%s %j)', async (param, condition) => {
      const response = await request(
        'GET',
        `/permits?${param}=${encodeURIComponent(JSON.stringify(condition))}`,
        'holder',
      );

      expect(response.status).toBe(200);
      expect(listedIds(response)).toEqual([permitId]);
    });

    it('cannot search permits by the e-mail', async () => {
      const response = await request(
        'GET',
        '/permits?search=nera-tokio-teksto&searchFields=holderEmail',
        'holder',
      );

      expect(response.status).toBe(200);
      expect(listedIds(response)).toEqual([permitId]);
    });

    it('cannot order permits by the e-mail', async () => {
      await permitWithEmail('a-pirmas@example.lt', { users: [localUserId.holder] });
      await permitWithEmail('z-paskutinis@example.lt', { users: [localUserId.holder] });

      const usual = listedIds(await request('GET', '/permits', 'holder'));
      const ascending = listedIds(await request('GET', '/permits?sort=holderEmail', 'holder'));
      const descending = listedIds(await request('GET', '/permits?sort=-holder_email', 'holder'));

      expect(usual).toHaveLength(3);
      expect(ascending).toEqual(usual);
      expect(descending).toEqual(usual);
    });
  });

  // Tas pats be API gateway: servisas pats neatiduoda ir nepriima pašto iš ne administratoriaus.
  describe('the permits service itself', () => {
    it('gives the e-mail to an administrator only', async () => {
      const id = await permitWithEmail(SECRET_EMAIL, { users: [localUserId.holder] });
      const holder = userMeta({ userId: localUserId.holder });

      const forAdmin: object = await broker.call('permits.resolve', { id }, { meta: adminMeta() });
      const forHolder: object = await broker.call('permits.resolve', { id }, { meta: holder });
      const withoutUser: object = await broker.call('permits.resolve', { id });

      expect(forAdmin).toHaveProperty('holderEmail', SECRET_EMAIL);
      expect(forHolder).not.toHaveProperty('holderEmail');
      expect(withoutUser).not.toHaveProperty('holderEmail');
    });

    it('ignores the e-mail in a holder`s conditions and new permit', async () => {
      const id = await permitWithEmail(SECRET_EMAIL, { users: [localUserId.holder] });
      const holder = userMeta({ userId: localUserId.holder });

      const found: { id: number }[] = await broker.call(
        'permits.find',
        { query: { holderEmail: 'kitas@example.lt' } },
        { meta: holder },
      );
      const created: { id: number } = await broker.call(
        'permits.create',
        newPermit({ holderEmail: 'mano@example.lt' }),
        { meta: holder },
      );

      expect(found.map((permit) => Number(permit.id))).toEqual([id]);
      expect(await storedEmail(Number(created.id))).toBeNull();
    });
  });
});
