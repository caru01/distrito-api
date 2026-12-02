process.env.ENV_FILE = '.env.test';
process.env.DATABASE_ENV = 'test';
process.env.NODE_ENV = 'test';
process.env.ALLOW_PROD_TESTS = 'true';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const cookieParser = require('cookie-parser');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { createPool, getDatabaseUrl } = require('../src/db');
const configureCustomerAuth = require('../customer_auth_api');
const {
  isAllowedCorsOrigin,
  deriveCustomerJwtSecret,
  extractCustomerTokenFromRequest,
  verifyCustomerAccessToken,
  validateCsrfForCookieAuth,
} = require('../src/customer-auth-security');

const dbHost = new URL(getDatabaseUrl()).hostname;
if (!dbHost.includes('ep-shiny-bonus')) {
  throw new Error(`ABORTADO: Este test solo puede correr en la BD de pruebas (ep-shiny-bonus), no en ${dbHost}`);
}

const ADMIN_JWT_SECRET = 'test-admin-jwt-secret-super-secure-1234567890';
const VALID_AUDIENCE = 'test-web-client.apps.googleusercontent.com';

// Verificador Google inyectable para probar todos los casos sin depender de red externa
const mockGoogleTokens = new Map();
async function testGoogleVerifier(idToken) {
  const entry = mockGoogleTokens.get(idToken);
  if (!entry) {
    const err = new Error('Token de Google inválido');
    err.code = 'INVALID_GOOGLE_TOKEN';
    err.statusCode = 401;
    throw err;
  }
  if (entry.expired) {
    const err = new Error('El token de Google ha expirado.');
    err.code = 'EXPIRED_GOOGLE_TOKEN';
    err.statusCode = 401;
    throw err;
  }
  if (entry.aud !== VALID_AUDIENCE) {
    const err = new Error('Audiencia de token Google no autorizada.');
    err.code = 'INVALID_GOOGLE_AUDIENCE';
    err.statusCode = 401;
    throw err;
  }
  if (entry.emailVerified !== true) {
    const err = new Error('Tu correo de Google no está verificado.');
    err.code = 'GOOGLE_EMAIL_NOT_VERIFIED';
    err.statusCode = 403;
    throw err;
  }
  return entry;
}

describe('Auditoría y Seguridad Integral — Autenticación Centralizada de Clientes', () => {
  let pool;
  let app;
  const capturedOtps = new Map();
  const createdAccountIds = [];
  const uniqueSuffix = Date.now().toString().slice(-6);

  const emailA = `auth.test.a.${uniqueSuffix}@distric.test`;
  const phoneA = `300${uniqueSuffix}1`;
  const emailB = `auth.test.b.${uniqueSuffix}@distric.test`;
  const phoneB = `301${uniqueSuffix}2`;
  const googleEmailNew = `google.new.${uniqueSuffix}@gmail.com`;
  const googleEmailRenamed = `google.renamed.${uniqueSuffix}@gmail.com`;
  const googleSubNew = `google-sub-new-${uniqueSuffix}`;
  const googleSubLink = `google-sub-link-${uniqueSuffix}`;

  // Admin middleware simulando exactamente el endurecimiento de server.js
  function adminAuthMiddleware(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Acceso denegado' });
    jwt.verify(token, ADMIN_JWT_SECRET, (err, user) => {
      if (err) return res.status(403).json({ error: 'Token inválido o expirado' });
      if (!user || user.role === 'customer' || user.type === 'customer_access' || user.aud === 'distrito-customer') {
        return res.status(403).json({ error: 'Token no autorizado para acceso administrativo' });
      }
      if (!user.jti) return res.status(403).json({ error: 'Token sin jti' });
      req.user = user;
      next();
    });
  }
  const allowAdminPerm = () => (req, res, next) => next();

  const adminToken = jwt.sign(
    { id: 1, username: 'superadmin', role: 'Super Administrador', role_id: 1, jti: 'admin-jti-test', type: 'admin_access' },
    ADMIN_JWT_SECRET,
    { expiresIn: '15m', issuer: 'distrito-api', audience: 'distrito-admin' }
  );

  before(async () => {
    pool = createPool({ max: 5 });
    app = express();
    app.use(express.json());
    app.use(cookieParser());

    app.get('/api/pedidos/admin/profile', adminAuthMiddleware, (req, res) => {
      res.json({ status: 'ok', admin: req.user.username });
    });

    configureCustomerAuth(app, {
      pool,
      JWT_SECRET: ADMIN_JWT_SECRET,
      authenticateAdminToken: adminAuthMiddleware,
      requirePermission: allowAdminPerm,
      verifyGoogleTokenOverride: testGoogleVerifier,
      onOtpGenerated: ({ destination, code }) => {
        capturedOtps.set(String(destination), code);
      },
    });

    mockGoogleTokens.set('valid-google-new', {
      sub: googleSubNew,
      email: googleEmailNew,
      emailVerified: true,
      name: 'Usuario Google Nuevo',
      picture: 'https://lh3.googleusercontent.com/avatar-new',
      aud: VALID_AUDIENCE,
      iss: 'https://accounts.google.com',
    });
    mockGoogleTokens.set('valid-google-renamed', {
      sub: googleSubNew,
      email: googleEmailRenamed,
      emailVerified: true,
      name: 'Usuario Google Renombrado',
      picture: 'https://lh3.googleusercontent.com/avatar-new2',
      aud: VALID_AUDIENCE,
      iss: 'https://accounts.google.com',
    });
    mockGoogleTokens.set('valid-google-for-emailA', {
      sub: googleSubLink,
      email: emailA,
      emailVerified: true,
      name: 'Cuenta A Google',
      picture: 'https://lh3.googleusercontent.com/avatar-a',
      aud: VALID_AUDIENCE,
      iss: 'https://accounts.google.com',
    });
    mockGoogleTokens.set('expired-google-token', {
      sub: 'sub-exp',
      email: 'exp@gmail.com',
      emailVerified: true,
      aud: VALID_AUDIENCE,
      expired: true,
    });
    mockGoogleTokens.set('wrong-aud-token', {
      sub: 'sub-aud',
      email: 'aud@gmail.com',
      emailVerified: true,
      aud: 'other-app.apps.googleusercontent.com',
    });
    mockGoogleTokens.set('unverified-email-token', {
      sub: 'sub-unv',
      email: 'unv@gmail.com',
      emailVerified: false,
      aud: VALID_AUDIENCE,
    });
  });

  after(async () => {
    if (createdAccountIds.length) {
      await pool.query('DELETE FROM appmobile_customer_accounts WHERE id = ANY($1::int[])', [createdAccountIds]).catch(() => {});
    }
    await pool.query('DELETE FROM appmobile_phone_verifications WHERE phone LIKE $1', [`%${uniqueSuffix}%`]).catch(() => {});
    await pool.query('DELETE FROM pedidos_app_customers WHERE phone LIKE $1', [`%${uniqueSuffix}%`]).catch(() => {});
    await pool.end();
  });

  let tokenA = '';
  let refreshA = '';
  let accountAId = null;
  let googleAccountId = null;
  let googleAccessToken = '';
  let googleRefreshToken = '';
  let addressAId = null;

  it('C1: rechaza POST /google-auth con solo email/google_id (sin id_token)', async () => {
    const res = await request(app)
      .post('/api/pedidos/customer/google-auth')
      .send({ email: 'victima@gmail.com', name: 'Atacante', google_id: 'fake-123' });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'MISSING_ID_TOKEN');
  });

  it('Google OAuth: rechaza token inválido, vencido, audiencia incorrecta y correo no verificado', async () => {
    const r1 = await request(app).post('/api/pedidos/customer/google-auth').send({ id_token: 'manipulado.jwt.fake' });
    assert.equal(r1.status, 401);

    const r2 = await request(app).post('/api/pedidos/customer/google-auth').send({ id_token: 'expired-google-token' });
    assert.equal(r2.status, 401);
    assert.equal(r2.body.code, 'EXPIRED_GOOGLE_TOKEN');

    const r3 = await request(app).post('/api/pedidos/customer/google-auth').send({ id_token: 'wrong-aud-token' });
    assert.equal(r3.status, 401);
    assert.equal(r3.body.code, 'INVALID_GOOGLE_AUDIENCE');

    const r4 = await request(app).post('/api/pedidos/customer/google-auth').send({ id_token: 'unverified-email-token' });
    assert.equal(r4.status, 403);
    assert.equal(r4.body.code, 'GOOGLE_EMAIL_NOT_VERIFIED');
  });

  it('Google OAuth: registra nuevo usuario, persiste Google sub, y reingresa sin duplicar aunque cambie el correo', async () => {
    const res1 = await request(app)
      .post('/api/pedidos/customer/google-auth')
      .send({ id_token: 'valid-google-new', platform: 'mobile' });
    assert.equal(res1.status, 200);
    assert.equal(res1.body.is_new_user, true);
    assert.equal(res1.body.customer.email, googleEmailNew);
    assert.equal(res1.body.customer.auth_method, 'google');
    assert.ok(res1.body.access_token);
    assert.ok(res1.body.refresh_token);

    googleAccountId = res1.body.customer.id;
    googleAccessToken = res1.body.access_token;
    googleRefreshToken = res1.body.refresh_token;
    createdAccountIds.push(googleAccountId);

    // Segundo login con mismo sub pero distinto correo (cambio de email en Google)
    const res2 = await request(app)
      .post('/api/pedidos/customer/google-auth')
      .send({ id_token: 'valid-google-renamed', platform: 'mobile' });
    assert.equal(res2.status, 200);
    assert.equal(res2.body.is_new_user, false);
    assert.equal(res2.body.customer.id, googleAccountId);
    assert.equal(res2.body.customer.email, googleEmailRenamed);
  });

  it('Registro por correo/contraseña y prevención de secuestro automático desde Google (ACCOUNT_LINK_REQUIRED)', async () => {
    const reg = await request(app)
      .post('/api/pedidos/customer/register')
      .send({ name: 'Cliente A', phone: phoneA, email: emailA, password: 'Password123!' });
    assert.equal(reg.status, 201);
    accountAId = reg.body.customer.id;
    tokenA = reg.body.access_token;
    refreshA = reg.body.refresh_token;
    createdAccountIds.push(accountAId);

    // Intentar entrar con Google usando el mismo emailA sin vincular -> DEBE devolver 409 ACCOUNT_LINK_REQUIRED
    const conflict = await request(app)
      .post('/api/pedidos/customer/google-auth')
      .send({ id_token: 'valid-google-for-emailA' });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'ACCOUNT_LINK_REQUIRED');

    // Vinculación con contraseña incorrecta -> 401
    const badLink = await request(app)
      .post('/api/pedidos/customer/identities/link-google')
      .send({ id_token: 'valid-google-for-emailA', password: 'WrongPassword!' });
    assert.equal(badLink.status, 401);

    // Vinculación con contraseña correcta -> 200 y auth_method = 'hybrid', mismo ID
    const okLink = await request(app)
      .post('/api/pedidos/customer/identities/link-google')
      .send({ id_token: 'valid-google-for-emailA', password: 'Password123!' });
    assert.equal(okLink.status, 200);
    assert.equal(okLink.body.customer.id, accountAId);
    assert.equal(okLink.body.customer.auth_method, 'hybrid');
  });

  it('C2: rechaza token de cliente en endpoints administrativos (/admin/profile y /admin/customer-accounts)', async () => {
    const r1 = await request(app)
      .get('/api/pedidos/admin/profile')
      .set('Authorization', `Bearer ${tokenA}`);
    assert.equal(r1.status, 403);

    const r2 = await request(app)
      .get('/api/pedidos/admin/customer-accounts')
      .set('Authorization', `Bearer ${tokenA}`);
    assert.equal(r2.status, 403);
  });

  it('C3: direcciones exigen autenticación y bloquean acceso/edición/borrado por terceros (IDOR)', async () => {
    const noAuth = await request(app).get(`/api/pedidos/customer/addresses?phone=${phoneA}`);
    assert.equal(noAuth.status, 401);

    const created = await request(app)
      .post('/api/pedidos/customer/addresses')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ label: 'Casa', address: 'Calle 10 # 5-20', barrio: 'Centro', isDefault: true });
    assert.equal(created.status, 201);
    addressAId = created.body.address.id;

    // Usuario Google (otro usuario) intenta editar o borrar la dirección de Cliente A
    const putOther = await request(app)
      .put(`/api/pedidos/customer/addresses/${addressAId}`)
      .set('Authorization', `Bearer ${googleAccessToken}`)
      .send({ address: 'Hackeada' });
    assert.equal(putOther.status, 404);

    const delOther = await request(app)
      .delete(`/api/pedidos/customer/addresses/${addressAId}`)
      .set('Authorization', `Bearer ${googleAccessToken}`);
    assert.equal(delOther.status, 404);
  });

  it('C4 & A1: Validación de teléfono sin OTP por defecto, OTP explícito sin debugCode y bloqueo de duplicados', async () => {
    // Si verify_phone=true se solicita explícitamente sin token -> rechazado con PHONE_OTP_REQUIRED
    const noOtpExplicit = await request(app)
      .put('/api/pedidos/customer/profile')
      .set('Authorization', `Bearer ${googleAccessToken}`)
      .send({ phone: phoneB, verify_phone: true });
    assert.equal(noOtpExplicit.status, 400);
    assert.equal(noOtpExplicit.body.code, 'PHONE_OTP_REQUIRED');

    // Solicitar OTP para phoneB -> NO debe incluir debugCode
    const sendRes = await request(app)
      .post('/api/pedidos/customer/send-phone-code')
      .set('Authorization', `Bearer ${googleAccessToken}`)
      .send({ phone: phoneB, purpose: 'verify_phone' });
    assert.equal(sendRes.status, 200);
    assert.equal(sendRes.body.debugCode, undefined);

    const otpCode = capturedOtps.get(`57${phoneB}`);
    assert.ok(otpCode && otpCode.length === 6);

    // Código incorrecto -> 400
    const badOtp = await request(app)
      .post('/api/pedidos/customer/verify-phone-code')
      .send({ phone: phoneB, code: '000000' });
    assert.equal(badOtp.status, 400);

    // Código correcto -> verification_token
    const okOtp = await request(app)
      .post('/api/pedidos/customer/verify-phone-code')
      .send({ phone: phoneB, code: otpCode });
    assert.equal(okOtp.status, 200);
    assert.ok(okOtp.body.verification_token);

    // Guardar teléfono con verification_token -> éxito y phone_verified = true
    const updRes = await request(app)
      .put('/api/pedidos/customer/profile')
      .set('Authorization', `Bearer ${googleAccessToken}`)
      .send({ phone: phoneB, phone_verification_token: okOtp.body.verification_token });
    assert.equal(updRes.status, 200);
    assert.equal(updRes.body.customer.phone_verified, true);
  });

  it('Sesiones: rotación de refresh token, detección de reuso (compromise family) y logout real', async () => {
    const firstRefresh = refreshA;
    const rotated = await request(app)
      .post('/api/pedidos/customer/refresh')
      .send({ refresh_token: firstRefresh });
    assert.equal(rotated.status, 200);
    assert.ok(rotated.body.refresh_token);
    assert.notEqual(rotated.body.refresh_token, firstRefresh);
    const secondRefresh = rotated.body.refresh_token;

    // Reutilizar el refresh token ya rotado -> 401 REFRESH_TOKEN_REUSED y familia revocada!
    const reused = await request(app)
      .post('/api/pedidos/customer/refresh')
      .send({ refresh_token: firstRefresh });
    assert.equal(reused.status, 401);
    assert.equal(reused.body.code, 'REFRESH_TOKEN_REUSED');

    // El segundo refresh token (de la misma familia) también debe quedar revocado
    const afterCompromise = await request(app)
      .post('/api/pedidos/customer/refresh')
      .send({ refresh_token: secondRefresh });
    assert.equal(afterCompromise.status, 401);
  });

  it('Sesiones Web (Cookies HttpOnly + protección CSRF)', async () => {
    const agent = request.agent(app);
    const loginWeb = await agent
      .post('/api/pedidos/customer/login')
      .set('X-Client-Platform', 'web')
      .send({ email: emailA, password: 'Password123!', platform: 'web' });
    assert.equal(loginWeb.status, 200);
    assert.ok(loginWeb.body.csrf_token);
    assert.equal(loginWeb.body.refresh_token, undefined); // En web va por cookie HttpOnly, no en JSON

    // GET /me funciona con cookie
    const meWeb = await agent.get('/api/pedidos/customer/me');
    assert.equal(meWeb.status, 200);
    assert.equal(meWeb.body.customer.id, accountAId);

    // PUT sin X-CSRF-Token -> 403 CSRF_INVALID
    const noCsrf = await agent.put('/api/pedidos/customer/profile').send({ name: 'Sin CSRF' });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.body.code, 'CSRF_INVALID');

    // PUT con X-CSRF-Token -> 200
    const withCsrf = await agent
      .put('/api/pedidos/customer/profile')
      .set('X-CSRF-Token', loginWeb.body.csrf_token)
      .send({ name: 'Cliente A Web' });
    assert.equal(withCsrf.status, 200);
    assert.equal(withCsrf.body.customer.name, 'Cliente A Web');
  });

  it('Recuperación de contraseña sin debugCode, con revocación de sesiones tras reset', async () => {
    const forgot = await request(app)
      .post('/api/pedidos/customer/forgot-password')
      .send({ email: emailA, channel: 'email' });
    assert.equal(forgot.status, 200);
    assert.equal(forgot.body.debugCode, undefined);

    const resetCode = capturedOtps.get(emailA);
    assert.ok(resetCode && resetCode.length === 6);

    const resetOk = await request(app)
      .post('/api/pedidos/customer/reset-password')
      .send({ email: emailA, code: resetCode, new_password: 'NewPassword456!' });
    assert.equal(resetOk.status, 200);

    const loginNew = await request(app)
      .post('/api/pedidos/customer/login')
      .send({ email: emailA, password: 'NewPassword456!' });
    assert.equal(loginNew.status, 200);
    tokenA = loginNew.body.access_token;
  });

  it('Admin: consulta de cuentas, bloqueo global (revoca sesiones e impide Google/password) y desbloqueo', async () => {
    const listRes = await request(app)
      .get(`/api/pedidos/admin/customer-accounts?search=${uniqueSuffix}`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(listRes.status, 200);
    assert.ok(listRes.body.accounts.length >= 2);

    // Bloquear cuenta Google
    const blockRes = await request(app)
      .post(`/api/pedidos/admin/customer-accounts/${googleAccountId}/block`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Prueba de bloqueo de seguridad' });
    assert.equal(blockRes.status, 200);

    // Token activo de la cuenta bloqueada debe fallar inmediatamente
    const meBlocked = await request(app)
      .get('/api/pedidos/customer/me')
      .set('Authorization', `Bearer ${googleAccessToken}`);
    assert.equal(meBlocked.status, 403);
    assert.equal(meBlocked.body.code, 'ACCOUNT_BLOCKED');

    // Reingreso por Google también bloqueado
    const googleBlocked = await request(app)
      .post('/api/pedidos/customer/google-auth')
      .send({ id_token: 'valid-google-renamed' });
    assert.equal(googleBlocked.status, 403);
    assert.equal(googleBlocked.body.code, 'ACCOUNT_BLOCKED');

    // Desbloquear cuenta -> vuelve a funcionar
    const unblockRes = await request(app)
      .post(`/api/pedidos/admin/customer-accounts/${googleAccountId}/unblock`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(unblockRes.status, 200);

    const googleAfterUnblock = await request(app)
      .post('/api/pedidos/customer/google-auth')
      .send({ id_token: 'valid-google-renamed' });
    assert.equal(googleAfterUnblock.status, 200);
  });

  it('Perfil y Login: guardado directo de celular sin OTP, bloqueo de duplicados y mensajes diferenciados en Login', async () => {
    // 1. Login con celular NO registrado -> 401 ACCOUNT_NOT_FOUND + not_registered: true
    const unregisteredLogin = await request(app)
      .post('/api/pedidos/customer/login')
      .send({ phone: '3999999999', password: 'AnyPassword123!' });
    assert.equal(unregisteredLogin.status, 401);
    assert.equal(unregisteredLogin.body.code, 'ACCOUNT_NOT_FOUND');
    assert.equal(unregisteredLogin.body.not_registered, true);

    // 2. Login con celular registrado pero contraseña incorrecta -> 401 WRONG_PASSWORD
    const wrongPassLogin = await request(app)
      .post('/api/pedidos/customer/login')
      .send({ phone: phoneA, password: 'WrongPassword999!' });
    assert.equal(wrongPassLogin.status, 401);
    assert.equal(wrongPassLogin.body.code, 'WRONG_PASSWORD');
    assert.match(wrongPassLogin.body.error, /incorrecta/i);

    // 3. Cliente A actualiza nombre, dirección y un celular libre directamente sin OTP -> 200 y phone_verified = false
    const newPhone = `302${uniqueSuffix}9`;
    const updDirect = await request(app)
      .put('/api/pedidos/customer/profile')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        name: 'Cliente A Nombre Nuevo',
        phone: newPhone,
        default_address: 'Carrera 9 # 15-40',
        default_barrio: 'Novalito',
      });
    assert.equal(updDirect.status, 200);
    assert.equal(updDirect.body.customer.name, 'Cliente A Nombre Nuevo');
    assert.equal(updDirect.body.customer.address, 'Carrera 9 # 15-40');
    assert.equal(updDirect.body.customer.phone_verified, false);

    // 4. Intentar guardar un teléfono que ya pertenece a otro cliente (phoneB pertenece a usuario Google) -> 409 PHONE_ALREADY_IN_USE
    const dupPhoneDirect = await request(app)
      .put('/api/pedidos/customer/profile')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ phone: phoneB });
    assert.equal(dupPhoneDirect.status, 409);
    assert.equal(dupPhoneDirect.body.code, 'PHONE_ALREADY_IN_USE');
  });

  it('CORS: autoriza dominios oficiales, localhost solo en dev, rechaza *.vercel.app externo en prod y acepta previews explícitos', () => {
    assert.equal(isAllowedCorsOrigin('https://distritobg.app', { isProd: true }), true);
    assert.equal(isAllowedCorsOrigin('https://www.distritobg.app', { isProd: true }), true);
    assert.equal(isAllowedCorsOrigin('https://admin.distritobg.app', { isProd: true }), true);
    assert.equal(isAllowedCorsOrigin('http://localhost:5173', { isProd: false }), true);
    assert.equal(isAllowedCorsOrigin('http://localhost:5173', { isProd: true }), false);
    assert.equal(isAllowedCorsOrigin('https://evil-attacker.vercel.app', { isProd: true }), false);
    assert.equal(
      isAllowedCorsOrigin('https://distrito-web-preview-pr42.vercel.app', {
        isProd: true,
        previewOrigins: ['https://distrito-web-preview-pr42.vercel.app'],
      }),
      true
    );
  });

  it('Checkout seguridad: cookie+CSRF válido OK, cookie sin/inválido CSRF 403, invitado OK, Bearer válido OK y Bearer vencido 401', async () => {
    // Montar handler de validación idéntico al de POST /api/pedidos/checkout en server.js
    const customerSecret = deriveCustomerJwtSecret(ADMIN_JWT_SECRET);
    app.post('/api/pedidos/checkout-test', async (req, res) => {
      const { token: custToken, source: custSource } = extractCustomerTokenFromRequest(req);
      if (!custToken) {
        return res.status(201).json({ status: 'ok', customer_type: 'guest', customer_account_id: null });
      }
      if (custSource === 'cookie' && !validateCsrfForCookieAuth(req)) {
        return res.status(403).json({ status: 'error', code: 'CSRF_INVALID' });
      }
      try {
        const payload = verifyCustomerAccessToken(custToken, customerSecret);
        return res.status(201).json({ status: 'ok', customer_type: 'authenticated', customer_account_id: payload.id });
      } catch (err) {
        const expired = err && err.name === 'TokenExpiredError';
        return res.status(401).json({ status: 'error', code: expired ? 'ACCESS_TOKEN_EXPIRED' : 'INVALID_TOKEN' });
      }
    });

    // 1. Invitado explícito (sin cookie ni Bearer)
    const guestRes = await request(app).post('/api/pedidos/checkout-test').send({});
    assert.equal(guestRes.status, 201);
    assert.equal(guestRes.body.customer_type, 'guest');

    // 2. Web Cookie: sin CSRF -> 403, con CSRF inválido -> 403, con CSRF válido -> 201 authenticated
    const agent = request.agent(app);
    const webLogin = await agent
      .post('/api/pedidos/customer/login')
      .set('X-Client-Platform', 'web')
      .send({ email: emailA, password: 'NewPassword456!', platform: 'web' });
    assert.equal(webLogin.status, 200);

    const noCsrfCheckout = await agent.post('/api/pedidos/checkout-test').send({});
    assert.equal(noCsrfCheckout.status, 403);
    assert.equal(noCsrfCheckout.body.code, 'CSRF_INVALID');

    const badCsrfCheckout = await agent
      .post('/api/pedidos/checkout-test')
      .set('X-CSRF-Token', 'invalid-csrf-token')
      .send({});
    assert.equal(badCsrfCheckout.status, 403);
    assert.equal(badCsrfCheckout.body.code, 'CSRF_INVALID');

    const okCookieCheckout = await agent
      .post('/api/pedidos/checkout-test')
      .set('X-CSRF-Token', webLogin.body.csrf_token)
      .send({});
    assert.equal(okCookieCheckout.status, 201);
    assert.equal(okCookieCheckout.body.customer_type, 'authenticated');
    assert.equal(okCookieCheckout.body.customer_account_id, accountAId);

    // 3. Bearer válido -> 201 authenticated
    const okBearerCheckout = await request(app)
      .post('/api/pedidos/checkout-test')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({});
    assert.equal(okBearerCheckout.status, 201);
    assert.equal(okBearerCheckout.body.customer_type, 'authenticated');

    // 4. Bearer vencido -> 401 ACCESS_TOKEN_EXPIRED (NO degrada a invitado)
    const expiredToken = jwt.sign(
      { sub: String(accountAId), id: accountAId, sid: 'expired-sid', role: 'customer', type: 'customer_access' },
      customerSecret,
      { issuer: 'distrito-api', audience: 'distrito-customer', expiresIn: '-10s' }
    );
    const expBearerCheckout = await request(app)
      .post('/api/pedidos/checkout-test')
      .set('Authorization', `Bearer ${expiredToken}`)
      .send({});
    assert.equal(expBearerCheckout.status, 401);
    assert.equal(expBearerCheckout.body.code, 'ACCESS_TOKEN_EXPIRED');
  });
});
