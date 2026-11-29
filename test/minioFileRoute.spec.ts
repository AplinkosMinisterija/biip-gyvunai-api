'use strict';

import { Context, ServiceBroker } from 'moleculer';
import { Readable } from 'stream';
import MinioService, { BUCKET_NAME, PUBLIC_FOLDERS } from '../services/minio.service';

// `GET /minio/:bucket/:name+` pasiekiamas be prisijungimo ir skaito API saugyklos paskyros
// teisėmis. Tikras `getFile` veiksmas čia kviečiamas per brokerį, o saugykla pakeista stebimu
// `getObject` (minio servisas testuose nestartuojamas — jungtųsi prie MinIO).
describe('minio.getFile', () => {
  const OTHER_BUCKET = 'kita-sistema';
  const NOT_FOUND = { code: 404 };

  const getObject = jest.fn<Readable, [Context<{ bucketName: string; objectName: string }>]>();
  let broker: ServiceBroker;

  const getFile = (bucket: string, name: string[]) =>
    broker.call('minio.getFile', { bucket, name });

  beforeAll(async () => {
    const { getFile: getFileAction } = new ServiceBroker({ logger: false }).createService(
      MinioService,
    ).schema.actions;

    broker = new ServiceBroker({ logger: false });
    broker.createService({
      name: 'minio',
      actions: { getFile: getFileAction, getObject: { handler: getObject } },
    });
    await broker.start();
  });

  afterAll(async () => {
    await broker.stop();
  });

  beforeEach(() => {
    getObject.mockReset();
    getObject.mockImplementation(() => Readable.from(['file']));
  });

  const readObjects = () => getObject.mock.calls.map(([ctx]) => ctx.params);

  it.each(PUBLIC_FOLDERS)(
    'serves a file of the own bucket from the "%s" folder',
    async (folder) => {
      await expect(getFile(BUCKET_NAME(), [folder, 'dokumentas.pdf'])).resolves.toBeInstanceOf(
        Readable,
      );

      expect(readObjects()).toEqual([
        { bucketName: BUCKET_NAME(), objectName: `${folder}/dokumentas.pdf` },
      ]);
    },
  );

  it('serves a file whose name has several path segments', async () => {
    await getFile(BUCKET_NAME(), ['permits', 'VR-7', '2009.pdf']);

    expect(readObjects()).toEqual([
      { bucketName: BUCKET_NAME(), objectName: 'permits/VR-7/2009.pdf' },
    ]);
  });

  // Importuotų leidimų failai pavadinti pradinio failo vardu, ne atsitiktiniais simboliais.
  it('serves a file with spaces, commas and Lithuanian letters in its name', async () => {
    const name = '2009, Šiaulių RAAD, Nr. 5 (kopija)_1700000000000.pdf';

    await getFile(BUCKET_NAME(), ['permits', name]);

    expect(readObjects()).toEqual([{ bucketName: BUCKET_NAME(), objectName: `permits/${name}` }]);
  });

  it('does not read from a bucket of another system', async () => {
    await expect(getFile(OTHER_BUCKET, ['records', 'dokumentas.pdf'])).rejects.toMatchObject(
      NOT_FOUND,
    );

    expect(getObject).not.toHaveBeenCalled();
  });

  it.each([
    ['a folder the storage does not serve openly', ['temp', 'dokumentas.pdf']],
    ['a file at the root of the bucket', ['dokumentas.pdf']],
    ['a public folder itself', ['records']],
    ['a public folder with an empty file name', ['records', '']],
    ['a path that climbs out of the public folder', ['records', '..', 'temp', 'dokumentas.pdf']],
    ['a climbing path hidden in one segment', ['records/../temp/dokumentas.pdf']],
    ['a climbing path hidden in a later segment', ['records', 'x/../../temp/dokumentas.pdf']],
    ['a name with a control character', ['records', 'x\u0002f..\u0002ftemp\u0002fdokumentas.pdf']],
    ['a name with the first control character', ['records', 'dokumentas\u0000.pdf']],
    ['a name with the control character U+000F', ['records', 'dokumentas\u000f.pdf']],
    ['a name with the last control character', ['records', 'dokumentas\u001f.pdf']],
    ['a name with a delete character', ['records', 'dokumentas\u007f.pdf']],
    ['a name with a backslash', ['records', '..\\temp\\dokumentas.pdf']],
    ['a path with a current-folder segment', ['records', '.', 'dokumentas.pdf']],
    ['a path with an empty segment', ['records', '', 'dokumentas.pdf']],
  ])('does not read %s', async (_case, name) => {
    await expect(getFile(BUCKET_NAME(), name)).rejects.toMatchObject(NOT_FOUND);

    expect(getObject).not.toHaveBeenCalled();
  });

  it('answers a missing file the same way as a refused one', async () => {
    getObject.mockImplementation(() => {
      throw new Error('NoSuchKey');
    });

    await expect(getFile(BUCKET_NAME(), ['records', 'nera.pdf'])).rejects.toMatchObject(NOT_FOUND);
  });
});
