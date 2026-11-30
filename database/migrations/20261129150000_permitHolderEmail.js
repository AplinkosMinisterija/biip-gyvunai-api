/**
 * AAD sprendimas (#85, 22 ir 31 kl.): prie leidimo saugomas turėtojo el. paštas — juo siunčiamas
 * vienkartinis kodas, kai turėtojas išorinėje sistemoje jungiasi prie esamo leidimo. Paštą įveda
 * AAD administratorius; esamiems leidimams jis lieka tuščias, kol bus įvestas.
 *
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.up = async function (knex) {
  await knex.schema.alterTable('permits', (table) => {
    table.string('holderEmail', 254);
  });
};

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.down = async function (knex) {
  await knex.schema.alterTable('permits', (table) => {
    table.dropColumn('holderEmail');
  });
};
