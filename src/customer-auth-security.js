const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');

const CUSTOMER_JWT_ISSUER = 'distrito-api';
const CUSTOMER_JWT_AUDIENCE = 'distrito-customer';
const ADMIN_JWT_AUDIENCE = 'distrito-admin';
const CUSTOMER_ACCESS_TOKEN_TTL = process.env.CUSTOMER_ACCESS_TOKEN_TTL || '15m';
const CUSTOMER_REFRESH_TOKEN_DAYS = Math.max(1, Number(process.env.CUSTOMER_REFRESH_TOKEN_DAYS || 30));

const COOKIE_ACCESS = 'dh_customer_access';
const COOKIE_REFRESH = 'dh_customer_refresh';
const COOKIE_CSRF = 'dh_customer_csrf';

function deriveCustomerJwtSecret(adminJwtSecret) {
  if (process.env.CUSTOMER_JWT_SECRET && process.env.CUSTOMER_JWT_SECRET.trim().length >= 32) {
    return process.env.CUSTOMER_JWT_SECRET.trim();
  }
  if (!adminJwtSecret) {
    throw new Error('Se requiere CUSTOMER_JWT_SECRET o JWT_SECRET');
  }
  // Derivación determinística criptográficamente separada de JWT_SECRET del panel admin
  return crypto
    .createHmac('sha256', String(adminJwtSecret))
    .update('distric-house::customer-jwt-secret::v2')
    .digest('hex');
}

function hashSecret(value, pepper = '') {
  return crypto
    .createHmac('sha256', String(pepper || 'distric-house-pepper'))
    .update(String(value || ''))
    .digest('hex');
}

function timingSafeEqualHex(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function generateOpaqueToken(bytes = 48) {
  return crypto.randomBytes(bytes).toString('hex');
}

function generateSessionId() {
  return crypto.randomUUID();
}

function getAllowedGoogleClientIds() {
  const raw = [
    process.env.GOOGLE_CLIENT_IDS,
    process.env.GOOGLE_WEB_CLIENT_ID,
    process.env.GOOGLE_ANDROID_CLIENT_ID,
    process.env.GOOGLE_IOS_CLIENT_ID,
  ]
    .filter(Boolean)
    .join(',');
  return [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))];
}

function createGoogleTokenVerifier(customVerifier = null) {
  if (typeof customVerifier === 'function') {
    return customVerifier;
  }
  const client = new OAuth2Client();
  return async function verifyGoogleIdToken(idToken) {
    const allowedAudiences = getAllowedGoogleClientIds();
    if (!allowedAudiences.length) {
      const err = new Error('Google OAuth no está configurado en el servidor (faltan GOOGLE_WEB_CLIENT_ID / GOOGLE_ANDROID_CLIENT_ID).');
      err.code = 'GOOGLE_OAUTH_NOT_CONFIGURED';
      err.statusCode = 503;
      throw err;
    }

    if (!idToken || typeof idToken !== 'string' || idToken.split('.').length !== 3) {
      const err = new Error('ID Token de Google inválido o malformado.');
      err.code = 'INVALID_GOOGLE_TOKEN';
      err.statusCode = 401;
      throw err;
    }

    let ticket;
    try {
      ticket = await client.verifyIdToken({
        idToken,
        audience: allowedAudiences,
      });
    } catch (verifyErr) {
      const err = new Error('Token de Google inválido, expirado o emitido para otra aplicación.');
      err.code = 'INVALID_GOOGLE_TOKEN';
      err.statusCode = 401;
      err.cause = verifyErr;
      throw err;
    }

    const payload = ticket.getPayload();
    if (!payload) {
      const err = new Error('Payload de Google vacío.');
      err.code = 'INVALID_GOOGLE_TOKEN';
      err.statusCode = 401;
      throw err;
    }

    const validIssuers = ['accounts.google.com', 'https://accounts.google.com'];
    if (!validIssuers.includes(payload.iss)) {
      const err = new Error('Emisor de token Google no autorizado.');
      err.code = 'INVALID_GOOGLE_ISSUER';
      err.statusCode = 401;
      throw err;
    }

    if (!payload.sub || typeof payload.sub !== 'string') {
      const err = new Error('Token de Google sin identificador sub.');
      err.code = 'INVALID_GOOGLE_SUBJECT';
      err.statusCode = 401;
      throw err;
    }

    if (payload.email_verified !== true) {
      const err = new Error('Tu correo de Google no está verificado.');
      err.code = 'GOOGLE_EMAIL_NOT_VERIFIED';
      err.statusCode = 403;
      throw err;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (payload.exp && Number(payload.exp) <= nowSec) {
      const err = new Error('El token de Google ha expirado.');
      err.code = 'EXPIRED_GOOGLE_TOKEN';
      err.statusCode = 401;
      throw err;
    }

    if (!allowedAudiences.includes(payload.aud)) {
      const err = new Error('Audiencia de token Google no autorizada.');
      err.code = 'INVALID_GOOGLE_AUDIENCE';
      err.statusCode = 401;
      throw err;
    }

    return {
      sub: String(payload.sub),
      email: String(payload.email || '').toLowerCase().trim(),
      emailVerified: true,
      name: String(payload.name || '').trim(),
      picture: payload.picture ? String(payload.picture).trim() : null,
      aud: payload.aud,
      iss: payload.iss,
    };
  };
}

function signCustomerAccessToken({ user, sessionId, customerJwtSecret }) {
  return jwt.sign(
    {
      sub: String(user.id),
      id: user.id,
      sid: sessionId,
      role: 'customer',
      type: 'customer_access',
      email: user.email || null,
      name: user.name || '',
      phone: user.phone || null,
    },
    customerJwtSecret,
    {
      issuer: CUSTOMER_JWT_ISSUER,
      audience: CUSTOMER_JWT_AUDIENCE,
      expiresIn: CUSTOMER_ACCESS_TOKEN_TTL,
    }
  );
}

function verifyCustomerAccessToken(token, customerJwtSecret) {
  const payload = jwt.verify(token, customerJwtSecret, {
    issuer: CUSTOMER_JWT_ISSUER,
    audience: CUSTOMER_JWT_AUDIENCE,
  });
  if (!payload || payload.role !== 'customer' || payload.type !== 'customer_access' || !payload.id) {
    const err = new Error('Token de cliente inválido');
    err.code = 'INVALID_CUSTOMER_TOKEN';
    throw err;
  }
  return payload;
}

function setCustomerAuthCookies(res, { accessToken, refreshToken, csrfToken, req }) {
  const isProd = process.env.NODE_ENV === 'production';
  const isHttps = isProd || req.secure || req.headers['x-forwarded-proto'] === 'https';
  const sameSite = isHttps ? 'none' : 'lax';

  res.cookie(COOKIE_ACCESS, accessToken, {
    httpOnly: true,
    secure: isHttps,
    sameSite,
    path: '/',
    maxAge: 15 * 60 * 1000,
  });

  res.cookie(COOKIE_REFRESH, refreshToken, {
    httpOnly: true,
    secure: isHttps,
    sameSite,
    path: '/api/pedidos/customer',
    maxAge: CUSTOMER_REFRESH_TOKEN_DAYS * 24 * 60 * 60 * 1000,
  });

  res.cookie(COOKIE_CSRF, csrfToken, {
    httpOnly: false, // Legible por JS para patrón Double-Submit CSRF
    secure: isHttps,
    sameSite,
    path: '/',
    maxAge: CUSTOMER_REFRESH_TOKEN_DAYS * 24 * 60 * 60 * 1000,
  });
}

function clearCustomerAuthCookies(res, req) {
  const isProd = process.env.NODE_ENV === 'production';
  const isHttps = isProd || req.secure || req.headers['x-forwarded-proto'] === 'https';
  const sameSite = isHttps ? 'none' : 'lax';
  res.clearCookie(COOKIE_ACCESS, { httpOnly: true, secure: isHttps, sameSite, path: '/' });
  res.clearCookie(COOKIE_REFRESH, { httpOnly: true, secure: isHttps, sameSite, path: '/api/pedidos/customer' });
  res.clearCookie(COOKIE_CSRF, { httpOnly: false, secure: isHttps, sameSite, path: '/' });
}

function extractCustomerTokenFromRequest(req) {
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return { token: authHeader.slice(7).trim(), source: 'bearer' };
  }
  if (req.cookies && req.cookies[COOKIE_ACCESS]) {
    return { token: req.cookies[COOKIE_ACCESS], source: 'cookie' };
  }
  return { token: null, source: null };
}

function validateCsrfForCookieAuth(req) {
  const method = String(req.method || 'GET').toUpperCase();
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return true;
  const cookieCsrf = req.cookies && req.cookies[COOKIE_CSRF];
  const headerCsrf = req.headers['x-csrf-token'];
  if (!cookieCsrf || !headerCsrf) return false;
  return timingSafeEqualHex(String(cookieCsrf), String(headerCsrf));
}

function isAllowedCorsOrigin(
  origin,
  {
    isProd = process.env.NODE_ENV === 'production',
    configuredOrigins = [],
    previewOrigins = [],
  } = {}
) {
  if (!origin) return true;
  const normalizedOrigin = String(origin).trim();

  const officialOrigins = [
    'https://distritobg.app',
    'https://www.distritobg.app',
    'https://admin.distritobg.app',
    'https://delivery.distritobg.app',
    'https://distrito-web.vercel.app',
    'https://distrito-admin.vercel.app',
    ...configuredOrigins,
    ...previewOrigins,
  ].filter(Boolean);

  if (officialOrigins.includes(normalizedOrigin)) {
    return true;
  }

  // Subdominios oficiales propios de distritobg.app (HTTPS en producción)
  if (/^https:\/\/(?:[a-zA-Z0-9-]+\.)*distritobg\.app$/.test(normalizedOrigin)) {
    return true;
  }

  // Localhost permitido únicamente en entornos de desarrollo / pruebas
  if (!isProd && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(normalizedOrigin)) {
    return true;
  }

  return false;
}

module.exports = {
  CUSTOMER_JWT_ISSUER,
  CUSTOMER_JWT_AUDIENCE,
  ADMIN_JWT_AUDIENCE,
  CUSTOMER_ACCESS_TOKEN_TTL,
  CUSTOMER_REFRESH_TOKEN_DAYS,
  COOKIE_ACCESS,
  COOKIE_REFRESH,
  COOKIE_CSRF,
  deriveCustomerJwtSecret,
  hashSecret,
  timingSafeEqualHex,
  generateOpaqueToken,
  generateSessionId,
  getAllowedGoogleClientIds,
  createGoogleTokenVerifier,
  signCustomerAccessToken,
  verifyCustomerAccessToken,
  setCustomerAuthCookies,
  clearCustomerAuthCookies,
  extractCustomerTokenFromRequest,
  validateCsrfForCookieAuth,
  isAllowedCorsOrigin,
};
