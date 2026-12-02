const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const {
  CUSTOMER_REFRESH_TOKEN_DAYS,
  COOKIE_REFRESH,
  deriveCustomerJwtSecret,
  hashSecret,
  timingSafeEqualHex,
  generateOpaqueToken,
  generateSessionId,
  createGoogleTokenVerifier,
  signCustomerAccessToken,
  verifyCustomerAccessToken,
  setCustomerAuthCookies,
  clearCustomerAuthCookies,
  extractCustomerTokenFromRequest,
  validateCsrfForCookieAuth,
} = require('./src/customer-auth-security');

function normalizePhone(rawPhone) {
  let digits = String(rawPhone || '').replace(/\D/g, '');
  if (digits.length === 10 && digits.startsWith('3')) {
    digits = '57' + digits;
  }
  return digits;
}

function formatCustomerPayload(user, identities = null) {
  const payload = {
    id: user.id,
    name: user.name || '',
    phone: user.phone || '',
    phone_verified: Boolean(user.phone_verified),
    email: user.email || '',
    email_verified: Boolean(user.email_verified),
    avatar_url: user.avatar_url || null,
    address: user.default_address || '',
    barrio: user.default_barrio || '',
    auth_method: user.auth_method || 'password',
    status: user.status || 'Activo',
    created_at: user.created_at || null,
    last_login_at: user.last_login_at || null,
  };
  if (Array.isArray(identities)) {
    payload.identities = identities.map((i) => ({
      provider: i.provider,
      email: i.email || null,
      email_verified: Boolean(i.email_verified),
      created_at: i.created_at,
      last_used_at: i.last_used_at,
    }));
  }
  return payload;
}

module.exports = function configureCustomerAuth(
  app,
  {
    pool,
    JWT_SECRET,
    transporter,
    whatsappClient,
    authenticateAdminToken,
    requirePermission,
    verifyGoogleTokenOverride,
    onOtpGenerated,
    requirePhoneOtp = process.env.REQUIRE_PHONE_OTP === 'true',
  }
) {
  if (!pool || !JWT_SECRET) {
    throw new Error('configureCustomerAuth requiere pool y JWT_SECRET');
  }

  const CUSTOMER_JWT_SECRET = deriveCustomerJwtSecret(JWT_SECRET);
  const verifyGoogleIdToken = createGoogleTokenVerifier(verifyGoogleTokenOverride);

  const isTestEnv = process.env.NODE_ENV === 'test' || process.env.DISABLE_AUTH_RATE_LIMIT === 'true';

  const makeLimiter = (windowMs, max, message) =>
    rateLimit({
      windowMs,
      max: isTestEnv ? 10000 : max,
      standardHeaders: true,
      legacyHeaders: false,
      message: { status: 'error', error: message },
    });

  const customerAuthLimiter = makeLimiter(
    15 * 60 * 1000,
    25,
    'Demasiados intentos de autenticación. Intenta nuevamente en 15 minutos.'
  );
  const otpLimiter = makeLimiter(
    15 * 60 * 1000,
    8,
    'Demasiadas solicitudes de código. Intenta nuevamente en unos minutos.'
  );
  const passwordResetLimiter = makeLimiter(
    15 * 60 * 1000,
    10,
    'Demasiados intentos de recuperación. Intenta nuevamente más tarde.'
  );

  async function dispatchVerificationCode({ destination, channel, code, name }) {
    const isPhone = channel === 'celular';
    if (typeof onOtpGenerated === 'function') {
      try {
        onOtpGenerated({ destination, channel, code, name });
      } catch (_) {}
    }

    if (isPhone) {
      const smsProvider = process.env.SMS_PROVIDER || '';
      const cleanDigits = String(destination || '').replace(/\D/g, '');
      const localNumber = cleanDigits.startsWith('57') ? cleanDigits.slice(2) : cleanDigits;
      const smsText = `Distric House: Tu codigo de verificacion es ${code}. Valido por 10 minutos. No lo compartas.`;

      if (smsProvider === 'hablame' && process.env.HABLAME_API_KEY) {
        try {
          const resp = await fetch('https://api103.hablame.co/api/sms/v3/send/marketing', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              account: process.env.HABLAME_ACCOUNT || '',
              apiKey: process.env.HABLAME_API_KEY,
              token: process.env.HABLAME_TOKEN || '',
            },
            body: JSON.stringify({ toNumber: cleanDigits, sms: smsText, flash: '0', sc: '899991', request_dlvr_rcpt: '0' }),
          });
          if (resp.ok) return { sent: true, medium: 'sms_hablame' };
        } catch (err) {
          console.error('[customer_auth] Error SMS Háblame:', err.message);
        }
      }

      if (smsProvider === 'twilio' && process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
        try {
          const toE164 = `+${cleanDigits.startsWith('57') ? cleanDigits : '57' + localNumber}`;
          const authHeader = Buffer.from(`${process.env.TWILIO_ACCOUNT_SID}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
          const params = new URLSearchParams();
          params.append('To', toE164);
          params.append('From', process.env.TWILIO_PHONE_NUMBER || '');
          params.append('Body', smsText);
          const resp = await fetch(
            `https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`,
            {
              method: 'POST',
              headers: { Authorization: `Basic ${authHeader}`, 'Content-Type': 'application/x-www-form-urlencoded' },
              body: params.toString(),
            }
          );
          if (resp.ok) return { sent: true, medium: 'sms_twilio' };
        } catch (err) {
          console.error('[customer_auth] Error SMS Twilio:', err.message);
        }
      }

      if (whatsappClient && typeof whatsappClient.sendText === 'function') {
        try {
          await whatsappClient.sendText({ to: destination, body: smsText });
          return { sent: true, medium: 'whatsapp' };
        } catch (err) {
          console.warn('[customer_auth] WhatsApp fallback falló:', err.message);
        }
      }
      return { sent: false, medium: 'sms_unconfigured' };
    }

    if (transporter && process.env.EMAIL_USER && destination) {
      try {
        await transporter.sendMail({
          from: `"Distric House" <${process.env.EMAIL_USER}>`,
          to: destination,
          subject: 'Código de verificación - Distric House',
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 480px; margin: auto; padding: 24px; border: 1px solid #eee; border-radius: 12px;">
              <h2 style="color: #8b0000; margin-top: 0;">Distric House</h2>
              <p>Hola ${name || 'Cliente'},</p>
              <p>Tu código de verificación es:</p>
              <div style="background: #f5f5f5; padding: 16px; text-align: center; border-radius: 8px; font-size: 28px; font-weight: bold; letter-spacing: 6px; color: #111;">
                ${code}
              </div>
              <p style="font-size: 13px; color: #666; margin-top: 16px;">Válido por 15 minutos. Si no solicitaste este código, ignora este correo.</p>
            </div>
          `,
        });
        return { sent: true, medium: 'email' };
      } catch (err) {
        console.error('[customer_auth] Error enviando correo:', err.message);
      }
    }
    return { sent: false, medium: 'email_unconfigured' };
  }

  async function syncCustomerWithCrm(client, account) {
    if (!account || !account.phone) return null;
    const formattedPhone = normalizePhone(account.phone);
    if (!formattedPhone || formattedPhone.length < 7) return null;
    const phoneE164 = formattedPhone.startsWith('+') ? formattedPhone : `+${formattedPhone}`;
    try {
      const { rows } = await client.query(
        `INSERT INTO pedidos_app_customers (name, phone, phone_e164, email, address, barrio, avatar_url, status, marketing_opt_in)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'Activo', TRUE)
         ON CONFLICT (phone) DO UPDATE SET
           name = COALESCE(NULLIF(EXCLUDED.name, ''), pedidos_app_customers.name),
           email = COALESCE(NULLIF(EXCLUDED.email, ''), pedidos_app_customers.email),
           address = COALESCE(NULLIF(EXCLUDED.address, ''), pedidos_app_customers.address),
           barrio = COALESCE(NULLIF(EXCLUDED.barrio, ''), pedidos_app_customers.barrio),
           avatar_url = COALESCE(NULLIF(EXCLUDED.avatar_url, ''), pedidos_app_customers.avatar_url),
           updated_at = NOW()
         RETURNING id`,
        [
          account.name || 'Cliente',
          formattedPhone,
          phoneE164,
          account.email || null,
          account.default_address || null,
          account.default_barrio || null,
          account.avatar_url || null,
        ]
      );
      const crmId = rows[0]?.id || null;
      if (crmId && account.id) {
        await client.query(
          'UPDATE appmobile_customer_accounts SET crm_customer_id = $1 WHERE id = $2 AND crm_customer_id IS DISTINCT FROM $1',
          [crmId, account.id]
        );
      }
      return crmId;
    } catch (crmErr) {
      console.warn('[customer_auth] Advertencia sincronizando CRM:', crmErr.message);
      return null;
    }
  }

  async function createCustomerSession(client, { user, req, platform = 'mobile', deviceName = null, familyId = null }) {
    const sessionId = generateSessionId();
    const effectiveFamilyId = familyId || generateSessionId();
    const refreshToken = generateOpaqueToken(48);
    const refreshTokenHash = hashSecret(refreshToken, CUSTOMER_JWT_SECRET);
    const csrfToken = generateOpaqueToken(24);
    const expiresAt = new Date(Date.now() + CUSTOMER_REFRESH_TOKEN_DAYS * 24 * 60 * 60 * 1000);
    const normalizedPlatform = platform === 'web' ? 'web' : 'mobile';
    const userAgent = String(req.headers['user-agent'] || '').slice(0, 500);
    const ipAddress = String(req.ip || req.headers['x-forwarded-for'] || '').split(',')[0].trim().slice(0, 64);

    await client.query(
      `INSERT INTO appmobile_customer_sessions
         (id, customer_account_id, family_id, refresh_token_hash, platform, device_name, user_agent, ip_address, status, expires_at, last_used_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', $9, NOW(), NOW())`,
      [
        sessionId,
        user.id,
        effectiveFamilyId,
        refreshTokenHash,
        normalizedPlatform,
        deviceName ? String(deviceName).slice(0, 150) : null,
        userAgent,
        ipAddress,
        expiresAt,
      ]
    );

    await client.query(
      'UPDATE appmobile_customer_accounts SET last_login_at = NOW(), last_login_platform = $1, updated_at = NOW() WHERE id = $2',
      [normalizedPlatform, user.id]
    );

    const accessToken = signCustomerAccessToken({
      user,
      sessionId,
      customerJwtSecret: CUSTOMER_JWT_SECRET,
    });

    return {
      sessionId,
      familyId: effectiveFamilyId,
      accessToken,
      refreshToken,
      csrfToken,
      expiresAt,
      platform: normalizedPlatform,
    };
  }

  function detectClientPlatform(req) {
    const explicit = String(req.body?.platform || req.headers['x-client-platform'] || '').toLowerCase().trim();
    if (explicit === 'web') return 'web';
    return 'mobile';
  }

  // Middleware estricto de autenticación para clientes (Bearer o Cookie HttpOnly + CSRF)
  async function authenticateCustomerToken(req, res, next) {
    const { token, source } = extractCustomerTokenFromRequest(req);
    if (!token) {
      return res.status(401).json({ status: 'error', code: 'NO_TOKEN', error: 'Token de acceso no proporcionado' });
    }

    if (source === 'cookie' && !validateCsrfForCookieAuth(req)) {
      return res.status(403).json({ status: 'error', code: 'CSRF_INVALID', error: 'Token CSRF inválido o ausente' });
    }

    let payload;
    try {
      payload = verifyCustomerAccessToken(token, CUSTOMER_JWT_SECRET);
    } catch (err) {
      const expired = err.name === 'TokenExpiredError';
      return res.status(401).json({
        status: 'error',
        code: expired ? 'ACCESS_TOKEN_EXPIRED' : 'INVALID_TOKEN',
        error: expired ? 'Tu sesión ha expirado. Renovando acceso...' : 'Token inválido o manipulado',
      });
    }

    try {
      const { rows } = await pool.query(
        `SELECT s.id AS session_id, s.status AS session_status, s.expires_at AS session_expires_at,
                a.id, a.name, a.phone, a.phone_verified, a.email, a.email_verified,
                a.avatar_url, a.default_address, a.default_barrio, a.auth_method, a.status AS account_status
         FROM appmobile_customer_sessions s
         JOIN appmobile_customer_accounts a ON a.id = s.customer_account_id
         WHERE s.id = $1 AND s.customer_account_id = $2
         LIMIT 1`,
        [payload.sid, payload.id]
      );

      if (rows.length === 0) {
        return res.status(401).json({ status: 'error', code: 'SESSION_NOT_FOUND', error: 'Sesión no válida o revocada' });
      }

      const row = rows[0];
      if (row.account_status === 'Bloqueado') {
        return res.status(403).json({ status: 'error', code: 'ACCOUNT_BLOCKED', error: 'Tu cuenta ha sido bloqueada. Contacta con soporte.' });
      }
      if (row.session_status !== 'active' || new Date(row.session_expires_at) <= new Date()) {
        return res.status(401).json({ status: 'error', code: 'SESSION_REVOKED', error: 'Sesión revocada o expirada' });
      }

      req.customer = {
        id: row.id,
        sid: row.session_id,
        role: 'customer',
        email: row.email,
        name: row.name,
        phone: row.phone,
        phone_verified: Boolean(row.phone_verified),
        authSource: source,
      };
      next();
    } catch (dbErr) {
      console.error('[customer_auth] Error validando sesión en DB:', dbErr.message);
      return res.status(503).json({ status: 'error', error: 'No fue posible validar la sesión' });
    }
  }

  // Middleware opcional para endpoints híbridos (ej. pedidos, cupones) que nunca confía en req.body.customer_account_id
  async function optionalCustomerAuth(req, _res, next) {
    req.customer = null;
    const { token, source } = extractCustomerTokenFromRequest(req);
    if (!token) return next();
    if (source === 'cookie' && !validateCsrfForCookieAuth(req)) return next();

    try {
      const payload = verifyCustomerAccessToken(token, CUSTOMER_JWT_SECRET);
      const { rows } = await pool.query(
        `SELECT s.id AS session_id, s.status AS session_status, s.expires_at,
                a.id, a.name, a.phone, a.phone_verified, a.email, a.status AS account_status
         FROM appmobile_customer_sessions s
         JOIN appmobile_customer_accounts a ON a.id = s.customer_account_id
         WHERE s.id = $1 AND s.customer_account_id = $2
         LIMIT 1`,
        [payload.sid, payload.id]
      );
      if (
        rows.length > 0 &&
        rows[0].account_status !== 'Bloqueado' &&
        rows[0].session_status === 'active' &&
        new Date(rows[0].expires_at) > new Date()
      ) {
        req.customer = {
          id: rows[0].id,
          sid: rows[0].session_id,
          role: 'customer',
          email: rows[0].email,
          name: rows[0].name,
          phone: rows[0].phone,
          phone_verified: Boolean(rows[0].phone_verified),
          authSource: source,
        };
      }
    } catch (_) {
      // Token expirado o inválido: continuar como invitado sin lanzar error
    }
    return next();
  }

  // =========================================================================
  // 1. REGISTRO POR CORREO/TELÉFONO Y CONTRASEÑA
  // =========================================================================
  app.post('/api/pedidos/customer/register', customerAuthLimiter, async (req, res) => {
    try {
      const { name, phone, email, password, default_address, default_barrio, verification_token, device_name } = req.body;
      const cleanName = String(name || '').trim();
      const cleanPhone = String(phone || '').trim();
      const rawEmail = String(email || '').toLowerCase().trim();
      const cleanEmail = rawEmail.length > 0 ? rawEmail : null;
      const rawPassword = String(password || '');
      const platform = detectClientPlatform(req);

      if (!cleanName || cleanName.length < 2) {
        return res.status(400).json({ status: 'error', error: 'El nombre completo es requerido' });
      }
      if (!cleanPhone || cleanPhone.replace(/\D/g, '').length < 7) {
        return res.status(400).json({ status: 'error', error: 'Ingresa un número de teléfono válido' });
      }
      if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return res.status(400).json({ status: 'error', error: 'Ingresa un correo electrónico válido o déjalo en blanco' });
      }
      if (!rawPassword || rawPassword.length < 6) {
        return res.status(400).json({ status: 'error', error: 'La contraseña debe tener al menos 6 caracteres' });
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        const formattedPhone = normalizePhone(cleanPhone);
        const cleanPhoneDigits = formattedPhone.slice(-10);

        const existingPhone = await client.query(
          `SELECT id FROM appmobile_customer_accounts
           WHERE phone = $1
              OR (length(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g')) >= 10 AND right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $2)
           LIMIT 1`,
          [formattedPhone, cleanPhoneDigits]
        );
        if (existingPhone.rows.length > 0) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            status: 'error',
            code: 'PHONE_ALREADY_REGISTERED',
            error: 'Este número de teléfono ya tiene una cuenta registrada. Por favor inicia sesión.',
          });
        }

        if (cleanEmail) {
          const existingEmail = await client.query(
            'SELECT id FROM appmobile_customer_accounts WHERE LOWER(email) = $1 LIMIT 1',
            [cleanEmail]
          );
          if (existingEmail.rows.length > 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({
              status: 'error',
              code: 'EMAIL_ALREADY_REGISTERED',
              error: 'Ya existe una cuenta con este correo electrónico.',
            });
          }
        }

        // Comprobar si el teléfono fue verificado por OTP (vía verification_token o verificación reciente)
        let phoneVerified = false;
        if (verification_token) {
          const tokenHash = hashSecret(String(verification_token), CUSTOMER_JWT_SECRET);
          const vRes = await client.query(
            `SELECT id FROM appmobile_phone_verifications
             WHERE verification_token_hash = $1 AND verified = TRUE AND expires_at > NOW()
               AND (phone = $2 OR phone = $3)
             LIMIT 1`,
            [tokenHash, cleanPhoneDigits, formattedPhone]
          );
          if (vRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ status: 'error', code: 'INVALID_PHONE_VERIFICATION', error: 'Token de verificación telefónica inválido o expirado.' });
          }
          phoneVerified = true;
          await client.query('UPDATE appmobile_phone_verifications SET verification_token_hash = NULL WHERE id = $1', [vRes.rows[0].id]);
        } else {
          const recentV = await client.query(
            `SELECT id FROM appmobile_phone_verifications
             WHERE (phone = $1 OR phone = $2) AND verified = TRUE AND created_at > NOW() - INTERVAL '30 minutes'
             ORDER BY id DESC LIMIT 1`,
            [cleanPhoneDigits, formattedPhone]
          );
          if (recentV.rows.length > 0) {
            phoneVerified = true;
          }
        }

        const salt = await bcrypt.genSalt(10);
        const passwordHash = await bcrypt.hash(rawPassword, salt);

        const insertRes = await client.query(
          `INSERT INTO appmobile_customer_accounts
             (name, phone, phone_verified, email, password_hash, default_address, default_barrio,
              email_verified, auth_method, status, last_login_at, last_login_platform, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE, 'password', 'Activo', NOW(), $8, NOW(), NOW())
           RETURNING *`,
          [cleanName, formattedPhone, phoneVerified, cleanEmail, passwordHash, default_address || null, default_barrio || null, platform]
        );
        const newCustomer = insertRes.rows[0];

        await client.query(
          `INSERT INTO appmobile_customer_identities
             (customer_account_id, provider, provider_subject, email, email_verified, display_name, created_at, last_used_at)
           VALUES ($1, 'password', $2, $3, FALSE, $4, NOW(), NOW())
           ON CONFLICT (provider, provider_subject) DO NOTHING`,
          [newCustomer.id, `account:${newCustomer.id}`, cleanEmail, cleanName]
        );

        await syncCustomerWithCrm(client, newCustomer);

        const session = await createCustomerSession(client, {
          user: newCustomer,
          req,
          platform,
          deviceName: device_name,
        });

        await client.query('COMMIT');

        if (platform === 'web') {
          setCustomerAuthCookies(res, {
            accessToken: session.accessToken,
            refreshToken: session.refreshToken,
            csrfToken: session.csrfToken,
            req,
          });
        }

        return res.status(201).json({
          status: 'ok',
          message: 'Cuenta creada exitosamente',
          token: session.accessToken,
          access_token: session.accessToken,
          refresh_token: platform === 'web' ? undefined : session.refreshToken,
          csrf_token: platform === 'web' ? session.csrfToken : undefined,
          session_id: session.sessionId,
          customer: formatCustomerPayload(newCustomer, [{ provider: 'password', email: cleanEmail, email_verified: false }]),
        });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    } catch (error) {
      console.error('[customer_auth] Error en registro:', error);
      return res.status(500).json({ status: 'error', error: 'No fue posible registrar la cuenta. Intenta de nuevo.' });
    }
  });

  // =========================================================================
  // 2. INICIO DE SESIÓN (CORREO O TELÉFONO + CONTRASEÑA)
  // =========================================================================
  app.post('/api/pedidos/customer/login', customerAuthLimiter, async (req, res) => {
    try {
      const identifier = String(req.body.phone || req.body.email || req.body.identifier || '').trim();
      const rawPassword = String(req.body.password || '');
      const platform = detectClientPlatform(req);
      const deviceName = req.body.device_name || null;

      if (!identifier || !rawPassword) {
        return res.status(400).json({ status: 'error', error: 'Ingresa tu correo o teléfono y contraseña' });
      }

      const cleanEmail = identifier.toLowerCase();
      const rawDigits = identifier.replace(/\D/g, '');
      const normalizedDigits = rawDigits.length >= 7 ? normalizePhone(rawDigits) : '';
      const cleanPhone10 = rawDigits.length >= 10 ? rawDigits.slice(-10) : '';

      const { rows } = await pool.query(
        `SELECT * FROM appmobile_customer_accounts
         WHERE LOWER(email) = $1
            OR ($2 <> '' AND phone = $2)
            OR ($3 <> '' AND length(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g')) >= 10 AND right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $3)
         LIMIT 1`,
        [cleanEmail, normalizedDigits, cleanPhone10]
      );

      if (rows.length === 0) {
        const isEmailInput = identifier.includes('@');
        return res.status(401).json({
          status: 'error',
          code: 'ACCOUNT_NOT_FOUND',
          not_registered: true,
          error: isEmailInput
            ? 'Este correo electrónico no está registrado en Distric House. Crea tu cuenta para continuar.'
            : 'Este número de celular no está registrado en Distric House. Crea tu cuenta para continuar.',
        });
      }

      const user = rows[0];
      if (user.status === 'Bloqueado') {
        return res.status(403).json({
          status: 'error',
          code: 'ACCOUNT_BLOCKED',
          error: 'Esta cuenta ha sido bloqueada. Contacta con soporte.',
        });
      }

      if (user.locked_until && new Date(user.locked_until) > new Date()) {
        return res.status(429).json({
          status: 'error',
          code: 'ACCOUNT_TEMPORARILY_LOCKED',
          error: 'Demasiados intentos fallidos. Tu cuenta está temporalmente bloqueada por 15 minutos.',
        });
      }

      if (!user.password_hash) {
        return res.status(401).json({
          status: 'error',
          code: 'USE_GOOGLE_SIGN_IN',
          error: 'Esta cuenta fue creada con Google. Usa "Continuar con Google" o restablece tu contraseña.',
        });
      }

      const valid = await bcrypt.compare(rawPassword, user.password_hash);
      if (!valid) {
        const nextAttempts = (Number(user.failed_login_attempts) || 0) + 1;
        const lockUntil = nextAttempts >= 5 ? new Date(Date.now() + 15 * 60 * 1000) : null;
        await pool.query(
          'UPDATE appmobile_customer_accounts SET failed_login_attempts = $1, locked_until = $2 WHERE id = $3',
          [nextAttempts, lockUntil, user.id]
        );
        return res.status(401).json({
          status: 'error',
          code: 'WRONG_PASSWORD',
          error: 'La contraseña ingresada es incorrecta. Verifica e intenta nuevamente.',
        });
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          'UPDATE appmobile_customer_accounts SET failed_login_attempts = 0, locked_until = NULL WHERE id = $1',
          [user.id]
        );
        const session = await createCustomerSession(client, { user, req, platform, deviceName });
        const { rows: identities } = await client.query(
          'SELECT provider, email, email_verified, created_at, last_used_at FROM appmobile_customer_identities WHERE customer_account_id = $1',
          [user.id]
        );
        await client.query('COMMIT');

        if (platform === 'web') {
          setCustomerAuthCookies(res, {
            accessToken: session.accessToken,
            refreshToken: session.refreshToken,
            csrfToken: session.csrfToken,
            req,
          });
        }

        return res.json({
          status: 'ok',
          message: 'Bienvenido de nuevo a Distric House',
          token: session.accessToken,
          access_token: session.accessToken,
          refresh_token: platform === 'web' ? undefined : session.refreshToken,
          csrf_token: platform === 'web' ? session.csrfToken : undefined,
          session_id: session.sessionId,
          customer: formatCustomerPayload(user, identities),
        });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    } catch (error) {
      console.error('[customer_auth] Error en login:', error);
      return res.status(500).json({ status: 'error', error: 'Error al iniciar sesión. Intenta más tarde.' });
    }
  });

  // =========================================================================
  // 3. AUTENTICACIÓN REAL CON GOOGLE (VALIDACIÓN DE ID TOKEN + SUB INMUTABLE)
  // =========================================================================
  app.post('/api/pedidos/customer/google-auth', customerAuthLimiter, async (req, res) => {
    try {
      const idToken = String(req.body.id_token || req.body.idToken || req.body.credential || '').trim();
      const platform = detectClientPlatform(req);
      const deviceName = req.body.device_name || null;

      if (!idToken) {
        return res.status(400).json({
          status: 'error',
          code: 'MISSING_ID_TOKEN',
          error: 'Se requiere un ID Token oficial de Google para autenticar.',
        });
      }

      let googleUser;
      try {
        googleUser = await verifyGoogleIdToken(idToken);
      } catch (verifyErr) {
        return res.status(verifyErr.statusCode || 401).json({
          status: 'error',
          code: verifyErr.code || 'INVALID_GOOGLE_TOKEN',
          error: verifyErr.message || 'Token de Google inválido.',
        });
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        // 1. Buscar identidad estable por Google sub (inmutable ante cambios de correo)
        const idRes = await client.query(
          `SELECT i.id AS identity_id, a.*
           FROM appmobile_customer_identities i
           JOIN appmobile_customer_accounts a ON a.id = i.customer_account_id
           WHERE i.provider = 'google' AND i.provider_subject = $1
           LIMIT 1`,
          [googleUser.sub]
        );

        let user;
        let isNewUser = false;

        if (idRes.rows.length > 0) {
          user = idRes.rows[0];
          if (user.status === 'Bloqueado') {
            await client.query('ROLLBACK');
            return res.status(403).json({
              status: 'error',
              code: 'ACCOUNT_BLOCKED',
              error: 'Tu cuenta ha sido bloqueada. Contacta con soporte.',
            });
          }

          // Actualizar email/avatar si cambió en Google (sin duplicar cuenta y verificando no colisión)
          let nextEmail = user.email;
          if (googleUser.email && googleUser.email !== String(user.email || '').toLowerCase()) {
            const collision = await client.query(
              'SELECT id FROM appmobile_customer_accounts WHERE LOWER(email) = $1 AND id <> $2 LIMIT 1',
              [googleUser.email, user.id]
            );
            if (collision.rows.length === 0) {
              nextEmail = googleUser.email;
            }
          }

          const upd = await client.query(
            `UPDATE appmobile_customer_accounts
             SET email = $1,
                 email_verified = TRUE,
                 avatar_url = COALESCE(NULLIF($2, ''), avatar_url),
                 updated_at = NOW()
             WHERE id = $3
             RETURNING *`,
            [nextEmail, googleUser.picture || null, user.id]
          );
          user = upd.rows[0];

          await client.query(
            `UPDATE appmobile_customer_identities
             SET email = $1, email_verified = TRUE, display_name = COALESCE(NULLIF($2, ''), display_name),
                 avatar_url = COALESCE(NULLIF($3, ''), avatar_url), last_used_at = NOW()
             WHERE provider = 'google' AND provider_subject = $4`,
            [googleUser.email, googleUser.name, googleUser.picture, googleUser.sub]
          );
        } else {
          // 2. No existe identidad Google: verificar si ya existe una cuenta con ese correo (por otro método)
          const existingByEmail = await client.query(
            'SELECT id, status, auth_method FROM appmobile_customer_accounts WHERE LOWER(email) = $1 LIMIT 1',
            [googleUser.email]
          );

          if (existingByEmail.rows.length > 0) {
            await client.query('ROLLBACK');
            if (existingByEmail.rows[0].status === 'Bloqueado') {
              return res.status(403).json({
                status: 'error',
                code: 'ACCOUNT_BLOCKED',
                error: 'Esta cuenta ha sido bloqueada. Contacta con soporte.',
              });
            }
            return res.status(409).json({
              status: 'error',
              code: 'ACCOUNT_LINK_REQUIRED',
              email: googleUser.email,
              error: 'Ya existe una cuenta registrada con este correo. Inicia sesión con tu contraseña para vincular Google de forma segura.',
            });
          }

          // 3. Crear cuenta nueva limpia con identidad Google
          isNewUser = true;
          const insertRes = await client.query(
            `INSERT INTO appmobile_customer_accounts
               (name, phone, phone_verified, email, password_hash, email_verified, avatar_url,
                auth_method, status, last_login_at, last_login_platform, created_at, updated_at)
             VALUES ($1, NULL, FALSE, $2, NULL, TRUE, $3, 'google', 'Activo', NOW(), $4, NOW(), NOW())
             RETURNING *`,
            [googleUser.name || googleUser.email.split('@')[0] || 'Cliente', googleUser.email, googleUser.picture, platform]
          );
          user = insertRes.rows[0];

          await client.query(
            `INSERT INTO appmobile_customer_identities
               (customer_account_id, provider, provider_subject, email, email_verified, display_name, avatar_url, created_at, last_used_at)
             VALUES ($1, 'google', $2, $3, TRUE, $4, $5, NOW(), NOW())`,
            [user.id, googleUser.sub, googleUser.email, googleUser.name, googleUser.picture]
          );
        }

        const session = await createCustomerSession(client, { user, req, platform, deviceName });
        const { rows: identities } = await client.query(
          'SELECT provider, email, email_verified, created_at, last_used_at FROM appmobile_customer_identities WHERE customer_account_id = $1',
          [user.id]
        );
        await client.query('COMMIT');

        if (platform === 'web') {
          setCustomerAuthCookies(res, {
            accessToken: session.accessToken,
            refreshToken: session.refreshToken,
            csrfToken: session.csrfToken,
            req,
          });
        }

        return res.json({
          status: 'ok',
          message: isNewUser ? 'Cuenta creada exitosamente con Google' : 'Acceso exitoso con Google',
          is_new_user: isNewUser,
          needs_phone: !user.phone || !user.phone_verified,
          needs_address: !user.default_address,
          token: session.accessToken,
          access_token: session.accessToken,
          refresh_token: platform === 'web' ? undefined : session.refreshToken,
          csrf_token: platform === 'web' ? session.csrfToken : undefined,
          session_id: session.sessionId,
          customer: formatCustomerPayload(user, identities),
        });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    } catch (e) {
      console.error('[customer_auth] Error en Google Auth:', e);
      return res.status(500).json({ status: 'error', error: 'Error al autenticar con Google' });
    }
  });

  // =========================================================================
  // 4. VINCULACIÓN EXPLÍCITA Y SEGURA DE IDENTIDAD GOOGLE
  // =========================================================================
  app.post('/api/pedidos/customer/identities/link-google', customerAuthLimiter, async (req, res) => {
    try {
      const idToken = String(req.body.id_token || req.body.idToken || req.body.credential || '').trim();
      const password = String(req.body.password || '');
      const platform = detectClientPlatform(req);
      const deviceName = req.body.device_name || null;

      if (!idToken) {
        return res.status(400).json({ status: 'error', code: 'MISSING_ID_TOKEN', error: 'Se requiere ID Token de Google.' });
      }

      let googleUser;
      try {
        googleUser = await verifyGoogleIdToken(idToken);
      } catch (verifyErr) {
        return res.status(verifyErr.statusCode || 401).json({
          status: 'error',
          code: verifyErr.code || 'INVALID_GOOGLE_TOKEN',
          error: verifyErr.message || 'Token de Google inválido.',
        });
      }

      // Dos caminos seguros: (a) el cliente ya está autenticado con su sesión actual, o (b) demuestra su contraseña actual
      let targetAccount = null;
      const { token } = extractCustomerTokenFromRequest(req);
      if (token) {
        try {
          const payload = verifyCustomerAccessToken(token, CUSTOMER_JWT_SECRET);
          const { rows } = await pool.query('SELECT * FROM appmobile_customer_accounts WHERE id = $1 LIMIT 1', [payload.id]);
          if (rows.length > 0) targetAccount = rows[0];
        } catch (_) {}
      }

      if (!targetAccount) {
        if (!password) {
          return res.status(401).json({
            status: 'error',
            code: 'PASSWORD_REQUIRED',
            error: 'Ingresa tu contraseña actual para confirmar y vincular tu cuenta de Google.',
          });
        }
        const { rows } = await pool.query(
          'SELECT * FROM appmobile_customer_accounts WHERE LOWER(email) = $1 LIMIT 1',
          [googleUser.email]
        );
        if (rows.length === 0 || !rows[0].password_hash) {
          return res.status(401).json({ status: 'error', code: 'INVALID_CREDENTIALS', error: 'No fue posible validar la cuenta existente.' });
        }
        const validPass = await bcrypt.compare(password, rows[0].password_hash);
        if (!validPass) {
          return res.status(401).json({ status: 'error', code: 'INVALID_PASSWORD', error: 'La contraseña ingresada es incorrecta.' });
        }
        targetAccount = rows[0];
      }

      if (targetAccount.status === 'Bloqueado') {
        return res.status(403).json({ status: 'error', code: 'ACCOUNT_BLOCKED', error: 'Tu cuenta está bloqueada.' });
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        // Verificar que ese Google sub no pertenezca a otra cuenta distinta
        const existingSub = await client.query(
          "SELECT customer_account_id FROM appmobile_customer_identities WHERE provider = 'google' AND provider_subject = $1 LIMIT 1",
          [googleUser.sub]
        );
        if (existingSub.rows.length > 0 && existingSub.rows[0].customer_account_id !== targetAccount.id) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            status: 'error',
            code: 'GOOGLE_ALREADY_LINKED',
            error: 'Esta cuenta de Google ya está vinculada a otro perfil.',
          });
        }

        await client.query(
          `INSERT INTO appmobile_customer_identities
             (customer_account_id, provider, provider_subject, email, email_verified, display_name, avatar_url, created_at, last_used_at)
           VALUES ($1, 'google', $2, $3, TRUE, $4, $5, NOW(), NOW())
           ON CONFLICT (provider, provider_subject) DO UPDATE SET
             email = EXCLUDED.email, email_verified = TRUE, last_used_at = NOW()`,
          [targetAccount.id, googleUser.sub, googleUser.email, googleUser.name, googleUser.picture]
        );

        const nextAuthMethod = targetAccount.password_hash ? 'hybrid' : 'google';
        const { rows: updRows } = await client.query(
          `UPDATE appmobile_customer_accounts
           SET auth_method = $1,
               email_verified = TRUE,
               avatar_url = COALESCE(avatar_url, $2),
               updated_at = NOW()
           WHERE id = $3
           RETURNING *`,
          [nextAuthMethod, googleUser.picture, targetAccount.id]
        );
        const updatedUser = updRows[0];

        const session = await createCustomerSession(client, { user: updatedUser, req, platform, deviceName });
        const { rows: identities } = await client.query(
          'SELECT provider, email, email_verified, created_at, last_used_at FROM appmobile_customer_identities WHERE customer_account_id = $1',
          [updatedUser.id]
        );
        await client.query('COMMIT');

        if (platform === 'web') {
          setCustomerAuthCookies(res, {
            accessToken: session.accessToken,
            refreshToken: session.refreshToken,
            csrfToken: session.csrfToken,
            req,
          });
        }

        return res.json({
          status: 'ok',
          message: 'Cuenta de Google vinculada exitosamente.',
          token: session.accessToken,
          access_token: session.accessToken,
          refresh_token: platform === 'web' ? undefined : session.refreshToken,
          csrf_token: platform === 'web' ? session.csrfToken : undefined,
          session_id: session.sessionId,
          customer: formatCustomerPayload(updatedUser, identities),
        });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    } catch (e) {
      console.error('[customer_auth] Error vinculando Google:', e);
      return res.status(500).json({ status: 'error', error: 'Error al vincular la cuenta de Google.' });
    }
  });

  app.get('/api/pedidos/customer/identities', authenticateCustomerToken, async (req, res) => {
    try {
      const { rows } = await pool.query(
        'SELECT provider, email, email_verified, display_name, avatar_url, created_at, last_used_at FROM appmobile_customer_identities WHERE customer_account_id = $1 ORDER BY created_at ASC',
        [req.customer.id]
      );
      return res.json({ status: 'ok', identities: rows });
    } catch (e) {
      return res.status(500).json({ status: 'error', error: 'Error al consultar identidades' });
    }
  });

  // =========================================================================
  // 5. ROTACIÓN DE REFRESH TOKEN Y DETECCIÓN DE REUSO
  // =========================================================================
  app.post('/api/pedidos/customer/refresh', customerAuthLimiter, async (req, res) => {
    const rawRefreshToken = String(req.body?.refresh_token || req.cookies?.[COOKIE_REFRESH] || '').trim();
    const isCookieRefresh = !req.body?.refresh_token && Boolean(req.cookies?.[COOKIE_REFRESH]);

    if (!rawRefreshToken) {
      return res.status(401).json({ status: 'error', code: 'MISSING_REFRESH_TOKEN', error: 'Refresh token no proporcionado' });
    }

    const tokenHash = hashSecret(rawRefreshToken, CUSTOMER_JWT_SECRET);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT s.*, a.id AS acc_id, a.name, a.phone, a.phone_verified, a.email, a.email_verified,
                a.avatar_url, a.default_address, a.default_barrio, a.auth_method, a.status AS account_status,
                a.created_at AS acc_created_at, a.last_login_at
         FROM appmobile_customer_sessions s
         JOIN appmobile_customer_accounts a ON a.id = s.customer_account_id
         WHERE s.refresh_token_hash = $1
         FOR UPDATE`,
        [tokenHash]
      );

      if (rows.length === 0) {
        await client.query('ROLLBACK');
        if (isCookieRefresh) clearCustomerAuthCookies(res, req);
        return res.status(401).json({ status: 'error', code: 'INVALID_REFRESH_TOKEN', error: 'Sesión inválida' });
      }

      const sess = rows[0];

      // DETECCIÓN DE REUSO: si un refresh token ya rotado vuelve a usarse, compromete toda la familia
      if (sess.status === 'rotated' || sess.status === 'compromised') {
        await client.query(
          `UPDATE appmobile_customer_sessions
           SET status = 'compromised', revoked_at = NOW(), revoked_reason = 'refresh_token_reuse_detected'
           WHERE family_id = $1 AND status IN ('active', 'rotated')`,
          [sess.family_id]
        );
        await client.query('COMMIT');
        if (isCookieRefresh) clearCustomerAuthCookies(res, req);
        return res.status(401).json({
          status: 'error',
          code: 'REFRESH_TOKEN_REUSED',
          error: 'Se detectó reutilización de sesión. Todas las sesiones vinculadas han sido revocadas por seguridad.',
        });
      }

      if (sess.account_status === 'Bloqueado') {
        await client.query(
          "UPDATE appmobile_customer_sessions SET status = 'revoked', revoked_at = NOW(), revoked_reason = 'account_blocked' WHERE customer_account_id = $1 AND status = 'active'",
          [sess.acc_id]
        );
        await client.query('COMMIT');
        if (isCookieRefresh) clearCustomerAuthCookies(res, req);
        return res.status(403).json({ status: 'error', code: 'ACCOUNT_BLOCKED', error: 'Cuenta bloqueada' });
      }

      if (sess.status !== 'active' || new Date(sess.expires_at) <= new Date()) {
        await client.query('ROLLBACK');
        if (isCookieRefresh) clearCustomerAuthCookies(res, req);
        return res.status(401).json({ status: 'error', code: 'SESSION_EXPIRED', error: 'Tu sesión ha expirado. Inicia sesión nuevamente.' });
      }

      const userObj = {
        id: sess.acc_id,
        name: sess.name,
        phone: sess.phone,
        phone_verified: sess.phone_verified,
        email: sess.email,
        email_verified: sess.email_verified,
        avatar_url: sess.avatar_url,
        default_address: sess.default_address,
        default_barrio: sess.default_barrio,
        auth_method: sess.auth_method,
        status: sess.account_status,
        created_at: sess.acc_created_at,
        last_login_at: sess.last_login_at,
      };

      const nextSession = await createCustomerSession(client, {
        user: userObj,
        req,
        platform: sess.platform,
        deviceName: sess.device_name,
        familyId: sess.family_id,
      });

      await client.query(
        `UPDATE appmobile_customer_sessions
         SET status = 'rotated', last_used_at = NOW(), replaced_by_session_id = $1
         WHERE id = $2`,
        [nextSession.sessionId, sess.id]
      );

      await client.query('COMMIT');

      if (sess.platform === 'web' || isCookieRefresh) {
        setCustomerAuthCookies(res, {
          accessToken: nextSession.accessToken,
          refreshToken: nextSession.refreshToken,
          csrfToken: nextSession.csrfToken,
          req,
        });
      }

      return res.json({
        status: 'ok',
        token: nextSession.accessToken,
        access_token: nextSession.accessToken,
        refresh_token: sess.platform === 'web' || isCookieRefresh ? undefined : nextSession.refreshToken,
        csrf_token: sess.platform === 'web' || isCookieRefresh ? nextSession.csrfToken : undefined,
        session_id: nextSession.sessionId,
        customer: formatCustomerPayload(userObj),
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[customer_auth] Error en refresh:', err);
      return res.status(500).json({ status: 'error', error: 'Error al renovar la sesión' });
    } finally {
      client.release();
    }
  });

  // =========================================================================
  // 6. CIERRE DE SESIÓN REAL Y GESTIÓN DE SESIONES
  // =========================================================================
  app.post('/api/pedidos/customer/logout', async (req, res) => {
    try {
      const { token } = extractCustomerTokenFromRequest(req);
      const rawRefresh = String(req.body?.refresh_token || req.cookies?.[COOKIE_REFRESH] || '').trim();

      if (token) {
        try {
          const payload = verifyCustomerAccessToken(token, CUSTOMER_JWT_SECRET);
          if (payload.sid) {
            await pool.query(
              "UPDATE appmobile_customer_sessions SET status = 'revoked', revoked_at = NOW(), revoked_reason = 'user_logout' WHERE id = $1 AND customer_account_id = $2",
              [payload.sid, payload.id]
            );
          }
        } catch (_) {}
      }

      if (rawRefresh) {
        const hash = hashSecret(rawRefresh, CUSTOMER_JWT_SECRET);
        await pool.query(
          "UPDATE appmobile_customer_sessions SET status = 'revoked', revoked_at = NOW(), revoked_reason = 'user_logout' WHERE refresh_token_hash = $1",
          [hash]
        );
      }

      clearCustomerAuthCookies(res, req);
      return res.json({ status: 'ok', message: 'Sesión cerrada exitosamente' });
    } catch (e) {
      clearCustomerAuthCookies(res, req);
      return res.json({ status: 'ok', message: 'Sesión cerrada' });
    }
  });

  app.post('/api/pedidos/customer/logout-all', authenticateCustomerToken, async (req, res) => {
    try {
      await pool.query(
        "UPDATE appmobile_customer_sessions SET status = 'revoked', revoked_at = NOW(), revoked_reason = 'user_logout_all' WHERE customer_account_id = $1 AND status = 'active'",
        [req.customer.id]
      );
      clearCustomerAuthCookies(res, req);
      return res.json({ status: 'ok', message: 'Todas las sesiones han sido cerradas' });
    } catch (e) {
      return res.status(500).json({ status: 'error', error: 'Error al cerrar sesiones' });
    }
  });

  app.get('/api/pedidos/customer/sessions', authenticateCustomerToken, async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT id, platform, device_name, ip_address, status, last_used_at, expires_at, created_at
         FROM appmobile_customer_sessions
         WHERE customer_account_id = $1 AND status = 'active' AND expires_at > NOW()
         ORDER BY last_used_at DESC`,
        [req.customer.id]
      );
      return res.json({
        status: 'ok',
        current_session_id: req.customer.sid,
        sessions: rows.map((r) => ({ ...r, is_current: r.id === req.customer.sid })),
      });
    } catch (e) {
      return res.status(500).json({ status: 'error', error: 'Error al consultar sesiones' });
    }
  });

  app.delete('/api/pedidos/customer/sessions/:sessionId', authenticateCustomerToken, async (req, res) => {
    try {
      const { rowCount } = await pool.query(
        "UPDATE appmobile_customer_sessions SET status = 'revoked', revoked_at = NOW(), revoked_reason = 'user_revoked_device' WHERE id = $1 AND customer_account_id = $2",
        [req.params.sessionId, req.customer.id]
      );
      if (rowCount === 0) {
        return res.status(404).json({ status: 'error', error: 'Sesión no encontrada' });
      }
      return res.json({ status: 'ok', message: 'Sesión revocada' });
    } catch (e) {
      return res.status(500).json({ status: 'error', error: 'Error al revocar sesión' });
    }
  });

  // =========================================================================
  // 7. PERFIL DEL CLIENTE (CON VERIFICACIÓN OTP OBLIGATORIA PARA TELÉFONO)
  // =========================================================================
  app.get('/api/pedidos/customer/me', authenticateCustomerToken, async (req, res) => {
    try {
      const { rows } = await pool.query('SELECT * FROM appmobile_customer_accounts WHERE id = $1 LIMIT 1', [req.customer.id]);
      if (rows.length === 0) {
        return res.status(404).json({ status: 'error', error: 'Cuenta de cliente no encontrada' });
      }
      const { rows: identities } = await pool.query(
        'SELECT provider, email, email_verified, created_at, last_used_at FROM appmobile_customer_identities WHERE customer_account_id = $1',
        [req.customer.id]
      );
      return res.json({ status: 'ok', customer: formatCustomerPayload(rows[0], identities) });
    } catch (error) {
      return res.status(500).json({ status: 'error', error: 'Error al consultar perfil' });
    }
  });

  app.put('/api/pedidos/customer/profile', authenticateCustomerToken, async (req, res) => {
    const client = await pool.connect();
    try {
      const { name, phone, default_address, default_barrio, phone_verification_token, verify_phone } = req.body;
      const cleanName = String(name || '').trim();
      const rawPhone = String(phone || '').trim();

      await client.query('BEGIN');
      const currentRes = await client.query('SELECT * FROM appmobile_customer_accounts WHERE id = $1 FOR UPDATE', [req.customer.id]);
      if (currentRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ status: 'error', error: 'Cuenta no encontrada' });
      }
      const current = currentRes.rows[0];
      let nextPhone = current.phone;
      let nextPhoneVerified = Boolean(current.phone_verified);

      if (rawPhone) {
        const formattedPhone = normalizePhone(rawPhone);
        if (formattedPhone.length < 7) {
          await client.query('ROLLBACK');
          return res.status(400).json({ status: 'error', error: 'Número de teléfono inválido' });
        }

        const currentNormalized = normalizePhone(current.phone || '');
        const phoneChanged = formattedPhone !== currentNormalized;
        const explicitVerifyRequested = verify_phone === true;
        const cleanDigits10 = formattedPhone.slice(-10);

        if (phoneChanged || explicitVerifyRequested) {
          if (cleanDigits10.length < 10) {
            await client.query('ROLLBACK');
            return res.status(400).json({ status: 'error', error: 'Ingresa un número de celular válido de 10 dígitos' });
          }

          // Garantizar siempre que el número no pertenezca a otra cuenta
          const ownerCheck = await client.query(
            `SELECT id FROM appmobile_customer_accounts
             WHERE id <> $1
               AND (phone = $2 OR (length(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g')) >= 10 AND right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $3))
             LIMIT 1`,
            [req.customer.id, formattedPhone, cleanDigits10]
          );
          if (ownerCheck.rows.length > 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({
              status: 'error',
              code: 'PHONE_ALREADY_IN_USE',
              error: 'Este número de celular ya está asociado a otra cuenta.',
            });
          }

          const mustValidateOtp = Boolean(phone_verification_token) || explicitVerifyRequested || requirePhoneOtp;
          if (mustValidateOtp) {
            if (!phone_verification_token) {
              await client.query('ROLLBACK');
              return res.status(400).json({
                status: 'error',
                code: 'PHONE_OTP_REQUIRED',
                error: 'Debes verificar tu número de teléfono con un código OTP antes de guardarlo.',
              });
            }

            const tokenHash = hashSecret(String(phone_verification_token), CUSTOMER_JWT_SECRET);
            const vRes = await client.query(
              `SELECT id FROM appmobile_phone_verifications
               WHERE verification_token_hash = $1 AND verified = TRUE AND expires_at > NOW()
                 AND (phone = $2 OR phone = $3)
                 AND (customer_account_id IS NULL OR customer_account_id = $4)
               LIMIT 1`,
              [tokenHash, cleanDigits10, formattedPhone, req.customer.id]
            );
            if (vRes.rows.length === 0) {
              await client.query('ROLLBACK');
              return res.status(400).json({
                status: 'error',
                code: 'INVALID_PHONE_VERIFICATION',
                error: 'El código de verificación del teléfono es inválido o expiró.',
              });
            }

            await client.query('UPDATE appmobile_phone_verifications SET verification_token_hash = NULL WHERE id = $1', [vRes.rows[0].id]);
            nextPhone = formattedPhone;
            nextPhoneVerified = true;
          } else {
            // Guardado directo sin OTP cuando REQUIRE_PHONE_OTP está desactivado
            nextPhone = formattedPhone;
            nextPhoneVerified = false;
          }
        }
      }

      const { rows } = await client.query(
        `UPDATE appmobile_customer_accounts
         SET name = COALESCE(NULLIF($1, ''), name),
             phone = $2,
             phone_verified = $3,
             default_address = COALESCE($4, default_address),
             default_barrio = COALESCE($5, default_barrio),
             updated_at = NOW()
         WHERE id = $6
         RETURNING *`,
        [cleanName, nextPhone, nextPhoneVerified, default_address ?? null, default_barrio ?? null, req.customer.id]
      );

      await syncCustomerWithCrm(client, rows[0]);
      await client.query('COMMIT');

      return res.json({
        status: 'ok',
        message: 'Perfil actualizado exitosamente',
        customer: formatCustomerPayload(rows[0]),
      });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[customer_auth] Error actualizando perfil:', error);
      return res.status(500).json({ status: 'error', error: 'Error al actualizar perfil' });
    } finally {
      client.release();
    }
  });

  // =========================================================================
  // 8. HISTORIAL DE PEDIDOS (POR CUSTOMER_ACCOUNT_ID, SIN IDOR POR TELÉFONO)
  // =========================================================================
  app.get('/api/pedidos/customer/orders', authenticateCustomerToken, async (req, res) => {
    try {
      const customerRes = await pool.query(
        'SELECT id, phone, phone_verified FROM appmobile_customer_accounts WHERE id = $1 LIMIT 1',
        [req.customer.id]
      );
      if (customerRes.rows.length === 0) {
        return res.status(404).json({ status: 'error', error: 'Cuenta de cliente no encontrada' });
      }

      const dbCustomer = customerRes.rows[0];
      const rawPhone = dbCustomer.phone_verified ? String(dbCustomer.phone || '').trim() : '';
      const digitsOnly = rawPhone.replace(/\D/g, '');
      const national10 = digitsOnly.length >= 10 ? digitsOnly.slice(-10) : '';

      let queryRes;
      if (dbCustomer.phone_verified && digitsOnly.length >= 7) {
        queryRes = await pool.query(
          `SELECT id, customer_name, customer_phone, delivery_type, payment_method,
                  total, delivery_fee, status, delivery_status, address, barrio,
                  customer_account_id, customer_type, created_at, cart_json
           FROM pedidos_app_orders
           WHERE customer_account_id = $1
              OR (
                customer_account_id IS NULL
                AND (
                  regexp_replace(COALESCE(customer_phone, ''), '\\D', '', 'g') = $2
                  OR ($3 <> '' AND length(regexp_replace(COALESCE(customer_phone, ''), '\\D', '', 'g')) >= 10 AND right(regexp_replace(COALESCE(customer_phone, ''), '\\D', '', 'g'), 10) = $3)
                )
              )
           ORDER BY created_at DESC
           LIMIT 50`,
          [dbCustomer.id, digitsOnly, national10]
        );
      } else {
        queryRes = await pool.query(
          `SELECT id, customer_name, customer_phone, delivery_type, payment_method,
                  total, delivery_fee, status, delivery_status, address, barrio,
                  customer_account_id, customer_type, created_at, cart_json
           FROM pedidos_app_orders
           WHERE customer_account_id = $1
           ORDER BY created_at DESC
           LIMIT 50`,
          [dbCustomer.id]
        );
      }

      return res.json({
        status: 'ok',
        orders: queryRes.rows.map((o) => ({
          id: o.id,
          total: o.total,
          deliveryFee: o.delivery_fee,
          deliveryType: o.delivery_type,
          paymentMethod: o.payment_method,
          status: o.status,
          deliveryStatus: o.delivery_status,
          address: o.address,
          barrio: o.barrio,
          customerType: o.customer_type,
          createdAt: o.created_at,
          itemsCount: Array.isArray(o.cart_json)
            ? o.cart_json.reduce((sum, item) => sum + (Number(item.quantity || item.qty) || 1), 0)
            : 0,
        })),
      });
    } catch (error) {
      console.error('[customer_auth] Error consultando pedidos:', error);
      return res.status(500).json({ status: 'error', error: 'Error al consultar historial de pedidos' });
    }
  });

  // =========================================================================
  // 9. RECUPERACIÓN DE CONTRASEÑA SEGURA (HASH SHA-256, SIN DEBUGCODE, LÍMITE)
  // =========================================================================
  app.post('/api/pedidos/customer/forgot-password', passwordResetLimiter, async (req, res) => {
    try {
      const { email, phone, identifier, channel } = req.body;
      const targetIdentifier = String(phone || email || identifier || '').trim();
      const cleanEmail = targetIdentifier.toLowerCase();
      const rawDigits = targetIdentifier.replace(/\D/g, '');
      const normalizedDigits = rawDigits.length >= 7 ? normalizePhone(rawDigits) : '';
      const cleanPhone10 = rawDigits.length >= 10 ? rawDigits.slice(-10) : '';

      if (!targetIdentifier) {
        return res.status(400).json({ status: 'error', error: 'Ingresa tu número de celular o correo' });
      }

      const genericResponse = {
        status: 'ok',
        message: 'Si los datos están registrados, recibirás un código de recuperación en unos momentos.',
      };

      const { rows } = await pool.query(
        `SELECT id, name, phone, email, status
         FROM appmobile_customer_accounts
         WHERE LOWER(email) = $1
            OR ($2 <> '' AND phone = $2)
            OR ($3 <> '' AND length(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g')) >= 10 AND right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $3)
         LIMIT 1`,
        [cleanEmail, normalizedDigits, cleanPhone10]
      );

      if (rows.length === 0 || rows[0].status === 'Bloqueado') {
        return res.json(genericResponse);
      }

      const account = rows[0];
      const resetCode = String(crypto.randomInt(100000, 1000000));
      const resetCodeHash = hashSecret(resetCode, CUSTOMER_JWT_SECRET);
      const resetExpiry = new Date(Date.now() + 15 * 60 * 1000); // 15 minutos

      await pool.query(
        'UPDATE appmobile_customer_accounts SET reset_token = NULL, reset_token_hash = $1, reset_token_expiry = $2, reset_token_attempts = 0 WHERE id = $3',
        [resetCodeHash, resetExpiry, account.id]
      );

      const targetMedium = (channel === 'phone' || (cleanPhone10.length === 10 && !targetIdentifier.includes('@'))) ? 'celular' : 'correo';
      await dispatchVerificationCode({
        destination: targetMedium === 'celular' ? (account.phone || targetIdentifier) : account.email,
        channel: targetMedium,
        code: resetCode,
        name: account.name,
      });

      return res.json(genericResponse);
    } catch (error) {
      console.error('[customer_auth] Error en forgot-password:', error);
      return res.status(500).json({ status: 'error', error: 'Error al procesar recuperación' });
    }
  });

  app.post('/api/pedidos/customer/reset-password', passwordResetLimiter, async (req, res) => {
    try {
      const { email, phone, identifier, code, new_password } = req.body;
      const targetIdentifier = String(phone || email || identifier || '').trim();
      const cleanEmail = targetIdentifier.toLowerCase();
      const rawDigits = targetIdentifier.replace(/\D/g, '');
      const normalizedDigits = rawDigits.length >= 7 ? normalizePhone(rawDigits) : '';
      const cleanPhone10 = rawDigits.length >= 10 ? rawDigits.slice(-10) : '';
      const cleanCode = String(code || '').trim();
      const rawPassword = String(new_password || '');

      if (!targetIdentifier || !cleanCode || !rawPassword || rawPassword.length < 6) {
        return res.status(400).json({ status: 'error', error: 'Datos incompletos o contraseña menor a 6 caracteres' });
      }

      const { rows } = await pool.query(
        `SELECT id, email, name, reset_token_hash, reset_token_expiry, reset_token_attempts, auth_method
         FROM appmobile_customer_accounts
         WHERE LOWER(email) = $1
            OR ($2 <> '' AND phone = $2)
            OR ($3 <> '' AND length(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g')) >= 10 AND right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $3)
         LIMIT 1`,
        [cleanEmail, normalizedDigits, cleanPhone10]
      );

      if (rows.length === 0 || !rows[0].reset_token_hash) {
        return res.status(400).json({ status: 'error', error: 'Código inválido o expirado' });
      }

      const account = rows[0];
      if (Number(account.reset_token_attempts || 0) >= 5) {
        await pool.query('UPDATE appmobile_customer_accounts SET reset_token_hash = NULL, reset_token_expiry = NULL WHERE id = $1', [account.id]);
        return res.status(429).json({ status: 'error', error: 'Has superado el máximo de intentos. Solicita un nuevo código.' });
      }

      if (!account.reset_token_expiry || new Date() > new Date(account.reset_token_expiry)) {
        return res.status(400).json({ status: 'error', error: 'El código ha expirado. Solicita uno nuevo.' });
      }

      const incomingHash = hashSecret(cleanCode, CUSTOMER_JWT_SECRET);
      if (!timingSafeEqualHex(account.reset_token_hash, incomingHash)) {
        await pool.query('UPDATE appmobile_customer_accounts SET reset_token_attempts = reset_token_attempts + 1 WHERE id = $1', [account.id]);
        return res.status(400).json({ status: 'error', error: 'Código inválido o expirado' });
      }

      const salt = await bcrypt.genSalt(10);
      const passwordHash = await bcrypt.hash(rawPassword, salt);
      const nextMethod = account.auth_method === 'google' ? 'hybrid' : account.auth_method || 'password';

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `UPDATE appmobile_customer_accounts
           SET password_hash = $1, auth_method = $2, reset_token = NULL, reset_token_hash = NULL,
               reset_token_expiry = NULL, reset_token_attempts = 0, failed_login_attempts = 0,
               locked_until = NULL, updated_at = NOW()
           WHERE id = $3`,
          [passwordHash, nextMethod, account.id]
        );
        await client.query(
          `INSERT INTO appmobile_customer_identities (customer_account_id, provider, provider_subject, email, display_name, created_at, last_used_at)
           VALUES ($1, 'password', $2, $3, $4, NOW(), NOW())
           ON CONFLICT (provider, provider_subject) DO NOTHING`,
          [account.id, `account:${account.id}`, account.email, account.name]
        );
        // Revocar sesiones activas tras cambio de contraseña
        await client.query(
          "UPDATE appmobile_customer_sessions SET status = 'revoked', revoked_at = NOW(), revoked_reason = 'password_reset' WHERE customer_account_id = $1 AND status = 'active'",
          [account.id]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      return res.json({
        status: 'ok',
        message: 'Contraseña actualizada con éxito. Ya puedes iniciar sesión con tu nueva contraseña.',
      });
    } catch (error) {
      console.error('[customer_auth] Error en reset-password:', error);
      return res.status(500).json({ status: 'error', error: 'Error al restablecer la contraseña' });
    }
  });

  // =========================================================================
  // 10. VERIFICACIÓN OTP DE TELÉFONO (SIN DEBUGCODE, HASHED, CON LÍMITES)
  // =========================================================================
  app.post('/api/pedidos/customer/send-phone-code', otpLimiter, optionalCustomerAuth, async (req, res) => {
    try {
      const { phone, purpose = 'register' } = req.body;
      const validPurposes = ['register', 'verify_phone', 'change_phone'];
      const cleanPurpose = validPurposes.includes(purpose) ? purpose : 'register';
      const cleanPhone = String(phone || '').trim();
      const formattedPhone = normalizePhone(cleanPhone);
      const cleanPhone10 = formattedPhone.slice(-10);

      if (!cleanPhone || cleanPhone10.length < 7) {
        return res.status(400).json({ status: 'error', error: 'Ingresa un número de celular válido' });
      }

      if ((cleanPurpose === 'change_phone' || cleanPurpose === 'verify_phone') && !req.customer) {
        return res.status(401).json({ status: 'error', error: 'Debes iniciar sesión para verificar o cambiar tu teléfono.' });
      }

      // Verificar que el teléfono no pertenezca a otra cuenta
      const existing = await pool.query(
        `SELECT id FROM appmobile_customer_accounts
         WHERE (phone = $1 OR (length(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g')) >= 10 AND right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $2))
           AND ($3::int IS NULL OR id <> $3)
         LIMIT 1`,
        [formattedPhone, cleanPhone10, req.customer ? req.customer.id : null]
      );
      if (existing.rows.length > 0) {
        return res.status(409).json({
          status: 'error',
          code: 'PHONE_ALREADY_REGISTERED',
          error: 'Este número de teléfono ya está registrado en otra cuenta.',
        });
      }

      // Cooldown de 45s por teléfono (desactivado solo en test)
      if (!isTestEnv) {
        const recent = await pool.query(
          "SELECT id FROM appmobile_phone_verifications WHERE phone = $1 AND created_at > NOW() - INTERVAL '45 seconds' LIMIT 1",
          [cleanPhone10]
        );
        if (recent.rows.length > 0) {
          return res.status(429).json({ status: 'error', error: 'Espera unos segundos antes de solicitar otro código.' });
        }
      }

      const code = String(crypto.randomInt(100000, 1000000));
      const codeHash = hashSecret(code, CUSTOMER_JWT_SECRET);
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutos

      await pool.query(
        `INSERT INTO appmobile_phone_verifications (phone, code, expires_at, customer_account_id, purpose, attempts, max_attempts)
         VALUES ($1, $2, $3, $4, $5, 0, 5)`,
        [cleanPhone10, codeHash, expiresAt, req.customer ? req.customer.id : null, cleanPurpose]
      );

      await dispatchVerificationCode({
        destination: formattedPhone,
        channel: 'celular',
        code,
        name: req.customer?.name || 'Cliente',
      });

      return res.json({
        status: 'ok',
        message: 'Código de verificación enviado a tu celular.',
        expires_in_seconds: 600,
      });
    } catch (e) {
      console.error('[customer_auth] Error enviando código celular:', e);
      return res.status(500).json({ status: 'error', error: 'No se pudo enviar el código' });
    }
  });

  app.post('/api/pedidos/customer/verify-phone-code', otpLimiter, optionalCustomerAuth, async (req, res) => {
    try {
      const { phone, code } = req.body;
      const formattedPhone = normalizePhone(phone);
      const cleanPhone10 = formattedPhone.slice(-10);
      const cleanCode = String(code || '').trim();

      if (!cleanPhone10 || !cleanCode) {
        return res.status(400).json({ status: 'error', error: 'Ingresa el teléfono y el código de 6 dígitos' });
      }

      const { rows } = await pool.query(
        `SELECT id, code, expires_at, attempts, max_attempts, customer_account_id
         FROM appmobile_phone_verifications
         WHERE phone = $1 AND verified = FALSE
         ORDER BY id DESC LIMIT 1`,
        [cleanPhone10]
      );

      if (rows.length === 0) {
        return res.status(400).json({ status: 'error', code: 'INVALID_OTP', error: 'Código de verificación incorrecto o expirado' });
      }

      const record = rows[0];
      if (Number(record.attempts) >= Number(record.max_attempts || 5)) {
        return res.status(429).json({ status: 'error', code: 'OTP_MAX_ATTEMPTS', error: 'Superaste el máximo de intentos. Solicita un nuevo código.' });
      }

      if (new Date() > new Date(record.expires_at)) {
        return res.status(400).json({ status: 'error', code: 'OTP_EXPIRED', error: 'El código ha expirado. Solicita uno nuevo.' });
      }

      const incomingHash = hashSecret(cleanCode, CUSTOMER_JWT_SECRET);
      if (!timingSafeEqualHex(record.code, incomingHash)) {
        await pool.query('UPDATE appmobile_phone_verifications SET attempts = attempts + 1 WHERE id = $1', [record.id]);
        return res.status(400).json({ status: 'error', code: 'INVALID_OTP', error: 'Código de verificación incorrecto' });
      }

      const verificationToken = generateOpaqueToken(24);
      const verificationTokenHash = hashSecret(verificationToken, CUSTOMER_JWT_SECRET);
      const tokenExpiresAt = new Date(Date.now() + 20 * 60 * 1000);

      await pool.query(
        'UPDATE appmobile_phone_verifications SET verified = TRUE, verified_at = NOW(), verification_token_hash = $1, expires_at = $2 WHERE id = $3',
        [verificationTokenHash, tokenExpiresAt, record.id]
      );

      return res.json({
        status: 'ok',
        verified: true,
        verification_token: verificationToken,
        message: 'Número de teléfono verificado exitosamente',
      });
    } catch (e) {
      console.error('[customer_auth] Error verificando código celular:', e);
      return res.status(500).json({ status: 'error', error: 'Error al verificar el código' });
    }
  });

  // =========================================================================
  // 11. DIRECCIONES DEL CLIENTE (ÚNICA FUENTE AUTORITATIVA, ESTRICTAMENTE AUTH)
  // =========================================================================
  app.get('/api/pedidos/customer/addresses', authenticateCustomerToken, async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT id, label, address, detail, barrio, latitude, longitude, is_default, created_at, updated_at
         FROM appmobile_customer_addresses
         WHERE customer_account_id = $1
         ORDER BY is_default DESC, updated_at DESC, id DESC
         LIMIT 6`,
        [req.customer.id]
      );
      return res.json({
        status: 'ok',
        addresses: rows.map((r) => ({
          id: String(r.id),
          label: r.label || 'Casa',
          address: r.address,
          detail: r.detail || '',
          barrio: r.barrio || 'Valledupar',
          latitude: Number(r.latitude) || 10.4631,
          longitude: Number(r.longitude) || -73.2532,
          isDefault: r.is_default === true,
        })),
      });
    } catch (err) {
      console.error('[customer_addresses] Error listando direcciones:', err);
      return res.status(500).json({ status: 'error', error: 'Error al obtener direcciones' });
    }
  });

  app.post('/api/pedidos/customer/addresses', authenticateCustomerToken, async (req, res) => {
    const client = await pool.connect();
    try {
      const customerId = req.customer.id;
      const customerPhone = normalizePhone(req.customer.phone);
      const { label, address, detail, barrio, latitude, longitude, isDefault } = req.body;

      if (!address || typeof address !== 'string' || address.trim().length < 3) {
        return res.status(400).json({ status: 'error', error: 'La dirección es obligatoria' });
      }

      await client.query('BEGIN');
      const countRes = await client.query(
        'SELECT COUNT(*)::int AS total FROM appmobile_customer_addresses WHERE customer_account_id = $1',
        [customerId]
      );
      const totalCurrent = countRes.rows[0]?.total || 0;
      if (totalCurrent >= 6) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          status: 'error',
          error: 'Has alcanzado el límite máximo de 6 direcciones (1 principal + 5 adicionales).',
        });
      }

      const shouldBeDefault = isDefault === true || totalCurrent === 0;
      if (shouldBeDefault) {
        await client.query(
          'UPDATE appmobile_customer_addresses SET is_default = FALSE WHERE customer_account_id = $1',
          [customerId]
        );
      }

      const { rows } = await client.query(
        `INSERT INTO appmobile_customer_addresses
           (customer_account_id, phone, label, address, detail, barrio, latitude, longitude, is_default, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), NOW())
         RETURNING id, label, address, detail, barrio, latitude, longitude, is_default, created_at, updated_at`,
        [
          customerId,
          customerPhone || null,
          String(label || 'Casa').trim().slice(0, 50),
          String(address).trim(),
          String(detail || '').trim().slice(0, 255),
          String(barrio || 'Valledupar').trim().slice(0, 100),
          Number(latitude) || 10.4631,
          Number(longitude) || -73.2532,
          shouldBeDefault,
        ]
      );

      if (shouldBeDefault) {
        await client.query(
          'UPDATE appmobile_customer_accounts SET default_address = $1, default_barrio = $2, updated_at = NOW() WHERE id = $3',
          [String(address).trim(), String(barrio || 'Valledupar').trim().slice(0, 100), customerId]
        );
      }

      await client.query('COMMIT');
      const saved = rows[0];
      return res.status(201).json({
        status: 'ok',
        message: 'Dirección guardada con éxito',
        address: {
          id: String(saved.id),
          label: saved.label,
          address: saved.address,
          detail: saved.detail || '',
          barrio: saved.barrio,
          latitude: Number(saved.latitude),
          longitude: Number(saved.longitude),
          isDefault: saved.is_default === true,
        },
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[customer_addresses] Error guardando dirección:', err);
      return res.status(500).json({ status: 'error', error: 'Error al guardar la dirección' });
    } finally {
      client.release();
    }
  });

  app.put('/api/pedidos/customer/addresses/:id', authenticateCustomerToken, async (req, res) => {
    const client = await pool.connect();
    try {
      const addressId = parseInt(req.params.id, 10);
      if (!Number.isInteger(addressId)) {
        return res.status(400).json({ status: 'error', error: 'ID de dirección inválido' });
      }
      const customerId = req.customer.id;
      const { label, address, detail, barrio, latitude, longitude, isDefault } = req.body;

      await client.query('BEGIN');
      if (isDefault === true) {
        await client.query(
          'UPDATE appmobile_customer_addresses SET is_default = FALSE WHERE customer_account_id = $1',
          [customerId]
        );
      }

      const { rows } = await client.query(
        `UPDATE appmobile_customer_addresses
         SET label = COALESCE(NULLIF($1, ''), label),
             address = COALESCE(NULLIF($2, ''), address),
             detail = COALESCE($3, detail),
             barrio = COALESCE(NULLIF($4, ''), barrio),
             latitude = COALESCE($5, latitude),
             longitude = COALESCE($6, longitude),
             is_default = COALESCE($7, is_default),
             updated_at = NOW()
         WHERE id = $8 AND customer_account_id = $9
         RETURNING id, label, address, detail, barrio, latitude, longitude, is_default`,
        [
          label ? String(label).trim().slice(0, 50) : null,
          address ? String(address).trim() : null,
          detail !== undefined ? String(detail).trim().slice(0, 255) : null,
          barrio ? String(barrio).trim().slice(0, 100) : null,
          latitude !== undefined ? Number(latitude) : null,
          longitude !== undefined ? Number(longitude) : null,
          isDefault !== undefined ? isDefault === true : null,
          addressId,
          customerId,
        ]
      );

      if (rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ status: 'error', error: 'Dirección no encontrada' });
      }

      if (rows[0].is_default) {
        await client.query(
          'UPDATE appmobile_customer_accounts SET default_address = $1, default_barrio = $2, updated_at = NOW() WHERE id = $3',
          [rows[0].address, rows[0].barrio, customerId]
        );
      }

      await client.query('COMMIT');
      const saved = rows[0];
      return res.json({
        status: 'ok',
        address: {
          id: String(saved.id),
          label: saved.label,
          address: saved.address,
          detail: saved.detail || '',
          barrio: saved.barrio,
          latitude: Number(saved.latitude),
          longitude: Number(saved.longitude),
          isDefault: saved.is_default === true,
        },
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[customer_addresses] Error actualizando dirección:', err);
      return res.status(500).json({ status: 'error', error: 'Error al actualizar dirección' });
    } finally {
      client.release();
    }
  });

  app.delete('/api/pedidos/customer/addresses/:id', authenticateCustomerToken, async (req, res) => {
    try {
      const addressId = parseInt(req.params.id, 10);
      if (!Number.isInteger(addressId)) {
        return res.status(400).json({ status: 'error', error: 'ID de dirección inválido' });
      }
      const { rowCount } = await pool.query(
        'DELETE FROM appmobile_customer_addresses WHERE id = $1 AND customer_account_id = $2',
        [addressId, req.customer.id]
      );
      if (rowCount === 0) {
        return res.status(404).json({ status: 'error', error: 'Dirección no encontrada' });
      }
      return res.json({ status: 'ok', message: 'Dirección eliminada' });
    } catch (err) {
      console.error('[customer_addresses] Error eliminando dirección:', err);
      return res.status(500).json({ status: 'error', error: 'Error al eliminar dirección' });
    }
  });

  // =========================================================================
  // 12. BENEFICIOS Y TELEMETRÍA
  // =========================================================================
  app.get('/api/pedidos/customer/benefits/free-delivery-eligibility', optionalCustomerAuth, async (req, res) => {
    try {
      const rawPhone = req.customer?.phone || req.query.phone || '';
      const installationId = String(req.query.installation_id || req.query.device_id || '').trim();
      const normalized = normalizePhone(rawPhone);

      if (normalized && normalized.length >= 7) {
        const orderCheck = await pool.query(
          `SELECT id FROM pedidos_app_orders
           WHERE ($1::int IS NOT NULL AND customer_account_id = $1)
              OR regexp_replace(COALESCE(customer_phone, ''), '\\D', '', 'g') = $2
           LIMIT 1`,
          [req.customer ? req.customer.id : null, normalized]
        );
        if (orderCheck.rows.length > 0) {
          return res.json({ status: 'ok', eligible: false, reason: 'already_ordered' });
        }
        const benefitCheck = await pool.query(
          "SELECT status FROM appmobile_customer_benefits WHERE phone = $1 AND benefit_type = 'FREE_FIRST_DELIVERY' AND status = 'REDEEMED' LIMIT 1",
          [normalized]
        );
        if (benefitCheck.rows.length > 0) {
          return res.json({ status: 'ok', eligible: false, reason: 'already_redeemed' });
        }
      }

      if (installationId) {
        const deviceCheck = await pool.query(
          "SELECT status FROM appmobile_customer_benefits WHERE installation_id = $1 AND benefit_type = 'FREE_FIRST_DELIVERY' AND status = 'REDEEMED' LIMIT 1",
          [installationId]
        );
        if (deviceCheck.rows.length > 0) {
          return res.json({ status: 'ok', eligible: false, reason: 'device_already_redeemed' });
        }
      }

      return res.json({ status: 'ok', eligible: true, reason: 'first_order_available' });
    } catch (err) {
      console.error('[customer_benefits] Error verificando elegibilidad:', err);
      return res.json({ status: 'ok', eligible: false, reason: 'error_fallback' });
    }
  });

  app.post('/api/pedidos/customer/telemetry/device-open', async (req, res) => {
    try {
      const { device_id, platform = 'android', app_version = '1.0.0', device_model = '', phone = '' } = req.body;
      if (!device_id) {
        return res.status(400).json({ status: 'error', error: 'device_id es requerido' });
      }
      const cleanDeviceId = String(device_id).trim().slice(0, 120);
      const cleanPhone = phone ? normalizePhone(phone) : null;
      const { rows } = await pool.query('SELECT id FROM appmobile_device_telemetry WHERE device_id = $1 LIMIT 1', [cleanDeviceId]);

      if (rows.length > 0) {
        await pool.query(
          `UPDATE appmobile_device_telemetry
           SET last_open_at = NOW(), open_count = open_count + 1,
               app_version = COALESCE(NULLIF($1, ''), app_version),
               phone = COALESCE(NULLIF($2, ''), phone)
           WHERE id = $3`,
          [app_version, cleanPhone, rows[0].id]
        );
      } else {
        await pool.query(
          `INSERT INTO appmobile_device_telemetry (device_id, platform, app_version, device_model, phone)
           VALUES ($1, $2, $3, $4, $5)`,
          [cleanDeviceId, String(platform).slice(0, 20), String(app_version).slice(0, 50), String(device_model).slice(0, 100), cleanPhone]
        );
      }
      return res.json({ status: 'ok' });
    } catch (err) {
      console.error('[customer_telemetry] Error registrando telemetría:', err);
      return res.status(500).json({ status: 'error' });
    }
  });

  // =========================================================================
  // 13. PANEL ADMINISTRATIVO — GESTIÓN CENTRALIZADA DE CUENTAS DE CLIENTES
  // =========================================================================
  if (authenticateAdminToken && requirePermission) {
    app.get(
      '/api/pedidos/admin/customer-accounts',
      authenticateAdminToken,
      requirePermission('Clientes', 'ver'),
      async (req, res) => {
        try {
          const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
          const limit = Math.min(100, Math.max(10, Number.parseInt(req.query.limit, 10) || 25));
          const search = String(req.query.search || '').trim();
          const authMethod = ['google', 'password', 'hybrid', 'phone'].includes(req.query.auth_method)
            ? req.query.auth_method
            : '';
          const status = ['Activo', 'Bloqueado', 'Inactivo'].includes(req.query.status) ? req.query.status : '';
          const dateFrom = req.query.date_from ? String(req.query.date_from).trim() : '';
          const dateTo = req.query.date_to ? String(req.query.date_to).trim() : '';

          const params = [`%${search}%`, authMethod, status, dateFrom || null, dateTo || null, limit, (page - 1) * limit];

          const baseCte = `
            WITH enriched AS (
              SELECT
                a.id, a.name, a.email, a.email_verified, a.phone, a.phone_verified,
                a.avatar_url, a.default_address, a.default_barrio, a.auth_method,
                a.status, a.blocked_at, a.blocked_reason, a.created_at, a.last_login_at,
                a.last_login_platform, a.crm_customer_id,
                COALESCE(ord.orders_count, 0)::int AS orders_count,
                COALESCE(ord.total_spent, 0)::bigint AS total_spent,
                COALESCE(addr.addresses_count, 0)::int AS addresses_count,
                COALESCE(sess.active_sessions, 0)::int AS active_sessions,
                COALESCE(ident.providers, ARRAY[]::text[]) AS providers
              FROM appmobile_customer_accounts a
              LEFT JOIN (
                SELECT customer_account_id,
                       COUNT(*)::int AS orders_count,
                       COALESCE(SUM(CASE WHEN status NOT IN ('Cancelado', 'Rechazado') THEN total ELSE 0 END), 0)::bigint AS total_spent
                FROM pedidos_app_orders
                WHERE customer_account_id IS NOT NULL
                GROUP BY customer_account_id
              ) ord ON ord.customer_account_id = a.id
              LEFT JOIN (
                SELECT customer_account_id, COUNT(*)::int AS addresses_count
                FROM appmobile_customer_addresses
                GROUP BY customer_account_id
              ) addr ON addr.customer_account_id = a.id
              LEFT JOIN (
                SELECT customer_account_id, COUNT(*)::int AS active_sessions
                FROM appmobile_customer_sessions
                WHERE status = 'active' AND expires_at > NOW()
                GROUP BY customer_account_id
              ) sess ON sess.customer_account_id = a.id
              LEFT JOIN (
                SELECT customer_account_id, ARRAY_AGG(provider ORDER BY created_at) AS providers
                FROM appmobile_customer_identities
                GROUP BY customer_account_id
              ) ident ON ident.customer_account_id = a.id
            )
          `;

          const whereSql = `
            WHERE ($1 = '%%' OR name ILIKE $1 OR COALESCE(email, '') ILIKE $1 OR COALESCE(phone, '') ILIKE $1)
              AND ($2 = '' OR auth_method = $2)
              AND ($3 = '' OR status = $3)
              AND ($4::date IS NULL OR created_at::date >= $4::date)
              AND ($5::date IS NULL OR created_at::date <= $5::date)
          `;

          const [listRes, summaryRes] = await Promise.all([
            pool.query(
              `${baseCte} SELECT *, COUNT(*) OVER()::int AS filtered_count FROM enriched ${whereSql} ORDER BY created_at DESC LIMIT $6 OFFSET $7`,
              params
            ),
            pool.query(
              `${baseCte} SELECT COUNT(*)::int AS total,
                  COUNT(*) FILTER (WHERE status = 'Activo')::int AS active,
                  COUNT(*) FILTER (WHERE status = 'Bloqueado')::int AS blocked,
                  COUNT(*) FILTER (WHERE auth_method IN ('google', 'hybrid'))::int AS google_users,
                  COALESCE(SUM(total_spent), 0)::bigint AS total_revenue
               FROM enriched`
            ),
          ]);

          const total = listRes.rows[0]?.filtered_count || 0;
          return res.json({
            status: 'ok',
            accounts: listRes.rows.map(({ filtered_count, ...row }) => row),
            summary: summaryRes.rows[0],
            pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
          });
        } catch (err) {
          console.error('[admin_customer_accounts] Error listando cuentas:', err);
          return res.status(500).json({ status: 'error', error: 'Error al consultar cuentas de clientes' });
        }
      }
    );

    app.get(
      '/api/pedidos/admin/customer-accounts/:id',
      authenticateAdminToken,
      requirePermission('Clientes', 'ver'),
      async (req, res) => {
        try {
          const accountId = Number.parseInt(req.params.id, 10);
          if (!Number.isInteger(accountId)) {
            return res.status(400).json({ status: 'error', error: 'ID inválido' });
          }

          const { rows: accRows } = await pool.query(
            `SELECT id, name, email, email_verified, phone, phone_verified, avatar_url,
                    default_address, default_barrio, auth_method, status, blocked_at,
                    blocked_reason, blocked_by, created_at, updated_at, last_login_at,
                    last_login_platform, crm_customer_id
             FROM appmobile_customer_accounts WHERE id = $1 LIMIT 1`,
            [accountId]
          );
          if (accRows.length === 0) {
            return res.status(404).json({ status: 'error', error: 'Cuenta de cliente no encontrada' });
          }

          const [identRes, sessRes, addrRes, ordersRes] = await Promise.all([
            pool.query(
              'SELECT id, provider, provider_subject, email, email_verified, display_name, avatar_url, created_at, last_used_at FROM appmobile_customer_identities WHERE customer_account_id = $1 ORDER BY created_at ASC',
              [accountId]
            ),
            pool.query(
              'SELECT id, platform, device_name, ip_address, status, last_used_at, expires_at, revoked_at, revoked_reason, created_at FROM appmobile_customer_sessions WHERE customer_account_id = $1 ORDER BY created_at DESC LIMIT 20',
              [accountId]
            ),
            pool.query(
              'SELECT id, label, address, detail, barrio, latitude, longitude, is_default, created_at FROM appmobile_customer_addresses WHERE customer_account_id = $1 ORDER BY is_default DESC, id DESC',
              [accountId]
            ),
            pool.query(
              `SELECT id, created_at, delivery_type, payment_method, total, delivery_fee, status, delivery_status, source, address, barrio, customer_type, cart_json
               FROM pedidos_app_orders
               WHERE customer_account_id = $1
               ORDER BY created_at DESC LIMIT 100`,
              [accountId]
            ),
          ]);

          return res.json({
            status: 'ok',
            account: accRows[0],
            identities: identRes.rows,
            sessions: sessRes.rows,
            addresses: addrRes.rows,
            orders: ordersRes.rows,
          });
        } catch (err) {
          console.error('[admin_customer_accounts] Error consultando detalle:', err);
          return res.status(500).json({ status: 'error', error: 'Error al consultar detalle de cuenta' });
        }
      }
    );

    app.post(
      '/api/pedidos/admin/customer-accounts/:id/block',
      authenticateAdminToken,
      requirePermission('Clientes', 'editar'),
      async (req, res) => {
        const client = await pool.connect();
        try {
          const accountId = Number.parseInt(req.params.id, 10);
          const reason = String(req.body?.reason || 'Bloqueado por administrador').trim().slice(0, 300);
          await client.query('BEGIN');
          const { rows } = await client.query(
            `UPDATE appmobile_customer_accounts
             SET status = 'Bloqueado', blocked_at = NOW(), blocked_reason = $1, blocked_by = $2, updated_at = NOW()
             WHERE id = $3
             RETURNING id, name, email, status, blocked_at, blocked_reason`,
            [reason, req.user.id, accountId]
          );
          if (rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', error: 'Cuenta no encontrada' });
          }

          await client.query(
            "UPDATE appmobile_customer_sessions SET status = 'revoked', revoked_at = NOW(), revoked_reason = 'admin_blocked' WHERE customer_account_id = $1 AND status = 'active'",
            [accountId]
          );

          await client.query(
            `INSERT INTO pedidos_app_audit_logs (user_id, module, action, details, ip)
             VALUES ($1, 'Clientes', 'Bloquear Cuenta Cliente', $2, $3)`,
            [req.user.id, `Cuenta #${accountId} (${rows[0].email || rows[0].name}) bloqueada. Motivo: ${reason}`, String(req.ip || '').slice(0, 64)]
          ).catch(() => {});

          await client.query('COMMIT');
          return res.json({ status: 'ok', message: 'Cuenta bloqueada y sesiones revocadas', account: rows[0] });
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          console.error('[admin_customer_accounts] Error bloqueando cuenta:', err);
          return res.status(500).json({ status: 'error', error: 'Error al bloquear cuenta' });
        } finally {
          client.release();
        }
      }
    );

    app.post(
      '/api/pedidos/admin/customer-accounts/:id/unblock',
      authenticateAdminToken,
      requirePermission('Clientes', 'editar'),
      async (req, res) => {
        const client = await pool.connect();
        try {
          const accountId = Number.parseInt(req.params.id, 10);
          await client.query('BEGIN');
          const { rows } = await client.query(
            `UPDATE appmobile_customer_accounts
             SET status = 'Activo', blocked_at = NULL, blocked_reason = NULL, blocked_by = NULL,
                 failed_login_attempts = 0, locked_until = NULL, updated_at = NOW()
             WHERE id = $1
             RETURNING id, name, email, status`,
            [accountId]
          );
          if (rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ status: 'error', error: 'Cuenta no encontrada' });
          }

          await client.query(
            `INSERT INTO pedidos_app_audit_logs (user_id, module, action, details, ip)
             VALUES ($1, 'Clientes', 'Desbloquear Cuenta Cliente', $2, $3)`,
            [req.user.id, `Cuenta #${accountId} (${rows[0].email || rows[0].name}) desbloqueada.`, String(req.ip || '').slice(0, 64)]
          ).catch(() => {});

          await client.query('COMMIT');
          return res.json({ status: 'ok', message: 'Cuenta desbloqueada', account: rows[0] });
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          return res.status(500).json({ status: 'error', error: 'Error al desbloquear cuenta' });
        } finally {
          client.release();
        }
      }
    );

    app.post(
      '/api/pedidos/admin/customer-accounts/:id/revoke-sessions',
      authenticateAdminToken,
      requirePermission('Clientes', 'editar'),
      async (req, res) => {
        try {
          const accountId = Number.parseInt(req.params.id, 10);
          const { rowCount } = await pool.query(
            "UPDATE appmobile_customer_sessions SET status = 'revoked', revoked_at = NOW(), revoked_reason = 'admin_revoked' WHERE customer_account_id = $1 AND status = 'active'",
            [accountId]
          );
          await pool.query(
            `INSERT INTO pedidos_app_audit_logs (user_id, module, action, details, ip)
             VALUES ($1, 'Clientes', 'Revocar Sesiones Cliente', $2, $3)`,
            [req.user.id, `Revocadas ${rowCount} sesiones activas de la cuenta cliente #${accountId}.`, String(req.ip || '').slice(0, 64)]
          ).catch(() => {});
          return res.json({ status: 'ok', revoked_count: rowCount, message: `Se revocaron ${rowCount} sesiones activas.` });
        } catch (err) {
          return res.status(500).json({ status: 'error', error: 'Error al revocar sesiones' });
        }
      }
    );
  }

  return {
    authenticateCustomerToken,
    optionalCustomerAuth,
    CUSTOMER_JWT_SECRET,
  };
};
