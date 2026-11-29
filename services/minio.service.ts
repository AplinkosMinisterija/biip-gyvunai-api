'use strict';

import Moleculer, { ActionSchema, Context } from 'moleculer';
import { Action, Method, Service } from 'moleculer-decorators';
// @ts-ignore
import MinioMixin from 'moleculer-minio';
import moment from 'moment';
import {
  ALL_FILE_TYPES,
  getExtention,
  getMimetype,
  getPublicFileName,
  MultipartMeta,
  RestrictionType,
  throwNotFoundError,
  throwUnableToUploadError,
  throwUnsupportedMimetypeError,
} from '../types';
import { UserAuthMeta } from './api.service';

export const BUCKET_NAME = () => process.env.MINIO_BUCKET || 'gyvunai';

// Aplankai, kurių failus saugykla atiduoda be prisijungimo (žr. bucket policy `started()`).
export const PUBLIC_FOLDERS: ReadonlyArray<string> = ['records', 'permits', 'fosteredAnimals'];

const INVALID_PATH_SEGMENTS = ['', '.', '..'];
const LAST_CONTROL_CHARACTER = '\u001f';
const DELETE_CHARACTER = '\u007f';
const BACKSLASH = '\\';

// `minio` klientas (7.1) valdymo simbolį į užklausos kelią užkoduoja vienu šešioliktainiu
// skaitmeniu (`%2` vietoj `%02`), todėl saugykla gautų kitą vardą, nei čia patikrintas.
// DEL ir atvirkštinis brūkšnys atmetami dėl atsargumo: failų varduose jie nereikalingi.
const isUnsafeNameCharacter = (character: string) =>
  character <= LAST_CONTROL_CHARACTER || character === DELETE_CHARACTER || character === BACKSLASH;

// `minio.getFile` pasiekiamas be prisijungimo (`GET /minio/:bucket/:name+`, o dėl gateway
// `mappingPolicy: 'all'` — ir `/minio/getFile`) ir skaito API saugyklos paskyros teisėmis,
// todėl atiduoda tik tai, ką saugykla ir taip atiduoda viešai: savo bucket'o viešus aplankus.
export function isPubliclyServedObject(bucket: string, nameSegments: string[]): boolean {
  const objectName = nameSegments.join('/');
  const [folder, ...fileSegments] = objectName.split('/');

  return (
    bucket === BUCKET_NAME() &&
    PUBLIC_FOLDERS.includes(folder) &&
    fileSegments.length > 0 &&
    !fileSegments.some((segment) => INVALID_PATH_SEGMENTS.includes(segment)) &&
    !Array.from(objectName).some(isUnsafeNameCharacter)
  );
}

// moleculer-minio veiksmai (bucket'ų ir objektų valdymas) skirti tik vidiniams kvietimams:
// API gateway (`mappingPolicy: 'all'`) kitaip juos atvertų bet kuriam prisijungusiam naudotojui.
const MINIO_MIXIN_ACTIONS = [
  'makeBucket',
  'listBuckets',
  'bucketExists',
  'removeBucket',
  'listObjects',
  'listObjectsV2',
  'listIncompleteUploads',
  'getObject',
  'getPartialObject',
  'fGetObject',
  'putObject',
  'fPutObject',
  'copyObject',
  'statObject',
  'removeObject',
  'removeObjects',
  'removeIncompleteUpload',
  'presignedUrl',
  'presignedGetObject',
  'presignedPutObject',
  'presignedPostPolicy',
];

const hiddenMinioActions = MINIO_MIXIN_ACTIONS.reduce<
  Record<string, Pick<ActionSchema, 'visibility'>>
>((actions, name) => ({ ...actions, [name]: { visibility: 'public' } }), {});

@Service({
  name: 'minio',
  mixins: [MinioMixin],
  settings: {
    endPoint: process.env.MINIO_ENDPOINT,
    port: parseInt(process.env.MINIO_PORT),
    useSSL: process.env.MINIO_USESSL === 'true',
    accessKey: process.env.MINIO_ACCESSKEY,
    secretKey: process.env.MINIO_SECRETKEY,
  },
  actions: hiddenMinioActions,
})
export default class MinioService extends Moleculer.Service {
  @Action({
    visibility: 'public',
    params: {
      bucketName: {
        type: 'string',
        optional: true,
        default: BUCKET_NAME(),
      },
      objectName: 'string',
      isPrivate: {
        type: 'boolean',
        default: false,
      },
    },
  })
  getUrl(
    ctx: Context<{
      bucketName: string;
      objectName: string;
      isPrivate?: boolean;
    }>,
  ) {
    const { bucketName, objectName, isPrivate } = ctx.params;

    return this.getObjectUrl(objectName, isPrivate, bucketName);
  }

  @Action({
    visibility: 'public',
    params: {
      folder: 'string',
      types: {
        type: 'array',
        items: 'string',
        optional: true,
        default: ALL_FILE_TYPES,
      },
      name: {
        type: 'string',
        optional: true,
      },
      isPrivate: {
        type: 'boolean',
        default: false,
      },
      presign: {
        type: 'boolean',
        default: false,
      },
    },
    timeout: 0,
  })
  async uploadFile(
    ctx: Context<
      {
        payload: NodeJS.ReadableStream;
        folder: string;
        types: string[];
        name: string;
        presign?: boolean;
        isPrivate?: boolean;
      },
      UserAuthMeta & MultipartMeta & { protected?: boolean }
    >,
  ) {
    const { mimetype, filename } = ctx.meta;
    const { folder, payload, types, isPrivate, name: defaultName, presign } = ctx.params;
    const name = defaultName || getPublicFileName(50);

    if (!types.includes(mimetype)) {
      throwUnsupportedMimetypeError();
    }

    const extension = getExtention(mimetype);

    const objectFileName = `${folder}/${name}.${extension}`;
    const bucketName = BUCKET_NAME();

    try {
      await ctx.call('minio.putObject', payload, {
        meta: {
          bucketName,
          objectName: objectFileName,
          metaData: {
            'Content-Type': mimetype,
          },
        },
      });
    } catch (_e) {
      throwUnableToUploadError();
    }

    const { size }: { size: number } = await ctx.call('minio.statObject', {
      objectName: objectFileName,
      bucketName,
    });

    const url = await ctx.call('minio.getUrl', {
      objectName: objectFileName,
      isPrivate,
      bucketName,
    });

    const response: any = {
      success: true,
      url,
      size,
      filename,
      path: `${bucketName}/${objectFileName}`,
    };

    if (presign) {
      const presignedUrl: string = await this.getPresignedUrl(ctx, objectFileName, bucketName);
      response.presignedUrl = presignedUrl;
    }

    return response;
  }

  @Action({
    params: {
      bucket: 'string',
      name: {
        type: 'array',
        items: {
          type: 'string',
          convert: true,
        },
      },
    },
    auth: RestrictionType.PUBLIC,
    rest: 'GET /:bucket/:name+',
  })
  async getFile(
    ctx: Context<
      { bucket: string; name: string[] },
      {
        $responseHeaders: any;
        $statusCode: number;
        $statusMessage: string;
        $responseType: string;
      }
    >,
  ) {
    const { bucket, name } = ctx.params;

    if (!isPubliclyServedObject(bucket, name)) {
      return throwNotFoundError('File not found.');
    }

    try {
      const reader: NodeJS.ReadableStream = await ctx.call('minio.getObject', {
        bucketName: bucket,
        objectName: name.join('/'),
      });

      const filename = name[name.length - 1];
      const mimetype = getMimetype(filename);
      if (mimetype) {
        ctx.meta.$responseType = mimetype;
      }

      return reader;
    } catch (err) {
      return throwNotFoundError('File not found.');
    }
  }

  @Action({
    visibility: 'public',
    params: {
      objectName: 'string',
      bucketName: {
        type: 'string',
        default: BUCKET_NAME(),
      },
    },
  })
  async fileStat(ctx: Context<{ bucketName: string; objectName: string }>) {
    const { bucketName, objectName } = ctx.params;

    const response: any = {
      exists: false,
    };
    try {
      const data: any = await ctx.call('minio.statObject', {
        bucketName,
        objectName,
      });

      response.exists = data?.size > 100;

      if (response.exists) {
        const presignedUrl: string = await this.getPresignedUrl(ctx, objectName, bucketName);

        response.publicUrl = this.getObjectUrl(objectName, false, bucketName);
        response.privateUrl = this.getObjectUrl(objectName, true, bucketName);
        response.presignedUrl = presignedUrl;
        response.lastModified = moment(data.lastModified).format();
      }

      return response;
    } catch (err) {}

    return response;
  }

  @Action({
    visibility: 'public',
    params: {
      path: 'string',
    },
  })
  async removeFile(ctx: Context<{ path: string }>) {
    const { path } = ctx.params;

    const [bucket, ...paths] = path.split('/');

    try {
      const result = await ctx.call('minio.removeObject', {
        bucketName: bucket,
        objectName: paths.join('/'),
      });
      return { sucess: !result };
    } catch (err) {
      return { succes: false };
    }
  }

  async started() {
    try {
      const bucketExists: boolean = await this.actions.bucketExists({
        bucketName: BUCKET_NAME(),
      });

      if (!bucketExists) {
        await this.actions.makeBucket({
          bucketName: BUCKET_NAME(),
        });
      }

      await this.client.setBucketPolicy(
        BUCKET_NAME(),
        JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: {
                AWS: ['*'],
              },
              Action: ['s3:GetObject'],
              Resource: PUBLIC_FOLDERS.map((folder) => `arn:aws:s3:::${BUCKET_NAME()}/${folder}/*`),
            },
          ],
        }),
      );

      await this.client.setBucketLifecycle(BUCKET_NAME(), {
        Rule: [
          {
            ID: 'Expiration Rule For Temp Files',
            Status: 'Enabled',
            Filter: {
              Prefix: 'temp/*',
            },
            Expiration: {
              Days: '7',
            },
          },
        ],
      });
    } catch (err) {
      this.broker.logger.fatal(err);
    }
  }

  @Method
  getObjectUrl(objectName: string, isPrivate: boolean = false, bucketName: string = BUCKET_NAME()) {
    const hasSSL = process.env.MINIO_USESSL === 'true';
    let hostUrl = `http${hasSSL ? 's' : ''}://${process.env.MINIO_ENDPOINT}`;

    if (isPrivate) {
      hostUrl = `${process.env.SERVER_HOST}/minio`;
    }

    return `${hostUrl}/${bucketName}/${objectName}`;
  }

  @Method
  getPresignedUrl(
    ctx: Context,
    objectName: string,
    bucketName: string = BUCKET_NAME(),
  ): Promise<string> {
    return ctx.call('minio.presignedUrl', {
      bucketName,
      objectName,
      httpMethod: 'GET',
      expires: 60 * 60 * 24 * 7, // 1 week
      reqParams: {},
      requestDate: moment().format(),
    });
  }

  created() {
    if (!process.env.MINIO_ACCESSKEY || !process.env.MINIO_SECRETKEY) {
      this.broker.fatal('MINIO is not configured');
    }
  }
}
