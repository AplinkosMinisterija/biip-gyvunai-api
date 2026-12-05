'use strict';

import { personalCode } from 'lt-codes';
import moleculer, { Context, RestSchema } from 'moleculer';
import { Action, Event, Method, Service } from 'moleculer-decorators';
import xlsx from 'xlsx';

import PostgisMixin from 'moleculer-postgis';
import DbConnection, { MaterializedView } from '../mixins/database.mixin';
import ProfileMixin from '../mixins/profile.mixin';
import { isSqlSafeJson, omitQueryFields, parseQuery, scopeCondition } from '../modules/clientQuery';
import { isMailableEmail, normalizeEmail } from '../modules/email';
import { PermitStatus, permitStatus } from '../modules/permitStatus';
import {
  PermitIdentity,
  isMunicipalityAccepted,
  isPermitIdentityChanged,
} from '../modules/permitValidation';
import { amountByUnits } from '../modules/speciesAmount';
import {
  COMMON_ACTION_PARAMS,
  COMMON_DEFAULT_SCOPES,
  COMMON_DELETED_SCOPES,
  COMMON_FIELDS,
  COMMON_PAGINATION_PARAMS,
  COMMON_SCOPES,
  CommonActionParams,
  CommonFields,
  CommonPopulates,
  EntityChangedParams,
  FieldHookCallback,
  PERMIT_FIELDS_EDITABLE_BY_HOLDER,
  PERMIT_FIELDS_SET_BY_ADMIN,
  RestrictionType,
  Table,
  fieldValueForDeletedScope,
  throwBadRequestError,
  throwNoRightsError,
  throwNotFoundError,
  throwValidationError,
} from '../types';
import {
  adminOnlyFieldValue,
  formatDateFrom,
  formatDateTo,
  handleFormatResponse,
  isAdmin,
} from '../types/functions';
import { UserAuthMeta } from './api.service';
import { FamilyClassifier } from './familyClassifiers.service';
import { IssuerClassifier } from './issuerClassifiers.service';
import { PermitHistoryTypes } from './permits.histories.service';
import { PermitSpecies } from './permits.species.service';
import { Species } from './species.service';
import { SpeciesClassifier } from './speciesClassifiers.service';
import { Tenant } from './tenants.service';
import { User } from './users.service';

export enum PermitTypes {
  ZOO = 'ZOO',
  AVIARY = 'AVIARY',
}

enum DeleteReasons {
  NON_COMPLIANCE = 'NON_COMPLIANCE',
  REQUESTED_CANCELLATION = 'REQUESTED_CANCELLATION',
  ENTITY_DISSOLVED = 'ENTITY_DISSOLVED',
  HOLDER_DECEASED = 'HOLDER_DECEASED',
  DISEASE_OUTBREAK = 'DISEASE_OUTBREAK',
  NO_ANIMALS_FOR_YEAR = 'NO_ANIMALS_FOR_YEAR',
  INSUFFICIENT_SPACE = 'INSUFFICIENT_SPACE',
  NO_ANIMALS_INTRODUCED = 'NO_ANIMALS_INTRODUCED',
  FRAUDULENT_INFO = 'FRAUDULENT_INFO',
  EXPIRED = 'EXPIRED',
  OTHER = 'OTHER',
}

interface Fields extends CommonFields {
  id: number;
  permitNumber: string;
  issueDate: string;
  issuer: IssuerClassifier['id'];
  deleteReason: DeleteReasons;
  deleteOtherReason: string;
  type: PermitTypes;
  address: string;
  municipality: {
    id: number;
    name: string;
  };
  forest: boolean;
  fencingOffDate: string;
  fencingOffStartDate: string;
  fencedArea: number;
  protectedTerritory: boolean;
  note: string;
  info: string;
  cadastralIds: string[];
  buildingIds: string[];
  specialConditions: string;
  tenant: number;
  users: number[];
  permitSpecies: {
    id: number;
    family: FamilyClassifier;
    species: Species;
  }[];
  species: Species[];
  file: {
    url: string;
    name: string;
    size: number;
  };
  aviarySizeIndoor?: string;
  aviarySizeOutdoor?: string;
  aviaryHeight?: string;
  status: PermitStatus;
}

interface Populates extends CommonPopulates {
  species: Species[];
  issuer: IssuerClassifier;
  user: User;
  tenant: Tenant;
}

export type Permit<
  P extends keyof Populates = never,
  F extends keyof (Fields & Populates) = keyof Fields,
> = Table<Fields, Populates, P, F>;

// Laukai, kurių turėtojas nemato, todėl pagal juos ir nefiltruoja (žr. `includeRevokedForHolder`):
// panaikinimo duomenys ir AAD įvestas turėtojo el. paštas.
const HOLDER_HIDDEN_FIELDS = [
  'deletedAt',
  'deletedBy',
  'relocationRequired',
  'holderEmail',
] as const;

const PERMIT_ACTION_PARAMS = {
  search: {
    type: 'string',
    optional: true,
  },
  searchFields: {
    type: 'array',
    optional: true,
    items: {
      type: 'string',
    },
    default: ['municipality.name'],
  },
  ...COMMON_ACTION_PARAMS,
};

const PERMIT_ACTION_PAGINATION_PARAMS = {
  ...PERMIT_ACTION_PARAMS,
  ...COMMON_PAGINATION_PARAMS,
};

@Service({
  name: 'permits',
  mixins: [
    DbConnection(),
    PostgisMixin({
      srid: 3346,
    }),
    ProfileMixin,
  ],
  settings: {
    fields: {
      id: {
        type: 'string',
        columnType: 'integer',
        primaryKey: true,
        secure: true,
      },
      permitNumber: 'string|required',
      issueDate: {
        type: 'date',
        columnType: 'datetime',
        required: true,
      },
      issuer: {
        type: 'number',
        columnType: 'integer',
        columnName: 'issuerId',
        required: true,
        populate: {
          action: 'issuerClassifiers.resolve',
          params: {
            scope: false,
          },
        },
      },
      type: {
        type: 'enum',
        values: Object.values(PermitTypes),
      },
      address: 'string',
      municipality: {
        type: 'object',
        validate: 'validateMunicipality',
      },
      cadastralIds: {
        type: 'array',
        items: 'string',
      },
      buildingIds: {
        type: 'array',
        items: 'string',
      },
      forest: 'boolean',
      fencingOffDate: 'string',
      fencingOffStartDate: 'string',
      fencedArea: 'number',
      protectedTerritory: 'boolean',
      note: 'string',
      info: 'string',
      tenant: {
        type: 'number',
        columnType: 'integer',
        columnName: 'tenantId',
        populate: {
          action: 'tenants.resolve',
          params: {
            scope: false,
          },
        },
      },
      users: {
        columnType: 'array',
        items: { type: 'number' },
        populate: {
          action: 'users.resolve',
          params: {
            scope: false,
          },
        },
      },
      permitSpecies: {
        virtual: true,
        type: 'array',
        populate: {
          keyField: 'id',
          action: 'permits.species.populateByProp',
          params: {
            populate: 'species,family',
            mappingMulti: true,
            queryKey: 'permit',
          },
        },
      },
      specialConditions: 'string',
      file: 'array',
      geom: {
        type: 'any',
        geom: {
          types: ['Point'],
        },
      },
      aviarySizeIndoor: 'string',
      aviarySizeOutdoor: 'string',
      aviaryHeight: 'string',
      // AAD sprendimas (#85, 22 ir 31 kl.): turėtojo el. paštas, kuriuo siunčiamas prisijungimo
      // prie leidimo kodas. Įveda ir mato tik AAD administratorius; žr. `ADMIN_ONLY_FIELDS`
      // (modules/sanitizeClientParams.ts), `HOLDER_HIDDEN_FIELDS` ir `beforeCreate`.
      holderEmail: {
        type: 'string',
        set: 'holderEmailToSave',
        get: adminOnlyFieldValue,
      },
      // Žymą nustato tik leidimo panaikinimas (žr. `markPermitDeleted`), klientas jos nekeičia.
      relocationRequired: {
        type: 'boolean',
        readonly: true,
        hidden: true,
      },
      // AAD sprendimai (#85, 5 ir 35 kl.): žr. modules/permitStatus.ts.
      status: {
        type: 'string',
        virtual: true,
        get: ({ entity }: FieldHookCallback) => permitStatus(entity),
      },
      ...COMMON_FIELDS,
      // AAD sprendimas (#85, 15 ir 30 kl.): sąrašuose rodoma atnaujinimo data (tik žmogaus pakeitimai).
      updatedAt: { ...COMMON_FIELDS.updatedAt, hidden: false },
      // Kas panaikino leidimą, kaip ir panaikinimo datą, mato tik AAD (sritis `deleted`) —
      // turėtojas panaikintą leidimą gauna be šių duomenų.
      deletedBy: { ...COMMON_FIELDS.deletedBy, get: fieldValueForDeletedScope },
    },
    scopes: {
      ...COMMON_SCOPES,
      // Turėtojui rodomi leidimai: galiojantys ir panaikinti pagal naują tvarką
      // (žr. `includeRevokedForHolder`).
      activeOrRelocationRequired: scopeCondition({
        $or: [{ deletedAt: { $exists: false } }, { relocationRequired: true }],
      }),
    },
    defaultScopes: [...COMMON_DEFAULT_SCOPES],
    defaultPopulates: ['issuer', 'geom'],
    // ProfileMixin.beforeMutate: nuosavybė tikrinama pagal jsonb `users`,
    // o turėtojas gali keisti tik aptvėrimo laukus.
    ownershipByUsersColumn: true,
    userEditableFields: PERMIT_FIELDS_EDITABLE_BY_HOLDER,
  },
  actions: {
    create: {
      rest: null,
      visibility: 'public',
    },
    remove: {
      rest: null,
      visibility: 'public',
    },
    update: {
      rest: null,
      visibility: 'public',
    },
    // moleculer-postgis vidiniai veiksmai
    _getFeatureCollectionFromGeom: {
      visibility: 'public',
    },
    _getGeometryArea: {
      visibility: 'public',
    },
  },
  hooks: {
    before: {
      create: ['assertSafeGeom', 'beforeCreate'],
      // `list` ir `find` geometrijos filtrą pašalina `moleculer-postgis` hook'as (žr.
      // `_applyGeomFilterFunction`), kitiems veiksmams jis nurodomas čia.
      list: ['beforeSelectPermit', 'includeRevokedForHolder'],
      find: ['beforeSelectPermit', 'includeRevokedForHolder'],
      count: ['_applyGeomFilterFunction', 'beforeSelectPermit', 'includeRevokedForHolder'],
      get: ['_applyGeomFilterFunction', 'beforeSelectPermit', 'includeRevokedForHolder'],
      all: ['_applyGeomFilterFunction', 'beforeSelectPermit', 'includeRevokedForHolder'],
      update: ['assertSafeGeom', 'beforeMutate', 'beforeUpdate'],
      replace: ['assertSafeGeom', 'beforeMutate'],
      remove: 'beforeMutate',
    },
  },
})
export default class PermitsService extends moleculer.Service {
  // Leidimo istoriją (kas ir kada keitė) mato tik AAD; visada grąžinamas tik sąrašas.
  @Action({
    rest: 'GET /:id/history',
    auth: RestrictionType.ADMIN,
    params: {
      id: {
        type: 'number',
        convert: true,
      },
      page: { type: 'number', convert: true, integer: true, min: 1, optional: true },
      pageSize: { type: 'number', convert: true, integer: true, min: 1, optional: true },
    },
  })
  async getHistory(
    ctx: Context<{
      id: number;
      page?: number;
      pageSize?: number;
    }>,
  ) {
    return ctx.call('permits.histories.list', {
      sort: '-createdAt',
      query: {
        permit: ctx.params.id,
      },
      page: ctx.params.page,
      pageSize: ctx.params.pageSize,
      populate: 'createdBy',
    });
  }

  @Action({
    rest: 'DELETE /:id',
    params: {
      id: {
        type: 'number',
        convert: true,
      },
      deleteReason: {
        type: 'string',
        enum: Object.values(DeleteReasons),
      },
      deleteOtherReason: {
        type: 'string',
        optional: true,
      },
    },
    auth: RestrictionType.ADMIN,
  })
  async removePermit(
    ctx: Context<
      { id: number; deleteReason: DeleteReasons; deleteOtherReason?: string },
      UserAuthMeta
    >,
  ) {
    const { id, deleteReason, deleteOtherReason } = ctx.params;
    this.assertCanDeletePermits(ctx);

    await this.markPermitDeleted(ctx, id);

    await this.createPermitHistory(id, ctx.meta, PermitHistoryTypes.DELETED, {
      deleteReason,
      deleteOtherReason,
    });

    return id;
  }

  // AAD sprendimas (#85, 6 kl.): atstatyti gali tik turintys teisę naikinti leidimus; priežastis
  // privaloma ir išsaugoma istorijoje.
  @Action({
    rest: 'POST /:id/restore',
    params: {
      id: {
        type: 'number',
        convert: true,
      },
      reason: {
        type: 'string',
        trim: true,
        empty: false,
        max: 1000,
      },
    },
    auth: RestrictionType.ADMIN,
  })
  async restorePermit(ctx: Context<{ id: number; reason: string }, UserAuthMeta>) {
    const { id, reason } = ctx.params;
    this.assertCanDeletePermits(ctx);

    const permit: Permit = await this.resolveEntities(
      ctx,
      { id, scope: COMMON_DELETED_SCOPES },
      { throwIfNotExist: true },
    );
    await this.assertPermitUnique(ctx, {
      issueDate: permit.issueDate,
      issuer: (permit.issuer as any)?.id ?? permit.issuer,
      permitNumber: permit.permitNumber,
    });

    await this.unmarkPermitDeleted(ctx, id);

    await this.createPermitHistory(id, ctx.meta, PermitHistoryTypes.RESTORED, {
      restoreReason: reason,
    });

    return this.resolveEntities(ctx, { id });
  }

  @Action({
    rest: 'GET /deleted',
    auth: RestrictionType.ADMIN,
  })
  listDeleted(ctx: Context<{}>) {
    return ctx.call('permits.list', {
      ...ctx.params,
      scope: COMMON_DELETED_SCOPES,
    });
  }

  @Action({
    rest: ['POST /', 'PATCH /:id'],
  })
  async createOrUpdate(
    ctx: Context<{ permitSpecies: PermitSpecies[]; id?: number }, UserAuthMeta>,
  ) {
    const id = ctx?.params?.id;
    // Turėtojas leidime nurodytų rūšių nekeičia (žr. beforeUpdate).
    const isHolderUpdate = !!id && !!this.buildAccessQuery(ctx.meta, true);
    const permitSpecies = isHolderUpdate ? [] : ctx?.params?.permitSpecies || [];

    const uniqueFamilySpecies: any = {};
    const uniqueFamily: any = {};

    for (const species of permitSpecies) {
      const { family, species: speciesId } = species;
      const familyKey = family;
      const familySpeciesKey = `${family}-${speciesId}`;

      if (!speciesId ? uniqueFamily[familyKey] : uniqueFamilySpecies[familySpeciesKey]) {
        throwValidationError('Duplicate entry found');
      }

      uniqueFamily[familyKey] = 1;

      if (speciesId) {
        uniqueFamilySpecies[familySpeciesKey] = 1;

        const speciesData: SpeciesClassifier = await ctx.call('speciesClassifiers.resolve', {
          id: speciesId,
        });

        if (speciesData?.family !== family) {
          throwValidationError('The species does not belong to the specified family.');
        }
      }
    }

    const permit: PermitSpecies = await ctx.call(id ? 'permits.update' : 'permits.create', {
      ...ctx.params,
    });

    if (!isHolderUpdate) {
      await this.saveOrUpdateSpeciesForPermit(permit.id, permitSpecies);
    }

    return ctx.call('permits.resolve', { id: permit.id });
  }

  @Action({
    rest: <RestSchema>{
      method: 'GET',
      basePath: '/public/permits',
      path: '/',
    },
    auth: RestrictionType.PUBLIC,
    params: PERMIT_ACTION_PAGINATION_PARAMS,
  })
  async publicPermitsByMunicipality(ctx: Context<CommonActionParams>) {
    return await this.getPublicPermitsByMunicipality(ctx);
  }

  @Action({
    rest: <RestSchema>{
      method: 'GET',
      basePath: '/public/permits',
      path: '/all',
    },
    auth: RestrictionType.PUBLIC,
    params: PERMIT_ACTION_PARAMS,
  })
  async publicPermitsByMunicipalityAll(ctx: Context<CommonActionParams>) {
    return await this.getPublicPermitsByMunicipality(ctx, true);
  }

  @Action({
    rest: <RestSchema>{
      method: 'GET',
      basePath: '/public/aviaries',
      path: '/',
    },
    auth: RestrictionType.PUBLIC,
    params: PERMIT_ACTION_PAGINATION_PARAMS,
  })
  async publicAviariesByMunicipality(ctx: Context<CommonActionParams>) {
    return await this.getPublicAviariesByMunicipality(ctx);
  }

  @Action({
    rest: <RestSchema>{
      method: 'GET',
      basePath: '/public/aviaries',
      path: '/all',
    },
    auth: RestrictionType.PUBLIC,
    params: PERMIT_ACTION_PARAMS,
  })
  async publicAviariesByMunicipalityAll(ctx: Context<CommonActionParams>) {
    return await this.getPublicAviariesByMunicipality(ctx, true);
  }

  @Action({
    rest: <RestSchema>{
      method: 'GET',
      basePath: '/public/statistics/general',
      path: '/',
    },
    auth: RestrictionType.PUBLIC,
  })
  async generalStatistic(ctx: Context) {
    const general = {
      aviariesCount: 0,
      zoosCount: 0,
      speciesCount: 0,
      speciesCountKg: 0,
      speciesClassifiersCount: 0,
    };
    const uniqueSpeciesClassifiers: { [key: string]: number } = {};
    const permits: Permit[] = await ctx.call('permits.find');

    const species: Species[] = await ctx.call('species.find', {
      query: {
        permit: { $exists: true },
        speciesClassifier: { $exists: true },
        amount: { $exists: true },
      },
    });

    permits.forEach((permit) => {
      if (permit.type === PermitTypes.AVIARY) {
        general.aviariesCount++;
      } else if (permit.type === PermitTypes.ZOO) {
        general.zoosCount++;
      }
    });

    species.forEach((species) => {
      uniqueSpeciesClassifiers[species.speciesClassifier] = 1;
      const { count, countKg } = amountByUnits(species);
      general.speciesCount += count;
      general.speciesCountKg += countKg;
    });

    general.speciesClassifiersCount = Object.keys(uniqueSpeciesClassifiers).length;

    return general;
  }

  @Action({
    rest: 'GET /validate',
  })
  async validatePermit(
    ctx: Context<
      { query: { permitNumber: string; issuer: number; issueDate: string; id?: number } },
      UserAuthMeta
    >,
  ): Promise<any> {
    if (typeof ctx.params.query === 'string') {
      try {
        ctx.params.query = JSON.parse(ctx.params.query);
      } catch (err) {}
    }

    const { issuer, issueDate, permitNumber, id } = ctx?.params?.query;

    if (!issuer || !issueDate || !permitNumber) {
      return { permit: null };
    }

    const permit: Permit = await ctx.call('permits.findOne', {
      query: {
        issuer,
        permitNumber,
        issueDate,
        ...(!!id && { id: { $ne: id } }),
      },
    });

    if (!permit) {
      return { permit: null };
    }

    if (isAdmin(ctx)) {
      return throwBadRequestError('Permit already exists');
    }

    throwValidationError('Invalid permit');
  }

  @Action()
  async importUsers(ctx: Context<any, any>): Promise<any> {
    const workbook = xlsx.readFile('Nelaisve.xlsx', { cellDates: true });
    const sheetName = workbook.SheetNames[0];
    const data = xlsx.utils
      .sheet_to_json(workbook.Sheets[sheetName], { raw: true })
      .filter((permit: any) => permit['Naudotojo tipas'] === 'Fizinis asmuo');

    function formatExcelDate(value: any) {
      if (value instanceof Date) {
        const fixed = new Date(value);
        fixed.setDate(fixed.getDate() + 1);
        return fixed.toISOString().split('T')[0];
      }

      if (typeof value === 'number') {
        const epoch = new Date(1899, 11, 30);
        const jsDate = new Date(epoch.getTime() + value * 86400000);
        jsDate.setDate(jsDate.getDate() + 1);
        return jsDate.toISOString().split('T')[0];
      }

      if (typeof value === 'string') {
        const match = value.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/);
        if (match) {
          const day = parseInt(match[1], 10);
          const month = parseInt(match[2], 10) - 1;
          const year = parseInt(match[3], 10);
          const jsDate = new Date(year, month, day);
          return jsDate.toISOString().split('T')[0];
        }

        const parsed = new Date(value);
        if (!isNaN(parsed.getTime())) {
          return parsed.toISOString().split('T')[0];
        }
      }

      return value;
    }

    const issuers: IssuerClassifier[] = await ctx.call('issuerClassifiers.find');

    const issuerMap = issuers.reduce((obj, curr) => {
      obj[curr.name] = curr.id;

      return obj;
    }, {} as any);

    ctx.meta = {
      authToken: process.env.ADMIN_AUTH_TOKEN,
    };

    const phoneNumberRegexPattern = new RegExp(/^(?:\+370|0)(?:3|4|5|6|7|8|9)\d{7}$/);

    const normalizePhone = (phone: string | undefined): string | null => {
      if (!phone) return null;
      const normalized = phone.toString().trim().split(' ')[0].replace(/^8/, '0');

      if (!phoneNumberRegexPattern.test(normalized)) {
        return null;
      }

      return normalized;
    };

    for (const permit of data as any[]) {
      const personalCodeValue = (permit['Įmonės kodas/Asmens kodas'] || '').toString();
      const isValidPersonalCode = personalCode.validate(personalCodeValue);

      const fullNameParts = (permit['Įmonės pavadinimas/Vardas pavardė'] || '').trim().split(/\s+/);
      const firstName = fullNameParts[0] || null;
      const lastName = fullNameParts.length > 1 ? fullNameParts[fullNameParts.length - 1] : null;

      function isValidEmail(email: string | null): boolean {
        if (!email) return false;
        return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
      }

      const rawEmail = permit?.['El.pašto adresas']?.toString().trim() || null;
      const email = rawEmail && isValidEmail(rawEmail) ? rawEmail : null;
      const phone = normalizePhone(permit['Telefonas']);

      if (!isValidPersonalCode.isValid || !firstName || !lastName || !email || !phone) {
        continue;
      }

      const existingPermit: Permit | null = await ctx.call('permits.findOne', {
        query: {
          permitNumber: permit['Leidimo Nr.'].replace(/^Nr. /, ''),
          issuer: issuerMap[permit['Leidimą išdavusi institucija']],
          issueDate: formatExcelDate(permit['Leidimo išdavimo data']),
        },
      });

      if (!existingPermit) {
        continue;
      }

      const authUser: any = await ctx.call('auth.users.invite', {
        personalCode: personalCodeValue,
        throwErrors: false,
      });

      const user: User = await ctx.call('users.findOrCreate', {
        authUser: authUser,
        firstName,
        lastName,
        email,
        phone,
        update: true,
      });

      await ctx.call('permits.update', {
        id: existingPermit.id,
        user: user.id,
      });
    }
  }

  @Action({
    rest: <RestSchema>{
      method: 'POST',
      path: '/upload',
      type: 'multipart',
      busboyConfig: {
        limits: {
          files: 1,
        },
      },
    },
  })
  async upload(ctx: Context<{}>) {
    return ctx.call('minio.uploadFile', {
      payload: ctx.params,
      folder: 'permits',
    });
  }

  @Method
  async assertPermitUnique(ctx: Context<any, UserAuthMeta>, permit: PermitIdentity) {
    const duplicate = await this.findEntity(ctx, {
      query: JSON.stringify({
        issueDate: {
          $gte: formatDateFrom(permit.issueDate),
          $lte: formatDateTo(permit.issueDate),
        },
        issuer: permit.issuer,
        permitNumber: permit.permitNumber,
        ...(permit.id && { id: { $ne: permit.id } }),
      }),
    });

    if (duplicate) {
      throwBadRequestError('Permit already exists');
    }
  }

  // AAD patikslinimas (#85, 5 kl., 2026-10-21): panaikinus leidimą jo gyvūnai lieka, kol perduodami
  // per žurnalo įrašus, todėl pažymimas tik leidimas. `permits.remove` nenaudojamas, nes jis
  // eina per `beforeMutate`; įvykis „permits.removed“ (viešų rodinių atnaujinimui) siunčiamas atskirai.
  @Method
  async markPermitDeleted(ctx: Context<unknown, UserAuthMeta>, permitId: number) {
    const adapter = await this.getAdapter(ctx);
    const rows = await adapter
      .client('permits')
      .where({ id: permitId })
      .whereNull('deletedAt')
      .update({
        deletedAt: new Date(),
        deletedBy: ctx.meta.user?.id ?? null,
        relocationRequired: true,
      })
      .returning('id');

    if (!rows.length) {
      throwNotFoundError('Permit not found');
    }

    await this.entityChanged('remove', { id: permitId }, null, ctx);
  }

  // Įvykis „permits.updated“ čia nesiunčiamas, nes jis istorijoje sukurtų dar ir UPDATED įrašą;
  // vieši rodiniai atnaujinami tiesiogiai.
  @Method
  async unmarkPermitDeleted(ctx: Context, permitId: number) {
    const adapter = await this.getAdapter(ctx);
    const rows = await adapter
      .client('permits')
      .where({ id: permitId })
      .whereNotNull('deletedAt')
      .update({ deletedAt: null, deletedBy: null, relocationRequired: false })
      .returning('id');

    if (!rows.length) {
      throwNotFoundError('Permit not found');
    }

    await this.refreshMaterializedView(ctx, MaterializedView.PUBLIC_PERMIT_SPECIES);
    await this.refreshMaterializedView(ctx, MaterializedView.PUBLIC_PERMITS_BY_CADASTRAL_IDS);
  }

  // `moleculer-postgis` geometrijos filtro (`query.geom`) reikšmę į SQL įterpia kaip tekstą.
  // Filtro niekas nenaudoja, todėl jis išjungtas: sąlyga iš užklausos pašalinama. Metodo
  // pavadinimas — bibliotekos: taip pakeičiamas jos `list` ir `find` hook'as.
  @Method
  _applyGeomFilterFunction(ctx: Context<{ query?: unknown }>) {
    const query = parseQuery(ctx.params.query);
    delete query.geom;
    ctx.params.query = query;

    return ctx;
  }

  // Išsaugomą geometriją `moleculer-postgis` į SQL taip pat įterpia kaip JSON tekstą, todėl
  // geometrija, kurios tekste yra SQL eilutę nutraukiančių simbolių, atmetama. Eilute atsiųsta
  // geometrija čia išskaidoma: neišskaidomą biblioteka įterptų tokią, kokia yra.
  @Method
  assertSafeGeom(ctx: Context<{ geom?: unknown }>) {
    let { geom } = ctx.params;
    if (geom === undefined || geom === null) return ctx;

    if (typeof geom === 'string') {
      try {
        geom = JSON.parse(geom);
      } catch (err) {
        throwValidationError('Invalid geometry');
      }
    }
    if (!isSqlSafeJson(geom)) throwValidationError('Invalid geometry');

    ctx.params.geom = geom;
    return ctx;
  }

  // AAD sprendimas (#85, 35 kl.): turėtojas savo leidimą, panaikintą pagal naują tvarką, mato ir
  // toliau — jame dar gali būti perleistinų gyvūnų. Anksčiau panaikinti leidimai jam nerodomi.
  // Kliento `scope` ne administratoriui pašalina API vartai, todėl čia jis nustatomas saugiai.
  @Method
  includeRevokedForHolder(ctx: Context<any, UserAuthMeta>) {
    if (this.buildAccessQuery(ctx.meta, true)) {
      ctx.params.scope = ['-notDeleted', 'activeOrRelocationRequired'];
      // Ko turėtojas nemato, pagal tai negali ir filtruoti.
      ctx.params.query = omitQueryFields(parseQuery(ctx.params.query), HOLDER_HIDDEN_FIELDS);
      if (ctx.params.filter) {
        ctx.params.filter = omitQueryFields(parseQuery(ctx.params.filter), HOLDER_HIDDEN_FIELDS);
      }
    }

    return ctx;
  }

  @Method
  assertCanDeletePermits(ctx: Context<unknown, UserAuthMeta>) {
    const accesses = ctx.meta?.authUser?.permissions?.NLG?.accesses ?? [];

    if (!accesses.includes('*') && !accesses.includes('DELETE_PERMITS')) {
      throwNoRightsError();
    }
  }

  @Method
  validateMunicipality({ value, entity }: FieldHookCallback) {
    if (isMunicipalityAccepted(value, entity?.municipality)) return true;

    return 'Invalid municipality';
  }

  // Tuščia reikšmė el. paštą išvalo. Netinkamas adresas atmetamas čia, o ne lauko `validate`:
  // bibliotekos klaidoje būtų ir pati reikšmė — ji patektų į atsakymą ir į klaidų stebėjimo
  // sistemą.
  @Method
  holderEmailToSave({ value }: FieldHookCallback) {
    const email = normalizeEmail(value);
    if (email === undefined || email === null || isMailableEmail(email)) return email;

    throw new moleculer.Errors.ValidationError('Invalid holder email', 'VALIDATION_ERROR', {
      field: 'holderEmail',
    });
  }

  @Method
  async beforeCreate(ctx: Context<any, UserAuthMeta>) {
    if (this.buildAccessQuery(ctx.meta, true)) {
      for (const field of PERMIT_FIELDS_SET_BY_ADMIN) delete ctx.params[field];
    }

    // AAD sprendimas (#85, 3 kl.): leidimo dokumentas privalomas kuriant; seni leidimai be
    // dokumento lieka redaguojami, todėl atnaujinant netikrinama.
    if (!Array.isArray(ctx.params.file) || !ctx.params.file.length) {
      throwValidationError('Permit file is required');
    }

    await this.assertPermitUnique(ctx, {
      issueDate: ctx.params.issueDate,
      issuer: ctx.params.issuer,
      permitNumber: ctx.params.permitNumber,
    });

    return ctx;
  }

  @Method
  async getPublicPermitsByMunicipality(ctx: Context<CommonActionParams>, all: boolean = false) {
    const permits: Permit[] = await ctx.call('permits.find');

    const sort = ctx?.params?.sort;
    const page = ctx?.params?.page;
    const pageSize = ctx?.params?.pageSize;
    const search = ctx?.params?.search;
    const searchFields = ctx?.params?.searchFields;

    const aggregatePermitInfo = (
      permits: { [key: string]: any },
      currentPermit: Permit,
      groupKey: number,
    ) => {
      permits[groupKey].count++;
      if (currentPermit.type === PermitTypes.AVIARY) {
        permits[groupKey].aviariesCount++;

        if (currentPermit.forest) {
          permits[groupKey].forestsCount++;
        }

        if (currentPermit.protectedTerritory) {
          permits[groupKey].protectedTerritoriesCount++;
        }
      } else if (currentPermit.type === PermitTypes.ZOO) {
        permits[groupKey].zoosCount++;
      }
    };

    const formattedPermits = Object.values(
      permits.reduce((permits, currentPermit) => {
        const municipality = currentPermit?.municipality;
        const groupKey = municipality?.id;
        if (!permits[groupKey]) {
          permits[groupKey] = {
            municipality,
            count: 0,
            aviariesCount: 0,
            zoosCount: 0,
            forestsCount: 0,
            protectedTerritoriesCount: 0,
          };
        }

        aggregatePermitInfo(permits, currentPermit, groupKey);

        return permits;
      }, {} as { [key: string]: any }),
    );

    return handleFormatResponse({
      data: formattedPermits,
      search,
      searchFields,
      all,
      sort,
      page,
      pageSize,
    });
  }

  @Method
  async getPublicAviariesByMunicipality(ctx: Context<CommonActionParams>, all: boolean = false) {
    const permits: Permit[] = await ctx.call('permits.find', {
      query: {
        type: PermitTypes.AVIARY,
        fencingOffDate: { $exists: true },
        fencedArea: { $exists: true },
        forest: true,
      },
    });
    const sort = ctx?.params?.sort;
    const search = ctx?.params?.search;
    const searchFields = ctx?.params?.searchFields;
    const page = ctx?.params?.page;
    const pageSize = ctx?.params?.pageSize;

    const aggregateAviaryInfo = (
      permits: { [key: string]: any },
      currentPermit: Permit,
      groupKey: number,
    ) => {
      permits[groupKey].count++;
      permits[groupKey].fencedAreaSum += parseFloat(currentPermit.fencedArea as any);
    };

    const formattedAviaries = Object.values(
      permits.reduce((permits, currentPermit) => {
        const municipality = currentPermit?.municipality;
        const groupKey = municipality?.id;
        if (!permits[groupKey]) {
          permits[groupKey] = {
            municipality,
            fencedAreaSum: 0,
            count: 0,
          };
        }
        aggregateAviaryInfo(permits, currentPermit, groupKey);

        return permits;
      }, {} as { [key: string]: any }),
    );

    return handleFormatResponse({
      data: formattedAviaries,
      all,
      search,
      searchFields,
      sort,
      page,
      pageSize,
    });
  }

  @Method
  async saveOrUpdateSpeciesForPermit(permitId: number, permitSpeciesList: PermitSpecies[]) {
    const speciesIdsToSave: number[] = [];

    for (const species of permitSpeciesList) {
      const updatedSpecies: PermitSpecies = await this.broker.call(
        'permits.species.createOrUpdate',
        { ...species, permit: permitId },
      );

      speciesIdsToSave.push(updatedSpecies.id);
    }

    const existingSpecies: PermitSpecies[] = await this.broker.call('permits.species.find', {
      query: { permit: permitId },
    });

    const speciesIdsToDelete: number[] = existingSpecies
      .map((species) => species.id)
      .filter((speciesId) => !speciesIdsToSave.includes(speciesId));

    await Promise.all(
      speciesIdsToDelete.map(
        async (speciesId) => await this.broker.call('permits.species.remove', { id: speciesId }),
      ),
    );
  }

  @Method
  async beforeUpdate(ctx: Context<any, UserAuthMeta>) {
    // Leidimą (tik savininkui) suranda ir turėtojo keičiamus laukus palieka `beforeMutate`.
    const existingPermit: Permit = ctx.locals.entity;

    // Tikrinama tik pakeitus numerį, išdavėją ar datą, kad seni pasikartojantys leidimai
    // liktų redaguojami kitais laukais.
    // `issuer` grąžinamas užpildytas (defaultPopulates), todėl imamas jo id.
    const current: PermitIdentity = {
      id: existingPermit.id,
      issueDate: existingPermit.issueDate,
      issuer: (existingPermit.issuer as any)?.id ?? existingPermit.issuer,
      permitNumber: existingPermit.permitNumber,
    };
    const updated: PermitIdentity = {
      id: current.id,
      issueDate: ctx.params.issueDate ?? current.issueDate,
      issuer: ctx.params.issuer ?? current.issuer,
      permitNumber: ctx.params.permitNumber ?? current.permitNumber,
    };

    if (isPermitIdentityChanged(current, updated)) {
      await this.assertPermitUnique(ctx, updated);
    }

    return ctx;
  }

  @Method
  createPermitHistory(
    permit: number | string,
    meta: any,
    type: string,
    reasons: {
      deleteReason?: DeleteReasons;
      deleteOtherReason?: string;
      restoreReason?: string;
    } = {},
  ) {
    return this.broker.call('permits.histories.create', { permit, type, ...reasons }, { meta });
  }

  @Event()
  async 'permits.updated'(ctx: Context<EntityChangedParams<Permit>>) {
    const { data: permit } = ctx.params;

    await this.createPermitHistory((permit as Permit).id, ctx.meta, PermitHistoryTypes.UPDATED);
  }

  @Event()
  async 'permits.created'(ctx: Context<EntityChangedParams<Permit>>) {
    const { data: permit } = ctx.params;

    await this.createPermitHistory((permit as Permit).id, ctx.meta, PermitHistoryTypes.CREATED);
  }
}
