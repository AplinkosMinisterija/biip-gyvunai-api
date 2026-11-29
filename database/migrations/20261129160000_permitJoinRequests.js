/**
 * AAD sprendimas (#85, 22–24 kl.): turėtojas prie esamo leidimo prisijungia vienkartiniu kodu,
 * išsiųstu leidime nurodytu turėtojo el. paštu.
 *
 * - `permitJoinRequests` — išsiųsti kodai: kam (naudotojui, o jungiantis įmonės vardu — ir
 *   įmonei), kuriam leidimui, kokiu adresu ir iki kada galioja. Saugoma kodo santrauka, ne kodas.
 * - `permitJoinFailures` — nesėkmingi bandymai (neteisingas leidimo numeris ar data, neteisingas
 *   kodas): pagal juos ribojama iki 5 bandymų per valandą.
 * - leidimo istorijoje atsiranda tipas JOINED („prisijungė turėtojas“).
 *
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.up = async function (knex) {
  await knex.schema.createTable('permitJoinRequests', (table) => {
    table.increments('id');
    table.integer('permitId').unsigned().notNullable();
    table.integer('userId').unsigned().notNullable();
    table.integer('tenantId').unsigned();
    table.string('email', 254).notNullable();
    table.string('codeHash', 64).notNullable();
    table.string('codeSalt', 32).notNullable();
    table.timestamp('expiresAt').notNullable();
    table.timestamp('confirmedAt');
    table.timestamp('createdAt').notNullable().defaultTo(knex.fn.now());
    table.index(['userId', 'createdAt']);
    table.index(['permitId', 'createdAt']);
  });

  await knex.schema.createTable('permitJoinFailures', (table) => {
    table.increments('id');
    table.integer('userId').unsigned().notNullable();
    table.string('kind', 16).notNullable();
    table.timestamp('createdAt').notNullable().defaultTo(knex.fn.now());
    table.index(['userId', 'createdAt']);
  });

  await replaceHistoryTypeCheck(knex, [...HISTORY_TYPES, JOINED]);
};

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.down = async function (knex) {
  // Prisijungimo įrašai iš istorijos nedingsta: jie lieka kaip leidimo pakeitimai.
  await knex('permitHistories').where({ type: JOINED }).update({ type: 'UPDATED' });
  await replaceHistoryTypeCheck(knex, HISTORY_TYPES);
  await knex.schema.dropTable('permitJoinFailures');
  await knex.schema.dropTable('permitJoinRequests');
};

const HISTORY_TYPES = ['CREATED', 'UPDATED', 'DELETED', 'RESTORED'];
const JOINED = 'JOINED';

// CHECK apribojimas ieškomas pagal apibrėžimą, o ne pagal numanomą vardą
// (kaip 20261018140000_permitHistoryRestore).
async function replaceHistoryTypeCheck(knex, types) {
  const { rows } = await knex.raw(`
    SELECT conname AS name FROM pg_constraint
    WHERE conrelid = 'permit_histories'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%type%'
      AND pg_get_constraintdef(oid) NOT LIKE '%delete_reason%'
  `);

  for (const { name } of rows) {
    await knex.raw('ALTER TABLE permit_histories DROP CONSTRAINT ??', [name]);
  }

  // DDL parametrų nepriima; reikšmės — konstantos iš šio failo.
  const allowed = types.map((type) => `'${type}'`).join(', ');
  await knex.raw(
    `ALTER TABLE permit_histories ADD CONSTRAINT permit_histories_type_check CHECK (type IN (${allowed}))`,
  );
}
