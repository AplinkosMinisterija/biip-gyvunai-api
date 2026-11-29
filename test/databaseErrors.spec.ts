'use strict';

import { isUniqueViolation } from '../modules/databaseErrors';

describe('isUniqueViolation', () => {
  const INDEX = 'records_animal_exit_unique';
  const UNIQUE_VIOLATION = '23505';

  it('recognises a violation of the named index', () => {
    expect(isUniqueViolation({ code: UNIQUE_VIOLATION, constraint: INDEX }, INDEX)).toBe(true);
  });

  it.each([
    ['a violation of another index', { code: UNIQUE_VIOLATION, constraint: 'other_unique' }],
    ['another database error on the same index', { code: '23503', constraint: INDEX }],
    ['a violation that names no index', { code: UNIQUE_VIOLATION }],
    ['an application error', new Error('ANIMAL_ALREADY_LEFT')],
    ['a missing error', null],
    ['a text', UNIQUE_VIOLATION],
  ])('does not take %s for it', (_case, error) => {
    expect(isUniqueViolation(error, INDEX)).toBe(false);
  });
});
