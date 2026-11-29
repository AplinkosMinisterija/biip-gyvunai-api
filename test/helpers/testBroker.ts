import Knex from 'knex';
import { ActionSchema, ServiceBroker } from 'moleculer';
import path from 'path';
import knexConfig from '../../knexfile';
import { AuthUserRole, UserAuthMeta } from '../../services/api.service';

// Realūs servisai, kurių elgseną tikrina integraciniai testai. Išoriniai (auth, mail, minio)
// pakeičiami stub'ais, kad testai nepriklausytų nuo tinklo.
const REAL_SERVICES = [
  'species',
  'records',
  'records.histories',
  'animals',
  'permits',
  'permits.species',
  'permits.histories',
  'permits.joins',
  'speciesClassifiers',
  'markingTypeClassifiers',
  'documentTypeClassifiers',
  'issuerClassifiers',
  'users',
  'tenants',
  'tenantUsers',
  'fosteredAnimals',
  'statistics',
  'locations',
  'public.permitSpecies',
  'public.permitsByCadastralIds',
];

const DOMAIN_TABLES = [
  'permit_join_requests',
  'permit_join_failures',
  'record_histories',
  'records',
  'animals',
  'species',
  'permit_species',
  'permit_histories',
  'permits',
];

export const knex = Knex(knexConfig);

type JoinCodeMail = {
  email: string;
  code: string;
  permitNumber: string;
  requestedBy: string;
  validMinutes: number;
};
type JoinNoticeMail = {
  permitId: number;
  permitNumber: string;
  municipalityId?: number;
  joinedBy: string;
};

// Laiškai, kuriuos servisai „išsiuntė“ testo metu (tikras mail servisas pakeistas stub'u).
export const mailbox = {
  codes: [] as JoinCodeMail[],
  notices: [] as JoinNoticeMail[],
  failNextCode: false,
  failNextNotice: false,
};

export const createTestBroker = async (): Promise<ServiceBroker> => {
  const broker = new ServiceBroker({
    logger: false,
    transporter: null,
    cacher: null,
    metrics: false,
    tracing: false,
  });

  for (const name of REAL_SERVICES) {
    broker.loadService(path.join(__dirname, `../../services/${name}.service.ts`));
  }

  const internal = <T>(handler: () => T): ActionSchema => ({ visibility: 'public', handler });
  broker.createService({ name: 'auth', actions: { getSeedData: internal(() => []) } });
  broker.createService({
    name: 'mail',
    actions: {
      sendRecordEmail: internal(() => true),
      sendPermitJoinCode: {
        visibility: 'public',
        handler: (ctx) => {
          if (mailbox.failNextCode) {
            mailbox.failNextCode = false;
            // Kaip laiškų tarnyba: kliento klaidos kodas ir adresas klaidos tekste.
            throw Object.assign(
              new Error(`Found inactive addresses: ${(ctx.params as JoinCodeMail).email}`),
              { name: 'InactiveRecipientsError', code: 406 },
            );
          }
          mailbox.codes.push(ctx.params as JoinCodeMail);
        },
      },
      sendPermitJoinedEmail: {
        visibility: 'public',
        handler: (ctx) => {
          if (mailbox.failNextNotice) {
            mailbox.failNextNotice = false;
            throw new Error('Mail service is down');
          }
          mailbox.notices.push(ctx.params as JoinNoticeMail);
        },
      },
    },
  });
  broker.createService({ name: 'minio', actions: { uploadFile: internal(() => ({})) } });

  await broker.start();
  return broker;
};

export const resetDomainTables = async (): Promise<void> => {
  await knex.raw(`TRUNCATE ${DOMAIN_TABLES.join(', ')} RESTART IDENTITY`);
};

// Testai neturi remtis konkrečiais klasifikatorių id: duomenų migracijos (pvz. danieliaus
// sujungimas) dalį pradinių klasifikatorių pažymi panaikintais.
export const activeClassifierIds = async (count: number): Promise<number[]> =>
  (
    await knex('speciesClassifiers').whereNull('deletedAt').orderBy('id').limit(count).select('id')
  ).map((row: { id: number }) => Number(row.id));

type MetaOptions = { userId: number; profile?: number };

export const adminMeta = (): Partial<UserAuthMeta> => ({
  authUser: { type: AuthUserRole.ADMIN, id: 1 },
  user: { id: 1 } as UserAuthMeta['user'],
});

export const userMeta = ({ userId, profile }: MetaOptions): Partial<UserAuthMeta> => ({
  authUser: { type: AuthUserRole.USER, id: userId },
  user: { id: userId } as UserAuthMeta['user'],
  ...(profile ? { profile } : {}),
});

type PermitFixture = { permitNumber: string; users?: number[]; tenant?: number };

// Leidimas kuriamas tiesiai per knex: `users` yra jsonb, o API laukas be `type: 'array'`
// masyvo į JSON nepaverčia, todėl per `permits.create` toks įrašas neįsirašo.
export const createPermitFixture = async ({
  permitNumber,
  users,
  tenant,
}: PermitFixture): Promise<number> => {
  const [row] = await knex('permits')
    .insert({
      permitNumber,
      issueDate: new Date('2026-01-01'),
      issuerId: 1,
      type: 'ZOO',
      users: users ? JSON.stringify(users) : null,
      tenantId: tenant ?? null,
      createdAt: new Date(),
    })
    .returning('id');

  return Number(typeof row === 'object' ? row.id : row);
};
