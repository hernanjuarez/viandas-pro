/**
 * Envío de correos transaccionales (E8.1.2).
 *
 * Abstracción mínima: si `RESEND_API_KEY` y `RESEND_FROM_EMAIL` están
 * configurados se envía vía Resend; si falta cualquiera de los dos, la función
 * es un no-op silencioso. En ningún caso se registra el destinatario, el token
 * ni el enlace: el warn es siempre genérico.
 *
 * E8.1.4 (frontend) — DEPENDENCIA: el enlace de restablecimiento lleva el token
 * en el fragmento (`/reset-password#token=<token>`), nunca en la query string.
 * La página de reset deberá leerlo con `location.hash`, limpiarlo con
 * `history.replaceState` (para que no quede en el historial) y enviarlo en el
 * body JSON de `POST /api/auth/password/reset`. Los fragmentos no viajan al
 * servidor ni quedan en logs de acceso, a diferencia de `?token=`.
 */

export type MailerEnv = {
  RESEND_API_KEY?: string;
  RESEND_FROM_EMAIL?: string;
  APP_BASE_URL?: string;
};

export type ResetEmailInput = {
  to: string;
  resetUrl: string;
};

const RESEND_ENDPOINT = "https://api.resend.com/emails";
const SUBJECT = "Restablecé tu contraseña de Viandas Pro";
const GENERIC_WARNING =
  "No se pudo enviar el correo de restablecimiento de contraseña.";

/**
 * Valida `APP_BASE_URL`: debe parsear como URL y ser HTTPS. La única excepción
 * es `http://localhost` / `http://127.0.0.1` (dev y tests). Todo lo demás se
 * considera inválido y el mailer no envía.
 *
 * También se rechazan URLs con credenciales embebidas (`user:pass@`): un enlace
 * de restablecimiento nunca debe contenerlas.
 */
export function isValidAppBaseUrl(value: string): boolean {
  let url: URL;

  try {
    url = new URL(value.trim());
  } catch {
    return false;
  }

  if (url.username !== "" || url.password !== "") {
    return false;
  }

  if (url.protocol === "https:") {
    return true;
  }

  if (url.protocol !== "http:") {
    return false;
  }

  return url.hostname === "localhost" || url.hostname === "127.0.0.1";
}

/**
 * Indica si Resend está configurado para enviar correos reales, es decir, si
 * `RESEND_API_KEY` y `RESEND_FROM_EMAIL` están presentes y no vacíos. Lo usa la
 * resolución de `APP_BASE_URL` para no derivar el enlace del `Host` del request
 * cuando hay envío real configurado (fail-closed, M2).
 */
export function isResendConfigured(env: MailerEnv): boolean {
  const apiKey =
    typeof env.RESEND_API_KEY === "string" ? env.RESEND_API_KEY.trim() : "";
  const from =
    typeof env.RESEND_FROM_EMAIL === "string"
      ? env.RESEND_FROM_EMAIL.trim()
      : "";

  return apiKey !== "" && from !== "";
}

/** Escapa un texto para insertarlo en HTML (basta para una URL y texto plano). */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Envía el enlace de restablecimiento. Errores de red o de la API de Resend se
 * tragan con un warn genérico para no filtrar datos ni cambiar la respuesta del
 * endpoint (que siempre es la misma, exista o no el email).
 *
 * Degradación:
 * - Sin ninguna de las dos variables de Resend: no-op silencioso (como antes).
 * - Con una sola configurada o vacía: no-op + warn genérico.
 * - `APP_BASE_URL` definido pero inválido (no HTTPS, salvo localhost): no-op +
 *   warn genérico. Nunca se registran email, token, URL ni valores de config.
 */
export async function sendPasswordResetEmail(
  env: MailerEnv,
  input: ResetEmailInput
): Promise<void> {
  const apiKey =
    typeof env.RESEND_API_KEY === "string" ? env.RESEND_API_KEY.trim() : "";
  const from =
    typeof env.RESEND_FROM_EMAIL === "string"
      ? env.RESEND_FROM_EMAIL.trim()
      : "";

  if (apiKey === "" && from === "") {
    return;
  }

  if (apiKey === "" || from === "") {
    console.warn(GENERIC_WARNING);
    return;
  }

  const configuredBase =
    typeof env.APP_BASE_URL === "string" ? env.APP_BASE_URL.trim() : "";

  if (configuredBase !== "" && !isValidAppBaseUrl(configuredBase)) {
    console.warn(GENERIC_WARNING);
    return;
  }

  const text = [
    "Para restablecer tu contraseña, entrá a este enlace:",
    input.resetUrl,
    "",
    "El enlace vence en 1 hora. Si no lo pediste, ignorá este correo.",
  ].join("\n");

  const html = `<p>Para restablecer tu contraseña, entrá a este enlace:</p><p><a href="${escapeHtml(
    input.resetUrl
  )}">Restablecer contraseña</a></p><p>El enlace vence en 1 hora. Si no lo pediste, ignorá este correo.</p>`;

  try {
    const response = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: input.to,
        subject: SUBJECT,
        text,
        html,
      }),
    });

    if (!response.ok) {
      console.warn(GENERIC_WARNING);
    }
  } catch {
    console.warn(GENERIC_WARNING);
  }
}
