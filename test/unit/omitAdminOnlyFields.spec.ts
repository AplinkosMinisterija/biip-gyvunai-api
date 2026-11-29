import { ADMIN_ONLY_FIELDS, omitAdminOnlyFields } from '../../modules/sanitizeClientParams';

// A field only administrators see must not be usable by anyone else: neither
// saved, nor used to pick or order rows (that would let its value be guessed).
describe('omitAdminOnlyFields', () => {
  it('covers the permit holder e-mail', () => {
    expect(ADMIN_ONLY_FIELDS).toContain('holderEmail');
  });

  it('removes the field as a value to save', () => {
    expect(omitAdminOnlyFields({ holderEmail: 'jonas@example.lt', note: 'Pastaba' })).toEqual({
      note: 'Pastaba',
    });
  });

  it('removes the field from query and filter conditions at any depth', () => {
    const params = {
      query: {
        holderEmail: { $like: 'j%' },
        type: 'ZOO',
        $or: [{ holderEmail: 'jonas@example.lt' }, { $and: [{ holderEmail: { $exists: true } }] }],
      },
      filter: { holderEmail: 'jonas@example.lt', address: 'Vilnius' },
    };

    expect(omitAdminOnlyFields(params)).toEqual({
      query: { type: 'ZOO', $or: [{}, { $and: [{}] }] },
      filter: { address: 'Vilnius' },
    });
  });

  it('removes the field from a query sent as a JSON string', () => {
    const out = omitAdminOnlyFields({ query: '{"holderEmail":{"$like":"j%"},"type":"ZOO"}' });

    expect(typeof out.query).toBe('string');
    expect(JSON.parse(out.query)).toEqual({ type: 'ZOO' });
  });

  it('removes the field from a double-encoded and from a unicode-escaped JSON string', () => {
    const doubleEncoded = JSON.stringify(JSON.stringify({ holderEmail: 'x', type: 'ZOO' }));
    expect(JSON.parse(omitAdminOnlyFields({ query: doubleEncoded }).query)).toEqual({
      type: 'ZOO',
    });

    const escaped = '{"holder\\u0045mail":"x","type":"ZOO"}';
    expect(JSON.parse(omitAdminOnlyFields({ query: escaped }).query)).toEqual({ type: 'ZOO' });
  });

  it('removes the field reached through a related row', () => {
    const params = {
      query: { permit: { holderEmail: 'x', type: 'ZOO' }, 'permit.holderEmail': 'x' },
      sort: 'permit.holderEmail,-createdAt',
    };

    expect(omitAdminOnlyFields(params)).toEqual({
      query: { permit: { type: 'ZOO' } },
      sort: '-createdAt',
    });
  });

  it.each(['holder_email', 'HolderEmail', 'HOLDER_EMAIL', '"holderEmail"', 'permits.holder_email'])(
    'removes the spelling %s, which names the same column',
    (name) => {
      expect(omitAdminOnlyFields({ query: { [name]: 'x', type: 'ZOO' }, sort: name })).toEqual({
        query: { type: 'ZOO' },
        sort: '',
      });
    },
  );

  it('removes the field from sort in every form', () => {
    expect(omitAdminOnlyFields({ sort: '-holderEmail,createdAt' })).toEqual({
      sort: 'createdAt',
    });
    expect(omitAdminOnlyFields({ sort: 'holderEmail -createdAt' })).toEqual({
      sort: '-createdAt',
    });
    expect(omitAdminOnlyFields({ sort: ['-holderEmail', 'id'] })).toEqual({ sort: ['id'] });
    expect(omitAdminOnlyFields({ sort: '["holderEmail","id"]' })).toEqual({ sort: '["id"]' });
    expect(omitAdminOnlyFields({ sort: 'holderEmail' })).toEqual({ sort: '' });
  });

  it('removes the field from searchFields in every form', () => {
    expect(omitAdminOnlyFields({ searchFields: ['holderEmail', 'permitNumber'] })).toEqual({
      searchFields: ['permitNumber'],
    });
    expect(omitAdminOnlyFields({ searchFields: 'holderEmail,permitNumber' })).toEqual({
      searchFields: 'permitNumber',
    });
    expect(omitAdminOnlyFields({ searchFields: '["holderEmail"]' })).toEqual({
      searchFields: '[]',
    });
  });

  it('leaves everything else exactly as it was sent', () => {
    const query = '{ "permitNumber": "A-1", "id": { "$in": [1, 2] } }';
    const params = {
      query,
      // A text that only looks like the field name is a value, not a field.
      search: 'holderEmail',
      note: 'holderEmail',
      sort: '-createdAt,permitNumber',
      searchFields: ['permitNumber', 'address'],
      fencedArea: 5,
      page: '2',
    };
    const out = omitAdminOnlyFields(params);

    expect(out).toEqual(params);
    expect(out.query).toBe(query);
  });

  it('keeps non-plain objects untouched', () => {
    const date = new Date(0);

    expect(omitAdminOnlyFields({ issueDate: date }).issueDate).toBe(date);
  });
});
