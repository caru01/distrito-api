const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

let sharp = null;
try {
  sharp = require('sharp');
} catch (_) {
  // sharp opcional en entornos mínimos
}

const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const VIDEO_MIMES = new Set(['video/mp4', 'video/quicktime']);
const NON_VIDEO_FTYP_BRANDS = new Set(['heic', 'heix', 'hevc', 'heim', 'heis', 'mif1', 'msf1', 'avif', 'avis']);

function detectMagicMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mediaType: 'image', mimeType: 'image/jpeg', ext: 'jpg' };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { mediaType: 'image', mimeType: 'image/png', ext: 'png' };
  }

  // WebP: RIFF....WEBP
  if (
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return { mediaType: 'image', mimeType: 'image/webp', ext: 'webp' };
  }

  // ISO BMFF (MP4 / QuickTime MOV): ....ftyp<brand>
  if (buffer.toString('ascii', 4, 8) === 'ftyp') {
    const majorBrand = buffer.toString('ascii', 8, 12).toLowerCase();
    if (NON_VIDEO_FTYP_BRANDS.has(majorBrand.trim())) {
      return null;
    }
    if (majorBrand === 'qt  ') {
      return { mediaType: 'video', mimeType: 'video/quicktime', ext: 'mov' };
    }
    return { mediaType: 'video', mimeType: 'video/mp4', ext: 'mp4' };
  }

  return null;
}

/**
 * Extrae la duración real en milisegundos leyendo el átomo moov -> mvhd de un contenedor MP4/MOV.
 */
function parseMp4DurationMs(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 32) return null;

  function findBox(buf, start, end, targetType) {
    let offset = start;
    while (offset + 8 <= end) {
      let size = buf.readUInt32BE(offset);
      const type = buf.toString('ascii', offset + 4, offset + 8);
      let headerSize = 8;
      if (size === 1) {
        if (offset + 16 > end) break;
        const bigSize = Number(buf.readBigUInt64BE(offset + 8));
        if (!Number.isSafeInteger(bigSize) || bigSize < 16) break;
        size = bigSize;
        headerSize = 16;
      } else if (size === 0) {
        size = end - offset;
      }
      if (size < headerSize || offset + size > end) break;
      if (type === targetType) {
        return { payloadStart: offset + headerSize, boxEnd: offset + size };
      }
      offset += size;
    }
    return null;
  }

  const moov = findBox(buffer, 0, buffer.length, 'moov');
  if (!moov) return null;
  const mvhd = findBox(buffer, moov.payloadStart, moov.boxEnd, 'mvhd');
  if (!mvhd || mvhd.payloadStart + 20 > mvhd.boxEnd) return null;

  const p = mvhd.payloadStart;
  const version = buffer.readUInt8(p);
  if (version === 1) {
    if (p + 32 > mvhd.boxEnd) return null;
    const timescale = buffer.readUInt32BE(p + 20);
    const duration = Number(buffer.readBigUInt64BE(p + 24));
    if (timescale > 0 && duration >= 0) {
      return Math.round((duration / timescale) * 1000);
    }
  } else {
    if (p + 20 > mvhd.boxEnd) return null;
    const timescale = buffer.readUInt32BE(p + 12);
    const duration = buffer.readUInt32BE(p + 16);
    if (timescale > 0 && duration >= 0) {
      return Math.round((duration / timescale) * 1000);
    }
  }
  return null;
}

async function inspectAndProcessMedia(rawBuffer, limits) {
  const detected = detectMagicMime(rawBuffer);
  if (!detected) {
    const err = new Error('Formato de archivo no permitido. Usa fotografías (JPG, PNG, WebP) o videos (MP4, MOV).');
    err.statusCode = 400;
    err.code = 'UNSUPPORTED_MEDIA_FORMAT';
    throw err;
  }

  if (detected.mediaType === 'image') {
    if (!IMAGE_MIMES.has(detected.mimeType)) {
      const err = new Error('Formato de fotografía no soportado.');
      err.statusCode = 400;
      err.code = 'UNSUPPORTED_IMAGE_FORMAT';
      throw err;
    }
    if (rawBuffer.length > limits.maxImageBytes) {
      const maxMb = Math.round(limits.maxImageBytes / (1024 * 1024));
      const err = new Error(`La fotografía supera el límite permitido de ${maxMb} MB.`);
      err.statusCode = 413;
      err.code = 'IMAGE_TOO_LARGE';
      throw err;
    }

    let finalBuffer = rawBuffer;
    let mimeType = detected.mimeType;
    let ext = detected.ext;
    let width = null;
    let height = null;

    if (sharp) {
      const pipeline = sharp(rawBuffer, { failOn: 'truncated' }).rotate();
      const meta = await pipeline.metadata();
      width = meta.width || null;
      height = meta.height || null;

      const optimized = await sharp(rawBuffer, { failOn: 'truncated' })
        .rotate()
        .resize({ width: 1080, height: 1920, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 84, effort: 4 })
        .toBuffer({ resolveWithObject: true });

      finalBuffer = optimized.data;
      mimeType = 'image/webp';
      ext = 'webp';
      width = optimized.info.width;
      height = optimized.info.height;
    }

    const sha256 = crypto.createHash('sha256').update(finalBuffer).digest('hex');
    return {
      buffer: finalBuffer,
      mediaType: 'image',
      mimeType,
      ext,
      byteSize: finalBuffer.length,
      width,
      height,
      durationMs: null,
      sha256,
    };
  }

  // Video validation
  if (!VIDEO_MIMES.has(detected.mimeType)) {
    const err = new Error('Formato de video no soportado. Usa MP4 o MOV.');
    err.statusCode = 400;
    err.code = 'UNSUPPORTED_VIDEO_FORMAT';
    throw err;
  }
  if (rawBuffer.length > limits.maxVideoBytes) {
    const maxMb = Math.round(limits.maxVideoBytes / (1024 * 1024));
    const err = new Error(`El video supera el tamaño máximo permitido de ${maxMb} MB.`);
    err.statusCode = 413;
    err.code = 'VIDEO_TOO_LARGE';
    throw err;
  }

  const durationMs = parseMp4DurationMs(rawBuffer);
  const maxDurationMs = limits.maxVideoDurationSec * 1000 + 900; // tolerancia de redondeo de frames
  if (durationMs !== null && durationMs > maxDurationMs) {
    const err = new Error(`El video dura ${(durationMs / 1000).toFixed(1)}s y el máximo permitido es ${limits.maxVideoDurationSec} segundos.`);
    err.statusCode = 400;
    err.code = 'VIDEO_TOO_LONG';
    throw err;
  }

  const sha256 = crypto.createHash('sha256').update(rawBuffer).digest('hex');
  return {
    buffer: rawBuffer,
    mediaType: 'video',
    mimeType: detected.mimeType,
    ext: detected.ext,
    byteSize: rawBuffer.length,
    width: null,
    height: null,
    durationMs,
    sha256,
  };
}

// === AWS Signature V4 helper para S3 / Cloudflare R2 / Contabo Object Storage ===
function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function signS3Request({ method, endpointUrl, region, accessKeyId, secretAccessKey, headers = {}, payloadHash }) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  const urlObj = new URL(endpointUrl);
  const canonicalUri = urlObj.pathname || '/';
  const canonicalQuery = urlObj.search ? urlObj.search.slice(1) : '';

  const allHeaders = {
    host: urlObj.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    ...headers,
  };

  const sortedHeaderKeys = Object.keys(allHeaders)
    .map((k) => k.toLowerCase())
    .sort();

  const normalizedHeaders = {};
  for (const [k, v] of Object.entries(allHeaders)) {
    normalizedHeaders[k.toLowerCase()] = String(v).trim();
  }

  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${normalizedHeaders[k]}\n`).join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const outHeaders = { ...allHeaders, Authorization: authorization };
  delete outHeaders.host;
  return outHeaders;
}

function createStoriesStorage(options = {}) {
  const driver = String(options.driver || process.env.STORIES_STORAGE_DRIVER || 'local').trim().toLowerCase();
  const baseStorageDir = path.resolve(
    options.storageDir || process.env.STORIES_STORAGE_DIR || path.join(__dirname, '..', 'storage', 'stories')
  );

  const s3Config = {
    endpoint: String(options.s3Endpoint || process.env.STORIES_S3_ENDPOINT || '').replace(/\/+$/, ''),
    bucket: String(options.s3Bucket || process.env.STORIES_S3_BUCKET || '').trim(),
    region: String(options.s3Region || process.env.STORIES_S3_REGION || 'auto').trim(),
    accessKeyId: String(options.s3AccessKeyId || process.env.STORIES_S3_ACCESS_KEY_ID || '').trim(),
    secretAccessKey: String(options.s3SecretAccessKey || process.env.STORIES_S3_SECRET_ACCESS_KEY || '').trim(),
    publicBaseUrl: String(options.publicBaseUrl || process.env.STORIES_PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
  };

  const useS3 = driver === 's3' &&
    Boolean(s3Config.endpoint && s3Config.bucket && s3Config.accessKeyId && s3Config.secretAccessKey);

  function buildObjectKey(mediaId, ext) {
    const now = new Date();
    const yyyy = now.getUTCFullYear();
    const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(now.getUTCDate()).padStart(2, '0');
    return `stories/${yyyy}/${mm}/${dd}/${mediaId}.${ext}`;
  }

  function resolveSafeLocalPath(objectKey) {
    const cleanRel = String(objectKey || '').replace(/^\/+/, '').replace(/\.\./g, '');
    const fullPath = path.resolve(baseStorageDir, cleanRel);
    if (!fullPath.startsWith(baseStorageDir)) {
      throw new Error('Ruta de objeto inválida');
    }
    return fullPath;
  }

  async function putObject({ mediaId, buffer, mimeType, ext }) {
    const objectKey = buildObjectKey(mediaId, ext);

    if (useS3) {
      const targetUrl = `${s3Config.endpoint}/${s3Config.bucket}/${objectKey}`;
      const payloadHash = sha256Hex(buffer);
      const signedHeaders = signS3Request({
        method: 'PUT',
        endpointUrl: targetUrl,
        region: s3Config.region,
        accessKeyId: s3Config.accessKeyId,
        secretAccessKey: s3Config.secretAccessKey,
        headers: {
          'content-type': mimeType,
          'content-length': String(buffer.length),
          'cache-control': 'public, max-age=86400',
        },
        payloadHash,
      });

      const resp = await fetch(targetUrl, {
        method: 'PUT',
        headers: signedHeaders,
        body: buffer,
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        throw new Error(`Fallo subiendo archivo al Object Storage S3 (${resp.status}): ${text.slice(0, 180)}`);
      }

      const publicUrl = s3Config.publicBaseUrl
        ? `${s3Config.publicBaseUrl}/${objectKey}`
        : targetUrl;

      return {
        storageDriver: 's3',
        bucket: s3Config.bucket,
        objectKey,
        publicUrl,
      };
    }

    // Driver local-object-store (aislado fuera de PostgreSQL)
    const filePath = resolveSafeLocalPath(objectKey);
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.writeFile(filePath, buffer);

    return {
      storageDriver: 'local',
      bucket: 'local-stories',
      objectKey,
      publicUrl: null,
    };
  }

  async function deleteObject({ storageDriver, objectKey }) {
    if (!objectKey) return false;
    if (storageDriver === 's3' && useS3) {
      const targetUrl = `${s3Config.endpoint}/${s3Config.bucket}/${objectKey}`;
      const payloadHash = sha256Hex(Buffer.alloc(0));
      const signedHeaders = signS3Request({
        method: 'DELETE',
        endpointUrl: targetUrl,
        region: s3Config.region,
        accessKeyId: s3Config.accessKeyId,
        secretAccessKey: s3Config.secretAccessKey,
        payloadHash,
      });
      const resp = await fetch(targetUrl, { method: 'DELETE', headers: signedHeaders });
      return resp.ok || resp.status === 404;
    }

    try {
      const filePath = resolveSafeLocalPath(objectKey);
      await fsp.unlink(filePath);
      return true;
    } catch (err) {
      if (err.code === 'ENOENT') return true;
      return false;
    }
  }

  async function streamLocalObject({ req, res, objectKey, mimeType, sha256 }) {
    const filePath = resolveSafeLocalPath(objectKey);
    let stat;
    try {
      stat = await fsp.stat(filePath);
    } catch (_) {
      return res.status(404).json({ status: 'error', error: 'Archivo multimedia no encontrado o expirado' });
    }

    const totalSize = stat.size;
    const etag = `"story-${(sha256 || '').slice(0, 16)}-${totalSize}"`;
    res.set('ETag', etag);
    res.set('Accept-Ranges', 'bytes');
    res.set('Cache-Control', 'private, max-age=3600, no-transform');
    res.set('Content-Type', mimeType || 'application/octet-stream');

    if (req.headers['if-none-match'] === etag) {
      return res.status(304).end();
    }

    const rangeHeader = req.headers.range;
    if (rangeHeader && /^bytes=\d*-\d*$/.test(rangeHeader.trim())) {
      const [startStr, endStr] = rangeHeader.trim().replace(/^bytes=/, '').split('-');
      let start = startStr ? Number.parseInt(startStr, 10) : 0;
      let end = endStr ? Number.parseInt(endStr, 10) : totalSize - 1;

      if (Number.isNaN(start) || start < 0) start = 0;
      if (Number.isNaN(end) || end >= totalSize) end = totalSize - 1;

      if (start >= totalSize || start > end) {
        res.set('Content-Range', `bytes */${totalSize}`);
        return res.status(416).end();
      }

      const chunkSize = end - start + 1;
      res.status(206);
      res.set('Content-Range', `bytes ${start}-${end}/${totalSize}`);
      res.set('Content-Length', String(chunkSize));

      const stream = fs.createReadStream(filePath, { start, end });
      stream.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else res.end();
      });
      return stream.pipe(res);
    }

    res.status(200);
    res.set('Content-Length', String(totalSize));
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.end();
    });
    return stream.pipe(res);
  }

  return {
    activeDriver: useS3 ? 's3' : 'local',
    baseStorageDir,
    resolveSafeLocalPath,
    putObject,
    deleteObject,
    streamLocalObject,
  };
}

module.exports = {
  detectMagicMime,
  parseMp4DurationMs,
  inspectAndProcessMedia,
  createStoriesStorage,
};
