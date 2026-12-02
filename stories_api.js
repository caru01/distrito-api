const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const { inspectAndProcessMedia, createStoriesStorage } = require('./src/stories-storage');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ALLOWED_EMOJIS = ['🔥', '❤️', '😍', '🍔', '👏', '😂'];
const ALLOWED_REPORT_REASONS = new Set(['spam', 'inappropriate', 'offensive', 'other']);

function getStoriesLimits() {
  const maxImageMb = Math.max(1, Math.min(25, Number(process.env.STORIES_MAX_IMAGE_MB) || 10));
  const maxVideoMb = Math.max(5, Math.min(100, Number(process.env.STORIES_MAX_VIDEO_MB) || 35));
  const maxVideoDurationSec = Math.max(5, Math.min(90, Number(process.env.STORIES_MAX_VIDEO_SECONDS) || 30));
  const storyTtlHours = Math.max(1, Math.min(72, Number(process.env.STORIES_TTL_HOURS) || 24));
  const maxStoriesPerDay = Math.max(1, Math.min(50, Number(process.env.STORIES_MAX_PER_DAY) || 10));

  return {
    maxImageBytes: maxImageMb * 1024 * 1024,
    maxVideoBytes: maxVideoMb * 1024 * 1024,
    maxImageMb,
    maxVideoMb,
    maxVideoDurationSec,
    storyTtlHours,
    maxStoriesPerDay,
    maxCaptionLength: 280,
    allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/quicktime'],
    allowedEmojis: ALLOWED_EMOJIS,
  };
}

function readRawRequestStream(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        const err = new Error('El archivo excede el tamaño máximo permitido por el servidor.');
        err.statusCode = 413;
        err.code = 'PAYLOAD_TOO_LARGE';
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (!aborted) {
        resolve(Buffer.concat(chunks, total));
      }
    });

    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

function parseMultipartBody(rawBuffer, boundary) {
  const boundaryBuf = Buffer.from(`--${boundary}`);
  const fields = {};
  let fileBuffer = null;
  let fileName = '';
  let fileContentType = '';

  let pos = rawBuffer.indexOf(boundaryBuf);
  if (pos === -1) return { fields, fileBuffer };

  while (pos !== -1) {
    pos += boundaryBuf.length;
    if (rawBuffer.slice(pos, pos + 2).toString('ascii') === '--') {
      break; // Final --boundary--
    }
    if (rawBuffer.slice(pos, pos + 2).toString('ascii') === '\r\n') {
      pos += 2;
    }

    const nextBoundary = rawBuffer.indexOf(boundaryBuf, pos);
    if (nextBoundary === -1) break;

    // Quitar el \r\n previo al siguiente boundary
    const partEnd = (rawBuffer[nextBoundary - 2] === 0x0d && rawBuffer[nextBoundary - 1] === 0x0a)
      ? nextBoundary - 2
      : nextBoundary;

    const headerSeparator = rawBuffer.indexOf(Buffer.from('\r\n\r\n'), pos);
    if (headerSeparator !== -1 && headerSeparator < partEnd) {
      const headerText = rawBuffer.slice(pos, headerSeparator).toString('utf8');
      const bodySlice = rawBuffer.slice(headerSeparator + 4, partEnd);

      const nameMatch = /name="([^"]+)"/i.exec(headerText);
      const filenameMatch = /filename="([^"]*)"/i.exec(headerText);
      const ctMatch = /Content-Type:\s*([^\r\n;]+)/i.exec(headerText);

      const fieldName = nameMatch ? nameMatch[1] : '';
      if (filenameMatch) {
        if (!fileBuffer) {
          fileBuffer = bodySlice;
          fileName = filenameMatch[1] || 'upload';
          fileContentType = ctMatch ? ctMatch[1].trim().toLowerCase() : '';
        }
      } else if (fieldName) {
        fields[fieldName] = bodySlice.toString('utf8').trim();
      }
    }

    pos = nextBoundary;
  }

  return { fields, fileBuffer, fileName, fileContentType };
}

async function parseStoryUpload(req, limits) {
  const hardLimit = Math.max(limits.maxImageBytes, limits.maxVideoBytes) + 512 * 1024;
  const contentType = String(req.headers['content-type'] || '').toLowerCase();

  const rawBuffer = await readRawRequestStream(req, hardLimit);
  if (!rawBuffer || rawBuffer.length === 0) {
    const err = new Error('No se recibió ningún archivo multimedia.');
    err.statusCode = 400;
    err.code = 'EMPTY_UPLOAD';
    throw err;
  }

  if (contentType.includes('multipart/form-data')) {
    const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(req.headers['content-type'] || '');
    if (!boundaryMatch) {
      const err = new Error('Solicitud multipart mal formada (falta boundary).');
      err.statusCode = 400;
      throw err;
    }
    const boundary = boundaryMatch[1] || boundaryMatch[2];
    const parsed = parseMultipartBody(rawBuffer, boundary);
    if (!parsed.fileBuffer || parsed.fileBuffer.length === 0) {
      const err = new Error('No se adjuntó ninguna fotografía o video en el formulario.');
      err.statusCode = 400;
      err.code = 'MISSING_FILE';
      throw err;
    }
    return {
      fileBuffer: parsed.fileBuffer,
      caption: parsed.fields.caption || '',
      idempotencyKey: parsed.fields.idempotency_key || String(req.headers['x-idempotency-key'] || '').trim(),
    };
  }

  // Modo stream binario directo (con metadatos en headers seguros)
  let headerCaption = '';
  const rawCaptionHeader = req.headers['x-story-caption'];
  if (typeof rawCaptionHeader === 'string' && rawCaptionHeader.length > 0) {
    try {
      headerCaption = decodeURIComponent(rawCaptionHeader);
    } catch (_) {
      headerCaption = rawCaptionHeader;
    }
  }

  return {
    fileBuffer: rawBuffer,
    caption: headerCaption,
    idempotencyKey: String(req.headers['x-idempotency-key'] || '').trim(),
  };
}

function buildMediaUrl(req, mediaRow) {
  if (mediaRow.public_url) {
    return mediaRow.public_url;
  }
  return `${req.protocol}://${req.get('host')}/api/pedidos/stories/media/${mediaRow.media_id || mediaRow.id}`;
}

module.exports = function configureStoriesApi(
  app,
  {
    pool,
    JWT_SECRET,
    authenticateCustomerToken,
    optionalCustomerAuth,
    authenticateAdminToken,
    storageOptions = {},
    enableCleanupTimer = true,
  }
) {
  if (!pool || !authenticateCustomerToken || !optionalCustomerAuth) {
    throw new Error('configureStoriesApi requiere pool, authenticateCustomerToken y optionalCustomerAuth');
  }

  const storage = createStoriesStorage(storageOptions);
  const isTestEnv = process.env.NODE_ENV === 'test' || process.env.DISABLE_AUTH_RATE_LIMIT === 'true';

  const publishLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: isTestEnv ? 1000 : 12,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      status: 'error',
      code: 'STORY_RATE_LIMIT',
      error: 'Has publicado demasiadas historias recientemente. Espera unos minutos antes de publicar otra.',
    },
  });

  const interactionLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: isTestEnv ? 5000 : 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { status: 'error', error: 'Demasiadas interacciones seguidas. Intenta en un momento.' },
  });

  function formatStoryItem(req, row) {
    return {
      id: row.id,
      author: {
        id: row.customer_account_id,
        name: row.author_name || 'Cliente Distric',
        avatar_url: row.author_avatar_url || null,
      },
      media_id: row.media_id,
      media_type: row.media_type,
      mime_type: row.mime_type,
      media_url: buildMediaUrl(req, row),
      width: row.width || null,
      height: row.height || null,
      duration_ms: row.duration_ms || null,
      caption: row.caption || '',
      views_count: Number(row.views_count) || 0,
      reactions_count: Number(row.reactions_count) || 0,
      seen_by_me: Boolean(row.seen_by_me),
      my_reaction: row.my_reaction || null,
      is_mine: Boolean(row.is_mine),
      created_at: row.created_at,
      expires_at: row.expires_at,
    };
  }

  /**
   * Proceso de expiración y limpieza física de archivos vencidos (>24h) o eliminados.
   */
  async function purgeExpiredStories() {
    let expiredUpdated = 0;
    let mediaPurged = 0;
    try {
      const expRes = await pool.query(`
        UPDATE appmobile_stories
        SET status = 'expired'
        WHERE status = 'active' AND expires_at <= NOW()
      `);
      expiredUpdated = expRes.rowCount || 0;

      const { rows: purgeCandidates } = await pool.query(`
        SELECT m.id, m.storage_driver, m.object_key
        FROM appmobile_story_media m
        WHERE m.storage_status = 'ready'
          AND NOT EXISTS (
            SELECT 1 FROM appmobile_stories s
            WHERE s.media_id = m.id
              AND s.status IN ('active', 'hidden')
              AND s.expires_at > NOW()
          )
        ORDER BY m.created_at ASC
        LIMIT 50
      `);

      for (const media of purgeCandidates) {
        const deleted = await storage.deleteObject({
          storageDriver: media.storage_driver,
          objectKey: media.object_key,
        });
        if (deleted) {
          await pool.query(
            "UPDATE appmobile_story_media SET storage_status = 'deleted', deleted_at = NOW() WHERE id = $1",
            [media.id]
          );
          mediaPurged += 1;
        }
      }
    } catch (err) {
      console.error('[stories_cleanup] Error limpiando historias vencidas:', err.message);
    }
    return { expiredUpdated, mediaPurged };
  }

  let cleanupInterval = null;
  if (enableCleanupTimer) {
    cleanupInterval = setInterval(() => {
      void purgeExpiredStories();
    }, 15 * 60 * 1000);
    if (typeof cleanupInterval.unref === 'function') {
      cleanupInterval.unref();
    }
  }

  // 1. Configuración pública de límites para el cliente móvil
  app.get('/api/pedidos/stories/config', (_req, res) => {
    const limits = getStoriesLimits();
    res.json({
      status: 'ok',
      config: {
        max_image_bytes: limits.maxImageBytes,
        max_video_bytes: limits.maxVideoBytes,
        max_image_mb: limits.maxImageMb,
        max_video_mb: limits.maxVideoMb,
        max_video_duration_seconds: limits.maxVideoDurationSec,
        story_ttl_hours: limits.storyTtlHours,
        max_stories_per_day: limits.maxStoriesPerDay,
        max_caption_length: limits.maxCaptionLength,
        allowed_mime_types: limits.allowedMimeTypes,
        allowed_emojis: limits.allowedEmojis,
        instagram_mention: '@distritobgvup',
      },
    });
  });

  // 2. Consultar bandeja comunitaria de historias activas (vigencia estricta 24h validada con NOW() en PostgreSQL)
  app.get('/api/pedidos/stories', optionalCustomerAuth, async (req, res) => {
    try {
      const viewerId = req.customer ? Number(req.customer.id) : null;
      const limit = Math.max(1, Math.min(60, Number.parseInt(req.query.limit, 10) || 30));
      const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);

      const { rows } = await pool.query(
        `SELECT
           s.id,
           s.customer_account_id,
           s.media_id,
           s.caption,
           s.views_count,
           s.reactions_count,
           s.created_at,
           s.expires_at,
           a.name AS author_name,
           a.avatar_url AS author_avatar_url,
           m.media_type,
           m.mime_type,
           m.public_url,
           m.width,
           m.height,
           m.duration_ms,
           CASE WHEN $1::int IS NOT NULL AND s.customer_account_id = $1 THEN TRUE ELSE FALSE END AS is_mine,
           CASE
             WHEN $1::int IS NOT NULL AND s.customer_account_id = $1 THEN TRUE
             WHEN v.viewer_account_id IS NOT NULL THEN TRUE
             ELSE FALSE
           END AS seen_by_me,
           r.emoji AS my_reaction
         FROM appmobile_stories s
         JOIN appmobile_customer_accounts a ON a.id = s.customer_account_id
         JOIN appmobile_story_media m ON m.id = s.media_id
         LEFT JOIN appmobile_story_views v
           ON v.story_id = s.id AND $1::int IS NOT NULL AND v.viewer_account_id = $1
         LEFT JOIN appmobile_story_reactions r
           ON r.story_id = s.id AND $1::int IS NOT NULL AND r.reactor_account_id = $1
         WHERE s.status = 'active'
           AND s.expires_at > NOW()
           AND a.status = 'Activo'
           AND m.storage_status = 'ready'
         ORDER BY s.created_at ASC`,
        [viewerId]
      );

      // Agrupar historias cronológicamente dentro de cada autor
      const groupsByAuthor = new Map();
      for (const row of rows) {
        const authorId = Number(row.customer_account_id);
        const formatted = formatStoryItem(req, row);
        if (!groupsByAuthor.has(authorId)) {
          groupsByAuthor.set(authorId, {
            author: formatted.author,
            is_mine: formatted.is_mine,
            has_unseen: false,
            latest_at: formatted.created_at,
            stories: [],
          });
        }
        const group = groupsByAuthor.get(authorId);
        group.stories.push(formatted);
        if (!formatted.seen_by_me) {
          group.has_unseen = true;
        }
        if (new Date(formatted.created_at) > new Date(group.latest_at)) {
          group.latest_at = formatted.created_at;
        }
      }

      let myGroup = null;
      const otherGroups = [];
      for (const group of groupsByAuthor.values()) {
        if (viewerId && group.author.id === viewerId) {
          myGroup = group;
        } else {
          otherGroups.push(group);
        }
      }

      // Ordenar comunidad: primero autores con historias nuevas sin ver, luego por última publicación
      otherGroups.sort((a, b) => {
        if (a.has_unseen !== b.has_unseen) return a.has_unseen ? -1 : 1;
        return new Date(b.latest_at).getTime() - new Date(a.latest_at).getTime();
      });

      const paginatedOthers = otherGroups.slice(offset, offset + limit);

      res.json({
        status: 'ok',
        my_stories: myGroup ? myGroup.stories : [],
        groups: paginatedOthers,
        pagination: {
          limit,
          offset,
          total_authors: otherGroups.length,
          has_more: offset + limit < otherGroups.length,
        },
        server_time: new Date().toISOString(),
      });
    } catch (err) {
      console.error('[stories] Error consultando bandeja de historias:', err);
      res.status(500).json({ status: 'error', error: 'No fue posible cargar las historias en este momento.' });
    }
  });

  // 3. Consultar historias activas de un usuario específico
  app.get('/api/pedidos/stories/user/:accountId', optionalCustomerAuth, async (req, res) => {
    try {
      const targetId = Number.parseInt(req.params.accountId, 10);
      if (!Number.isInteger(targetId) || targetId <= 0) {
        return res.status(400).json({ status: 'error', error: 'Identificador de usuario inválido' });
      }
      const viewerId = req.customer ? Number(req.customer.id) : null;

      const { rows } = await pool.query(
        `SELECT
           s.id, s.customer_account_id, s.media_id, s.caption, s.views_count, s.reactions_count,
           s.created_at, s.expires_at,
           a.name AS author_name, a.avatar_url AS author_avatar_url,
           m.media_type, m.mime_type, m.public_url, m.width, m.height, m.duration_ms,
           CASE WHEN $2::int IS NOT NULL AND s.customer_account_id = $2 THEN TRUE ELSE FALSE END AS is_mine,
           CASE
             WHEN $2::int IS NOT NULL AND s.customer_account_id = $2 THEN TRUE
             WHEN v.viewer_account_id IS NOT NULL THEN TRUE
             ELSE FALSE
           END AS seen_by_me,
           r.emoji AS my_reaction
         FROM appmobile_stories s
         JOIN appmobile_customer_accounts a ON a.id = s.customer_account_id
         JOIN appmobile_story_media m ON m.id = s.media_id
         LEFT JOIN appmobile_story_views v
           ON v.story_id = s.id AND $2::int IS NOT NULL AND v.viewer_account_id = $2
         LEFT JOIN appmobile_story_reactions r
           ON r.story_id = s.id AND $2::int IS NOT NULL AND r.reactor_account_id = $2
         WHERE s.customer_account_id = $1
           AND s.status = 'active'
           AND s.expires_at > NOW()
           AND a.status = 'Activo'
           AND m.storage_status = 'ready'
         ORDER BY s.created_at ASC`,
        [targetId, viewerId]
      );

      res.json({
        status: 'ok',
        stories: rows.map((row) => formatStoryItem(req, row)),
      });
    } catch (err) {
      console.error('[stories] Error consultando historias por usuario:', err);
      res.status(500).json({ status: 'error', error: 'No fue posible consultar las historias del usuario.' });
    }
  });

  // 4. Crear nueva historia (foto o video, validación estricta en servidor + idempotencia + Object Storage)
  app.post('/api/pedidos/stories', authenticateCustomerToken, publishLimiter, async (req, res) => {
    const limits = getStoriesLimits();
    const customerId = Number(req.customer.id);
    let storedRef = null;

    try {
      // Verificar límite diario anti-spam antes de procesar
      const dailyCountRes = await pool.query(
        `SELECT COUNT(*)::int AS count
         FROM appmobile_stories
         WHERE customer_account_id = $1
           AND created_at >= NOW() - INTERVAL '24 hours'
           AND status <> 'deleted'`,
        [customerId]
      );
      if ((dailyCountRes.rows[0]?.count || 0) >= limits.maxStoriesPerDay) {
        return res.status(429).json({
          status: 'error',
          code: 'DAILY_STORY_LIMIT_REACHED',
          error: `Has alcanzado el límite máximo de ${limits.maxStoriesPerDay} historias en 24 horas.`,
        });
      }

      const upload = await parseStoryUpload(req, limits);
      const cleanCaption = String(upload.caption || '').trim().slice(0, limits.maxCaptionLength);
      const cleanIdempotencyKey = upload.idempotencyKey
        ? String(upload.idempotencyKey).trim().slice(0, 80)
        : null;

      // Deduplicación si hubo reintento de red con la misma llave de idempotencia
      if (cleanIdempotencyKey) {
        const existing = await pool.query(
          `SELECT s.id, s.customer_account_id, s.media_id, s.caption, s.views_count, s.reactions_count,
                  s.created_at, s.expires_at,
                  a.name AS author_name, a.avatar_url AS author_avatar_url,
                  m.media_type, m.mime_type, m.public_url, m.width, m.height, m.duration_ms
           FROM appmobile_stories s
           JOIN appmobile_customer_accounts a ON a.id = s.customer_account_id
           JOIN appmobile_story_media m ON m.id = s.media_id
           WHERE s.customer_account_id = $1 AND s.idempotency_key = $2 AND s.status = 'active' AND s.expires_at > NOW()
           LIMIT 1`,
          [customerId, cleanIdempotencyKey]
        );
        if (existing.rows.length > 0) {
          return res.status(200).json({
            status: 'ok',
            deduplicated: true,
            story: formatStoryItem(req, { ...existing.rows[0], is_mine: true, seen_by_me: true }),
          });
        }
      }

      const processed = await inspectAndProcessMedia(upload.fileBuffer, limits);
      const mediaId = crypto.randomUUID();
      const storyId = crypto.randomUUID();

      storedRef = await storage.putObject({
        mediaId,
        buffer: processed.buffer,
        mimeType: processed.mimeType,
        ext: processed.ext,
      });

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        await client.query(
          `INSERT INTO appmobile_story_media
             (id, owner_account_id, storage_driver, bucket, object_key, public_url,
              media_type, mime_type, byte_size, width, height, duration_ms, sha256, storage_status, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'ready', NOW())`,
          [
            mediaId,
            customerId,
            storedRef.storageDriver,
            storedRef.bucket,
            storedRef.objectKey,
            storedRef.publicUrl,
            processed.mediaType,
            processed.mimeType,
            processed.byteSize,
            processed.width,
            processed.height,
            processed.durationMs,
            processed.sha256,
          ]
        );

        const storyInsert = await client.query(
          `INSERT INTO appmobile_stories
             (id, customer_account_id, media_id, caption, idempotency_key, status, created_at, expires_at)
           VALUES ($1, $2, $3, $4, $5, 'active', NOW(), NOW() + ($6::int * INTERVAL '1 hour'))
           RETURNING *`,
          [storyId, customerId, mediaId, cleanCaption || null, cleanIdempotencyKey, limits.storyTtlHours]
        );

        const authorRes = await client.query(
          'SELECT name, avatar_url FROM appmobile_customer_accounts WHERE id = $1',
          [customerId]
        );

        await client.query('COMMIT');

        const createdStory = storyInsert.rows[0];
        const author = authorRes.rows[0] || {};

        return res.status(201).json({
          status: 'ok',
          message: 'Historia publicada exitosamente',
          story: formatStoryItem(req, {
            ...createdStory,
            author_name: author.name,
            author_avatar_url: author.avatar_url,
            media_type: processed.mediaType,
            mime_type: processed.mimeType,
            public_url: storedRef.publicUrl,
            width: processed.width,
            height: processed.height,
            duration_ms: processed.durationMs,
            is_mine: true,
            seen_by_me: true,
          }),
        });
      } catch (dbErr) {
        await client.query('ROLLBACK').catch(() => {});
        throw dbErr;
      } finally {
        client.release();
      }
    } catch (err) {
      if (storedRef) {
        await storage.deleteObject({
          storageDriver: storedRef.storageDriver,
          objectKey: storedRef.objectKey,
        }).catch(() => {});
      }
      const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
      if (status >= 500) {
        console.error('[stories] Error publicando historia:', err);
      }
      return res.status(status).json({
        status: 'error',
        code: err.code || 'STORY_UPLOAD_FAILED',
        error: status < 500 ? err.message : 'No fue posible publicar tu historia. Verifica tu conexión e inténtalo de nuevo.',
      });
    }
  });

  // 5. Servir archivo multimedia en modo local-object-store con soporte HTTP 206 Range (streaming fluido de video)
  app.get('/api/pedidos/stories/media/:mediaId', async (req, res) => {
    try {
      const { mediaId } = req.params;
      if (!UUID_RE.test(mediaId)) {
        return res.status(400).json({ status: 'error', error: 'ID multimedia inválido' });
      }

      // Permitir revisión administrativa si viene un JWT de administrador válido
      let isAdminViewer = false;
      const rawAuth = String(req.headers.authorization || '').startsWith('Bearer ')
        ? String(req.headers.authorization).slice(7).trim()
        : String(req.query.admin_token || '').trim();
      if (rawAuth && JWT_SECRET) {
        try {
          const decoded = jwt.verify(rawAuth, JWT_SECRET);
          if (decoded && decoded.id && decoded.role !== 'customer') {
            isAdminViewer = true;
          }
        } catch (_) {}
      }

      const { rows } = await pool.query(
        `SELECT m.id, m.storage_driver, m.object_key, m.public_url, m.mime_type, m.sha256, m.storage_status,
                s.status AS story_status, s.expires_at, a.status AS author_status
         FROM appmobile_story_media m
         LEFT JOIN appmobile_stories s ON s.media_id = m.id
         LEFT JOIN appmobile_customer_accounts a ON a.id = m.owner_account_id
         WHERE m.id = $1
         LIMIT 1`,
        [mediaId]
      );

      if (rows.length === 0 || rows[0].storage_status !== 'ready') {
        return res.status(404).json({ status: 'error', error: 'Contenido no disponible' });
      }

      const media = rows[0];
      const isPubliclyValid =
        media.story_status === 'active' &&
        media.author_status === 'Activo' &&
        media.expires_at &&
        new Date(media.expires_at) > new Date();

      if (!isPubliclyValid && !isAdminViewer) {
        return res.status(410).json({ status: 'error', code: 'STORY_EXPIRED', error: 'Esta historia ya expiró o no está disponible.' });
      }

      if (media.public_url) {
        return res.redirect(302, media.public_url);
      }

      return storage.streamLocalObject({
        req,
        res,
        objectKey: media.object_key,
        mimeType: media.mime_type,
        sha256: media.sha256,
      });
    } catch (err) {
      console.error('[stories] Error sirviendo media:', err.message);
      if (!res.headersSent) {
        res.status(500).json({ status: 'error', error: 'Error al reproducir contenido multimedia' });
      }
    }
  });

  // 6. Registrar visualización (idempotente por usuario + validación estricta de expiración)
  app.post('/api/pedidos/stories/:id/view', authenticateCustomerToken, interactionLimiter, async (req, res) => {
    const storyId = req.params.id;
    if (!UUID_RE.test(storyId)) {
      return res.status(400).json({ status: 'error', error: 'ID de historia inválido' });
    }
    const viewerId = Number(req.customer.id);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const storyRes = await client.query(
        `SELECT id, customer_account_id, views_count
         FROM appmobile_stories
         WHERE id = $1 AND status = 'active' AND expires_at > NOW()
         LIMIT 1`,
        [storyId]
      );
      if (storyRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ status: 'error', code: 'STORY_EXPIRED_OR_NOT_FOUND', error: 'La historia expiró o no existe.' });
      }

      const story = storyRes.rows[0];
      let viewsCount = Number(story.views_count) || 0;

      // El propio autor no infla el contador de visualizaciones de su historia
      if (Number(story.customer_account_id) !== viewerId) {
        const ins = await client.query(
          `INSERT INTO appmobile_story_views (story_id, viewer_account_id, viewed_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (story_id, viewer_account_id) DO NOTHING`,
          [storyId, viewerId]
        );
        if (ins.rowCount > 0) {
          const upd = await client.query(
            'UPDATE appmobile_stories SET views_count = views_count + 1 WHERE id = $1 RETURNING views_count',
            [storyId]
          );
          viewsCount = Number(upd.rows[0]?.views_count) || viewsCount + 1;
        }
      }

      await client.query('COMMIT');
      return res.json({ status: 'ok', views_count: viewsCount });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[stories] Error registrando visualización:', err.message);
      return res.status(500).json({ status: 'error', error: 'No fue posible registrar la visualización' });
    } finally {
      client.release();
    }
  });

  // 7. Reaccionar o cambiar reacción emoji (sin mensajes privados)
  app.put('/api/pedidos/stories/:id/reaction', authenticateCustomerToken, interactionLimiter, async (req, res) => {
    const storyId = req.params.id;
    if (!UUID_RE.test(storyId)) {
      return res.status(400).json({ status: 'error', error: 'ID de historia inválido' });
    }
    const emoji = String(req.body?.emoji || '').trim();
    if (!ALLOWED_EMOJIS.includes(emoji)) {
      return res.status(400).json({ status: 'error', error: 'Reacción no válida.' });
    }
    const reactorId = Number(req.customer.id);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const check = await client.query(
        "SELECT id FROM appmobile_stories WHERE id = $1 AND status = 'active' AND expires_at > NOW() LIMIT 1",
        [storyId]
      );
      if (check.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ status: 'error', code: 'STORY_EXPIRED_OR_NOT_FOUND', error: 'La historia ya expiró o no está disponible.' });
      }

      await client.query(
        `INSERT INTO appmobile_story_reactions (story_id, reactor_account_id, emoji, created_at, updated_at)
         VALUES ($1, $2, $3, NOW(), NOW())
         ON CONFLICT (story_id, reactor_account_id)
         DO UPDATE SET emoji = EXCLUDED.emoji, updated_at = NOW()`,
        [storyId, reactorId, emoji]
      );

      // Registrar también como vista si reaccionó a historia de otro usuario
      await client.query(
        `INSERT INTO appmobile_story_views (story_id, viewer_account_id, viewed_at)
         SELECT $1, $2, NOW()
         FROM appmobile_stories s
         WHERE s.id = $1 AND s.customer_account_id <> $2
         ON CONFLICT (story_id, viewer_account_id) DO NOTHING`,
        [storyId, reactorId]
      );

      const counts = await client.query(
        `UPDATE appmobile_stories
         SET reactions_count = (SELECT COUNT(*)::int FROM appmobile_story_reactions WHERE story_id = $1),
             views_count = (SELECT COUNT(*)::int FROM appmobile_story_views WHERE story_id = $1)
         WHERE id = $1
         RETURNING reactions_count, views_count`,
        [storyId]
      );

      await client.query('COMMIT');
      return res.json({
        status: 'ok',
        my_reaction: emoji,
        reactions_count: Number(counts.rows[0]?.reactions_count) || 1,
        views_count: Number(counts.rows[0]?.views_count) || 0,
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[stories] Error guardando reacción:', err.message);
      return res.status(500).json({ status: 'error', error: 'No fue posible registrar la reacción' });
    } finally {
      client.release();
    }
  });

  // 8. Eliminar reacción propia
  app.delete('/api/pedidos/stories/:id/reaction', authenticateCustomerToken, interactionLimiter, async (req, res) => {
    const storyId = req.params.id;
    if (!UUID_RE.test(storyId)) {
      return res.status(400).json({ status: 'error', error: 'ID de historia inválido' });
    }
    const reactorId = Number(req.customer.id);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'DELETE FROM appmobile_story_reactions WHERE story_id = $1 AND reactor_account_id = $2',
        [storyId, reactorId]
      );
      const upd = await client.query(
        `UPDATE appmobile_stories
         SET reactions_count = (SELECT COUNT(*)::int FROM appmobile_story_reactions WHERE story_id = $1)
         WHERE id = $1
         RETURNING reactions_count`,
        [storyId]
      );
      await client.query('COMMIT');
      return res.json({
        status: 'ok',
        my_reaction: null,
        reactions_count: Number(upd.rows[0]?.reactions_count) || 0,
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      return res.status(500).json({ status: 'error', error: 'No fue posible quitar la reacción' });
    } finally {
      client.release();
    }
  });

  // 9. Consultar visualizaciones y reacciones recibidas (EXCLUSIVO para el propietario de la historia)
  app.get('/api/pedidos/stories/:id/viewers', authenticateCustomerToken, async (req, res) => {
    try {
      const storyId = req.params.id;
      if (!UUID_RE.test(storyId)) {
        return res.status(400).json({ status: 'error', error: 'ID de historia inválido' });
      }
      const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 50));
      const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);

      const storyCheck = await pool.query(
        'SELECT id, customer_account_id, views_count, reactions_count FROM appmobile_stories WHERE id = $1 AND status <> $2 LIMIT 1',
        [storyId, 'deleted']
      );
      if (storyCheck.rows.length === 0) {
        return res.status(404).json({ status: 'error', error: 'Historia no encontrada' });
      }
      if (Number(storyCheck.rows[0].customer_account_id) !== Number(req.customer.id)) {
        return res.status(403).json({
          status: 'error',
          code: 'NOT_STORY_OWNER',
          error: 'Solo el autor puede consultar quién vio su historia.',
        });
      }

      const [viewersRes, breakdownRes] = await Promise.all([
        pool.query(
          `SELECT
             v.viewer_account_id AS id,
             a.name,
             a.avatar_url,
             v.viewed_at,
             r.emoji AS reaction
           FROM appmobile_story_views v
           JOIN appmobile_customer_accounts a ON a.id = v.viewer_account_id
           LEFT JOIN appmobile_story_reactions r
             ON r.story_id = v.story_id AND r.reactor_account_id = v.viewer_account_id
           WHERE v.story_id = $1
           ORDER BY (r.emoji IS NOT NULL) DESC, v.viewed_at DESC
           LIMIT $2 OFFSET $3`,
          [storyId, limit, offset]
        ),
        pool.query(
          `SELECT emoji, COUNT(*)::int AS count
           FROM appmobile_story_reactions
           WHERE story_id = $1
           GROUP BY emoji
           ORDER BY count DESC`,
          [storyId]
        ),
      ]);

      return res.json({
        status: 'ok',
        views_count: Number(storyCheck.rows[0].views_count) || 0,
        reactions_count: Number(storyCheck.rows[0].reactions_count) || 0,
        reactions_breakdown: breakdownRes.rows,
        viewers: viewersRes.rows,
      });
    } catch (err) {
      console.error('[stories] Error consultando visualizaciones propias:', err.message);
      return res.status(500).json({ status: 'error', error: 'No fue posible consultar las visualizaciones.' });
    }
  });

  // 10. Reportar historia inapropiada para moderación administrativa
  app.post('/api/pedidos/stories/:id/report', authenticateCustomerToken, interactionLimiter, async (req, res) => {
    const storyId = req.params.id;
    if (!UUID_RE.test(storyId)) {
      return res.status(400).json({ status: 'error', error: 'ID de historia inválido' });
    }
    const rawReason = String(req.body?.reason || 'inappropriate').trim().toLowerCase();
    const reason = ALLOWED_REPORT_REASONS.has(rawReason) ? rawReason : 'inappropriate';
    const details = String(req.body?.details || '').trim().slice(0, 300);
    const reporterId = Number(req.customer.id);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const storyRes = await client.query(
        "SELECT id, customer_account_id FROM appmobile_stories WHERE id = $1 AND status = 'active' LIMIT 1",
        [storyId]
      );
      if (storyRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ status: 'error', error: 'Historia no encontrada' });
      }
      if (Number(storyRes.rows[0].customer_account_id) === reporterId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ status: 'error', error: 'No puedes reportar tu propia historia.' });
      }

      const ins = await client.query(
        `INSERT INTO appmobile_story_reports (story_id, reporter_account_id, reason, details, status, created_at)
         VALUES ($1, $2, $3, $4, 'pending', NOW())
         ON CONFLICT (story_id, reporter_account_id) DO NOTHING`,
        [storyId, reporterId, reason, details || null]
      );
      if (ins.rowCount > 0) {
        await client.query(
          'UPDATE appmobile_stories SET reports_count = reports_count + 1 WHERE id = $1',
          [storyId]
        );
      }
      await client.query('COMMIT');
      return res.json({ status: 'ok', message: 'Gracias. Nuestro equipo revisará esta publicación.' });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      return res.status(500).json({ status: 'error', error: 'No fue posible enviar el reporte.' });
    } finally {
      client.release();
    }
  });

  // 11. Eliminar historia propia (borrado seguro en BD + eliminación física en Object Storage)
  app.delete('/api/pedidos/stories/:id', authenticateCustomerToken, async (req, res) => {
    const storyId = req.params.id;
    if (!UUID_RE.test(storyId)) {
      return res.status(400).json({ status: 'error', error: 'ID de historia inválido' });
    }
    const requesterId = Number(req.customer.id);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const storyRes = await client.query(
        `SELECT s.id, s.customer_account_id, s.media_id, m.storage_driver, m.object_key
         FROM appmobile_stories s
         JOIN appmobile_story_media m ON m.id = s.media_id
         WHERE s.id = $1 AND s.status <> 'deleted'
         FOR UPDATE`,
        [storyId]
      );
      if (storyRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ status: 'error', error: 'Historia no encontrada' });
      }
      const story = storyRes.rows[0];
      if (Number(story.customer_account_id) !== requesterId) {
        await client.query('ROLLBACK');
        return res.status(403).json({ status: 'error', code: 'FORBIDDEN_DELETE', error: 'Solo puedes eliminar tus propias historias.' });
      }

      await client.query("UPDATE appmobile_stories SET status = 'deleted' WHERE id = $1", [storyId]);
      await client.query(
        "UPDATE appmobile_story_media SET storage_status = 'deleted', deleted_at = NOW() WHERE id = $1",
        [story.media_id]
      );
      await client.query('COMMIT');

      await storage.deleteObject({
        storageDriver: story.storage_driver,
        objectKey: story.object_key,
      });

      return res.json({ status: 'ok', message: 'Historia eliminada correctamente.' });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[stories] Error eliminando historia propia:', err.message);
      return res.status(500).json({ status: 'error', error: 'No fue posible eliminar la historia.' });
    } finally {
      client.release();
    }
  });

  // =========================================================================
  // ENDPOINTS ADMINISTRATIVOS DE MODERACIÓN Y ESTADÍSTICAS (distrito-admin)
  // =========================================================================
  if (typeof authenticateAdminToken === 'function') {
    const ensureAdminRole = (req, res, next) => {
      const role = String(req.user?.role || '');
      if (role === 'Domiciliario' || role === 'Repartidor' || role === 'customer') {
        return res.status(403).json({ status: 'error', error: 'Esta cuenta no tiene acceso a moderación administrativa' });
      }
      return next();
    };

    app.get('/api/pedidos/admin/stories/stats', authenticateAdminToken, ensureAdminRole, async (_req, res) => {
      try {
        const { rows } = await pool.query(`
          SELECT
            COUNT(*) FILTER (WHERE status = 'active' AND expires_at > NOW())::int AS active_stories,
            COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '24 hours')::int AS published_last_24h,
            COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days')::int AS published_last_7d,
            COALESCE(SUM(views_count) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days'), 0)::int AS views_last_7d,
            COALESCE(SUM(reactions_count) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days'), 0)::int AS reactions_last_7d,
            COUNT(*) FILTER (WHERE status = 'hidden')::int AS hidden_stories,
            (SELECT COUNT(*)::int FROM appmobile_story_reports WHERE status = 'pending') AS pending_reports
          FROM appmobile_stories
        `);
        res.json({ status: 'ok', stats: rows[0], storage_driver: storage.activeDriver });
      } catch (err) {
        res.status(500).json({ status: 'error', error: 'Error consultando estadísticas de historias' });
      }
    });

    app.get('/api/pedidos/admin/stories', authenticateAdminToken, ensureAdminRole, async (req, res) => {
      try {
        const filterStatus = String(req.query.status || 'all').trim().toLowerCase();
        const reportedOnly = req.query.reported === 'true';
        const search = String(req.query.search || '').trim().toLowerCase();
        const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 40));
        const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);

        const params = [];
        let where = 'WHERE 1=1';

        if (filterStatus === 'active') {
          where += " AND s.status = 'active' AND s.expires_at > NOW()";
        } else if (filterStatus === 'expired') {
          where += " AND (s.status = 'expired' OR (s.status = 'active' AND s.expires_at <= NOW()))";
        } else if (filterStatus === 'hidden' || filterStatus === 'deleted') {
          params.push(filterStatus);
          where += ` AND s.status = $${params.length}`;
        }

        if (reportedOnly) {
          where += ' AND s.reports_count > 0';
        }

        if (search) {
          params.push(`%${search}%`);
          where += ` AND (LOWER(COALESCE(a.name, '')) LIKE $${params.length} OR LOWER(COALESCE(a.email, '')) LIKE $${params.length} OR COALESCE(a.phone, '') LIKE $${params.length} OR LOWER(COALESCE(s.caption, '')) LIKE $${params.length})`;
        }

        params.push(limit, offset);
        const { rows } = await pool.query(
          `SELECT
             s.id, s.customer_account_id, s.media_id, s.caption, s.status,
             CASE WHEN s.status = 'active' AND s.expires_at <= NOW() THEN 'expired' ELSE s.status END AS effective_status,
             s.views_count, s.reactions_count, s.reports_count,
             s.created_at, s.expires_at, s.moderated_at, s.moderation_reason,
             a.name AS author_name, a.email AS author_email, a.phone AS author_phone,
             a.avatar_url AS author_avatar_url, a.status AS author_status,
             m.media_type, m.mime_type, m.byte_size, m.duration_ms, m.public_url, m.storage_status
           FROM appmobile_stories s
           JOIN appmobile_customer_accounts a ON a.id = s.customer_account_id
           JOIN appmobile_story_media m ON m.id = s.media_id
           ${where}
           ORDER BY (s.reports_count > 0 AND s.status = 'active') DESC, s.created_at DESC
           LIMIT $${params.length - 1} OFFSET $${params.length}`,
          params
        );

        const stories = rows.map((r) => ({
          ...r,
          media_url: r.storage_status === 'ready' ? buildMediaUrl(req, r) : null,
        }));

        res.json({ status: 'ok', stories });
      } catch (err) {
        console.error('[admin_stories] Error listando historias:', err.message);
        res.status(500).json({ status: 'error', error: 'Error consultando historias publicadas' });
      }
    });

    app.get('/api/pedidos/admin/stories/reports', authenticateAdminToken, ensureAdminRole, async (req, res) => {
      try {
        const statusFilter = String(req.query.status || 'pending').trim().toLowerCase();
        const params = [];
        let where = 'WHERE 1=1';
        if (statusFilter !== 'all') {
          params.push(statusFilter);
          where += ` AND rp.status = $${params.length}`;
        }
        const { rows } = await pool.query(
          `SELECT
             rp.id, rp.story_id, rp.reason, rp.details, rp.status, rp.created_at, rp.reviewed_at,
             rep.id AS reporter_id, rep.name AS reporter_name, rep.email AS reporter_email,
             s.caption AS story_caption, s.status AS story_status, s.media_id, s.customer_account_id AS author_id,
             aut.name AS author_name, aut.email AS author_email, aut.phone AS author_phone, aut.status AS author_status,
             m.media_type, m.public_url, m.storage_status
           FROM appmobile_story_reports rp
           JOIN appmobile_stories s ON s.id = rp.story_id
           JOIN appmobile_story_media m ON m.id = s.media_id
           JOIN appmobile_customer_accounts aut ON aut.id = s.customer_account_id
           JOIN appmobile_customer_accounts rep ON rep.id = rp.reporter_account_id
           ${where}
           ORDER BY rp.created_at DESC
           LIMIT 100`,
          params
        );
        res.json({
          status: 'ok',
          reports: rows.map((r) => ({
            ...r,
            media_url: r.storage_status === 'ready' ? buildMediaUrl(req, r) : null,
          })),
        });
      } catch (err) {
        res.status(500).json({ status: 'error', error: 'Error consultando reportes de historias' });
      }
    });

    app.patch('/api/pedidos/admin/stories/:id/moderate', authenticateAdminToken, ensureAdminRole, async (req, res) => {
      const storyId = req.params.id;
      if (!UUID_RE.test(storyId)) {
        return res.status(400).json({ status: 'error', error: 'ID de historia inválido' });
      }
      const action = String(req.body?.action || '').trim().toLowerCase();
      const reason = String(req.body?.reason || '').trim().slice(0, 250);
      if (!['hide', 'restore', 'delete'].includes(action)) {
        return res.status(400).json({ status: 'error', error: 'Acción inválida (usa hide, restore o delete).' });
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query(
          `SELECT s.id, s.media_id, s.customer_account_id, m.storage_driver, m.object_key, m.storage_status
           FROM appmobile_stories s
           JOIN appmobile_story_media m ON m.id = s.media_id
           WHERE s.id = $1
           FOR UPDATE`,
          [storyId]
        );
        if (rows.length === 0) {
          await client.query('ROLLBACK');
          return res.status(404).json({ status: 'error', error: 'Historia no encontrada' });
        }
        const story = rows[0];
        const nextStatus = action === 'hide' ? 'hidden' : action === 'restore' ? 'active' : 'deleted';

        await client.query(
          `UPDATE appmobile_stories
           SET status = $1, moderated_by = $2, moderated_at = NOW(), moderation_reason = $3
           WHERE id = $4`,
          [nextStatus, req.user.id, reason || null, storyId]
        );

        if (action === 'delete' && story.storage_status === 'ready') {
          await client.query(
            "UPDATE appmobile_story_media SET storage_status = 'deleted', deleted_at = NOW() WHERE id = $1",
            [story.media_id]
          );
        }

        if (action === 'hide' || action === 'delete') {
          await client.query(
            "UPDATE appmobile_story_reports SET status = 'reviewed', reviewed_by = $1, reviewed_at = NOW() WHERE story_id = $2 AND status = 'pending'",
            [req.user.id, storyId]
          );
        }

        await client.query(
          `INSERT INTO pedidos_app_audit_logs (user_id, module, action, details, ip)
           VALUES ($1, 'Historias', $2, $3, $4)`,
          [
            req.user.id,
            `Moderar Historia (${action})`,
            `Historia ${storyId} (autor #${story.customer_account_id}) -> ${nextStatus}. Motivo: ${reason || 'N/A'}`,
            String(req.ip || '').slice(0, 64),
          ]
        ).catch(() => {});

        await client.query('COMMIT');

        if (action === 'delete' && story.storage_status === 'ready') {
          await storage.deleteObject({
            storageDriver: story.storage_driver,
            objectKey: story.object_key,
          });
        }

        return res.json({ status: 'ok', story_status: nextStatus });
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        return res.status(500).json({ status: 'error', error: 'No fue posible moderar la historia' });
      } finally {
        client.release();
      }
    });

    app.patch('/api/pedidos/admin/stories/reports/:reportId', authenticateAdminToken, ensureAdminRole, async (req, res) => {
      try {
        const reportId = Number.parseInt(req.params.reportId, 10);
        const nextStatus = req.body?.status === 'dismissed' ? 'dismissed' : 'reviewed';
        const { rowCount } = await pool.query(
          'UPDATE appmobile_story_reports SET status = $1, reviewed_by = $2, reviewed_at = NOW() WHERE id = $3',
          [nextStatus, req.user.id, reportId]
        );
        if (!rowCount) return res.status(404).json({ status: 'error', error: 'Reporte no encontrado' });
        return res.json({ status: 'ok', report_status: nextStatus });
      } catch (err) {
        return res.status(500).json({ status: 'error', error: 'No fue posible actualizar el reporte' });
      }
    });

    app.post('/api/pedidos/admin/stories/cleanup', authenticateAdminToken, ensureAdminRole, async (_req, res) => {
      const result = await purgeExpiredStories();
      res.json({ status: 'ok', ...result });
    });
  }

  return {
    purgeExpiredStories,
    storage,
    stopCleanupTimer: () => {
      if (cleanupInterval) clearInterval(cleanupInterval);
    },
  };
};
