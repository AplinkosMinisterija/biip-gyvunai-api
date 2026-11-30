'use strict';

import { map } from 'lodash';
import moleculer, { Context } from 'moleculer';
import { Action, Service } from 'moleculer-decorators';
import { ServerClient } from 'postmark';
import { Record, RecordType } from './records.service';
import { PossesionType, Species } from './species.service';
import { SpeciesType } from './speciesClassifiers.service';

export function emailCanBeSent() {
  return ['production', 'staging'].includes(process.env.NODE_ENV);
}

const sender = 'noreply@biip.lt';

const actions: { [key: string]: string } = {
  [RecordType.SALE]: 'Parduotas/Padovanotas',
  [RecordType.BIRTH]: 'Gimė/išsirito',
  [RecordType.DEATH]: 'Nugaišo',
  [RecordType.ACQUIREMENT]: 'Įsigytas',
  [RecordType.PICK_UP_FROM_NATURE]: 'Paimtas iš gamtos',
  [RecordType.OBTAINMENT_OF_FOSTERED_ANIMAL]: 'Gautas globai',
};

const types = {
  [SpeciesType.PROTECTED]: 'saugomos',
  [SpeciesType.INVASIVE]: 'invazinės',
};

const client = new ServerClient(process.env.POSTMARK_KEY);

// Kas gauna pranešimus apie žurnalo įrašus ir prisijungimus prie leidimų (pagal savivaldybę).
const NOTIFIED_ACCESS = 'NLLG_EMAILS';

// Laiško temoje negali būti eilučių lūžių ir kitų valdymo ženklų.
const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();

// Vardas, įrašomas į laiško tekstą: vienoje eilutėje ir ne ilgesnis, nei būna vardai.
const MAX_NAME_LENGTH = 200;
const nameInText = (name: string) => oneLine(name).slice(0, MAX_NAME_LENGTH);

// Aplinkos, kuriose laiškai nesiunčiami, o prisijungimo kodą leidžiama rašyti į serviso žurnalą.
const canLogJoinCode = () => ['development', 'test'].includes(process.env.NODE_ENV);

@Service({
  name: 'mail',
  mixins: [],
  settings: {},
})
export default class FishAgesService extends moleculer.Service {
  @Action({
    visibility: 'public',
    params: {
      record: 'object',
      species: 'object',
    },
  })
  async sendRecordEmail(
    ctx: Context<{
      record: Record;
      species: Species<'speciesClassifier' | 'permit'>;
    }>,
  ) {
    if (!emailCanBeSent()) return;

    const municipalityId =
      ctx.params.species.possessionType === PossesionType.WITH_PERMIT
        ? ctx.params.species.permit.municipality.id
        : ctx.params.species.municipality.id;
    const users: any = await ctx.call('auth.permissions.getUsersByAccess', {
      access: NOTIFIED_ACCESS,
      data: {
        municipality: municipalityId,
      },
    });
    const emails: string[] = map(users.rows, (user) => user.email);
    const data = emails.map((email) => ({
      From: sender,
      To: email,
      TemplateId: 32744855,
      TemplateModel: {
        action: actions[ctx.params.record.type],
        type: types[ctx.params.species.speciesClassifier.type],
        speciesName: ctx.params.species.speciesClassifier.name,
        latinName: ctx.params.species.speciesClassifier.nameLatin,
        actionUrl: `${process.env.ADMIN_HOST}/nlg/gyvunu-zurnalas/${ctx.params.record.id}`,
      },
    }));
    try {
      return client.sendEmailBatchWithTemplates(data);
    } catch (err) {
      return false;
    }
  }

  // AAD sprendimas (#85, 22 kl.): vienkartinis kodas leidimo turėtojo el. paštu, kai naudotojas
  // išorinėje sistemoje jungiasi prie esamo leidimo. Neišsiuntus laiško kviečiantysis gauna klaidą.
  @Action({
    visibility: 'public',
    // Kodas ir adresas į sekimo (tracing) duomenis nepatenka.
    tracing: { tags: { params: false } },
    params: {
      email: 'string',
      code: 'string',
      permitNumber: 'string',
      requestedBy: 'string',
      validMinutes: 'number',
    },
  })
  async sendPermitJoinCode(
    ctx: Context<{
      email: string;
      code: string;
      permitNumber: string;
      requestedBy: string;
      validMinutes: number;
    }>,
  ) {
    const { email, code, permitNumber, requestedBy, validMinutes } = ctx.params;

    if (!emailCanBeSent()) {
      // Vietinėje ir dev aplinkoje laiškai nesiunčiami, todėl kodas ten rašomas į serviso žurnalą —
      // kitaip prisijungimo nebūtų kaip išbandyti. Kur laiškai siunčiami (staging, produkcija) ar
      // aplinka nenurodyta, kodas į žurnalą nepatenka.
      if (canLogJoinCode()) {
        this.logger.info(`Permit join code (e-mail is off in this environment): ${code}`);
      }
      return;
    }

    await client.sendEmail({
      From: sender,
      To: email,
      Subject: oneLine(`Patvirtinimo kodas prisijungti prie leidimo Nr. ${permitNumber}`),
      TextBody: [
        'Laba diena,',
        '',
        `naudotojas ${nameInText(
          requestedBy,
        )} elektroniniame gyvūnų žurnale (BĮIP) prašo prisijungti prie leidimo Nr. ${oneLine(
          permitNumber,
        )}.`,
        '',
        `Patvirtinimo kodas: ${code}`,
        `Kodas galioja ${validMinutes} min.`,
        '',
        'Jei prisijungti prašėte ne jūs, kodo niekam neperduokite ir praneškite Aplinkos apsaugos departamentui.',
        '',
        'Šis laiškas išsiųstas automatiškai, į jį atsakyti nereikia.',
      ].join('\n'),
    });
  }

  // AAD sprendimas (#85, 24 kl.): apie prisijungimą prie leidimo pranešama tiems patiems
  // pareigūnams, kurie pagal leidimo savivaldybę gauna pranešimus apie žurnalo įrašus.
  @Action({
    visibility: 'public',
    params: {
      permitId: 'number',
      permitNumber: 'string',
      municipalityId: 'number|optional',
      joinedBy: 'string',
    },
  })
  async sendPermitJoinedEmail(
    ctx: Context<{
      permitId: number;
      permitNumber: string;
      municipalityId?: number;
      joinedBy: string;
    }>,
  ) {
    const { permitId, permitNumber, municipalityId, joinedBy } = ctx.params;
    if (!emailCanBeSent() || !municipalityId) return;

    const users: { rows: { email?: string }[] } = await ctx.call(
      'auth.permissions.getUsersByAccess',
      { access: NOTIFIED_ACCESS, data: { municipality: municipalityId } },
    );
    const emails = users.rows.map((user) => user.email).filter(Boolean);
    if (!emails.length) return;

    await client.sendEmailBatch(
      emails.map((email) => ({
        From: sender,
        To: email,
        Subject: oneLine(`Prie leidimo Nr. ${permitNumber} prisijungė turėtojas`),
        TextBody: [
          'Laba diena,',
          '',
          `prie leidimo Nr. ${oneLine(
            permitNumber,
          )} elektroniniame gyvūnų žurnale prisijungė ${nameInText(joinedBy)}.`,
          '',
          `Leidimas administravimo sistemoje: ${process.env.ADMIN_HOST}/nlg/leidimai/${permitId}/gyvunu-rusys`,
          '',
          'Šis laiškas išsiųstas automatiškai, į jį atsakyti nereikia.',
        ].join('\n'),
      })),
    );
  }
}
