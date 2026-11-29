import { pick } from 'lodash';
import { Context } from 'moleculer';
import { andCondition } from '../modules/clientQuery';
import { AuthUserRole, UserAuthMeta } from '../services/api.service';

type ProcessedField = { name: string; virtual?: boolean };
type AccessQuery = Record<string, unknown>;

const OWNERSHIP_FIELDS = ['tenant', 'user'] as const;

const isRealColumn = (fields: ProcessedField[] | undefined, fieldName: string): boolean =>
  !!fields?.some((field) => field.name === fieldName && !field.virtual);

const isAdminMeta = (meta?: UserAuthMeta): boolean =>
  [AuthUserRole.SUPER_ADMIN, AuthUserRole.ADMIN].includes(meta?.authUser?.type);

export default {
  methods: {
    // Leidžia rūšiuoti tik pagal realias (ne virtualias) lenteles kolonas —
    // kitaip knex sugeneruoja `"user"."firstName"` tipo SQL ir užklausa lūžta.
    sanitizeSort(sort?: string | string[]): string[] | undefined {
      if (!sort) return undefined;

      const items = Array.isArray(sort)
        ? sort
        : String(sort).replace(/,/g, ' ').split(' ').filter(Boolean);

      const sortable = items.filter((item) => this.isSortableField(String(item).replace(/^-/, '')));

      return sortable.length ? sortable : undefined;
    },

    isSortableField(fieldName: string): boolean {
      const [rootField, ...nestedParts] = fieldName.split('.');

      if (!nestedParts.length) {
        return isRealColumn(this.$fields, fieldName);
      }

      // Taškuotas raktas (pvz. `speciesClassifier.name`) rūšiuoja per susijusią
      // lentelę — leidžiama tik kai šakninis laukas turi service tipo `deepQuery`
      // (tada moleculer-accounts DeepQueryMixin pats prijungia lentelę), o likusi
      // dalis yra reali to serviso kolona.
      if (nestedParts.length !== 1) return false;

      const deepQuery = this.settings?.fields?.[rootField]?.deepQuery;
      const serviceName = typeof deepQuery === 'string' ? deepQuery : deepQuery?.service;
      if (typeof serviceName !== 'string') return false;

      const service = this.broker?.getLocalService(serviceName);
      return isRealColumn(service?.$fields, nestedParts[0]);
    },

    // Užklausos sąlyga, ribojanti įrašus iki naudotojo (ar jo profilio) nuosavybės.
    // `null` — apribojimo nėra: administratorius arba vidinis kvietimas be naudotojo konteksto.
    //
    // Su įmonės profiliu pasiekiami tik tos įmonės įrašai. Be profilio (asmeniškai) — tik
    // asmeniniai: įmonės vardu sukurtas įrašas turi ir jį sukūrusį naudotoją, bet priklauso
    // įmonei, todėl be jos profilio nepasiekiamas (ir darbuotojui iš įmonės išėjus).
    buildAccessQuery(meta: UserAuthMeta | undefined, useRawUsers = false): AccessQuery | null {
      if (!meta || isAdminMeta(meta)) return null;

      const { profile, user } = meta;

      if (profile && user) {
        return { tenant: profile };
      }

      if (!profile && user) {
        const userId = Number(user.id);

        if (!userId) {
          return { $raw: { condition: 'FALSE', bindings: [] } };
        }

        if (useRawUsers) {
          return {
            users: {
              $raw: {
                condition: `"users" @> to_jsonb(?::int[])`,
                bindings: [[userId]],
              },
            },
          };
        }

        // Narystės eilutės (`settings.personalAccessToTenantRows`) įmonę turi visada.
        return this.settings?.personalAccessToTenantRows
          ? { user: userId }
          : { user: userId, tenant: { $exists: false } };
      }

      return null;
    },

    // Ar objektas (pagal jo `tenant` ir `user`) priklauso kviečiančiajam tuo profiliu, kuriuo
    // jis dirba — ta pati taisyklė kaip `buildAccessQuery`, skirta kūrimo veiksmams, kurie
    // objektą randa patys.
    isOwnedByCaller(
      meta: UserAuthMeta | undefined,
      owner: { tenant?: unknown; user?: unknown },
    ): boolean {
      if (isAdminMeta(meta)) return true;

      const profile = meta?.profile;
      if (profile) return !!owner.tenant && Number(owner.tenant) === Number(profile);

      const userId = Number(meta?.user?.id);
      return !owner.tenant && !!userId && Number(owner.user) === userId;
    },

    applyAccessFilter(ctx: Context<any, UserAuthMeta>, useRawUsers = false) {
      const { meta } = ctx;
      if (!meta) return ctx;

      ctx.params.sort = this.sanitizeSort(ctx.params.sort) || '-createdAt';

      // Kliento `query` gali tik siaurinti: nuosavybės sąlyga pridedama taip, kad jos nei
      // perrašyti, nei išjungti nebūtų galima (žr. modules/clientQuery.ts).
      const accessQuery = this.buildAccessQuery(meta, useRawUsers);
      if (accessQuery) {
        ctx.params.query = andCondition(ctx.params.query, accessQuery);
      }

      return ctx;
    },

    beforeSelect(ctx: Context<any, UserAuthMeta>) {
      return this.applyAccessFilter(ctx, false);
    },

    beforeSelectPermit(ctx: Context<any, UserAuthMeta>) {
      return this.applyAccessFilter(ctx, true);
    },

    // Prieš update/replace/remove: svetimas įrašas ne savininkui „neegzistuoja" (404),
    // lygiai kaip ir per `get`. Rastas įrašas paliekamas `ctx.locals.entity`
    // tolesniems hook'ams (pvz. `remove` grąžina tik id).
    async beforeMutate(
      ctx: Context<Record<string, unknown> & { id: number | string }, UserAuthMeta>,
    ) {
      const accessQuery = this.buildAccessQuery(ctx.meta, !!this.settings?.ownershipByUsersColumn);

      const entity = await this.resolveEntities(
        ctx,
        { id: ctx.params.id, query: accessQuery || {} },
        { throwIfNotExist: true },
      );

      // Apribotam naudotojui savininkystės ir serviso nurodyti (`settings.userImmutableFields`)
      // ryšio laukai lieka tokie, kokie saugomi — kitaip savo įrašą būtų galima perkelti
      // į svetimą rūšį ar leidimą, o rūšiai įrašyti bet kokį `amount`.
      // Servisas, nurodęs `settings.userEditableFields`, apribotam naudotojui leidžia keisti
      // tik tuos laukus (pvz. leidimą išduoda AAD, turėtojas papildo tik aptvėrimo duomenis).
      const editableFields: readonly string[] | undefined = this.settings?.userEditableFields;
      if (accessQuery && editableFields) {
        ctx.params = { id: ctx.params.id, ...pick(ctx.params, editableFields) };
      } else if (accessQuery) {
        const frozenFields: readonly string[] = [
          ...OWNERSHIP_FIELDS,
          ...(this.settings?.userImmutableFields ?? []),
        ];
        for (const field of frozenFields) {
          if (ctx.params[field] === undefined) continue;
          if (entity[field] == null) delete ctx.params[field];
          else ctx.params[field] = entity[field];
        }
      }

      ctx.locals.entity = entity;
      return ctx;
    },
  },
};
