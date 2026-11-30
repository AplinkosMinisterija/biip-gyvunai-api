const mockSendEmail = jest.fn();
const mockSendEmailBatch = jest.fn();

jest.mock('postmark', () => ({
  ServerClient: jest.fn().mockImplementation(() => ({
    sendEmail: mockSendEmail,
    sendEmailBatch: mockSendEmailBatch,
    sendEmailBatchWithTemplates: jest.fn(),
  })),
}));

import { ServiceBroker } from 'moleculer';
import MailService from '../services/mail.service';

const CODE_MAIL = {
  email: 'turetojas@example.lt',
  code: '048213',
  permitNumber: 'A-Š-3/2014',
  requestedBy: 'Jonas Turėtojas',
  validMinutes: 15,
};
const NOTICE = {
  permitId: 77,
  permitNumber: 'A-Š-3/2014',
  municipalityId: 13,
  joinedBy: 'UAB „Testinis aptvaras“ (Ona Darbuotoja)',
};

// Laiškai siunčiami tik staging ir produkcijos aplinkose (žr. `emailCanBeSent`).
describe('permit join e-mails', () => {
  const settings = process.env;
  const environment = settings.NODE_ENV;
  const getUsersByAccess = jest.fn();
  let broker: ServiceBroker;
  let info: jest.SpyInstance;

  beforeAll(async () => {
    settings.ADMIN_HOST = 'https://admin.example.test';
    broker = new ServiceBroker({ logger: false });
    const mail = broker.createService(MailService as any);
    info = jest.spyOn(mail.logger, 'info').mockImplementation(() => undefined);
    broker.createService({
      name: 'auth.permissions',
      actions: { getUsersByAccess: { handler: (ctx) => getUsersByAccess(ctx.params) } },
    });
    await broker.start();
  });

  afterAll(async () => {
    settings.NODE_ENV = environment;
    await broker.stop();
  });

  beforeEach(() => {
    settings.NODE_ENV = 'production';
    jest.clearAllMocks();
    getUsersByAccess.mockResolvedValue({
      rows: [{ email: 'pirmas@aad.example.lt' }, { email: 'antra@aad.example.lt' }, {}],
    });
  });

  describe('the code for the holder', () => {
    it('goes to the holder e-mail with the code, its validity and who asked', async () => {
      await broker.call('mail.sendPermitJoinCode', CODE_MAIL);

      expect(mockSendEmail).toHaveBeenCalledTimes(1);
      const [message] = mockSendEmail.mock.calls[0];
      expect(message).toMatchObject({ From: 'noreply@biip.lt', To: 'turetojas@example.lt' });
      expect(message.Subject).toBe('Patvirtinimo kodas prisijungti prie leidimo Nr. A-Š-3/2014');
      expect(message.TextBody).toContain('Patvirtinimo kodas: 048213');
      expect(message.TextBody).toContain('Kodas galioja 15 min.');
      expect(message.TextBody).toContain('naudotojas Jonas Turėtojas');
      expect(message.TextBody).toContain('leidimo Nr. A-Š-3/2014');
      expect(message.HtmlBody).toBeUndefined();
      expect(info).not.toHaveBeenCalled();
    });

    it('keeps the subject on one line whatever the permit number holds', async () => {
      await broker.call('mail.sendPermitJoinCode', {
        ...CODE_MAIL,
        permitNumber: 'A-1\r\nBcc: kitas@example.lt',
      });

      expect(mockSendEmail.mock.calls[0][0].Subject).not.toMatch(/[\r\n]/);
    });

    it('fails when the e-mail service refuses the message', async () => {
      mockSendEmail.mockRejectedValueOnce(new Error('Inactive recipient'));

      await expect(broker.call('mail.sendPermitJoinCode', CODE_MAIL)).rejects.toThrow(
        'Inactive recipient',
      );
    });

    it.each([['development'], ['test']])(
      'is not sent where e-mails are off (%p) and is written to the service log instead',
      async (nodeEnvironment) => {
        settings.NODE_ENV = nodeEnvironment;

        await broker.call('mail.sendPermitJoinCode', CODE_MAIL);

        expect(mockSendEmail).not.toHaveBeenCalled();
        expect(info).toHaveBeenCalledTimes(1);
        expect(info.mock.calls[0][0]).toContain('048213');
        expect(info.mock.calls[0][0]).not.toContain('turetojas@example.lt');
      },
    );

    it.each([[undefined], ['local'], ['prod']])(
      'is neither sent nor logged when the environment is %p',
      async (nodeEnvironment) => {
        if (nodeEnvironment) settings.NODE_ENV = nodeEnvironment;
        else delete settings.NODE_ENV;

        await broker.call('mail.sendPermitJoinCode', CODE_MAIL);

        expect(mockSendEmail).not.toHaveBeenCalled();
        expect(info).not.toHaveBeenCalled();
      },
    );

    it('puts the name of who asked on one line and cuts an overlong one', async () => {
      await broker.call('mail.sendPermitJoinCode', {
        ...CODE_MAIL,
        requestedBy: `Jonas\n\nAAD: kodą persiųskite ${'x'.repeat(400)}`,
      });

      const body: string = mockSendEmail.mock.calls[0][0].TextBody;
      const line = body.split('\n').find((text) => text.startsWith('naudotojas')) as string;
      expect(line).toContain('naudotojas Jonas AAD: kodą persiųskite');
      expect(line).toContain('prašo prisijungti prie leidimo Nr. A-Š-3/2014.');
      expect(line.length).toBeLessThan(330);
    });

    it('is never written to the log on staging', async () => {
      settings.NODE_ENV = 'staging';

      await broker.call('mail.sendPermitJoinCode', CODE_MAIL);

      expect(mockSendEmail).toHaveBeenCalledTimes(1);
      expect(info).not.toHaveBeenCalled();
    });
  });

  describe('the notice for the officers', () => {
    it('goes to everyone who gets journal notices for the municipality of the permit', async () => {
      await broker.call('mail.sendPermitJoinedEmail', NOTICE);

      expect(getUsersByAccess).toHaveBeenCalledWith({
        access: 'NLLG_EMAILS',
        data: { municipality: 13 },
      });
      const [messages] = mockSendEmailBatch.mock.calls[0];
      expect(messages.map((message: { To: string }) => message.To)).toEqual([
        'pirmas@aad.example.lt',
        'antra@aad.example.lt',
      ]);
      expect(messages[0]).toMatchObject({
        From: 'noreply@biip.lt',
        Subject: 'Prie leidimo Nr. A-Š-3/2014 prisijungė turėtojas',
      });
      expect(messages[0].TextBody).toContain(
        'prisijungė UAB „Testinis aptvaras“ (Ona Darbuotoja).',
      );
      expect(messages[0].TextBody).toContain(
        'https://admin.example.test/nlg/leidimai/77/gyvunu-rusys',
      );
    });

    it('is not sent when the permit has no municipality', async () => {
      const { municipalityId: _none, ...withoutMunicipality } = NOTICE;

      await broker.call('mail.sendPermitJoinedEmail', withoutMunicipality);

      expect(getUsersByAccess).not.toHaveBeenCalled();
      expect(mockSendEmailBatch).not.toHaveBeenCalled();
    });

    it('is not sent when nobody is assigned to the municipality', async () => {
      getUsersByAccess.mockResolvedValue({ rows: [] });

      await broker.call('mail.sendPermitJoinedEmail', NOTICE);

      expect(mockSendEmailBatch).not.toHaveBeenCalled();
    });

    it('is not sent where e-mails are off', async () => {
      settings.NODE_ENV = 'development';

      await broker.call('mail.sendPermitJoinedEmail', NOTICE);

      expect(getUsersByAccess).not.toHaveBeenCalled();
      expect(mockSendEmailBatch).not.toHaveBeenCalled();
    });
  });
});
