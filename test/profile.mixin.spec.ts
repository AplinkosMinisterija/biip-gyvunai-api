'use strict';

import ProfileMixin from '../mixins/profile.mixin';
import { AuthUserRole } from '../services/api.service';

const FIELDS = [
  { name: 'id' },
  { name: 'permitNumber' },
  { name: 'createdAt' },
  { name: 'municipality' },
  { name: 'speciesClassifier' },
  { name: 'markingRecord', virtual: true },
];

const SPECIES_CLASSIFIER_FIELDS = [{ name: 'id' }, { name: 'name' }, { name: 'nameLatin' }];

const createService = () => ({
  ...ProfileMixin.methods,
  $fields: FIELDS,
  settings: {
    fields: {
      municipality: 'any',
      speciesClassifier: { deepQuery: 'speciesClassifiers' },
    },
  },
  broker: {
    getLocalService: (name: string) =>
      name === 'speciesClassifiers' ? { $fields: SPECIES_CLASSIFIER_FIELDS } : undefined,
  },
});

const createCtx = (params: any = {}, meta: any = { authUser: { type: AuthUserRole.ADMIN } }) => ({
  params,
  meta,
});

describe('profile.mixin beforeSelect sort handling', () => {
  it('keeps the sort requested by the client', () => {
    const service = createService();
    const ctx = service.beforeSelect(createCtx({ sort: ['-permitNumber'] }) as any);

    expect(ctx.params.sort).toEqual(['-permitNumber']);
  });

  it('applies the default sort when the client sends none', () => {
    const service = createService();
    const ctx = service.beforeSelect(createCtx() as any);

    expect(ctx.params.sort).toEqual('-createdAt');
  });

  it('keeps client sort for non-admin users as well', () => {
    const service = createService();
    const ctx = service.beforeSelect(
      createCtx(
        { sort: 'permitNumber' },
        { authUser: { type: AuthUserRole.USER }, user: { id: 5 } },
      ) as any,
    );

    expect(ctx.params.sort).toEqual(['permitNumber']);
    expect(ctx.params.query).toEqual({ $and: [{ user: 5, tenant: { $exists: false } }] });
  });

  it('drops sort keys that are not real table columns', () => {
    const service = createService();
    const ctx = service.beforeSelect(
      createCtx({ sort: ['-user.firstName', 'permitNumber'] }) as any,
    );

    expect(ctx.params.sort).toEqual(['permitNumber']);
  });

  it('drops sort keys pointing to virtual fields', () => {
    const service = createService();
    const ctx = service.beforeSelect(createCtx({ sort: ['markingRecord'] }) as any);

    expect(ctx.params.sort).toEqual('-createdAt');
  });

  it('falls back to the default sort when no requested key is sortable', () => {
    const service = createService();
    const ctx = service.beforeSelect(createCtx({ sort: ['municipality.name'] }) as any);

    expect(ctx.params.sort).toEqual('-createdAt');
  });

  it('keeps dotted sort keys backed by a deepQuery relation', () => {
    const service = createService();
    const ctx = service.beforeSelect(createCtx({ sort: ['-speciesClassifier.name'] }) as any);

    expect(ctx.params.sort).toEqual(['-speciesClassifier.name']);
  });

  it('drops dotted sort keys whose column does not exist on the related service', () => {
    const service = createService();
    const ctx = service.beforeSelect(createCtx({ sort: ['speciesClassifier.bogus'] }) as any);

    expect(ctx.params.sort).toEqual('-createdAt');
  });

  it('drops dotted sort keys deeper than one relation level', () => {
    const service = createService();
    const ctx = service.beforeSelect(createCtx({ sort: ['speciesClassifier.family.name'] }) as any);

    expect(ctx.params.sort).toEqual('-createdAt');
  });
});

describe('profile.mixin beforeMutate ownership', () => {
  const entity = { id: 7, tenant: 3, user: 5, species: 11 };

  const mutateService = () => ({
    ...createService(),
    resolveEntities: jest.fn().mockResolvedValue(entity),
  });

  const createMutateCtx = (params: any, meta: any) => ({ params, meta, locals: {} });

  it('admin resolves the entity without an access filter and keeps ownership params', async () => {
    const service = mutateService();
    const ctx = await service.beforeMutate(
      createMutateCtx({ id: 7, tenant: 9 }, { authUser: { type: AuthUserRole.ADMIN } }) as any,
    );

    expect(service.resolveEntities).toHaveBeenCalledWith(
      expect.anything(),
      { id: 7, query: {} },
      { throwIfNotExist: true },
    );
    expect(ctx.params.tenant).toBe(9);
    expect(ctx.locals.entity).toEqual(entity);
  });

  it('tenant profile user is restricted to the tenant and cannot reassign ownership', async () => {
    const service = mutateService();
    const ctx = await service.beforeMutate(
      createMutateCtx(
        { id: 7, tenant: 9, user: 1 },
        { authUser: { type: AuthUserRole.USER }, user: { id: 5 }, profile: 3 },
      ) as any,
    );

    expect(service.resolveEntities).toHaveBeenCalledWith(
      expect.anything(),
      { id: 7, query: { tenant: 3 } },
      { throwIfNotExist: true },
    );
    expect(ctx.params.tenant).toBe(3);
    expect(ctx.params.user).toBe(5);
  });

  it('profile-less user is restricted to own rows', async () => {
    const service = mutateService();
    await service.beforeMutate(
      createMutateCtx({ id: 7 }, { authUser: { type: AuthUserRole.USER }, user: { id: 5 } }) as any,
    );

    expect(service.resolveEntities).toHaveBeenCalledWith(
      expect.anything(),
      { id: 7, query: { user: 5, tenant: { $exists: false } } },
      { throwIfNotExist: true },
    );
  });

  it('drops an ownership param when the entity has no owner value to keep', async () => {
    const service = mutateService();
    service.resolveEntities.mockResolvedValue({ id: 7, tenant: null, user: 5 });
    const ctx = await service.beforeMutate(
      createMutateCtx(
        { id: 7, tenant: 9 },
        { authUser: { type: AuthUserRole.USER }, user: { id: 5 } },
      ) as any,
    );

    expect(ctx.params).toEqual({ id: 7 });
  });

  it('propagates the not-found error for a foreign entity', async () => {
    const service = mutateService();
    service.resolveEntities.mockRejectedValue(new Error('EntityNotFound'));

    await expect(
      service.beforeMutate(
        createMutateCtx(
          { id: 7 },
          { authUser: { type: AuthUserRole.USER }, user: { id: 5 } },
        ) as any,
      ),
    ).rejects.toThrow('EntityNotFound');
  });
});

describe('profile.mixin beforeMutate frozen fields', () => {
  const entity = { id: 7, tenant: 3, user: 5, species: 11, amount: 4 };

  const mutateService = (userImmutableFields?: string[]) => ({
    ...createService(),
    settings: { ...createService().settings, userImmutableFields },
    resolveEntities: jest.fn().mockResolvedValue(entity),
  });

  const userCtx = (params: any) => ({
    params,
    meta: { authUser: { type: AuthUserRole.USER }, user: { id: 5 } },
    locals: {},
  });

  it('keeps service-declared fields at their stored value for non-admins', async () => {
    const service = mutateService(['species', 'amount']);
    const ctx = await service.beforeMutate(
      userCtx({ id: 7, species: 99, amount: 1000, note: 'x' }) as any,
    );

    expect(ctx.params).toEqual({ id: 7, species: 11, amount: 4, note: 'x' });
  });

  it('lets admins change service-declared fields', async () => {
    const service = mutateService(['species']);
    const ctx = await service.beforeMutate({
      params: { id: 7, species: 99 },
      meta: { authUser: { type: AuthUserRole.ADMIN } },
      locals: {},
    } as any);

    expect(ctx.params.species).toBe(99);
  });

  it('does not touch params of an internal call without a user context', async () => {
    const service = mutateService(['species']);
    const ctx = await service.beforeMutate({
      params: { id: 7, species: 99, tenant: 1 },
      meta: {},
      locals: {},
    } as any);

    expect(ctx.params).toEqual({ id: 7, species: 99, tenant: 1 });
  });
});

describe('profile.mixin ownership by profile', () => {
  const user = { authUser: { type: AuthUserRole.USER }, user: { id: 5 } };
  const member = { ...user, profile: 3 };
  const admin = { authUser: { type: AuthUserRole.ADMIN }, user: { id: 1 } };

  it('without a profile reaches only rows that belong to no company', () => {
    const service = createService();

    expect(service.buildAccessQuery(user as any)).toEqual({
      user: 5,
      tenant: { $exists: false },
    });
  });

  it('with a profile reaches the rows of that company', () => {
    const service = createService();

    expect(service.buildAccessQuery(member as any)).toEqual({ tenant: 3 });
  });

  it('keeps membership rows reachable without a profile', () => {
    const service = createService();
    (service.settings as any).personalAccessToTenantRows = true;

    expect(service.buildAccessQuery(user as any)).toEqual({ user: 5 });
  });

  it.each([
    ['a personal row of the user', user, { tenant: null, user: 5 }, true],
    ['a personal row of another user', user, { tenant: null, user: 6 }, false],
    ['a company row the user created', user, { tenant: 3, user: 5 }, false],
    ['a row without an owner', user, { tenant: null, user: null }, false],
    ['a row of the company', member, { tenant: 3, user: 9 }, true],
    ['a row of another company', member, { tenant: 4, user: 5 }, false],
    ['a personal row of the member', member, { tenant: null, user: 5 }, false],
    ['any row, for an administrator', admin, { tenant: 4, user: 9 }, true],
  ])('isOwnedByCaller: %s', (_name, meta, owner, expected) => {
    const service = createService();

    expect(service.isOwnedByCaller(meta as any, owner)).toBe(expected);
  });

  it('isOwnedByCaller refuses a caller without a user', () => {
    const service = createService();

    expect(
      service.isOwnedByCaller({ authUser: { type: AuthUserRole.USER } } as any, {
        tenant: null,
        user: undefined,
      }),
    ).toBe(false);
  });
});
