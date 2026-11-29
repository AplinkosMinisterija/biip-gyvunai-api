'use strict';

import { ServiceBroker } from 'moleculer';
import {
  activeClassifierIds,
  createPermitFixture,
  createTestBroker,
  knex,
  resetDomainTables,
  userMeta,
} from './helpers/testBroker';

const MEMBER = 5;
const COLLEAGUE = 8;
const COMPANY = 77;

type Row = { id: number };
type Meta = ReturnType<typeof userMeta>;

// Įmonės vardu sukurti duomenys priklauso įmonei: pasiekiami tik su jos profiliu. Be profilio
// (asmeniškai) žmogus mato ir tvarko tik savo asmeninius duomenis — ir tada, kai įmonės duomenis
// pats sukūrė, ir tada, kai iš įmonės jau išėjo (jos profilio API jam nebepriima).
describe('ownership by profile (integration)', () => {
  let broker: ServiceBroker;
  let classifiers: number[];
  let mixedPermit: number;
  const company = { group: 0, individual: 0, withoutPermit: 0, mixed: 0, animal: 0, record: 0 };
  const personal = { group: 0, individual: 0, withoutPermit: 0, animal: 0, record: 0 };

  const withCompany = userMeta({ userId: MEMBER, profile: COMPANY });
  const withoutProfile = userMeta({ userId: MEMBER });
  const colleague = userMeta({ userId: COLLEAGUE, profile: COMPANY });

  const today = () => new Date().toISOString();
  const ascending = (list: number[]) => [...list].sort((a, b) => a - b);

  const call = <T>(action: string, params: Record<string, unknown>, meta: Meta) =>
    broker.call(action, params, { meta }) as Promise<T>;

  const ids = async (action: string, meta: Meta, params: Record<string, unknown> = {}) =>
    ascending((await call<Row[]>(action, params, meta)).map(({ id }) => Number(id)));

  const newRecord = (params: Record<string, unknown>, meta: Meta) =>
    call<Row>('records.newRecord', { date: today(), ...params }, meta);

  const newSpecies = async (meta: Meta, params: Record<string, unknown>) =>
    (await call<Row>('species.newSpecies', params, meta)).id;

  const newAnimal = async (meta: Meta, species: number) =>
    (await call<Row>('animals.newAnimal', { species, gender: 'MALE', birthDate: today() }, meta))
      .id;

  const newFostered = async (meta: Meta, extra: Record<string, unknown> = {}) =>
    (
      await call<Row>(
        'fosteredAnimals.newFosteredAnimal',
        {
          lateReason: 'Įvestas vėliau (testas)',
          speciesClassifier: classifiers[0],
          gender: 'FEMALE',
          address: 'Testo g. 1',
          municipality: { id: 13, name: 'Vilniaus m. sav.' },
          acquireType: 'FOUND',
          date: '2026-01-01',
          files: [],
          ...extra,
        },
        meta,
      )
    ).id;

  const row = (table: string, id: number) => knex(table).where({ id }).first();
  const count = async (table: string) => Number((await knex(table).count('id as n').first())?.n);
  const amountOf = async (speciesId: number) => Number((await row('species', speciesId)).amount);

  beforeAll(async () => {
    await resetDomainTables();
    await knex('fosteredAnimals').whereIn('userId', [MEMBER, COLLEAGUE]).delete();
    await knex('fosteredAnimals').where({ tenantId: COMPANY }).delete();
    broker = await createTestBroker();
    classifiers = await activeClassifierIds(4);
    const [groupClassifier, individualClassifier, otherClassifier, mixedClassifier] = classifiers;

    // Viskas kuriama per API veiksmus, kad savininko laukai būtų tokie, kokius įrašo sistema.
    const companyPermit = await createPermitFixture({ permitNumber: 'PROFILE-T', tenant: COMPANY });
    company.group = await newSpecies(withCompany, {
      permit: companyPermit,
      speciesClassifier: groupClassifier,
      possessionType: 'WITH_PERMIT',
      type: 'GROUP',
    });
    company.individual = await newSpecies(withCompany, {
      permit: companyPermit,
      speciesClassifier: individualClassifier,
      possessionType: 'WITH_PERMIT',
      type: 'INDIVIDUAL',
    });
    company.withoutPermit = await newSpecies(withCompany, {
      speciesClassifier: otherClassifier,
      possessionType: 'FOSTER',
      type: 'INDIVIDUAL',
    });
    company.animal = await newAnimal(withCompany, company.individual);
    company.record = (
      await newRecord(
        { species: company.group, type: 'ACQUIREMENT', numberOfAnimals: 50 },
        withCompany,
      )
    ).id;

    // Leidimas, išduotas įmonei, kuriame įrašytas ir pats žmogus: jis vis tiek yra įmonės.
    mixedPermit = await createPermitFixture({
      permitNumber: 'PROFILE-MIX',
      tenant: COMPANY,
      users: [MEMBER],
    });
    company.mixed = await newSpecies(withCompany, {
      permit: mixedPermit,
      speciesClassifier: mixedClassifier,
      possessionType: 'WITH_PERMIT',
      type: 'INDIVIDUAL',
    });

    const personalPermit = await createPermitFixture({
      permitNumber: 'PROFILE-P',
      users: [MEMBER],
    });
    personal.group = await newSpecies(withoutProfile, {
      permit: personalPermit,
      speciesClassifier: groupClassifier,
      possessionType: 'WITH_PERMIT',
      type: 'GROUP',
    });
    personal.individual = await newSpecies(withoutProfile, {
      permit: personalPermit,
      speciesClassifier: individualClassifier,
      possessionType: 'WITH_PERMIT',
      type: 'INDIVIDUAL',
    });
    personal.withoutPermit = await newSpecies(withoutProfile, {
      speciesClassifier: otherClassifier,
      possessionType: 'FOSTER',
      type: 'INDIVIDUAL',
    });
    personal.animal = await newAnimal(withoutProfile, personal.individual);
    personal.record = (
      await newRecord(
        { species: personal.group, type: 'ACQUIREMENT', numberOfAnimals: 30 },
        withoutProfile,
      )
    ).id;
  });

  afterAll(async () => {
    await knex('tenantUsers').where({ tenantId: COMPANY }).delete();
    await knex('fosteredAnimals').whereIn('userId', [MEMBER, COLLEAGUE]).delete();
    await knex('fosteredAnimals').where({ tenantId: COMPANY }).delete();
    await broker.stop();
    await knex.destroy();
  });

  it('the fixture stores owners the way production does', async () => {
    expect(await row('species', company.group)).toMatchObject({
      tenantId: COMPANY,
      userId: MEMBER,
    });
    expect(await row('records', company.record)).toMatchObject({
      tenantId: COMPANY,
      userId: MEMBER,
    });
    expect(await row('animals', company.animal)).toMatchObject({ tenantId: COMPANY, userId: null });
    expect(await row('species', personal.group)).toMatchObject({ tenantId: null, userId: MEMBER });
    expect(await row('animals', personal.animal)).toMatchObject({
      tenantId: null,
      userId: MEMBER,
    });
  });

  describe('without the company profile', () => {
    const personalSpecies = () =>
      ascending([personal.group, personal.individual, personal.withoutPermit]);

    it('lists and counts only personal species, animals and records', async () => {
      expect(await ids('species.find', withoutProfile)).toEqual(personalSpecies());
      expect(await call<number>('species.count', {}, withoutProfile)).toBe(3);
      const animals = await ids('animals.find', withoutProfile);
      expect(animals).toContain(personal.animal);
      expect(animals).not.toContain(company.animal);

      const records = await call<Array<{ id: number; species?: number }>>(
        'records.find',
        {},
        withoutProfile,
      );
      expect(records.map(({ id }) => Number(id))).toContain(personal.record);
      for (const record of records) {
        expect(personalSpecies()).toContain(Number(record.species));
      }
    });

    it.each([
      ['a species', 'species', () => company.group],
      ['a species without a permit', 'species', () => company.withoutPermit],
      ['a record', 'records', () => company.record],
    ])('does not open %s of the company', async (_name, service, id) => {
      await expect(call(`${service}.get`, { id: id() }, withoutProfile)).rejects.toMatchObject({
        code: 404,
      });
      await expect(call(`${service}.get`, { id: id() }, withCompany)).resolves.toMatchObject({
        id: id(),
      });
    });

    it('cannot change, correct, annul or read the history of a company row', async () => {
      const before = await row('records', company.record);

      await expect(
        call('species.update', { id: company.group, amount: 1 }, withoutProfile),
      ).rejects.toMatchObject({ code: 404 });
      await expect(
        call(
          'records.edit',
          { id: company.record, reason: 'Bandymas', numberOfAnimals: 1 },
          withoutProfile,
        ),
      ).rejects.toMatchObject({ code: 404 });
      await expect(
        call('records.annul', { id: company.record, reason: 'Bandymas' }, withoutProfile),
      ).rejects.toMatchObject({ code: 404 });
      await expect(
        call('records.getHistory', { id: company.record }, withoutProfile),
      ).rejects.toMatchObject({ code: 404 });

      expect(await row('records', company.record)).toEqual(before);
    });

    it('cannot add a record to a company species or animal', async () => {
      const before = await count('records');

      await expect(
        newRecord({ species: company.group, type: 'SALE', numberOfAnimals: 1 }, withoutProfile),
      ).rejects.toMatchObject({ code: 401, type: 'NO_RIGHTS' });
      await expect(
        newRecord(
          { animal: company.animal, species: company.individual, type: 'DEATH' },
          withoutProfile,
        ),
      ).rejects.toMatchObject({ code: 401, type: 'NO_RIGHTS' });

      expect(await count('records')).toBe(before);
    });

    it('cannot add an animal to a company species without a permit', async () => {
      const before = await count('animals');

      await expect(newAnimal(withoutProfile, company.withoutPermit)).rejects.toMatchObject({
        code: 422,
        type: 'INVALID_PERMIT',
      });

      expect(await count('animals')).toBe(before);
    });

    it('cannot use a company permit that also names the person', async () => {
      const species = await count('species');
      const animals = await count('animals');

      await expect(
        newSpecies(withoutProfile, {
          permit: mixedPermit,
          speciesClassifier: classifiers[0],
          possessionType: 'WITH_PERMIT',
          type: 'GROUP',
        }),
      ).rejects.toMatchObject({ code: 422, type: 'INVALID_PERMIT' });
      await expect(newAnimal(withoutProfile, company.mixed)).rejects.toMatchObject({
        code: 422,
        type: 'INVALID_PERMIT',
      });

      expect(await count('species')).toBe(species);
      expect(await count('animals')).toBe(animals);
    });

    it('cannot add an animal under a company permit through a species stored as personal', async () => {
      // Tokios rūšies per API sukurti nebegalima; eilutė įrašoma tiesiai, kaip senas likutis.
      const [created] = await knex('species')
        .insert({
          permitId: mixedPermit,
          speciesClassifierId: classifiers[1],
          possessionType: 'WITH_PERMIT',
          type: 'INDIVIDUAL',
          amount: 0,
          userId: MEMBER,
          createdAt: new Date(),
        })
        .returning('id');
      const legacySpecies = Number(typeof created === 'object' ? created.id : created);
      const before = await count('animals');

      await expect(newAnimal(withoutProfile, legacySpecies)).rejects.toMatchObject({
        code: 422,
        type: 'INVALID_PERMIT',
      });

      expect(await count('animals')).toBe(before);
      await knex('species').where({ id: legacySpecies }).delete();
    });

    it('still works with the personal rows', async () => {
      const amount = await amountOf(personal.group);

      await expect(
        newRecord({ species: personal.group, type: 'SALE', numberOfAnimals: 1 }, withoutProfile),
      ).resolves.toMatchObject({ type: 'SALE' });
      expect(await amountOf(personal.group)).toBe(amount - 1);

      await expect(
        newRecord(
          { animal: personal.animal, species: personal.individual, type: 'OTHER' },
          withoutProfile,
        ),
      ).resolves.toMatchObject({ type: 'OTHER' });
    });

    it('an animal of a personal species without a permit belongs to the person', async () => {
      const animal = await newAnimal(withoutProfile, personal.withoutPermit);

      expect(await row('animals', animal)).toMatchObject({ tenantId: null, userId: MEMBER });
      expect(await ids('animals.find', withoutProfile)).toContain(animal);
      expect(await ids('animals.find', withCompany)).not.toContain(animal);
    });

    it('still sees the own company memberships', async () => {
      const [membership] = await knex('tenantUsers')
        .insert({ tenantId: COMPANY, userId: MEMBER, role: 'USER', createdAt: new Date() })
        .returning('id');
      const membershipId = Number(typeof membership === 'object' ? membership.id : membership);

      expect(await ids('tenantUsers.find', withoutProfile, { populate: [] })).toContain(
        membershipId,
      );
    });
  });

  describe('with the company profile', () => {
    it('lists only the company rows, for every member', async () => {
      const expected = ascending([
        company.group,
        company.individual,
        company.withoutPermit,
        company.mixed,
      ]);

      expect(await ids('species.find', withCompany)).toEqual(expected);
      expect(await ids('species.find', colleague)).toEqual(expected);
      expect(await ids('animals.find', colleague)).toContain(company.animal);
      expect(await ids('animals.find', colleague)).not.toContain(personal.animal);
    });

    it('adds records and animals to the company species', async () => {
      const amount = await amountOf(company.group);

      await expect(
        newRecord({ species: company.group, type: 'SALE', numberOfAnimals: 1 }, colleague),
      ).resolves.toMatchObject({ type: 'SALE' });
      expect(await amountOf(company.group)).toBe(amount - 1);

      const underMixedPermit = await newAnimal(colleague, company.mixed);
      expect(await row('animals', underMixedPermit)).toMatchObject({
        tenantId: COMPANY,
        userId: null,
      });
    });

    it('an animal of a company species without a permit belongs to the company', async () => {
      const animal = await newAnimal(withCompany, company.withoutPermit);

      expect(await row('animals', animal)).toMatchObject({ tenantId: COMPANY, userId: null });
      expect(await ids('animals.find', colleague)).toContain(animal);
      expect(await ids('animals.find', withoutProfile)).not.toContain(animal);
    });

    it('does not reach the personal rows of the member', async () => {
      const before = await count('records');

      await expect(call('species.get', { id: personal.group }, withCompany)).rejects.toMatchObject({
        code: 404,
      });
      for (const meta of [withCompany, colleague]) {
        await expect(
          newRecord({ species: personal.group, type: 'SALE', numberOfAnimals: 1 }, meta),
        ).rejects.toMatchObject({ code: 401, type: 'NO_RIGHTS' });
      }

      expect(await count('records')).toBe(before);
    });
  });

  describe('fostered animals', () => {
    it('a personal one stays personal whatever company the request names', async () => {
      const fostered = await newFostered(withoutProfile, { tenant: COMPANY, user: COLLEAGUE });

      expect(await row('fosteredAnimals', fostered)).toMatchObject({
        tenantId: null,
        userId: MEMBER,
      });
      expect(await ids('fosteredAnimals.find', withoutProfile)).toContain(fostered);
      expect(await ids('fosteredAnimals.find', colleague)).not.toContain(fostered);
    });

    it('a company one belongs to the company only', async () => {
      const fostered = await newFostered(withCompany, { tenant: COMPANY + 1, user: MEMBER });

      expect(await row('fosteredAnimals', fostered)).toMatchObject({
        tenantId: COMPANY,
        userId: null,
      });
      expect(await ids('fosteredAnimals.find', colleague)).toContain(fostered);
      expect(await ids('fosteredAnimals.find', withoutProfile)).not.toContain(fostered);
    });
  });
});
