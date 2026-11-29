// PostgreSQL klaidos kodas: pažeistas unikalumo apribojimas ar unikalus indeksas.
const PG_UNIQUE_VIOLATION = '23505';

// Ar duomenų bazė atmetė įrašymą dėl konkretaus unikalaus indekso. Kitos klaidos (ir kitų
// indeksų pažeidimai) turi likti nepaverstos — jos reiškia ne tą taisyklę.
export function isUniqueViolation(error: unknown, indexName: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    'constraint' in error &&
    error.code === PG_UNIQUE_VIOLATION &&
    error.constraint === indexName
  );
}
