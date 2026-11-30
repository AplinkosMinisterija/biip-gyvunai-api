'use strict';

import { Knex } from 'knex';
import moleculer, { Context } from 'moleculer';
import { Action, Method, Service } from 'moleculer-decorators';

import DbConnection, { MaterializedView } from '../mixins/database.mixin';
import {
  JOIN_CODES_PER_HOUR,
  JOIN_CODES_PER_HOUR_BY_USER_FOR_PERMIT,
  JOIN_CODES_WINDOW_MS,
  JOIN_CODE_LENGTH,
  JOIN_CODE_VALID_MINUTES,
  JOIN_FAILURE_LIMIT,
  JOIN_RECORDS_KEPT_MS,
  JOIN_RESEND_AFTER_MS,
  blockedUntil,
  createJoinCode,
  hasControlCharacter,
  isCalendarDay,
  isJoinCode,
  limitedUntil,
} from '../modules/permitJoin';
import { RestrictionType, throwValidationError } from '../types';
import { UserAuthMeta } from './api.service';
import { PermitHistoryTypes } from './permits.histories.service';

export const PermitJoinErrors = {
  TOO_MANY_ATTEMPTS: 'TOO_MANY_ATTEMPTS',
  PERMIT_NOT_FOUND: 'PERMIT_NOT_FOUND',
  PERMIT_NOT_UNIQUE: 'PERMIT_NOT_UNIQUE',
  PERMIT_ALREADY_JOINED: 'PERMIT_ALREADY_JOINED',
  PERMIT_HAS_HOLDER: 'PERMIT_HAS_HOLDER',
  PERMIT_HOLDER_EMAIL_MISSING: 'PERMIT_HOLDER_EMAIL_MISSING',
  JOIN_CODE_RECENTLY_SENT: 'JOIN_CODE_RECENTLY_SENT',
  JOIN_CODE_NOT_SENT: 'JOIN_CODE_NOT_SENT',
  JOIN_REQUEST_EXPIRED: 'JOIN_REQUEST_EXPIRED',
  JOIN_CODE_INVALID: 'JOIN_CODE_INVALID',
} as const;

type JoinErrorType = (typeof PermitJoinErrors)[keyof typeof PermitJoinErrors];

enum FailureKind {
  PERMIT = 'PERMIT',
  CODE = 'CODE',
}

// Kas jungiasi: naudotojas asmeniškai arba įmonės, kurios profilį pasirinko, vardu (#85, 23 kl.).
type Joiner = { userId: number; tenantId: number | null };

type PermitRow = {
  id: number;
  permitNumber: string;
  tenantId: number | null;
  users: unknown;
  holderEmail: string | null;
  municipality: { id?: number } | null;
};

type RequestRow = {
  id: number;
  permitId: number;
  userId: number;
  tenantId: number | null;
  email: string;
  codeHash: string;
  codeSalt: string;
  expiresAt: Date;
};

type JoinRefusal = { error: JoinErrorType; retryAt?: Date };

type RequestOutcome =
  | JoinRefusal
  | { request: { id: number; expiresAt: Date; resendAt: Date }; permit: PermitRow; code: string };

type ConfirmOutcome = JoinRefusal | { permit: PermitRow };

const ERROR_CODES: Record<JoinErrorType, number> = {
  TOO_MANY_ATTEMPTS: 429,
  JOIN_CODE_RECENTLY_SENT: 429,
  PERMIT_NOT_FOUND: 404,
  PERMIT_NOT_UNIQUE: 409,
  PERMIT_ALREADY_JOINED: 409,
  PERMIT_HAS_HOLDER: 409,
  PERMIT_HOLDER_EMAIL_MISSING: 409,
  JOIN_REQUEST_EXPIRED: 410,
  JOIN_CODE_INVALID: 422,
  JOIN_CODE_NOT_SENT: 424,
};

// Vieno naudotojo bandymai vykdomi po vieną (žr. `lockJoiner`); skaičius — tik užrakto vardas.
const JOIN_LOCK = 8522;

// Leidimas be turėtojo: nei įmonės, nei asmenų.
const WITHOUT_HOLDER = `tenant_id IS NULL
  AND (users IS NULL OR jsonb_typeof(users) <> 'array' OR jsonb_array_length(users) = 0)`;

// Leidimo numeris lyginamas be tarpų kraštuose, su vienodais tarpais viduje ir neskiriant
// didžiųjų ir mažųjų raidžių. Abi pusės tvarkomos ta pačia duomenų bazės išraiška, kad „tarpas“
// ir „ta pati raidė“ abiejose reikštų tą patį; nelaužomas tarpas ir BOM įrašyti atskirai, nes
// tarpų klasei duomenų bazėje jie nepriklauso.
const comparableNumber = (value: string) =>
  `lower(btrim(regexp_replace(${value}, '[[:space:]\u00a0\ufeff]+', ' ', 'g')))`;

const holderIds = (users: unknown): number[] => (Array.isArray(users) ? users.map(Number) : []);

const joinError = ({ error, retryAt }: JoinRefusal) =>
  new moleculer.Errors.MoleculerClientError(
    'The permit cannot be joined',
    ERROR_CODES[error],
    error,
    retryAt ? { retryAt: retryAt.toISOString() } : undefined,
  );

// Laiškų tarnybos klaidos tekste būna pats adresas, todėl į žurnalą rašoma tik klaidos rūšis.
const errorKind = (error: unknown) => {
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };

  return { name, code };
};

@Service({
  name: 'permits.joins',
  mixins: [
    DbConnection({
      collection: 'permitJoinRequests',
      rest: false,
      actionVisibility: 'public',
    }),
  ],
  settings: {
    fields: {
      id: {
        type: 'number',
        columnType: 'integer',
        primaryKey: true,
      },
    },
  },
})
export default class PermitJoinsService extends moleculer.Service {
  // Pirmas žingsnis: pagal numerį ir išdavimo datą randamas leidimas be turėtojo ir jame
  // nurodytu turėtojo el. paštu išsiunčiamas vienkartinis kodas. Atsakyme nėra nei pašto, nei kodo.
  @Action({
    rest: 'POST /',
    auth: RestrictionType.USER,
    params: {
      permitNumber: { type: 'string', trim: true, empty: false, max: 100 },
      issueDate: { type: 'string', trim: true, max: 10 },
    },
  })
  async request(ctx: Context<{ permitNumber: string; issueDate: string }, UserAuthMeta>) {
    const { permitNumber, issueDate } = ctx.params;
    if (!isCalendarDay(issueDate)) throwValidationError('Invalid issue date');
    if (hasControlCharacter(permitNumber)) throwValidationError('Invalid permit number');

    const knex = await this.knex(ctx);
    const joiner = this.joinerOf(ctx);

    const outcome: RequestOutcome = await knex.transaction(async (trx) => {
      if (!(await this.lockJoiner(trx, joiner))) {
        return { error: PermitJoinErrors.TOO_MANY_ATTEMPTS };
      }
      const now = new Date();

      const blocked = await this.blockedUntil(trx, joiner, now);
      if (blocked) return { error: PermitJoinErrors.TOO_MANY_ATTEMPTS, retryAt: blocked };

      await this.forgetOldAttempts(trx, now);

      const permits: PermitRow[] = await trx('permits')
        .whereNull('deletedAt')
        .whereRaw(`${comparableNumber('permit_number')} = ${comparableNumber('?::text')}`, [
          permitNumber,
        ])
        .whereRaw(`(issue_date AT TIME ZONE 'Europe/Vilnius')::date = ?::date`, [issueDate])
        .select('id', 'permitNumber', 'tenantId', 'users', 'holderEmail', 'municipality')
        .limit(2);

      if (!permits.length) {
        return this.failed(trx, joiner, FailureKind.PERMIT, PermitJoinErrors.PERMIT_NOT_FOUND, now);
      }
      // Keli leidimai tuo pačiu numeriu ir data: kuriam iš jų skirtas kodas, nuspręsti negalima.
      if (permits.length > 1) return { error: PermitJoinErrors.PERMIT_NOT_UNIQUE };

      const [permit] = permits;
      if (this.hasHolder(permit)) {
        return {
          error: this.isHeldBy(permit, joiner)
            ? PermitJoinErrors.PERMIT_ALREADY_JOINED
            : PermitJoinErrors.PERMIT_HAS_HOLDER,
        };
      }
      if (!permit.holderEmail) return { error: PermitJoinErrors.PERMIT_HOLDER_EMAIL_MISSING };

      const limited = await this.codeLimitedUntil(trx, joiner, permit.id, now);
      if (limited) return limited;

      // Galioja tik naujausias kodas: ankstesni šio naudotojo kodai tam pačiam leidimui nutraukiami.
      await trx('permitJoinRequests')
        .where({ userId: joiner.userId, permitId: permit.id })
        .whereNull('confirmedAt')
        .where('expiresAt', '>', now)
        .update({ expiresAt: now });

      const { code, salt, hash } = createJoinCode();
      const expiresAt = new Date(now.getTime() + JOIN_CODE_VALID_MINUTES * 60 * 1000);
      const [row] = await trx('permitJoinRequests')
        .insert({
          permitId: permit.id,
          userId: joiner.userId,
          tenantId: joiner.tenantId,
          email: permit.holderEmail,
          codeHash: hash,
          codeSalt: salt,
          expiresAt,
          createdAt: now,
        })
        .returning('id');

      return {
        request: {
          id: Number(typeof row === 'object' ? row.id : row),
          expiresAt,
          resendAt: new Date(now.getTime() + JOIN_RESEND_AFTER_MS),
        },
        permit,
        code,
      };
    });

    if ('error' in outcome) throw joinError(outcome);

    try {
      await ctx.call('mail.sendPermitJoinCode', {
        email: outcome.permit.holderEmail,
        code: outcome.code,
        permitNumber: outcome.permit.permitNumber,
        requestedBy: await this.joinerName(knex, joiner),
        validMinutes: JOIN_CODE_VALID_MINUTES,
      });
    } catch (error) {
      // Neišsiųstas kodas nutraukiamas ir į siuntimo ribas neįskaičiuojamas — galima bandyti iškart.
      // Pati klaida kviečiančiajam neperduodama: laiškų tarnyba joje įrašo adresą.
      await knex('permitJoinRequests').where({ id: outcome.request.id }).delete();
      this.logger.error(
        `The join code for permit ${outcome.permit.id} was not sent`,
        errorKind(error),
      );
      throw joinError({ error: PermitJoinErrors.JOIN_CODE_NOT_SENT });
    }

    return outcome.request;
  }

  // Antras žingsnis: teisingas kodas leidimą priskiria tam, kas jo prašė — asmeniui arba įmonei.
  @Action({
    rest: 'POST /confirm',
    auth: RestrictionType.USER,
    params: {
      id: { type: 'number', convert: true, integer: true, positive: true },
      code: { type: 'string', trim: true, pattern: new RegExp(`^\\d{${JOIN_CODE_LENGTH}}$`) },
    },
  })
  async confirm(ctx: Context<{ id: number; code: string }, UserAuthMeta>) {
    const { id, code } = ctx.params;
    const knex = await this.knex(ctx);
    const joiner = this.joinerOf(ctx);

    const outcome: ConfirmOutcome = await knex.transaction(async (trx) => {
      if (!(await this.lockJoiner(trx, joiner))) {
        return { error: PermitJoinErrors.TOO_MANY_ATTEMPTS };
      }
      const now = new Date();

      const blocked = await this.blockedUntil(trx, joiner, now);
      if (blocked) return { error: PermitJoinErrors.TOO_MANY_ATTEMPTS, retryAt: blocked };

      // Kodas tinka tik tam, kas jo prašė, ir tik tuo pačiu profiliu (asmeniškai ar ta pačia įmone).
      const request: RequestRow | undefined = await trx('permitJoinRequests')
        .where({ id, userId: joiner.userId })
        .whereNull('confirmedAt')
        .where('expiresAt', '>', now)
        .first();
      if (!request || (request.tenantId ?? null) !== joiner.tenantId) {
        return { error: PermitJoinErrors.JOIN_REQUEST_EXPIRED };
      }

      if (!isJoinCode(code, request.codeSalt, request.codeHash)) {
        return this.failed(trx, joiner, FailureKind.CODE, PermitJoinErrors.JOIN_CODE_INVALID, now);
      }

      // Priskiriama viena sąlygine užklausa: jei leidimas tuo metu jau gavo turėtoją, buvo
      // panaikintas arba AAD pakeitė turėtojo el. paštą (kodas siųstas kitu adresu), eilučių nebus.
      const joined: PermitRow[] = await trx('permits')
        .where({ id: request.permitId, holderEmail: request.email })
        .whereNull('deletedAt')
        .whereRaw(WITHOUT_HOLDER)
        .update({
          ...(joiner.tenantId
            ? { tenantId: joiner.tenantId }
            : { users: JSON.stringify([joiner.userId]) }),
          updatedAt: now,
          updatedBy: joiner.userId,
        })
        .returning(['id', 'permitNumber', 'tenantId', 'users', 'holderEmail', 'municipality']);

      if (!joined.length) {
        await trx('permitJoinRequests').where({ id: request.id }).update({ expiresAt: now });
        const taken = await trx('permits')
          .where({ id: request.permitId })
          .whereNull('deletedAt')
          .whereRaw(`NOT (${WITHOUT_HOLDER})`)
          .first('id');

        return {
          error: taken ? PermitJoinErrors.PERMIT_HAS_HOLDER : PermitJoinErrors.JOIN_REQUEST_EXPIRED,
        };
      }

      await trx('permitJoinRequests').where({ id: request.id }).update({ confirmedAt: now });
      await trx('permitHistories').insert({
        permitId: request.permitId,
        type: PermitHistoryTypes.JOINED,
        createdBy: joiner.userId,
        createdAt: now,
      });

      return { permit: joined[0] };
    });

    if ('error' in outcome) throw joinError(outcome);

    await this.afterJoined(ctx, knex, outcome.permit, joiner);

    return { permit: Number(outcome.permit.id) };
  }

  @Method
  async knex(ctx: Context): Promise<Knex> {
    return (await this.getAdapter(ctx)).client;
  }

  @Method
  joinerOf(ctx: Context<unknown, UserAuthMeta>): Joiner {
    return {
      userId: Number(ctx.meta.user.id),
      tenantId: ctx.meta.profile ? Number(ctx.meta.profile) : null,
    };
  }

  // Vieno naudotojo bandymai vykdomi po vieną (užraktas iki transakcijos pabaigos): kitaip keli
  // vienu metu išsiųsti bandymai visi praeitų ribos patikrą dar prieš įrašant pirmąją nesėkmę.
  // Užrakto nelaukiama — laukiantys bandymai laikytų duomenų bazės jungtis ir stabdytų kitus
  // naudotojus; kol vienas bandymas vykdomas, kiti to paties naudotojo bandymai atmetami.
  @Method
  async lockJoiner(trx: Knex.Transaction, { userId }: Joiner): Promise<boolean> {
    const { rows } = await trx.raw('SELECT pg_try_advisory_xact_lock(?, ?) AS locked', [
      JOIN_LOCK,
      userId,
    ]);

    return rows[0].locked === true;
  }

  @Method
  async blockedUntil(trx: Knex.Transaction, { userId }: Joiner, now: Date): Promise<Date | null> {
    // `pluck` čia netinka: stulpelių vardai verčiami (created_at → createdAt) jau po jo.
    const failures: { createdAt: Date }[] = await trx('permitJoinFailures')
      .where({ userId })
      .orderBy('createdAt', 'desc')
      .limit(JOIN_FAILURE_LIMIT)
      .select('createdAt');

    return blockedUntil(
      failures.map((failure) => failure.createdAt),
      now,
    );
  }

  // Įrašo nesėkmingą bandymą; jei juo pasiekta riba, naudotojas iškart sužino, iki kada laukti.
  @Method
  async failed(
    trx: Knex.Transaction,
    joiner: Joiner,
    kind: FailureKind,
    error: JoinErrorType,
    now: Date,
  ): Promise<JoinRefusal> {
    await trx('permitJoinFailures').insert({ userId: joiner.userId, kind, createdAt: now });

    const blocked = await this.blockedUntil(trx, joiner, now);
    return blocked ? { error: PermitJoinErrors.TOO_MANY_ATTEMPTS, retryAt: blocked } : { error };
  }

  // Seni kodai ir nesėkmės riboms nebereikalingi; su kodais nelieka ir adreso, kuriuo jie siųsti.
  // Apie patį prisijungimą lieka įrašas leidimo istorijoje.
  @Method
  async forgetOldAttempts(trx: Knex.Transaction, now: Date) {
    const keptSince = new Date(now.getTime() - JOIN_RECORDS_KEPT_MS);

    await trx('permitJoinRequests').where('createdAt', '<', keptSince).delete();
    await trx('permitJoinFailures').where('createdAt', '<', keptSince).delete();
  }

  // Kodų siuntimo ribos saugo turėtojo pašto dėžutę. Vienam leidimui vienas naudotojas gauna
  // mažiau kodų, nei jų iš viso skiriama leidimui — kad vienas žmogus neišnaudotų jų visų ir
  // tikrasis turėtojas nebegalėtų gauti savojo.
  @Method
  async codeLimitedUntil(
    trx: Knex.Transaction,
    { userId }: Joiner,
    permitId: number,
    now: Date,
  ): Promise<{ error: JoinErrorType; retryAt: Date } | null> {
    const sentSince = new Date(now.getTime() - JOIN_CODES_WINDOW_MS);
    const sent: { userId: number; permitId: number; createdAt: Date }[] = await trx(
      'permitJoinRequests',
    )
      .where('createdAt', '>', sentSince)
      .where((query) => query.where({ userId }).orWhere({ permitId }))
      .select('userId', 'permitId', 'createdAt');

    const times = (rows: typeof sent) => rows.map((row) => row.createdAt);
    const byUser = sent.filter((row) => Number(row.userId) === userId);
    const forPermit = sent.filter((row) => Number(row.permitId) === permitId);
    const byUserForPermit = byUser.filter((row) => Number(row.permitId) === permitId);
    const hourly = (rows: typeof sent, limit: number) =>
      limitedUntil(times(rows), limit, JOIN_CODES_WINDOW_MS, now);

    const reached =
      hourly(byUser, JOIN_CODES_PER_HOUR) ||
      hourly(forPermit, JOIN_CODES_PER_HOUR) ||
      hourly(byUserForPermit, JOIN_CODES_PER_HOUR_BY_USER_FOR_PERMIT);
    if (reached) return { error: PermitJoinErrors.TOO_MANY_ATTEMPTS, retryAt: reached };

    const resend = limitedUntil(times(byUserForPermit), 1, JOIN_RESEND_AFTER_MS, now);
    return resend ? { error: PermitJoinErrors.JOIN_CODE_RECENTLY_SENT, retryAt: resend } : null;
  }

  @Method
  hasHolder(permit: PermitRow): boolean {
    return !!permit.tenantId || holderIds(permit.users).length > 0;
  }

  @Method
  isHeldBy(permit: PermitRow, { userId, tenantId }: Joiner): boolean {
    if (tenantId) return Number(permit.tenantId) === tenantId;

    return !permit.tenantId && holderIds(permit.users).includes(userId);
  }

  @Method
  async joinerName(knex: Knex, { userId, tenantId }: Joiner): Promise<string> {
    const user = await knex('users').where({ id: userId }).first('firstName', 'lastName');
    const person = [user?.firstName, user?.lastName].filter(Boolean).join(' ');
    if (!tenantId) return person;

    const tenant = await knex('tenants').where({ id: tenantId }).first('name');
    return [tenant?.name, person && `(${person})`].filter(Boolean).join(' ');
  }

  // Leidimas jau priskirtas, todėl tai, kas daroma po to, prisijungimo nebeatšaukia: viešoje
  // paieškoje pagal kadastro numerį rodomas turėtojas, o savivaldybės pareigūnai gauna pranešimą
  // (#85, 24 kl.). Vienam žingsniui nepavykus, kitas vis tiek atliekamas.
  @Method
  async afterJoined(ctx: Context, knex: Knex, permit: PermitRow, joiner: Joiner) {
    const steps: [string, () => Promise<unknown>][] = [
      [
        'the public view was not refreshed',
        () => this.refreshMaterializedView(ctx, MaterializedView.PUBLIC_PERMITS_BY_CADASTRAL_IDS),
      ],
      [
        'the officers were not notified',
        async () =>
          ctx.call('mail.sendPermitJoinedEmail', {
            permitId: Number(permit.id),
            permitNumber: permit.permitNumber,
            municipalityId: permit.municipality?.id,
            joinedBy: await this.joinerName(knex, joiner),
          }),
      ],
    ];

    for (const [failure, step] of steps) {
      try {
        await step();
      } catch (error) {
        this.logger.error(`Permit ${permit.id} was joined, but ${failure}`, errorKind(error));
      }
    }
  }
}
