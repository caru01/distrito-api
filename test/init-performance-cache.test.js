process.env.ENV_FILE = '.env.test';
process.env.DATABASE_ENV = 'test';
process.env.NODE_ENV = 'test';
process.env.ALLOW_PROD_TESTS = 'true';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const configureHorarios = require('../horarios_api');
const { createPool, getDatabaseUrl } = require('../src/db');
const {
  getCatalogSnapshot,
  buildRenderedInit,
  matchesIfNoneMatch,
  invalidateInitCache,
  createInitInvalidationMiddleware,
  getInitCacheStats,
} = require('../src/init-cache');

let server;
let baseUrl;
let pool;

test.before(async () => {
  const host = new URL(getDatabaseUrl()).hostname;
  assert.match(host, /ep-shiny-bonus/, `Las pruebas deben ejecutarse en Neon Test DB, host actual: ${host}`);
  pool = createPool({ max: 2 });

  const app = express();
  app.use(express.json());
  app.use('/api/pedidos', createInitInvalidationMiddleware());

  const { getHorariosStatus } = configureHorarios(app, pool, (_req, _res, next) => next());

  const productForResponse = (_req, p) => p;
  const settingsForResponse = (_req, s) => s;
  const announcementForResponse = (_req, a) => a;

  app.get('/api/pedidos/init', async (req, res) => {
    const [snapshot, scheduleStatus] = await Promise.all([
      getCatalogSnapshot(pool),
      getHorariosStatus(),
    ]);
    const rendered = buildRenderedInit({
      req,
      snapshot,
      scheduleStatus,
      productForResponse,
      settingsForResponse,
      announcementForResponse,
    });
    res.set('ETag', rendered.etag);
    res.set('Cache-Control', 'private, no-cache');
    if (matchesIfNoneMatch(req.headers['if-none-match'], rendered.etag)) {
      return res.status(304).end();
    }
    res.type('application/json; charset=utf-8');
    return res.status(200).send(rendered.jsonBody);
  });

  // Ruta simulada de mutación administrativa para probar el middleware de invalidación automática
  app.post('/api/pedidos/admin/products', async (req, res) => {
    const { title, price } = req.body;
    const { rows } = await pool.query(
      `INSERT INTO pedidos_app_products (title, description, price, category, status, is_active)
       VALUES ($1, 'Temporal prueba cache', $2, '', 'Activo', TRUE)
       RETURNING id`,
      [title, price]
    );
    res.status(201).json({ status: 'ok', id: rows[0].id });
  });

  await new Promise((resolve) => {
    server = http.createServer(app).listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  if (pool) {
    await pool.end();
  }
});

test('GET /api/pedidos/init devuelve scheduleStatus embebido, ETag y soporta 304 Not Modified', async () => {
  invalidateInitCache({ includeSales: true, includeHorarios: true });

  const r1 = await fetch(`${baseUrl}/api/pedidos/init`);
  assert.equal(r1.status, 200);
  const etag1 = r1.headers.get('etag');
  assert.ok(etag1 && etag1.startsWith('"init-'), `ETag inválido: ${etag1}`);
  assert.match(r1.headers.get('cache-control') || '', /no-cache/);

  const body1 = await r1.json();
  assert.equal(body1.status, 'ok');
  assert.ok(Array.isArray(body1.products));
  assert.ok(Array.isArray(body1.categories));
  assert.ok(body1.scheduleStatus && typeof body1.scheduleStatus.isOpen === 'boolean');

  // Segunda petición condicional con If-None-Match -> 304 sin cuerpo y ultrarrápida
  const t0 = performance.now();
  const r2 = await fetch(`${baseUrl}/api/pedidos/init`, {
    headers: { 'If-None-Match': etag1 },
  });
  const elapsed304 = performance.now() - t0;
  const text304 = await r2.text();

  assert.equal(r2.status, 304);
  assert.equal(text304, '');
  assert.ok(elapsed304 < 50, `304 tardó demasiado: ${elapsed304.toFixed(2)}ms`);
});

test('Middleware de invalidación automática limpia caché al modificar productos administrativos', async () => {
  const initialStats = getInitCacheStats();
  const rBefore = await fetch(`${baseUrl}/api/pedidos/init`);
  assert.equal(rBefore.status, 200);
  const etagBefore = rBefore.headers.get('etag');
  const dataBefore = await rBefore.json();

  const tempTitle = `Test Burger Opt ${Date.now()}`;
  const createRes = await fetch(`${baseUrl}/api/pedidos/admin/products`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: tempTitle, price: 19900 }),
  });
  assert.equal(createRes.status, 201);
  const { id: insertedId } = await createRes.json();

  try {
    const afterStats = getInitCacheStats();
    assert.ok(afterStats.revision > initialStats.revision, 'El middleware debió incrementar la revisión del caché');

    // Petición con el ETag antiguo NO debe devolver 304 tras cambio administrativo
    const rAfter = await fetch(`${baseUrl}/api/pedidos/init`, {
      headers: { 'If-None-Match': etagBefore },
    });
    assert.equal(rAfter.status, 200);
    const etagAfter = rAfter.headers.get('etag');
    assert.notEqual(etagAfter, etagBefore);

    const dataAfter = await rAfter.json();
    assert.equal(dataAfter.products.length, dataBefore.products.length + 1);
    assert.ok(dataAfter.products.some((p) => p.title === tempTitle));
  } finally {
    await pool.query('DELETE FROM pedidos_app_products WHERE id = $1', [insertedId]);
    invalidateInitCache();
  }
});
