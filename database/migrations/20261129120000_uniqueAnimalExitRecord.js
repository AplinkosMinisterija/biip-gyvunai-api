/**
 * Individualiai laikomas gyvūnas iš leidimo išeina vieną kartą: jis turi ne daugiau kaip vieną
 * galiojantį (nepašalintą ir neanuliuotą) pardavimo, perdavimo, paleidimo į laisvę ar nugaišimo
 * įrašą. Programa tai tikrina prieš įrašydama, bet du vienu metu išsiųsti įrašai patikrą
 * praeina abu — todėl taisyklę saugo ir dalinis unikalus indeksas (jo pažeidimą
 * `records.newRecord` paverčia klaida ANIMAL_ALREADY_LEFT).
 *
 * Jei aplinkoje jau yra gyvūnų su keliais galiojančiais išėjimo įrašais, indeksas nekuriamas ir
 * išvedamas jų sąrašas — konteineris nestringa perkrovimų cikle, o programos patikra ir toliau
 * neleidžia naujų pažeidimų. Migracija tada vis tiek lieka įrašyta kaip įvykdyta: sutvarkius
 * duomenis indeksą reikia sukurti nauja migracija.
 *
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.up = async function (knex) {
  // Tarp patikros ir indekso kūrimo įrašytas antras išėjimo įrašas sugriautų migraciją, todėl
  // rašymas į lentelę sulaikomas iki transakcijos pabaigos (skaityti galima).
  await knex.raw('LOCK TABLE records IN SHARE MODE');

  const { rows } = await knex.raw(`
    SELECT animal_id AS "animalId", array_agg(id ORDER BY id) AS "recordIds"
    FROM records
    WHERE ${LIVE_EXIT_OF_ANIMAL}
    GROUP BY animal_id
    HAVING count(*) > 1
    ORDER BY animal_id
  `);

  if (rows.length) {
    const list = rows
      .map(({ animalId, recordIds }) => `${animalId} (${recordIds.join(', ')})`)
      .join('; ');
    // eslint-disable-next-line no-console
    console.warn(`Unique animal exit record index skipped, animals with several records: ${list}`);
    return;
  }

  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS ${INDEX_NAME}
    ON records (animal_id)
    WHERE ${LIVE_EXIT_OF_ANIMAL}
  `);
};

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.down = async function (knex) {
  await knex.raw(`DROP INDEX IF EXISTS ${INDEX_NAME}`);
};

// Vardas sutampa su `ANIMAL_EXIT_UNIQUE_INDEX` (types/constants.ts), tipai — su
// `OUTGOING_RECORD_TYPES` (modules/speciesAmount.ts); abu sutapimus tikrina migracijos testas.
const INDEX_NAME = 'records_animal_exit_unique';
const LIVE_EXIT_OF_ANIMAL = `animal_id IS NOT NULL
      AND type IN ('DEATH', 'SALE', 'TRANSFER', 'RELEASE')
      AND deleted_at IS NULL
      AND annulled_at IS NULL`;
