'use strict';

import { Knex } from 'knex';
import { isUniqueViolation } from '../../modules/databaseErrors';
import { OUTGOING_RECORD_TYPES } from '../../modules/speciesAmount';
import { ANIMAL_EXIT_UNIQUE_INDEX, RecordType } from '../../types';
import { knex } from '../helpers/testBroker';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const migration = require('../../database/migrations/20261129120000_uniqueAnimalExitRecord.js');

// Migracija kuria indeksą, o testai rašo įrašus tiesiai į lentelę, todėl kiekvienas atvejis
// vyksta transakcijoje, kuri pabaigoje atšaukiama.
let trx: Knex.Transaction;

type Row = { [column: string]: unknown };

const insert = async (table: string, row: Row): Promise<number> => {
  const [created] = await trx(table)
    .insert({ createdAt: new Date(), ...row })
    .returning('id');
  return Number(typeof created === 'object' ? created.id : created);
};

const animal = () => insert('animals', { gender: 'MALE' });

const record = (row: Row) => insert('records', { date: new Date(), ...row });

// Atmestas įrašymas sugadintų visą transakciją, todėl bandoma atskirame savepoint'e.
const errorOfRecord = (row: Row): Promise<unknown> =>
  trx
    .transaction((savepoint) =>
      savepoint('records').insert({ createdAt: new Date(), date: new Date(), ...row }),
    )
    .then(
      () => undefined,
      (error: unknown) => error,
    );

const indexExists = async () =>
  (await trx.raw('SELECT 1 FROM pg_indexes WHERE indexname = ?', [ANIMAL_EXIT_UNIQUE_INDEX])).rows
    .length === 1;

const OTHER_RECORD_TYPES = Object.values(RecordType).filter(
  (type) => !OUTGOING_RECORD_TYPES.includes(type),
);

const EXIT_AFTER_EXIT = OUTGOING_RECORD_TYPES.flatMap((first) =>
  OUTGOING_RECORD_TYPES.map((second) => [second, first]),
);

describe('migration: one live exit record per animal', () => {
  beforeEach(async () => {
    trx = await knex.transaction();
    // Kiekvienas atvejis pradeda be indekso ir be kitų testų paliktų įrašų, kad nepriklausytų
    // nuo testinės DB būsenos.
    await migration.down(trx);
    await trx('records').del();
  });

  afterEach(async () => {
    await trx.rollback();
  });

  afterAll(async () => {
    await knex.destroy();
  });

  describe('when no animal has several exit records', () => {
    beforeEach(async () => {
      await migration.up(trx);
    });

    it('creates the index under the name the records service recognises', async () => {
      expect(await indexExists()).toBe(true);
    });

    it.each(EXIT_AFTER_EXIT)(
      'refuses a %s after a %s of the same animal',
      async (second, first) => {
        const animalId = await animal();
        await record({ animalId, type: first });

        const error = await errorOfRecord({ animalId, type: second });

        expect(isUniqueViolation(error, ANIMAL_EXIT_UNIQUE_INDEX)).toBe(true);
      },
    );

    it.each([
      ['annulled', { annulledAt: new Date() }],
      ['deleted', { deletedAt: new Date() }],
    ])('accepts an exit record after an %s one', async (_state, state) => {
      const animalId = await animal();
      await record({ animalId, type: RecordType.DEATH, ...state });

      expect(await errorOfRecord({ animalId, type: RecordType.SALE })).toBeUndefined();
    });

    it('accepts exit records of different animals', async () => {
      await record({ animalId: await animal(), type: RecordType.TRANSFER });

      expect(
        await errorOfRecord({ animalId: await animal(), type: RecordType.TRANSFER }),
      ).toBeUndefined();
    });

    it('accepts several exit records without an animal (group accounting)', async () => {
      await record({ type: RecordType.SALE, numberOfAnimals: 1 });

      expect(await errorOfRecord({ type: RecordType.SALE, numberOfAnimals: 1 })).toBeUndefined();
    });

    it.each(OTHER_RECORD_TYPES)('accepts a second %s of the same animal', async (type) => {
      const animalId = await animal();
      await record({ animalId, type });

      expect(await errorOfRecord({ animalId, type })).toBeUndefined();
    });

    it('is removed by the down migration', async () => {
      await migration.down(trx);

      expect(await indexExists()).toBe(false);
    });
  });

  describe('when an animal already has several exit records', () => {
    let warn: jest.SpyInstance;

    beforeEach(() => {
      warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
      warn.mockRestore();
    });

    it('skips the index and names the animal with its records', async () => {
      const animalId = await animal();
      const death = await record({ animalId, type: RecordType.DEATH });
      const sale = await record({ animalId, type: RecordType.SALE });

      await migration.up(trx);

      expect(await indexExists()).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${animalId} (${death}, ${sale})`));
    });

    it('does not take an annulled or a deleted record for a second exit', async () => {
      const animalId = await animal();
      await record({ animalId, type: RecordType.DEATH, annulledAt: new Date() });
      await record({ animalId, type: RecordType.RELEASE, deletedAt: new Date() });
      await record({ animalId, type: RecordType.SALE });

      await migration.up(trx);

      expect(await indexExists()).toBe(true);
      expect(warn).not.toHaveBeenCalled();
    });
  });
});
