const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const sharp = require('sharp');

const { createPool, getDatabaseUrl } = require('../src/db');
const configureCustomerAuth = require('../customer_auth_api');
const configureStoriesApi = require('../stories_api');

function assertIsolatedTestDatabase() {
  const dbUrl = getDatabaseUrl();
  assert.ok(dbUrl, 'TEST_DATABASE_URL debe estar configurada');
  const host = new URL(dbUrl).hostname;
  if (host.includes('ep-winter-darkness') || host.includes('ep-round-lake')) {
    throw new Error(`ABORTADO: Intento de conectar pruebas de historias a BD de producción (${host})`);
  }
  assert.ok(
    host.includes('ep-shiny-bonus') || host === 'localhost' || host === '127.0.0.1',
    `Host de pruebas inesperado: ${host}`
  );
}

/**
 * Construye un contenedor ISO BMFF MP4 sintético válido con cajas ftyp + moov(mvhd) + mdat
 * para probar detección magic-byte, cálculo real de duración en servidor y HTTP 206 Range.
 */
function buildSyntheticMp4Buffer(durationSeconds) {
  const ftyp = Buffer.alloc(20, 0);
  ftyp.writeUInt32BE(20, 0);
  ftyp.write('ftyp', 4, 'ascii');
  ftyp.write('isom', 8, 'ascii');
  ftyp.writeUInt32BE(512, 12);
  ftyp.write('mp41', 16, 'ascii');

  const mvhd = Buffer.alloc(108, 0);
  mvhd.writeUInt32BE(108, 0);
  mvhd.write('mvhd', 4, 'ascii');
  mvhd.writeUInt8(0, 8); // version 0
  mvhd.writeUInt32BE(1000, 8 + 12); // timescale = 1000 ticks/s
  mvhd.writeUInt32BE(Math.round(durationSeconds * 1000), 8 + 16); // duration

  const moov = Buffer.alloc(8 + mvhd.length, 0);
  moov.writeUInt32BE(8 + mvhd.length, 0);
  moov.write('moov', 4, 'ascii');
  mvhd.copy(moov, 8);

  const mdatPayload = Buffer.alloc(256, 0x42);
  const mdat = Buffer.alloc(8 + mdatPayload.length, 0);
  mdat.writeUInt32BE(8 + mdatPayload.length, 0);
  mdat.write('mdat', 4, 'ascii');
  mdatPayload.copy(mdat, 8);

  return Buffer.concat([ftyp, moov, mdat]);
}

test('Módulo de Historias (DISTRIC HOUSE): flujo integral E2E en entorno aislado de pruebas', async (t) => {
  assertIsolatedTestDatabase();

  const pool = createPool({ max: 3 });
  const tempStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'distric-stories-test-'));
  const TEST_JWT_SECRET = 'test-jwt-secret-distric-stories-2026';

  const app = express();
  app.use(express.json({ limit: '2mb' }));

  const authenticateAdminToken = (req, res, next) => {
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ')) {
      return res.status(401).json({ status: 'error', error: 'No autorizado' });
    }
    try {
      req.user = jwt.verify(auth.slice(7), TEST_JWT_SECRET);
      return next();
    } catch (_) {
      return res.status(401).json({ status: 'error', error: 'Token inválido' });
    }
  };

  const { authenticateCustomerToken, optionalCustomerAuth } = configureCustomerAuth(app, {
    pool,
    JWT_SECRET: TEST_JWT_SECRET,
    authenticateAdminToken,
    requirePhoneOtp: false,
  });

  const storiesController = configureStoriesApi(app, {
    pool,
    JWT_SECRET: TEST_JWT_SECRET,
    authenticateCustomerToken,
    optionalCustomerAuth,
    authenticateAdminToken,
    storageOptions: {
      driver: 'local',
      storageDir: tempStorageDir,
    },
    enableCleanupTimer: false,
  });

  const suffix = `${Date.now().toString().slice(-5)}${Math.floor(10 + Math.random() * 89)}`;
  const phoneAuthor = `31888${suffix.slice(0, 5)}`;
  const phoneViewer = `31999${suffix.slice(0, 5)}`;

  let authorToken = '';
  let authorId = null;
  let viewerToken = '';
  let viewerId = null;
  let adminUserId = null;
  let adminToken = '';

  let photoStoryId = '';
  let photoMediaId = '';
  let videoStoryId = '';
  let videoMediaId = '';

  try {
    // Verificar tablas requeridas en BD de pruebas
    await t.test('1. Esquema PostgreSQL del módulo de historias existe sin columnas binarias', async () => {
      const { rows } = await pool.query(`
        SELECT table_name, data_type
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name IN (
            'appmobile_story_media',
            'appmobile_stories',
            'appmobile_story_views',
            'appmobile_story_reactions',
            'appmobile_story_reports'
          )
      `);
      const tables = new Set(rows.map((r) => r.table_name));
      assert.ok(tables.has('appmobile_story_media'));
      assert.ok(tables.has('appmobile_stories'));
      assert.ok(tables.has('appmobile_story_views'));
      assert.ok(tables.has('appmobile_story_reactions'));
      assert.ok(tables.has('appmobile_story_reports'));
      // Garantizar que NO hay columnas bytea en ninguna tabla de historias
      assert.equal(rows.some((r) => r.data_type === 'bytea'), false);
    });

    await t.test('2. Configuración pública de límites e Instagram @distritobgvup', async () => {
      const res = await request(app).get('/api/pedidos/stories/config');
      assert.equal(res.status, 200);
      assert.equal(res.body.status, 'ok');
      assert.equal(res.body.config.instagram_mention, '@distritobgvup');
      assert.equal(res.body.config.story_ttl_hours, 24);
      assert.ok(Array.isArray(res.body.config.allowed_emojis));
    });

    await t.test('3. Preparar cuentas de prueba (Autor, Espectador y Admin) y validar protección 401', async () => {
      const regA = await request(app).post('/api/pedidos/customer/register').send({
        name: 'Autor Historia Test',
        phone: phoneAuthor,
        password: 'Password123!',
      });
      assert.equal(regA.status, 201);
      authorToken = regA.body.token;
      authorId = regA.body.customer.id;

      const regB = await request(app).post('/api/pedidos/customer/register').send({
        name: 'Espectador Historia Test',
        phone: phoneViewer,
        password: 'Password123!',
      });
      assert.equal(regB.status, 201);
      viewerToken = regB.body.token;
      viewerId = regB.body.customer.id;

      const admRes = await pool.query("SELECT id, role FROM pedidos_app_users WHERE role <> 'Domiciliario' LIMIT 1");
      adminUserId = admRes.rows[0]?.id || 1;
      adminToken = jwt.sign({ id: adminUserId, role: admRes.rows[0]?.role || 'Superadmin' }, TEST_JWT_SECRET, {
        expiresIn: '1h',
      });

      const unauth = await request(app)
        .post('/api/pedidos/stories')
        .set('Content-Type', 'application/octet-stream')
        .send(Buffer.from('fake'));
      assert.equal(unauth.status, 401);
    });

    await t.test('4. Validación de seguridad de archivos: rechaza ejecutables/texto disfrazados', async () => {
      const fakeExe = Buffer.from('MZ-fake-binary-disguised-as-jpeg-content-1234567890');
      const res = await request(app)
        .post('/api/pedidos/stories')
        .set('Authorization', `Bearer ${authorToken}`)
        .set('Content-Type', 'application/octet-stream')
        .send(fakeExe);

      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'UNSUPPORTED_MEDIA_FORMAT');
    });

    await t.test('5. Publicación de fotografía real + optimización WebP + idempotencia ante reintentos', async () => {
      const jpegBuffer = await sharp({
        create: { width: 800, height: 1200, channels: 3, background: { r: 210, g: 35, b: 42 } },
      })
        .jpeg({ quality: 90 })
        .toBuffer();

      const idemKey = `idem-photo-${crypto.randomUUID()}`;
      const createRes = await request(app)
        .post('/api/pedidos/stories')
        .set('Authorization', `Bearer ${authorToken}`)
        .set('Content-Type', 'application/octet-stream')
        .set('X-Story-Caption', encodeURIComponent('Probando hamburguesa brutal en Distric!'))
        .set('X-Idempotency-Key', idemKey)
        .send(jpegBuffer);

      assert.equal(createRes.status, 201);
      assert.equal(createRes.body.story.media_type, 'image');
      assert.equal(createRes.body.story.mime_type, 'image/webp');
      assert.equal(createRes.body.story.caption, 'Probando hamburguesa brutal en Distric!');
      photoStoryId = createRes.body.story.id;
      photoMediaId = createRes.body.story.media_id;

      // Reintento con la misma llave de idempotencia NO duplica historia
      const retryRes = await request(app)
        .post('/api/pedidos/stories')
        .set('Authorization', `Bearer ${authorToken}`)
        .set('Content-Type', 'application/octet-stream')
        .set('X-Idempotency-Key', idemKey)
        .send(jpegBuffer);

      assert.equal(retryRes.status, 200);
      assert.equal(retryRes.body.deduplicated, true);
      assert.equal(retryRes.body.story.id, photoStoryId);
    });

    await t.test('6. Publicación de video MP4 <=30s, rechazo >30s y streaming HTTP 206 Partial Content', async () => {
      // Video de 45s debe ser rechazado en servidor (máximo 30s)
      const longMp4 = buildSyntheticMp4Buffer(45);
      const rejectRes = await request(app)
        .post('/api/pedidos/stories')
        .set('Authorization', `Bearer ${authorToken}`)
        .set('Content-Type', 'application/octet-stream')
        .send(longMp4);

      assert.equal(rejectRes.status, 400);
      assert.equal(rejectRes.body.code, 'VIDEO_TOO_LONG');

      // Video válido de 12s
      const validMp4 = buildSyntheticMp4Buffer(12);
      const okRes = await request(app)
        .post('/api/pedidos/stories')
        .set('Authorization', `Bearer ${authorToken}`)
        .set('Content-Type', 'application/octet-stream')
        .set('X-Story-Caption', encodeURIComponent('Video desde el local'))
        .send(validMp4);

      assert.equal(okRes.status, 201);
      assert.equal(okRes.body.story.media_type, 'video');
      assert.equal(okRes.body.story.duration_ms, 12000);
      videoStoryId = okRes.body.story.id;
      videoMediaId = okRes.body.story.media_id;

      // Verificar HTTP 206 Partial Content para reproducción nativa Android/iOS
      const rangeRes = await request(app)
        .get(`/api/pedidos/stories/media/${videoMediaId}`)
        .set('Range', 'bytes=0-63');

      assert.equal(rangeRes.status, 206);
      assert.match(String(rangeRes.headers['content-range']), /^bytes 0-63\/\d+$/);
      assert.equal(rangeRes.body.length, 64);
    });

    await t.test('7. Bandeja comunitaria, indicador has_unseen, visualizaciones deduplicadas y reacciones', async () => {
      // Para el espectador, el grupo del autor debe aparecer con has_unseen = true
      const trayBefore = await request(app)
        .get('/api/pedidos/stories')
        .set('Authorization', `Bearer ${viewerToken}`);

      assert.equal(trayBefore.status, 200);
      const authorGroup = trayBefore.body.groups.find((g) => g.author.id === authorId);
      assert.ok(authorGroup, 'El grupo del autor debe aparecer en la bandeja comunitaria');
      assert.equal(authorGroup.has_unseen, true);
      assert.equal(authorGroup.stories.length, 2);

      // Registrar visualización dos veces seguidas -> views_count solo sube a 1
      const v1 = await request(app)
        .post(`/api/pedidos/stories/${photoStoryId}/view`)
        .set('Authorization', `Bearer ${viewerToken}`);
      assert.equal(v1.status, 200);
      assert.equal(v1.body.views_count, 1);

      const v2 = await request(app)
        .post(`/api/pedidos/stories/${photoStoryId}/view`)
        .set('Authorization', `Bearer ${viewerToken}`);
      assert.equal(v2.status, 200);
      assert.equal(v2.body.views_count, 1);

      // Reaccionar con emoji permitido y actualizar reacción
      const r1 = await request(app)
        .put(`/api/pedidos/stories/${photoStoryId}/reaction`)
        .set('Authorization', `Bearer ${viewerToken}`)
        .send({ emoji: '🔥' });
      assert.equal(r1.status, 200);
      assert.equal(r1.body.my_reaction, '🔥');
      assert.equal(r1.body.reactions_count, 1);

      const r2 = await request(app)
        .put(`/api/pedidos/stories/${photoStoryId}/reaction`)
        .set('Authorization', `Bearer ${viewerToken}`)
        .send({ emoji: '🍔' });
      assert.equal(r2.status, 200);
      assert.equal(r2.body.my_reaction, '🍔');
      assert.equal(r2.body.reactions_count, 1);

      // Usuario ajeno NO puede consultar la lista privada de visualizaciones del propietario
      const forbiddenViewers = await request(app)
        .get(`/api/pedidos/stories/${photoStoryId}/viewers`)
        .set('Authorization', `Bearer ${viewerToken}`);
      assert.equal(forbiddenViewers.status, 403);
      assert.equal(forbiddenViewers.body.code, 'NOT_STORY_OWNER');

      // El propietario SÍ consulta quién vio su historia y qué reaccionó
      const ownerViewers = await request(app)
        .get(`/api/pedidos/stories/${photoStoryId}/viewers`)
        .set('Authorization', `Bearer ${authorToken}`);
      assert.equal(ownerViewers.status, 200);
      assert.equal(ownerViewers.body.views_count, 1);
      assert.equal(ownerViewers.body.viewers.length, 1);
      assert.equal(ownerViewers.body.viewers[0].id, viewerId);
      assert.equal(ownerViewers.body.viewers[0].reaction, '🍔');

      // Eliminar reacción propia
      const delReact = await request(app)
        .delete(`/api/pedidos/stories/${photoStoryId}/reaction`)
        .set('Authorization', `Bearer ${viewerToken}`);
      assert.equal(delReact.status, 200);
      assert.equal(delReact.body.reactions_count, 0);
    });

    await t.test('8. Reportes, moderación administrativa y permisos de eliminación', async () => {
      // Espectador reporta historia
      const repRes = await request(app)
        .post(`/api/pedidos/stories/${photoStoryId}/report`)
        .set('Authorization', `Bearer ${viewerToken}`)
        .send({ reason: 'spam', details: 'Prueba automatizada de reporte' });
      assert.equal(repRes.status, 200);

      // Espectador intenta borrar historia ajena -> 403
      const badDelete = await request(app)
        .delete(`/api/pedidos/stories/${photoStoryId}`)
        .set('Authorization', `Bearer ${viewerToken}`);
      assert.equal(badDelete.status, 403);

      // Admin consulta estadísticas y oculta historia
      const statsRes = await request(app)
        .get('/api/pedidos/admin/stories/stats')
        .set('Authorization', `Bearer ${adminToken}`);
      assert.equal(statsRes.status, 200);
      assert.ok(statsRes.body.stats.active_stories >= 2);

      const hideRes = await request(app)
        .patch(`/api/pedidos/admin/stories/${photoStoryId}/moderate`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ action: 'hide', reason: 'Revisión moderador' });
      assert.equal(hideRes.status, 200);
      assert.equal(hideRes.body.story_status, 'hidden');

      // Historia oculta ya no aparece al público pero admin puede restaurarla
      const userStoriesHidden = await request(app).get(`/api/pedidos/stories/user/${authorId}`);
      assert.equal(userStoriesHidden.body.stories.some((s) => s.id === photoStoryId), false);

      const restoreRes = await request(app)
        .patch(`/api/pedidos/admin/stories/${photoStoryId}/moderate`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ action: 'restore' });
      assert.equal(restoreRes.status, 200);
      assert.equal(restoreRes.body.story_status, 'active');

      // Propietario elimina su historia de fotografía -> borra archivo físico en Object Storage
      const { rows: mediaBefore } = await pool.query(
        'SELECT object_key FROM appmobile_story_media WHERE id = $1',
        [photoMediaId]
      );
      const photoDiskPath = storiesController.storage.resolveSafeLocalPath(mediaBefore[0].object_key);
      assert.equal(fs.existsSync(photoDiskPath), true);

      const ownDelete = await request(app)
        .delete(`/api/pedidos/stories/${photoStoryId}`)
        .set('Authorization', `Bearer ${authorToken}`);
      assert.equal(ownDelete.status, 200);
      assert.equal(fs.existsSync(photoDiskPath), false);
    });

    await t.test('9. Expiración automática a las 24h en servidor y purga física de archivos vencidos', async () => {
      const { rows: vidMedia } = await pool.query(
        'SELECT object_key FROM appmobile_story_media WHERE id = $1',
        [videoMediaId]
      );
      const videoDiskPath = storiesController.storage.resolveSafeLocalPath(vidMedia[0].object_key);
      assert.equal(fs.existsSync(videoDiskPath), true);

      // Simular que transcurrieron >24 horas en el reloj de PostgreSQL
      await pool.query(
        `UPDATE appmobile_stories
         SET created_at = NOW() - INTERVAL '25 hours',
             expires_at = NOW() - INTERVAL '1 hour'
         WHERE id = $1`,
        [videoStoryId]
      );

      // Sin siquiera correr el worker aún, las consultas excluyen inmediatamente la historia vencida
      const userStoriesAfter = await request(app).get(`/api/pedidos/stories/user/${authorId}`);
      assert.equal(userStoriesAfter.status, 200);
      assert.equal(userStoriesAfter.body.stories.length, 0);

      // Y el endpoint multimedia devuelve 410 Gone
      const expiredMediaRes = await request(app).get(`/api/pedidos/stories/media/${videoMediaId}`);
      assert.equal(expiredMediaRes.status, 410);
      assert.equal(expiredMediaRes.body.code, 'STORY_EXPIRED');

      // Ejecutar purga física de historias expiradas
      const purgeResult = await storiesController.purgeExpiredStories();
      assert.ok(purgeResult.expiredUpdated >= 1);
      assert.ok(purgeResult.mediaPurged >= 1);
      assert.equal(fs.existsSync(videoDiskPath), false);
    });
  } finally {
    storiesController.stopCleanupTimer();
    if (authorId || viewerId) {
      const ids = [authorId, viewerId].filter(Boolean);
      await pool.query('DELETE FROM appmobile_stories WHERE customer_account_id = ANY($1::int[])', [ids]).catch(() => {});
      await pool.query('DELETE FROM appmobile_story_media WHERE owner_account_id = ANY($1::int[])', [ids]).catch(() => {});
      await pool.query('DELETE FROM appmobile_customer_accounts WHERE id = ANY($1::int[])', [ids]).catch(() => {});
    }
    await pool.query('DELETE FROM pedidos_app_customers WHERE phone LIKE $1 OR phone LIKE $2', [
      `%${phoneAuthor}%`,
      `%${phoneViewer}%`,
    ]).catch(() => {});
    fs.rmSync(tempStorageDir, { recursive: true, force: true });
    await pool.end();
  }
});
