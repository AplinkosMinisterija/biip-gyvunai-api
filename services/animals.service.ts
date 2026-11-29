'use strict';

import moleculer, { Context } from 'moleculer';
import { Action, Method, Service } from 'moleculer-decorators';

import DbConnection from '../mixins/database.mixin';
import ProfileMixin from '../mixins/profile.mixin';
import { findLatestMarkingRecord } from '../modules/latestRecord';
import { isPermitRevoked, throwPermitRevokedError } from '../modules/permitStatus';
import { resolveLateness } from '../modules/recordLateness';
import {
  COMMON_DEFAULT_SCOPES,
  COMMON_FIELDS,
  COMMON_SCOPES,
  CommonFields,
  CommonPopulates,
  FieldHookCallback,
  Gender,
  Table,
  isAdmin,
} from '../types';
import { UserAuthMeta } from './api.service';
import { Permit } from './permits.service';
import { Record, RecordType } from './records.service';
import { Species } from './species.service';
import { SpeciesClassifier } from './speciesClassifiers.service';
import { Tenant } from './tenants.service';
import { User } from './users.service';

interface Fields extends CommonFields {
  id: number;
  permit: Permit['id'];
  species: Species['id'];
  speciesClassifier: SpeciesClassifier['id'];
  gender: string;
  birthDate: string;
  certificate: string;
  tenant: Tenant['id'];
  user: User['id'];
  acquirementRecord: Record['id'];
  birthRecord: Record['id'];
  deathRecord: Record['id'];
  markingRecord: Record['id'];
  saleRecord: Record['id'];
  transferRecord: Record['id'];
  releaseRecord: Record['id'];
}

interface Populates extends CommonPopulates {
  species: Species;
  permit: Permit;
  speciesClassifier: SpeciesClassifier;
  tenant: Tenant;
  user: User;
}

export type Animal<
  P extends keyof Populates = never,
  F extends keyof (Fields & Populates) = keyof Fields,
> = Table<Fields, Populates, P, F>;

@Service({
  name: 'animals',
  mixins: [DbConnection(), ProfileMixin],
  settings: {
    // Ryšiai su rūšimi, leidimu ir klasifikatoriumi užpildomi su scope: false — panaikinto
    // leidimo duomenis AAD peržiūri tik skaitymui (#85, 5 kl.), o sujungto klasifikatoriaus
    // pavadinimas neturi dingti.
    fields: {
      id: {
        type: 'string',
        columnType: 'integer',
        primaryKey: true,
        secure: true,
      },
      species: {
        type: 'number',
        columnType: 'integer',
        columnName: 'speciesId',
        required: true,
        populate: {
          action: 'species.resolve',
          params: { scope: false },
        },
      },
      permit: {
        type: 'number',
        columnType: 'integer',
        columnName: 'permitId',
        populate: {
          action: 'permits.resolve',
          params: { scope: false },
        },
      },
      speciesClassifier: {
        type: 'number',
        columnType: 'integer',
        columnName: 'speciesClassifierId',
        populate: {
          action: 'speciesClassifiers.resolve',
          params: { scope: false },
        },
      },
      gender: {
        type: 'string',
        enum: Object.values(Gender),
      },
      certificate: 'string',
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
      user: {
        type: 'number',
        columnType: 'integer',
        columnName: 'userId',
        populate: {
          action: 'users.resolve',
          params: {
            scope: false,
          },
        },
      },
      acquirementRecord: {
        type: 'number',
        virtual: true,
        readonly: true,
        get({ entity, ctx }: FieldHookCallback) {
          return ctx.call('records.findOne', {
            query: {
              animal: entity.id,
              type: RecordType.ACQUIREMENT,
            },
          });
        },
      },
      birthRecord: {
        type: 'number',
        virtual: true,
        readonly: true,
        get({ entity, ctx }: FieldHookCallback) {
          return ctx.call('records.findOne', {
            query: {
              animal: entity.id,
              type: RecordType.BIRTH,
            },
          });
        },
      },
      deathRecord: {
        type: 'number',
        virtual: true,
        readonly: true,
        get({ entity, ctx }: FieldHookCallback) {
          return ctx.call('records.findOne', {
            query: {
              animal: entity.id,
              type: RecordType.DEATH,
            },
          });
        },
      },
      saleRecord: {
        type: 'number',
        virtual: true,
        readonly: true,
        get({ entity, ctx }: FieldHookCallback) {
          return ctx.call('records.findOne', {
            query: {
              animal: entity.id,
              type: RecordType.SALE,
            },
          });
        },
      },
      // Individualiai laikomas gyvūnas iš leidimo išeina ir perduotas ar paleistas į laisvę
      // (kaip grupinės apskaitos rūšys ir globojami gyvūnai), ne tik parduotas ar nugaišęs.
      transferRecord: {
        type: 'number',
        virtual: true,
        readonly: true,
        get({ entity, ctx }: FieldHookCallback) {
          return ctx.call('records.findOne', {
            query: {
              animal: entity.id,
              type: RecordType.TRANSFER,
            },
          });
        },
      },
      releaseRecord: {
        type: 'number',
        virtual: true,
        readonly: true,
        get({ entity, ctx }: FieldHookCallback) {
          return ctx.call('records.findOne', {
            query: {
              animal: entity.id,
              type: RecordType.RELEASE,
            },
          });
        },
      },
      markingRecord: {
        type: 'number',
        virtual: true,
        readonly: true,
        get({ entity, ctx }: FieldHookCallback) {
          return findLatestMarkingRecord(ctx, { animal: entity.id });
        },
      },
      ...COMMON_FIELDS,
      // AAD sprendimas (#85, 15 ir 30 kl.): sąrašuose rodoma atnaujinimo data (tik žmogaus pakeitimai).
      updatedAt: { ...COMMON_FIELDS.updatedAt, hidden: false },
    },
    scopes: {
      ...COMMON_SCOPES,
    },
    defaultScopes: [...COMMON_DEFAULT_SCOPES],
    // Laukai, kurių apribotas naudotojas keisti negali (žr. ProfileMixin.beforeMutate).
    userImmutableFields: ['species', 'permit', 'speciesClassifier'],
  },
  hooks: {
    before: {
      newAnimal: 'beforeCreate',
      list: 'beforeSelect',
      find: 'beforeSelect',
      count: 'beforeSelect',
      get: 'beforeSelect',
      all: 'beforeSelect',
      update: 'beforeMutate',
      replace: 'beforeMutate',
      remove: 'beforeMutate',
    },
    after: {
      create: ['recalculateSpeciesAmount'],
      update: ['recalculateSpeciesAmount'],
      remove: ['recalculateSpeciesAmount'],
    },
  },
  actions: {
    create: {
      rest: null,
      visibility: 'public',
    },
  },
})
export default class AnimalsService extends moleculer.Service {
  @Action({
    rest: 'POST /',
    params: {
      species: 'number',
      gender: {
        type: 'string',
        enum: Object.values(Gender),
      },
      birthDate: 'string',
      markingDate: 'string|optional',
      certificate: 'string|optional',
      markingType: 'number|optional',
      markingNumber: 'string|optional',
      markingCertificateNo: 'string|optional',
      acquiredFrom: 'object|optional',
      acquireDate: 'string|optional',
      lateReason: 'string|optional',
    },
  })
  async newAnimal(ctx: Context<any>) {
    // Registracijos įvykis — įsigijimas, o neįsigyto gyvūno — gimimas. Jis vertinamas dar
    // prieš sukuriant gyvūną, kad vėluojant be priežasties neliktų gyvūno be įrašų (#85, 25 kl.).
    const acquired = !!(ctx.params.acquiredFrom && ctx.params.acquireDate);
    const lateness = resolveLateness(
      acquired ? ctx.params.acquireDate : ctx.params.birthDate,
      ctx.params.lateReason,
    );

    // Įsigijimo dokumentų tipai (#85, 28 kl.) tikrinami taip pat iš anksto.
    if (acquired) {
      ctx.params.file = await ctx.call('records.validateFiles', { files: ctx.params.file });
    }

    const animal = await this.createEntity(ctx);
    await ctx.call('species.recalculateAmount', { id: animal.species });
    if (ctx.params.birthDate) {
      await ctx.call('records.newRecord', {
        type: RecordType.BIRTH,
        date: ctx.params.birthDate,
        markingDate: ctx.params?.markingDate,
        numberOfAnimals: 1,
        animal: animal.id,
        species: animal.species,
        permit: animal.permit,
        user: animal.user,
        tenant: animal.tenant,
        ...(acquired ? {} : lateness),
      });
    }
    if (ctx.params.acquiredFrom && ctx.params.acquireDate) {
      await ctx.call('records.newRecord', {
        type: RecordType.ACQUIREMENT,
        date: ctx.params.acquireDate,
        acquiredFrom: ctx.params.acquiredFrom,
        numberOfAnimals: 1,
        animal: animal.id,
        species: animal.species,
        permit: animal.permit,
        user: animal.user,
        tenant: animal.tenant,
        file: ctx.params.file,
        ...lateness,
      });
    }
    if (ctx.params.markingNumber && ctx.params.markingType) {
      await ctx.call('records.newRecord', {
        type: RecordType.MARKING,
        date: ctx.params.birthDate,
        markingDate: ctx.params?.markingDate,
        numberOfAnimals: 1,
        markingNumber: ctx.params.markingNumber,
        markingType: ctx.params.markingType,
        markingCertificateNo: ctx.params.markingCertificateNo,
        animal: animal.id,
        species: animal.species,
        permit: animal.permit,
        user: animal.user,
        tenant: animal.tenant,
      });
    }

    return this.resolveEntities(ctx, { id: animal.id });
  }

  // Kortelėje rodomas aktualus sertifikato Nr. (#85, 11 kl.) — jį nustato žurnalo įrašai, todėl
  // atnaujinimo data nekeičiama: tai ne žmogaus atliktas kortelės pakeitimas.
  @Action({
    visibility: 'public',
    params: { id: 'number', certificate: 'string' },
  })
  async setCurrentCertificate(ctx: Context<{ id: number; certificate: string }>) {
    const adapter = await this.getAdapter(ctx);
    await adapter.client('animals').where({ id: ctx.params.id }).update({
      certificate: ctx.params.certificate,
    });
  }

  @Method
  async beforeCreate(ctx: Context<any, UserAuthMeta>) {
    const existingSpecies: Species<'permit'> = await ctx.call('species.findOne', {
      query: {
        id: ctx.params.species,
      },
      populate: 'permit',
    });

    if (!existingSpecies) {
      throw new moleculer.Errors.MoleculerClientError('Species not found', 422, 'INVALID_SPECIES');
    }

    const profile = ctx.meta.profile;
    const userId = ctx.meta.user.id;
    const permit = existingSpecies.permit;
    const permitUsers: number[] = permit?.users ?? [];

    // Leidimo rūšies savininkas — leidimo turėtojas; rūšies be leidimo — jos savininkas.
    const ownerTenant = permit ? permit.tenant : existingSpecies.tenant;
    const ownerUsers = permit ? permitUsers : [existingSpecies.user];

    ctx.params.speciesClassifier = existingSpecies.speciesClassifier;
    ctx.params.permit = permit?.id;
    // Gyvūnas paveldi savininką: įmonės — tik įmonę, asmeninis — naudotoją. Be to rūšies be
    // leidimo gyvūnas liktų be savininko ir laikytojui nematomas.
    ctx.params.tenant = ownerTenant;
    ctx.params.user = ownerTenant ? undefined : ownerUsers.find((u) => u === userId);

    if (!isAdmin(ctx)) {
      const isTenantOwner = !!profile && Number(ownerTenant) === Number(profile);
      // Įmonei priklausanti rūšis ar leidimas tvarkomi tik su jos profiliu.
      const isUserOwner = !profile && !ownerTenant && ownerUsers.includes(userId);
      // Gyvūno įrašai rašomi pagal rūšies savininką (žr. records.beforeCreate), todėl ir rūšis
      // turi būti kviečiančiojo — kitaip gyvūnas būtų sukurtas, o jo gimimo įrašas atmestas.
      const ownsSpecies = this.isOwnedByCaller(ctx.meta, existingSpecies);
      if (!(isTenantOwner || isUserOwner) || !ownsSpecies) {
        throw new moleculer.Errors.MoleculerClientError('Invalid permit', 422, 'INVALID_PERMIT');
      }
    }

    // AAD sprendimai (#85, 5 ir 35 kl.): panaikintame leidime nauji gyvūnai neregistruojami.
    // Tikrinama po nuosavybės, kad svetimo leidimo būsenos pašalinis nesužinotų.
    if (isPermitRevoked(permit)) throwPermitRevokedError();

    return ctx;
  }

  // Perskaičiuojama ir ankstesnė (`beforeMutate` įsiminta), ir dabartinė gyvūno rūšis —
  // administratoriui perkėlus gyvūną kitai rūšiai, abi turi teisingą kiekį.
  // `remove` grąžina tik id, todėl pašalintas gyvūnas imamas iš `ctx.locals.entity`.
  @Method
  async recalculateSpeciesAmount(ctx: Context<unknown, UserAuthMeta>, result: Animal | number) {
    const previousSpecies: number | undefined = ctx.locals.entity?.species;
    const currentSpecies = typeof result === 'object' ? result?.species : previousSpecies;
    const speciesIds = new Set(
      [previousSpecies, currentSpecies].filter((id): id is number => !!id),
    );
    for (const id of speciesIds) {
      await ctx.call('species.recalculateAmount', { id });
    }
    return result;
  }
}
