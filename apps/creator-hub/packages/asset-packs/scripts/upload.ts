import { resolve } from 'path';
import { createReadStream, existsSync, readFileSync } from 'fs';
import type { S3ClientConfigType } from '@aws-sdk/client-s3';
import { HeadObjectCommand, S3 } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import packageJson from '../package.json' with { type: 'json' };
import { contentType } from './utils/content-type.ts';
import { LocalFileSystem } from './utils/local.ts';
import { Queue } from './utils/queue.ts';

if (existsSync('.env')) process.loadEnvFile();
const { version } = packageJson;
const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
// Set with the role credentials CI assumes through GitHub OIDC; long-lived keys have none.
const sessionToken = process.env.AWS_SESSION_TOKEN;
const bucketName = process.env.S3_BUCKET_NAME;
const region = process.env.S3_REGION;
const concurrency = parseInt(process.env.S3_UPLOAD_CONCURRENCY || '');
const storageUrl = process.env.AWS_STORAGE_URL;

async function main() {
  if (!accessKeyId) {
    throw new Error('Missing AWS_ACCESS_KEY_ID env var');
  }
  if (!secretAccessKey) {
    throw new Error('Missing AWS_SECRET_ACCESS_KEY env var');
  }
  if (!bucketName) {
    throw new Error('Missing S3_BUCKET_NAME env var');
  }
  if (!region) {
    throw new Error('Missing S3_REGION env var');
  }
  if (isNaN(concurrency)) {
    throw new Error('Missing S3_UPLOAD_CONCURRENCY env var');
  }

  let config: S3ClientConfigType = {
    region,
    credentials: {
      accessKeyId,
      secretAccessKey,
      sessionToken,
    },
  };

  console.log('Bucket Name:', bucketName);
  console.log('Region:', region);
  console.log('Concurrency:', concurrency);

  if (storageUrl) {
    config = {
      ...config,
      endpoint: storageUrl,
    };

    console.log('Storage URL:', storageUrl);
  }

  console.log('\n');

  const client = new S3(config);

  const queue = new Queue(Math.max(concurrency, 1));

  const local = new LocalFileSystem('./packs');

  async function upload(key: string, pathToFile: string) {
    try {
      const head = new HeadObjectCommand({
        Bucket: bucketName,
        Key: key,
      });
      await client.send(head);
    } catch (error) {
      const mimeType = contentType(pathToFile);
      const uploadKey = local.isAdminToolkitAsset(pathToFile)
        ? pathToFile.replace(/^.*\/admin_toolkit\/assets\//, 'admin_toolkit/assets/')
        : key;
      const upload = new Upload({
        client,
        params: {
          Bucket: bucketName,
          Key: uploadKey,
          Body: createReadStream(pathToFile),
          ContentType: mimeType,
          CacheControl: 'max-age=31536000, immutable',
        },
      });
      await upload.done();
      console.log(`Uploaded "${pathToFile}" to "${uploadKey}"`);
    }
  }

  const catalog = await local.getCatalog();

  for (const assetPack of catalog.assetPacks) {
    console.log(`Starting upload of "${assetPack.name}"...`);
    const assetPackPath = local.getAssetPackPath(assetPack.name);
    queue.add(() =>
      upload(`contents/${assetPack.thumbnail}`, resolve(assetPackPath, 'thumbnail.png')),
    );

    const assetsPath = local.getAssetsPath(assetPack.name);
    const assets = await local.getAssets(assetsPath);
    for (const asset of assets) {
      for (const path in asset.contents) {
        const hash = asset.contents[path];
        const key = `contents/${hash}`;
        queue.add(() => upload(key, resolve(asset.path, path)));
      }
    }

    await queue.onIdle();
    console.log(`Upload of "${assetPack.name}" is complete ✅`);
  }

  const catalogContent = readFileSync('./catalog.json');

  const versionedUpload = new Upload({
    client,
    params: {
      Bucket: bucketName,
      Key: `asset-packs/${version}/catalog.json`,
      Body: catalogContent,
      ContentType: 'application/json',
      CacheControl: 'max-age=31536000, immutable',
    },
  });
  await versionedUpload.done();
  console.log(`Uploaded catalog.json to asset-packs/${version}/catalog.json ✅`);

  const latestUpload = new Upload({
    client,
    params: {
      Bucket: bucketName,
      Key: 'asset-packs/latest/catalog.json',
      Body: catalogContent,
      ContentType: 'application/json',
      CacheControl: 'max-age=0, must-revalidate',
    },
  });
  await latestUpload.done();
  console.log('Uploaded catalog.json to asset-packs/latest/catalog.json ✅');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
