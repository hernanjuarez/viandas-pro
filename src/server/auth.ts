/**
 * Autenticación multi-tenant (E8.1.2).
 *
 * Qué sí hace: hash y verificación de contraseñas con PBKDF2/WebCrypto,
 * sesiones con token opaco (solo se guarda su hash SHA-256), resolución del
 * contexto de sesión con renovación deslizante, y los seis handlers públicos
 * de `/api/auth/*`.
 *
 * Qué NO hace (etapas posteriores): no filtra consultas de negocio por
 * `business_id` (E8.1.3), no adopta el negocio legacy sin dueño (E8.1.6) y no
 * implementa rate limiting ni verificación de email. Tampoco registra tokens,
 * hashes, cookies ni contraseñas en logs.
 */

import { isUniqueConstraintError } from "./errors";
import { json } from "./http";
import {
  isValidAppBaseUrl,
  isResendConfigured,
  sendPasswordResetEmail,
  type MailerEnv,
} from "./mailer";

/**
 * Variables de entorno de autenticación. `Env` (worker-configuration.d.ts) solo
 * tipa `viandas_pro_db`; estas variables llegan por entorno/secret en el
 * despliegue y las inyecta QA en los tests. No se regeneran tipos globales para
 * no tocar `wrangler.jsonc`.
 */
export type AuthEnv = Env &
  MailerEnv & {
    AUTH_INVITE_CODE?: string;
  };

/**
 * Contexto mínimo que expone la resolución de sesión. `businessId` queda en
 * `null` para usuarios cuyo negocio todavía no tiene dueño (negocio legacy);
 * la adopción se decide en E8.1.6, no acá.
 *
 * `renewedCookie` solo está presente cuando esta misma request disparó la
 * renovación deslizante. Contiene el `Set-Cookie` ya armado con el MISMO token
 * que trajo la request y los atributos de `buildSessionCookie`, para que el
 * navegador no descarte la cookie a los 30 días del login (el UPDATE en DB no
 * la extiende por sí solo). Sin renovación queda `undefined`.
 */
export type SessionContext = {
  userId: number;
  businessId: number | null;
  sessionId: number;
  renewedCookie?: string;
};

/** Contexto interno con el vencimiento (lo usa `/me` para informarlo). */
type FullSessionContext = SessionContext & {
  expiresAt: string;
};

// ---------------------------------------------------------------------------
// Constantes
// ---------------------------------------------------------------------------

/**
 * Iteraciones de PBKDF2 con SHA-256. 100_000 es el mínimo recomendado por OWASP
 * para PBKDF2-SHA256 y, en el runtime de Workers, el `deriveBits` nativo lo
 * resuelve en pocos milisegundos, así que no compromete el límite de CPU.
 */
const PBKDF2_ITERATIONS = 100_000;
const PASSWORD_KEY_LENGTH_BITS = 256;
const SALT_BYTES = 16;
const SESSION_TOKEN_BYTES = 32;

const SESSION_COOKIE_NAME = "viandas_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 días
const SESSION_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60; // 2_592_000
/** Renovación deslizante: si faltan menos de 15 días, se extiende a 30. */
const SESSION_RENEWAL_THRESHOLD_MS = 15 * 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000; // 1 hora

const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 200;
const EMAIL_MAX_LENGTH = 254;
const BUSINESS_NAME_MAX_LENGTH = 120;

/**
 * Límite de cuerpo para los endpoints de autenticación. Se aplica ANTES de
 * parsear JSON: un cuerpo mayor se corta mientras se lee la stream (no se
 * confía solo en `Content-Length`, que puede mentir o faltar).
 */
const MAX_AUTH_BODY_BYTES = 16 * 1024;

// ---------------------------------------------------------------------------
// Mensajes (español rioplatense). Los códigos internos no se exponen.
// ---------------------------------------------------------------------------

const INVALID_BODY_MESSAGE = "Revisá los datos enviados.";
const BODY_TOO_LARGE_MESSAGE = "La solicitud es demasiado grande.";
const REGISTRATION_CLOSED_MESSAGE = "El registro está cerrado por invitación.";
const INVALID_EMAIL_MESSAGE = "Ingresá un email válido.";
const INVALID_PASSWORD_MESSAGE =
  "La contraseña debe tener entre 8 y 200 caracteres.";
const INVALID_BUSINESS_NAME_MESSAGE =
  "Ingresá el nombre del negocio (hasta 120 caracteres).";
const DUPLICATE_EMAIL_MESSAGE = "Ya existe una cuenta con ese email.";
const INVALID_CREDENTIALS_MESSAGE = "Email o contraseña inválidos.";
const SESSION_REQUIRED_MESSAGE =
  "No hay sesión iniciada. Iniciá sesión para continuar.";
const INVALID_RESET_LINK_MESSAGE =
  "El enlace no es válido o ya expiró. Pedí uno nuevo.";
const PASSWORD_RESET_RESPONSE =
  "Si el email existe, te enviamos un enlace para restablecer tu contraseña.";
const LOGOUT_MESSAGE = "Sesión cerrada correctamente.";
const PASSWORD_UPDATED_MESSAGE = "Contraseña actualizada. Iniciá sesión.";
const METHOD_NOT_ALLOWED_MESSAGE = "Método no permitido.";
const REGISTER_ERROR_MESSAGE = "No se pudo crear la cuenta. Intentá de nuevo.";
const LOGIN_ERROR_MESSAGE = "No se pudo iniciar sesión. Intentá de nuevo.";
const LOGOUT_ERROR_MESSAGE = "No se pudo cerrar la sesión. Intentá de nuevo.";
const SESSION_ERROR_MESSAGE =
  "No se pudo consultar la sesión. Intentá de nuevo.";
const RESET_ERROR_MESSAGE =
  "No se pudo actualizar la contraseña. Intentá de nuevo.";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---------------------------------------------------------------------------
// Criptografía (WebCrypto)
// ---------------------------------------------------------------------------

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

/** base64url sin relleno, apto para tokens en URL y cookies. */
function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function derivePasswordBits(
  password: string,
  salt: Uint8Array<ArrayBuffer>
): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );

  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt,
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256",
    },
    keyMaterial,
    PASSWORD_KEY_LENGTH_BITS
  );

  return new Uint8Array(bits);
}

export type PasswordHash = {
  hash: string;
  salt: string;
};

/**
 * Deriva un hash PBKDF2 con sal aleatoria de 16 bytes. Devuelve sal y hash en
 * base64, que es lo que se persiste en `users.password_salt`/`password_hash`.
 */
export async function hashPassword(password: string): Promise<PasswordHash> {
  const salt = new Uint8Array(SALT_BYTES);
  crypto.getRandomValues(salt);

  const derived = await derivePasswordBits(password, salt);

  return {
    hash: bytesToBase64(derived),
    salt: bytesToBase64(salt),
  };
}

/** Comparación en tiempo constante de dos buffers del mismo largo. */
function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }

  let difference = 0;

  for (let index = 0; index < a.length; index += 1) {
    difference |= a[index] ^ b[index];
  }

  return difference === 0;
}

/**
 * Verifica una contraseña contra la sal y el hash guardados. La comparación es
 * en tiempo constante para no filtrar información por el tiempo de respuesta.
 */
export async function verifyPassword(
  password: string,
  saltB64: string,
  hashB64: string
): Promise<boolean> {
  const salt = base64ToBytes(saltB64);
  const expected = base64ToBytes(hashB64);
  const derived = await derivePasswordBits(password, salt);

  return timingSafeEqual(derived, expected);
}

/**
 * Credenciales "fantasma" para el login cuando el usuario no existe: se deriva
 * igual contra un hash válido para que el tiempo de respuesta no delate si el
 * email está registrado. Se calcula una vez y se cachea.
 */
let ghostCredentialsPromise: Promise<PasswordHash> | null = null;

function getGhostCredentials(): Promise<PasswordHash> {
  if (ghostCredentialsPromise === null) {
    ghostCredentialsPromise = hashPassword(
      "credencial-fantasma-tiempo-constante"
    );
  }

  return ghostCredentialsPromise;
}

async function consumePasswordCheck(password: string): Promise<void> {
  const ghost = await getGhostCredentials();
  await verifyPassword(password, ghost.salt, ghost.hash);
}

/** Genera un token opaco de 32 bytes (base64url). */
function generateToken(): string {
  const bytes = new Uint8Array(SESSION_TOKEN_BYTES);
  crypto.getRandomValues(bytes);

  return bytesToBase64Url(bytes);
}

/** SHA-256 en hex: es lo único que se guarda del token. */
async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );

  let hex = "";

  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }

  return hex;
}

// ---------------------------------------------------------------------------
// Cookies de sesión
// ---------------------------------------------------------------------------

function buildSessionCookie(token: string): string {
  return [
    `${SESSION_COOKIE_NAME}=${token}`,
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${SESSION_COOKIE_MAX_AGE_SECONDS}`,
  ].join("; ");
}

function buildClearedSessionCookie(): string {
  return [
    `${SESSION_COOKIE_NAME}=`,
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=0",
  ].join("; ");
}

/**
 * Lee el token de sesión de la cabecera `Cookie`. Devuelve `null` si no está.
 * No registra ni devuelve el token por ningún otro medio.
 */
export function readSessionToken(request: Request): string | null {
  const header = request.headers.get("Cookie");

  if (header === null) {
    return null;
  }

  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const equalsIndex = trimmed.indexOf("=");

    if (equalsIndex === -1) {
      continue;
    }

    const name = trimmed.slice(0, equalsIndex).trim();

    if (name === SESSION_COOKIE_NAME) {
      const value = trimmed.slice(equalsIndex + 1).trim();

      return value === "" ? null : value;
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Resolución y creación de sesiones
// ---------------------------------------------------------------------------

type SessionLookupRow = {
  session_id: number;
  user_id: number;
  expires_at: string;
  business_id: number | null;
};

/**
 * Busca la sesión por hash de token, valida vigencia y resuelve el negocio del
 * usuario. Aplica renovación deslizante: si faltan menos de 15 días para
 * vencer, extiende la sesión a 30 días con un UPDATE acotado.
 */
async function loadFullSession(
  request: Request,
  env: AuthEnv
): Promise<FullSessionContext | null> {
  const token = readSessionToken(request);

  if (token === null) {
    return null;
  }

  const tokenHash = await sha256Hex(token);
  const now = new Date();
  const nowIso = now.toISOString();

  const session = await env.viandas_pro_db
    .prepare(
      `SELECT s.id AS session_id,
              s.user_id AS user_id,
              s.expires_at AS expires_at,
              b.id AS business_id
         FROM sessions AS s
         JOIN users AS u ON u.id = s.user_id
         LEFT JOIN businesses AS b ON b.owner_user_id = s.user_id
        WHERE s.token_hash = ?
          AND s.revoked_at IS NULL
          AND s.expires_at > ?
        LIMIT 1`
    )
    .bind(tokenHash, nowIso)
    .first<SessionLookupRow>();

  if (!session) {
    return null;
  }

  let expiresAt = session.expires_at;
  let renewedCookie: string | undefined;
  const expiresInMs = new Date(expiresAt).getTime() - now.getTime();

  if (expiresInMs < SESSION_RENEWAL_THRESHOLD_MS) {
    expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();

    await env.viandas_pro_db
      .prepare(
        "UPDATE sessions SET expires_at = ? WHERE id = ? AND revoked_at IS NULL"
      )
      .bind(expiresAt, session.session_id)
      .run();

    // La renovación en DB no basta: la cookie del navegador vence a los 30 días
    // del login. Se reconstruye con el mismo token (nunca se genera uno nuevo)
    // y los mismos atributos, para que la respuesta la reemita.
    renewedCookie = buildSessionCookie(token);
  }

  return {
    userId: session.user_id,
    businessId: session.business_id ?? null,
    sessionId: session.session_id,
    expiresAt,
    renewedCookie,
  };
}

/**
 * Resuelve el contexto de una request autenticada. Devuelve `null` si no hay
 * cookie, si la sesión no existe, está revocada o vencida.
 */
export async function getSessionContext(
  request: Request,
  env: AuthEnv
): Promise<SessionContext | null> {
  const full = await loadFullSession(request, env);

  if (full === null) {
    return null;
  }

  return {
    userId: full.userId,
    businessId: full.businessId,
    sessionId: full.sessionId,
    renewedCookie: full.renewedCookie,
  };
}

/**
 * Crea una sesión nueva y devuelve el token en claro (el hash es lo que se
 * guarda). Borra de forma oportunista las sesiones vencidas del usuario para no
 * acumular filas muertas; es acotado por `user_id`.
 */
async function createSessionForUser(
  env: AuthEnv,
  userId: number
): Promise<{ token: string; expiresAt: string }> {
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
  const token = generateToken();
  const tokenHash = await sha256Hex(token);

  await env.viandas_pro_db.batch([
    env.viandas_pro_db
      .prepare(
        "DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?"
      )
      .bind(userId, nowIso),
    env.viandas_pro_db
      .prepare(
        "INSERT INTO sessions (user_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?)"
      )
      .bind(userId, tokenHash, nowIso, expiresAt),
  ]);

  return { token, expiresAt };
}

// ---------------------------------------------------------------------------
// Helpers de validación y request
// ---------------------------------------------------------------------------

type AuthBodyResult =
  | { status: "ok"; body: Record<string, unknown> }
  | { status: "invalid" }
  | { status: "too_large" };

/**
 * Lee y parsea el cuerpo JSON de un endpoint de auth con un tope de 16 KiB.
 *
 * No se usa `request.json()`: primero se descarta rápidamente un
 * `Content-Length` declarado por encima del límite y, además, se corta la
 * lectura de la stream apenas se superan los 16 KiB. Así un cliente que miente
 * en el header (o lo omite) tampoco logra que se lea el cuerpo completo. JSON
 * inválido pero chico sigue siendo `invalid` (400), sin regresión.
 */
async function readAuthJsonBody(request: Request): Promise<AuthBodyResult> {
  const contentLength = request.headers.get("Content-Length");

  if (contentLength !== null) {
    const declared = Number(contentLength);

    if (Number.isFinite(declared) && declared > MAX_AUTH_BODY_BYTES) {
      return { status: "too_large" };
    }
  }

  if (request.body === null) {
    return { status: "invalid" };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      if (value === undefined) {
        continue;
      }

      total += value.byteLength;

      if (total > MAX_AUTH_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return { status: "too_large" };
      }

      chunks.push(value);
    }
  } catch {
    return { status: "invalid" };
  }

  const bytes = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const data: unknown = JSON.parse(text);

    if (data === null || typeof data !== "object" || Array.isArray(data)) {
      return { status: "invalid" };
    }

    return { status: "ok", body: data as Record<string, unknown> };
  } catch {
    return { status: "invalid" };
  }
}

/** Normaliza el email a `trim().toLowerCase()` y valida formato y largo. */
function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const email = value.trim().toLowerCase();

  if (email.length === 0 || email.length > EMAIL_MAX_LENGTH) {
    return null;
  }

  if (!EMAIL_PATTERN.test(email)) {
    return null;
  }

  return email;
}

function isValidPassword(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= PASSWORD_MIN_LENGTH &&
    value.length <= PASSWORD_MAX_LENGTH
  );
}

/**
 * Construye el enlace de restablecimiento con el token en el FRAGMENTO
 * (`#token=`), nunca en la query string. Los fragmentos no se envían al
 * servidor ni aparecen en logs de acceso o en la cabecera `Referer`.
 *
 * Función pura y exportada para poder testearla sin levantar el Worker.
 * E8.1.4: la página debe leer `location.hash`, limpiarlo con
 * `history.replaceState` y enviar el token en el body JSON del reset.
 */
export function buildPasswordResetLink(
  baseUrl: string,
  token: string
): string {
  const normalized = baseUrl.trim().replace(/\/+$/, "");

  return `${normalized}/reset-password#token=${encodeURIComponent(token)}`;
}

/**
 * Base para construir el enlace: `APP_BASE_URL` si está configurado y es válido
 * (HTTPS o localhost); `null` si está configurado pero es inválido.
 *
 * Fail-closed (M2): si Resend está configurado no se deriva nunca la base del
 * `Host`/origen del request, porque un header `Host` controlado por el atacante
 * podría inyectar un dominio ajeno en el enlace del correo. Sin `APP_BASE_URL`
 * válido se devuelve `null` y `requestPasswordReset` responde el 200 genérico
 * sin crear el token ni enviar el correo.
 *
 * El fallback al origen del request queda SOLO para entornos sin Resend
 * (desarrollo/tests), donde no se envía ningún correo.
 */
function resolveAppBaseUrl(env: AuthEnv, request: Request): string | null {
  const configured =
    typeof env.APP_BASE_URL === "string" ? env.APP_BASE_URL.trim() : "";

  if (configured !== "") {
    return isValidAppBaseUrl(configured)
      ? configured.replace(/\/+$/, "")
      : null;
  }

  if (isResendConfigured(env)) {
    return null;
  }

  return new URL(request.url).origin;
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/**
 * POST /api/auth/register (público, cerrado por invitación).
 *
 * Orden: cuerpo → invitación (403) → email/password/businessName (400) →
 * duplicado (409) → batch user + business → sesión + cookie (201).
 */
async function register(request: Request, env: AuthEnv): Promise<Response> {
  const parsed = await readAuthJsonBody(request);

  if (parsed.status !== "ok") {
    return parsed.status === "too_large"
      ? json({ error: BODY_TOO_LARGE_MESSAGE }, 413)
      : json({ error: INVALID_BODY_MESSAGE }, 400);
  }

  const body = parsed.body;

  // Registro por invitación: si no hay código configurado o no coincide, se
  // responde 403 sin revelar nada más del esquema de validación.
  const configuredInvite =
    typeof env.AUTH_INVITE_CODE === "string" ? env.AUTH_INVITE_CODE : "";
  const providedInvite =
    typeof body.inviteCode === "string" ? body.inviteCode : "";

  if (configuredInvite === "" || providedInvite !== configuredInvite) {
    return json({ error: REGISTRATION_CLOSED_MESSAGE }, 403);
  }

  const email = normalizeEmail(body.email);

  if (email === null) {
    return json({ error: INVALID_EMAIL_MESSAGE }, 400);
  }

  if (!isValidPassword(body.password)) {
    return json({ error: INVALID_PASSWORD_MESSAGE }, 400);
  }

  if (typeof body.businessName !== "string") {
    return json({ error: INVALID_BUSINESS_NAME_MESSAGE }, 400);
  }

  const businessName = body.businessName.trim();

  if (
    businessName.length < 1 ||
    businessName.length > BUSINESS_NAME_MAX_LENGTH
  ) {
    return json({ error: INVALID_BUSINESS_NAME_MESSAGE }, 400);
  }

  try {
    const existing = await env.viandas_pro_db
      .prepare("SELECT id FROM users WHERE lower(trim(email)) = ?")
      .bind(email)
      .first<{ id: number }>();

    if (existing) {
      return json({ error: DUPLICATE_EMAIL_MESSAGE }, 409);
    }

    const { hash, salt } = await hashPassword(body.password);
    const nowIso = new Date().toISOString();

    try {
      // Alta atómica: usuario y su negocio en un único batch. El negocio se
      // vincula con el usuario recién insertado por email (único).
      await env.viandas_pro_db.batch([
        env.viandas_pro_db
          .prepare(
            "INSERT INTO users (email, password_hash, password_salt, last_login_at) VALUES (?, ?, ?, ?)"
          )
          .bind(email, hash, salt, nowIso),
        env.viandas_pro_db
          .prepare(
            "INSERT INTO businesses (owner_user_id, name) SELECT id, ? FROM users WHERE lower(trim(email)) = ?"
          )
          .bind(businessName, email),
      ]);
    } catch (error) {
      // Dos registros simultáneos con el mismo email: el índice único corta al
      // segundo; se traduce a 409 sin exponer el error de SQLite.
      if (isUniqueConstraintError(error)) {
        return json({ error: DUPLICATE_EMAIL_MESSAGE }, 409);
      }

      throw error;
    }

    const ids = await env.viandas_pro_db
      .prepare(
        `SELECT u.id AS user_id, b.id AS business_id
           FROM users AS u
           JOIN businesses AS b ON b.owner_user_id = u.id
          WHERE lower(trim(u.email)) = ?`
      )
      .bind(email)
      .first<{ user_id: number; business_id: number }>();

    if (!ids) {
      console.error("Registro creado pero no se pudieron leer sus ids.");
      return json({ error: REGISTER_ERROR_MESSAGE }, 500);
    }

    const session = await createSessionForUser(env, ids.user_id);

    return json(
      {
        user: { id: ids.user_id, email },
        business: { id: ids.business_id, name: businessName },
      },
      201,
      { "Set-Cookie": buildSessionCookie(session.token) }
    );
  } catch (error) {
    console.error("Error al registrar la cuenta:", error);
    return json({ error: REGISTER_ERROR_MESSAGE }, 500);
  }
}

/**
 * POST /api/auth/login (público).
 *
 * Usuario inexistente y contraseña errónea devuelven el mismo 401 genérico. En
 * el caso inexistente se deriva igual contra credenciales fantasma para no
 * delatar la existencia por el tiempo de respuesta.
 */
async function login(request: Request, env: AuthEnv): Promise<Response> {
  const parsed = await readAuthJsonBody(request);

  if (parsed.status !== "ok") {
    return parsed.status === "too_large"
      ? json({ error: BODY_TOO_LARGE_MESSAGE }, 413)
      : json({ error: INVALID_BODY_MESSAGE }, 400);
  }

  const body = parsed.body;
  const rawEmail = body.email;
  const rawPassword = body.password;

  // Acotado antes de cualquier PBKDF2: tipos y longitudes fuera de rango no
  // llegan a derivar un hash. El registro conserva sus 400 específicos; el
  // login responde siempre el mismo 401 genérico.
  if (
    typeof rawEmail !== "string" ||
    rawEmail.length > EMAIL_MAX_LENGTH ||
    typeof rawPassword !== "string" ||
    rawPassword.length < PASSWORD_MIN_LENGTH ||
    rawPassword.length > PASSWORD_MAX_LENGTH
  ) {
    return json({ error: INVALID_CREDENTIALS_MESSAGE }, 401);
  }

  const email = normalizeEmail(rawEmail);
  const password = rawPassword;

  if (email === null) {
    await consumePasswordCheck(password);
    return json({ error: INVALID_CREDENTIALS_MESSAGE }, 401);
  }

  try {
    const user = await env.viandas_pro_db
      .prepare(
        "SELECT id, email, password_hash, password_salt FROM users WHERE lower(trim(email)) = ?"
      )
      .bind(email)
      .first<{
        id: number;
        email: string;
        password_hash: string;
        password_salt: string;
      }>();

    if (!user) {
      await consumePasswordCheck(password);
      return json({ error: INVALID_CREDENTIALS_MESSAGE }, 401);
    }

    const valid = await verifyPassword(
      password,
      user.password_salt,
      user.password_hash
    );

    if (!valid) {
      return json({ error: INVALID_CREDENTIALS_MESSAGE }, 401);
    }

    const nowIso = new Date().toISOString();

    await env.viandas_pro_db
      .prepare("UPDATE users SET last_login_at = ? WHERE id = ?")
      .bind(nowIso, user.id)
      .run();

    const session = await createSessionForUser(env, user.id);

    const business = await env.viandas_pro_db
      .prepare(
        "SELECT id, name FROM businesses WHERE owner_user_id = ? LIMIT 1"
      )
      .bind(user.id)
      .first<{ id: number; name: string }>();

    return json(
      {
        user: { id: user.id, email: user.email },
        business: business ? { id: business.id, name: business.name } : null,
      },
      200,
      { "Set-Cookie": buildSessionCookie(session.token) }
    );
  } catch (error) {
    console.error("Error al iniciar sesión:", error);
    return json({ error: LOGIN_ERROR_MESSAGE }, 500);
  }
}

/** POST /api/auth/logout (requiere sesión): revoca la sesión actual. */
async function logout(request: Request, env: AuthEnv): Promise<Response> {
  const session = await loadFullSession(request, env);

  if (session === null) {
    return json({ error: SESSION_REQUIRED_MESSAGE }, 401);
  }

  try {
    const nowIso = new Date().toISOString();

    await env.viandas_pro_db
      .prepare(
        "UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL"
      )
      .bind(nowIso, session.sessionId)
      .run();

    return json({ message: LOGOUT_MESSAGE }, 200, {
      "Set-Cookie": buildClearedSessionCookie(),
    });
  } catch (error) {
    console.error("Error al cerrar sesión:", error);
    return json({ error: LOGOUT_ERROR_MESSAGE }, 500);
  }
}

/** GET /api/auth/me (requiere sesión). */
async function me(request: Request, env: AuthEnv): Promise<Response> {
  const session = await loadFullSession(request, env);

  if (session === null) {
    return json({ error: SESSION_REQUIRED_MESSAGE }, 401);
  }

  try {
    const user = await env.viandas_pro_db
      .prepare("SELECT email FROM users WHERE id = ?")
      .bind(session.userId)
      .first<{ email: string }>();

    if (!user) {
      return json({ error: SESSION_REQUIRED_MESSAGE }, 401);
    }

    let business: { id: number; name: string } | null = null;

    if (session.businessId !== null) {
      const row = await env.viandas_pro_db
        .prepare("SELECT id, name FROM businesses WHERE id = ?")
        .bind(session.businessId)
        .first<{ id: number; name: string }>();

      if (row) {
        business = { id: row.id, name: row.name };
      }
    }

    return json(
      {
        user: { id: session.userId, email: user.email },
        business,
        sessionExpiresAt: session.expiresAt,
      },
      200,
      // Si `loadFullSession` renovó la sesión, `/me` reemite la cookie con el
      // mismo token. Sin renovación no se agrega `Set-Cookie`.
      session.renewedCookie !== undefined
        ? { "Set-Cookie": session.renewedCookie }
        : {}
    );
  } catch (error) {
    console.error("Error al consultar la sesión:", error);
    return json({ error: SESSION_ERROR_MESSAGE }, 500);
  }
}

/**
 * POST /api/auth/password/request (público).
 *
 * Siempre responde el mismo 200, exista o no el email. Si existe, invalida los
 * resets previos sin usar, crea un token nuevo (hash en DB, 1 h) y dispara el
 * correo. Errores de envío o de base no cambian la respuesta ni filtran datos.
 */
async function requestPasswordReset(
  request: Request,
  env: AuthEnv
): Promise<Response> {
  const parsed = await readAuthJsonBody(request);

  if (parsed.status !== "ok") {
    return parsed.status === "too_large"
      ? json({ error: BODY_TOO_LARGE_MESSAGE }, 413)
      : json({ error: INVALID_BODY_MESSAGE }, 400);
  }

  const body = parsed.body;
  const email = normalizeEmail(body.email);

  if (email === null) {
    return json({ message: PASSWORD_RESET_RESPONSE }, 200);
  }

  // Base del enlace validada antes de crear el token: si `APP_BASE_URL` está
  // configurado pero es inválido, o si Resend está configurado y falta
  // `APP_BASE_URL` (fail-closed M2), no se genera reset ni se envía correo. La
  // respuesta pública es exactamente la misma.
  const baseUrl = resolveAppBaseUrl(env, request);

  if (baseUrl === null) {
    return json({ message: PASSWORD_RESET_RESPONSE }, 200);
  }

  try {
    const user = await env.viandas_pro_db
      .prepare("SELECT id, email FROM users WHERE lower(trim(email)) = ?")
      .bind(email)
      .first<{ id: number; email: string }>();

    if (user) {
      const now = new Date();
      const nowIso = now.toISOString();
      const expiresAt = new Date(
        now.getTime() + PASSWORD_RESET_TTL_MS
      ).toISOString();
      const token = generateToken();
      const tokenHash = await sha256Hex(token);

      await env.viandas_pro_db.batch([
        // Invalida los enlaces previos sin usar del usuario.
        env.viandas_pro_db
          .prepare(
            "UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL"
          )
          .bind(nowIso, user.id),
        // Limpieza oportunista de resets vencidos del mismo usuario.
        env.viandas_pro_db
          .prepare(
            "DELETE FROM password_resets WHERE user_id = ? AND expires_at <= ?"
          )
          .bind(user.id, nowIso),
        env.viandas_pro_db
          .prepare(
            "INSERT INTO password_resets (user_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?)"
          )
          .bind(user.id, tokenHash, nowIso, expiresAt),
      ]);

      // El token viaja en el fragmento (`#token=`), nunca en la query string.
      const resetUrl = buildPasswordResetLink(baseUrl, token);

      await sendPasswordResetEmail(env, { to: user.email, resetUrl });
    }
  } catch {
    // Sin datos sensibles: no se registra el email, el token ni el error crudo.
    console.warn(
      "No se pudo procesar una solicitud de restablecimiento de contraseña."
    );
  }

  return json({ message: PASSWORD_RESET_RESPONSE }, 200);
}

/**
 * POST /api/auth/password/reset (público).
 *
 * Token inexistente, usado o vencido devuelven el mismo 400. En el éxito se
 * actualiza hash + sal, se marca el reset como usado y se revocan todas las
 * sesiones del usuario (sin auto-login).
 */
async function resetPassword(
  request: Request,
  env: AuthEnv
): Promise<Response> {
  const parsed = await readAuthJsonBody(request);

  if (parsed.status !== "ok") {
    return parsed.status === "too_large"
      ? json({ error: BODY_TOO_LARGE_MESSAGE }, 413)
      : json({ error: INVALID_BODY_MESSAGE }, 400);
  }

  const body = parsed.body;

  if (typeof body.token !== "string" || body.token.trim() === "") {
    return json({ error: INVALID_RESET_LINK_MESSAGE }, 400);
  }

  if (!isValidPassword(body.newPassword)) {
    return json({ error: INVALID_PASSWORD_MESSAGE }, 400);
  }

  try {
    const tokenHash = await sha256Hex(body.token.trim());
    const nowIso = new Date().toISOString();

    // PUERTA ATÓMICA: la única decisión de validez del token es este UPDATE
    // condicionado. D1 serializa las escrituras, así que dos POST simultáneos
    // con el mismo token no pueden consumirlo los dos: el primero deja
    // `used_at` seteado y el segundo afecta 0 filas. Si no se consumió
    // exactamente una fila, se responde el 400 único sin tocar contraseña ni
    // sesiones.
    const consumed = await env.viandas_pro_db
      .prepare(
        "UPDATE password_resets SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?"
      )
      .bind(nowIso, tokenHash, nowIso)
      .run();

    if (consumed.meta.changes !== 1) {
      return json({ error: INVALID_RESET_LINK_MESSAGE }, 400);
    }

    // Desde acá el flujo es FAIL-CLOSED: el token ya quedó consumido. Si la
    // lectura del usuario o el batch final fallaran, el token no se reutiliza
    // y el usuario debe pedir un enlace nuevo (se responde 500 genérico).
    const reset = await env.viandas_pro_db
      .prepare("SELECT user_id FROM password_resets WHERE token_hash = ?")
      .bind(tokenHash)
      .first<{ user_id: number }>();

    if (!reset) {
      return json({ error: INVALID_RESET_LINK_MESSAGE }, 400);
    }

    const { hash, salt } = await hashPassword(body.newPassword);

    await env.viandas_pro_db.batch([
      env.viandas_pro_db
        .prepare(
          "UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?"
        )
        .bind(hash, salt, reset.user_id),
      // Revoca todas las sesiones abiertas del usuario.
      env.viandas_pro_db
        .prepare(
          "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL"
        )
        .bind(nowIso, reset.user_id),
    ]);

    return json({ message: PASSWORD_UPDATED_MESSAGE }, 200);
  } catch (error) {
    console.error("Error al restablecer la contraseña:", error);
    return json({ error: RESET_ERROR_MESSAGE }, 500);
  }
}

// ---------------------------------------------------------------------------
// Routing de /api/auth/*
// ---------------------------------------------------------------------------

/**
 * Despacha las rutas de autenticación. Las públicas (register, login, password
 * request/reset) no exigen sesión; `me` y `logout` la resuelven internamente.
 * Cualquier otro método sobre una ruta conocida responde 405.
 */
export async function handleAuthRoute(
  request: Request,
  env: AuthEnv,
  url: URL
): Promise<Response> {
  const { pathname } = url;

  if (pathname === "/api/auth/register") {
    return request.method === "POST"
      ? register(request, env)
      : json({ error: METHOD_NOT_ALLOWED_MESSAGE }, 405);
  }

  if (pathname === "/api/auth/login") {
    return request.method === "POST"
      ? login(request, env)
      : json({ error: METHOD_NOT_ALLOWED_MESSAGE }, 405);
  }

  if (pathname === "/api/auth/logout") {
    return request.method === "POST"
      ? logout(request, env)
      : json({ error: METHOD_NOT_ALLOWED_MESSAGE }, 405);
  }

  if (pathname === "/api/auth/me") {
    return request.method === "GET"
      ? me(request, env)
      : json({ error: METHOD_NOT_ALLOWED_MESSAGE }, 405);
  }

  if (pathname === "/api/auth/password/request") {
    return request.method === "POST"
      ? requestPasswordReset(request, env)
      : json({ error: METHOD_NOT_ALLOWED_MESSAGE }, 405);
  }

  if (pathname === "/api/auth/password/reset") {
    return request.method === "POST"
      ? resetPassword(request, env)
      : json({ error: METHOD_NOT_ALLOWED_MESSAGE }, 405);
  }

  return json({ error: "Ruta no encontrada." }, 404);
}
