/**
 * S3Storage.js (BT-29) - uploads to Cloudflare R2 (S3-compatible API) with @aws-sdk/client-s3.
 * Credentials come from the SDK's default chain ONLY (AWS_PROFILE or AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY env):
 * nothing is read from files in the repo and nothing is printed. Use an R2 API token scoped to ONE bucket.
 * R2 needs the checksum behaviour below (newer SDKs add CRC32 trailers R2 does not accept).
 */
const fs = require('fs');

function createS3Storage({ endpoint, bucket, prefix = '', region = 'auto' }) {
  if (!/^https:\/\//.test(endpoint || '')) throw new Error('R2_ENDPOINT must be an https URL like https://<account>.r2.cloudflarestorage.com');
  if (!bucket) throw new Error('R2_BUCKET is not set');
  const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
  const client = new S3Client({
    region, endpoint, forcePathStyle: true,
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED'
  });
  const clean = String(prefix).replace(/^\/+|\/+$/g, '');
  return {
    async put(relKey, { file, body, size, contentType, cacheControl }) {
      const Key = clean ? `${clean}/${relKey}` : relKey;
      await client.send(new PutObjectCommand({
        Bucket: bucket, Key, ContentType: contentType, CacheControl: cacheControl,
        Body: file ? fs.createReadStream(file) : body,
        ContentLength: file ? size : Buffer.byteLength(body)
      }));
    }
  };
}

module.exports = { createS3Storage };
