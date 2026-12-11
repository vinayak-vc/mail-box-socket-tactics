/**
 * S3Storage.js (BT-29) - uploads to Cloudflare R2 (S3-compatible API) with @aws-sdk/client-s3.
 * Credentials come from the SDK's default chain ONLY (AWS_PROFILE or AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY env):
 * nothing is read from files in the repo and nothing is printed. Use an R2 API token scoped to ONE bucket.
 * R2 needs the checksum behaviour below (newer SDKs add CRC32 trailers R2 does not accept).
 *
 * Large files (installers) go up as a multipart upload in fixed-size parts, each retried on its own, so one dropped
 * connection costs one part instead of the whole upload. A failed upload is aborted so no orphan parts are left.
 * (R2 requires all parts except the last to be the same size, and at least 5 MiB.)
 */
const fs = require('fs');

const PART_SIZE = 16 * 1024 * 1024;
const PART_ATTEMPTS = 5;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function withRetry(fn, attempts = PART_ATTEMPTS, delayMs = 1000) {
  let last;
  for (let i = 1; i <= attempts; i++) {
    try { return await fn(); } catch (e) { last = e; if (i < attempts) await sleep(delayMs * i); }
  }
  throw last;
}

/** Reads one part of a file into memory (at most PART_SIZE bytes). */
async function readPart(fh, position, length) {
  const buf = Buffer.alloc(length);
  let off = 0;
  while (off < length) {
    const { bytesRead } = await fh.read(buf, off, length - off, position + off);
    if (!bytesRead) throw new Error('unexpected end of file while uploading');
    off += bytesRead;
  }
  return buf;
}

/** `client` and `commands` are injectable for tests; production passes neither. */
function createS3Storage({ endpoint, bucket, prefix = '', region = 'auto', client = null, commands = null, partSize = PART_SIZE, retryDelayMs = 1000 }) {
  if (!/^https:\/\//.test(endpoint || '')) throw new Error('R2_ENDPOINT must be an https URL like https://<account>.r2.cloudflarestorage.com');
  if (!bucket) throw new Error('R2_BUCKET is not set');
  const sdk = commands || require('@aws-sdk/client-s3');
  const { PutObjectCommand, CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand, AbortMultipartUploadCommand } = sdk;
  const s3 = client || new sdk.S3Client({
    region, endpoint, forcePathStyle: true,
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED'
  });
  const clean = String(prefix).replace(/^\/+|\/+$/g, '');

  async function putFileMultipart(Key, { file, size, contentType, cacheControl }) {
    const { UploadId } = await s3.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key, ContentType: contentType, CacheControl: cacheControl }));
    const fh = await fs.promises.open(file, 'r');
    try {
      const parts = [];
      for (let pos = 0, n = 1; pos < size; pos += partSize, n++) {
        const len = Math.min(partSize, size - pos);
        const Body = await readPart(fh, pos, len);
        const res = await withRetry(() => s3.send(new UploadPartCommand({
          Bucket: bucket, Key, UploadId, PartNumber: n, Body, ContentLength: len
        })), PART_ATTEMPTS, retryDelayMs);
        parts.push({ ETag: res.ETag, PartNumber: n });
      }
      await s3.send(new CompleteMultipartUploadCommand({ Bucket: bucket, Key, UploadId, MultipartUpload: { Parts: parts } }));
    } catch (e) {
      try { await s3.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key, UploadId })); } catch (_) { /* best effort */ }
      throw e;
    } finally {
      await fh.close();
    }
  }

  return {
    async put(relKey, { file, body, size, contentType, cacheControl }) {
      const Key = clean ? `${clean}/${relKey}` : relKey;
      if (file && size > partSize) return putFileMultipart(Key, { file, size, contentType, cacheControl });
      // Small objects (manifests, small files): one request, retried; the body is re-read on every attempt
      await withRetry(async () => s3.send(new PutObjectCommand({
        Bucket: bucket, Key, ContentType: contentType, CacheControl: cacheControl,
        Body: file ? fs.readFileSync(file) : body,
        ContentLength: file ? size : Buffer.byteLength(body)
      })), PART_ATTEMPTS, retryDelayMs);
    }
  };
}

module.exports = { createS3Storage };
