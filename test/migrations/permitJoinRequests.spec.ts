'use strict';

import { Knex } from 'knex';
import { knex } from '../helpers/testBroker';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const migration = require('../../database/migrations/20261129160000_permitJoinRequests');

// Migracija testinėje DB jau įvykdyta; kiekvienas atvejis vyksta transakcijoje, kuri atšaukiama.
describe('permit join tables and history type (migration)', () => {
  afterAll(() => knex.destroy());

  const inTransaction = async (run: (trx: Knex.Transaction) => Promise<void>) => {
    const trx = await knex.transaction();
    try {
      await run(trx);
    } finally {
      await trx.rollback();
    }
  };

  // Nepavykęs įrašymas transakciją sugadintų, todėl bandoma atskirame išsaugojimo taške.
  const canAddHistory = async (trx: Knex.Transaction, type: string): Promise<boolean> => {
    try {
      await trx.transaction((savepoint) =>
        savepoint('permitHistories').insert({ permitId: 1, type, createdAt: new Date() }),
      );
      return true;
    } catch (error) {
      return false;
    }
  };

  const hasJoinTables = async (trx: Knex.Transaction) =>
    Promise.all([
      // Lentelės vardas čia — reikšmė, ne identifikatorius, todėl į snake_case neverčiamas.
      trx.schema.hasTable('permit_join_requests'),
      trx.schema.hasTable('permit_join_failures'),
    ]);

  it('allows the JOINED history type next to the earlier ones and nothing else', async () => {
    await inTransaction(async (trx) => {
      expect(await hasJoinTables(trx)).toEqual([true, true]);
      for (const type of ['CREATED', 'UPDATED', 'DELETED', 'RESTORED', 'JOINED']) {
        expect(await canAddHistory(trx, type)).toBe(true);
      }
      expect(await canAddHistory(trx, 'CLAIMED')).toBe(false);
    });
  });

  it('keeps a code request and a failed attempt', async () => {
    await inTransaction(async (trx) => {
      await trx('permitJoinRequests').insert({
        permitId: 1,
        userId: 2,
        email: 'turetojas@example.lt',
        codeHash: 'a'.repeat(64),
        codeSalt: 'b'.repeat(32),
        expiresAt: new Date(),
      });
      await trx('permitJoinFailures').insert({ userId: 2, kind: 'CODE' });

      const request = await trx('permitJoinRequests').first();
      const failure = await trx('permitJoinFailures').first();
      expect(request).toMatchObject({ tenantId: null, confirmedAt: null });
      expect(request.createdAt).toBeInstanceOf(Date);
      expect(failure.createdAt).toBeInstanceOf(Date);
    });
  });

  it('down removes the tables and the type, keeping the join entries as updates', async () => {
    await inTransaction(async (trx) => {
      await trx('permitHistories').del();
      await trx('permitHistories').insert([
        { permitId: 1, type: 'JOINED', createdAt: new Date() },
        { permitId: 1, type: 'RESTORED', createdAt: new Date() },
      ]);

      await migration.down(trx);

      expect(await hasJoinTables(trx)).toEqual([false, false]);
      expect((await trx('permitHistories').orderBy('id')).map((row) => row.type)).toEqual([
        'UPDATED',
        'RESTORED',
      ]);
      expect(await canAddHistory(trx, 'JOINED')).toBe(false);
      expect(await canAddHistory(trx, 'RESTORED')).toBe(true);
    });
  });

  it('up after down brings everything back', async () => {
    await inTransaction(async (trx) => {
      await migration.down(trx);
      await migration.up(trx);

      expect(await hasJoinTables(trx)).toEqual([true, true]);
      expect(await canAddHistory(trx, 'JOINED')).toBe(true);
    });
  });
});
