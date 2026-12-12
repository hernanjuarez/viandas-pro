import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  ArrowLeft,
  KeyRound,
  Leaf,
  LogOut,
  Mail,
  ShieldCheck,
} from "lucide-react";

/**
 * Autenticación (E8.1.4).
 *
 * Conecta la interfaz con los endpoints ya existentes de `src/server/auth.ts`,
 * sin agregar ni cambiar contratos:
 *  - GET  /api/auth/me                → ¿hay sesión? ¿tiene negocio?
 *  - POST /api/auth/login             → inicia sesión (cookie HttpOnly)
 *  - POST /api/auth/register          → alta por invitación (crea sesión)
 *  - POST /api/auth/logout            → revoca la sesión actual
 *  - POST /api/auth/password/request  → envía el enlace (respuesta genérica)
 *  - POST /api/auth/password/reset    → { token, newPassword }
 *
 * La sesión vive en una cookie HttpOnly que maneja el navegador: acá nunca se
 * leen ni se guardan tokens en JavaScript, `localStorage` ni `sessionStorage`.
 * El token del enlace de recupero se lee solo del fragmento de la URL
 * (`#token=…`), se limpia con `history.replaceState` y viaja únicamente en el
 * cuerpo JSON del reset.
 */

export type AuthUser = {
  id: number;
  email: string;
};

export type AuthBusiness = {
  id: number;
  name: string;
};

/** Sesión confirmada por `/api/auth/me` o por login/registro. */
export type AuthenticatedSession = {
  user: AuthUser;
  business: AuthBusiness;
};

export type AuthActions = {
  logout: () => void;
  loggingOut: boolean;
  logoutError: string | null;
};

type AuthGateProps = {
  children: (
    session: AuthenticatedSession,
    actions: AuthActions
  ) => ReactNode;
};

// ---------------------------------------------------------------------------
// Constantes espejo del contrato de auth.ts
// ---------------------------------------------------------------------------

const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 200;
const BUSINESS_NAME_MAX_LENGTH = 120;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const SESSION_EXPIRED_MESSAGE =
  "Tu sesión expiró. Iniciá sesión de nuevo.";
const NETWORK_ERROR_MESSAGE =
  "No pudimos conectar con el servidor. Revisá tu conexión e intentá de nuevo.";
const GENERIC_SESSION_ERROR =
  "No pudimos verificar tu sesión. Intentá de nuevo.";
const LOGIN_ERROR_MESSAGE = "No se pudo iniciar sesión. Intentá de nuevo.";
const REGISTER_ERROR_MESSAGE = "No se pudo crear la cuenta. Intentá de nuevo.";
const RESET_ERROR_MESSAGE =
  "No se pudo actualizar la contraseña. Intentá de nuevo.";
const PASSWORD_RESET_RESPONSE =
  "Si el email existe, te enviamos un enlace para restablecer tu contraseña.";
const PASSWORD_UPDATED_MESSAGE = "Contraseña actualizada. Iniciá sesión.";

// ---------------------------------------------------------------------------
// Helpers de respuesta
// ---------------------------------------------------------------------------

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  return value as UnknownRecord;
}

function parseUser(value: unknown): AuthUser | null {
  const record = asRecord(value);

  if (!record) return null;

  const { id, email } = record;

  if (
    typeof id !== "number" ||
    !Number.isInteger(id) ||
    id <= 0 ||
    typeof email !== "string" ||
    email.trim() === ""
  ) {
    return null;
  }

  return { id, email };
}

/**
 * `null` cuando el negocio no existe; `"invalid"` cuando el campo vino
 * deformado. Separar ambos casos evita mostrar “sin negocio” ante una respuesta
 * rota del servidor.
 */
function parseBusiness(value: unknown): AuthBusiness | null | "invalid" {
  if (value === null || value === undefined) {
    return null;
  }

  const record = asRecord(value);

  if (!record) return "invalid";

  const { id, name } = record;

  if (
    typeof id !== "number" ||
    !Number.isInteger(id) ||
    id <= 0 ||
    typeof name !== "string" ||
    name.trim() === ""
  ) {
    return "invalid";
  }

  return { id, name };
}

/** Error legible del backend; si no viene, se usa el texto de respaldo. */
async function readErrorMessage(
  response: Response,
  fallback: string
): Promise<string> {
  try {
    const data: unknown = await response.json();
    const record = asRecord(data);
    const error = record?.error;

    if (typeof error === "string" && error.trim() !== "") {
      return error;
    }
  } catch {
    // Cuerpo vacío o no JSON: se usa el mensaje de respaldo.
  }

  return fallback;
}

/** Mensaje de éxito del recupero; el servidor siempre responde uno genérico. */
async function readMessage(response: Response, fallback: string): Promise<string> {
  try {
    const data: unknown = await response.json();
    const record = asRecord(data);
    const message = record?.message;

    if (typeof message === "string" && message.trim() !== "") {
      return message;
    }
  } catch {
    // Sin cuerpo válido: se usa el texto de respaldo.
  }

  return fallback;
}

// ---------------------------------------------------------------------------
// Token de recupero: solo del fragmento de la URL
// ---------------------------------------------------------------------------

type ResetLocation = {
  token: string | null;
  /** Llegada directa a /reset-password, aunque falte el token. */
  isResetPath: boolean;
};

/**
 * Lee `#token=…`, lo borra de la barra de direcciones y del historial visible y
 * devuelve el valor. No usa query string, no persiste nada y no registra el
 * token en consola.
 */
function takeResetTokenFromHash(): string | null {
  if (typeof window === "undefined") {
    return null;
  }

  const hash = window.location.hash;

  if (hash === "") {
    return null;
  }

  let token: string | null = null;

  try {
    const params = new URLSearchParams(
      hash.startsWith("#") ? hash.slice(1) : hash
    );
    const value = params.get("token");

    token = value !== null && value.trim() !== "" ? value.trim() : null;
  } catch {
    token = null;
  }

  if (token === null) {
    return null;
  }

  clearHashFromUrl();

  return token;
}

/** Limpia el fragmento sin recargar ni dejar el token en el historial. */
function clearHashFromUrl(): void {
  try {
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${window.location.search}`
    );
  } catch {
    // Si el navegador lo impide, el token ya quedó en memoria para el envío.
  }
}

/** Al salir del restablecimiento, devuelve la URL al inicio de la app. */
function leaveResetPath(): void {
  if (typeof window === "undefined") return;

  if (window.location.pathname === "/reset-password") {
    try {
      window.history.replaceState(null, "", "/");
    } catch {
      // Sin cambio de URL: la vista igualmente se resuelve por estado.
    }
  }
}

/**
 * Se calcula una sola vez al cargar el módulo: React StrictMode ejecuta dos
 * veces el render inicial y un inicializador de estado borraría el fragmento en
 * la primera pasada, perdiendo el token en la segunda.
 */
const initialResetLocation: ResetLocation = (() => {
  if (typeof window === "undefined") {
    return { token: null, isResetPath: false };
  }

  const token = takeResetTokenFromHash();

  return {
    token,
    isResetPath: token !== null || window.location.pathname === "/reset-password",
  };
})();

// ---------------------------------------------------------------------------
// Validaciones locales (espejo de los límites del backend)
// ---------------------------------------------------------------------------

function validateEmail(email: string): string | null {
  if (email.trim() === "") {
    return "Ingresá tu email.";
  }

  if (!EMAIL_PATTERN.test(email.trim())) {
    return "Ingresá un email válido.";
  }

  return null;
}

function validatePassword(password: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) {
    return `La contraseña debe tener al menos ${PASSWORD_MIN_LENGTH} caracteres.`;
  }

  if (password.length > PASSWORD_MAX_LENGTH) {
    return `La contraseña no puede superar los ${PASSWORD_MAX_LENGTH} caracteres.`;
  }

  return null;
}

// ---------------------------------------------------------------------------
// Piezas visuales comunes
// ---------------------------------------------------------------------------

function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="auth-screen">
      <div className="auth-card">
        <div className="auth-brand">
          <div className="brand-icon">
            <Leaf size={23} />
          </div>
          <div>
            <h1>Viandas Pro</h1>
            <span>GESTIÓN GASTRONÓMICA</span>
          </div>
        </div>
        {children}
      </div>
    </div>
  );
}

function AuthLoadingScreen() {
  return (
    <div className="auth-screen">
      <div
        className="auth-card auth-card-centered"
        role="status"
        aria-live="polite"
      >
        <div className="auth-loader" aria-hidden="true" />
        <h1 className="auth-loading-title">Verificando tu sesión…</h1>
        <p className="auth-intro">Esto lleva solo un momento.</p>
      </div>
    </div>
  );
}

function AuthErrorScreen({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <div className="auth-screen">
      <div className="auth-card">
        <div className="auth-brand">
          <div className="brand-icon">
            <Leaf size={23} />
          </div>
          <div>
            <h1>Viandas Pro</h1>
            <span>GESTIÓN GASTRONÓMICA</span>
          </div>
        </div>

        <h2>No pudimos verificar tu sesión</h2>
        <p className="auth-intro">{message}</p>

        <div className="auth-actions">
          <button type="button" className="primary-button" onClick={onRetry}>
            Reintentar
          </button>
        </div>
      </div>
    </div>
  );
}

function AuthNavLink({
  children,
  onClick,
}: {
  children: ReactNode;
  onClick: () => void;
}) {
  return (
    <button type="button" className="auth-link" onClick={onClick}>
      {children}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

type SuccessHandler = (
  user: AuthUser,
  business: AuthBusiness | null
) => void;

function LoginScreen({
  notice,
  onSuccess,
  onGoRegister,
  onGoRequestReset,
}: {
  notice: string | null;
  onSuccess: SuccessHandler;
  onGoRegister: () => void;
  onGoRequestReset: () => void;
}) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const submitRef = useRef(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (submitRef.current) return;

    setError(null);

    const emailError = validateEmail(email);
    const passwordError = validatePassword(password);

    if (emailError) {
      setError(emailError);
      return;
    }

    if (passwordError) {
      setError(passwordError);
      return;
    }

    submitRef.current = true;
    setSending(true);

    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ email: email.trim(), password }),
      });

      if (!response.ok) {
        setError(await readErrorMessage(response, LOGIN_ERROR_MESSAGE));
        return;
      }

      const data: unknown = await response.json().catch(() => null);
      const record = asRecord(data);
      const user = parseUser(record?.user);
      const business = parseBusiness(record?.business);

      if (!user || business === "invalid") {
        setError(LOGIN_ERROR_MESSAGE);
        return;
      }

      onSuccess(user, business);
    } catch {
      setError(NETWORK_ERROR_MESSAGE);
    } finally {
      submitRef.current = false;
      setSending(false);
    }
  };

  return (
    <AuthLayout>
      <h2>Iniciá sesión</h2>
      <p className="auth-intro">
        Ingresá con el email y la contraseña de tu cuenta para administrar tu
        negocio.
      </p>

      {notice && (
        <div className="status-banner success" role="status">
          <div>
            <p>{notice}</p>
          </div>
        </div>
      )}

      {error && (
        <div className="form-error-banner" role="alert">
          {error}
        </div>
      )}

      <form
        className="ingredient-form auth-form"
        onSubmit={handleSubmit}
        noValidate
      >
        <label htmlFor="login-email">Email</label>
        <input
          id="login-email"
          name="email"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          maxLength={254}
          required
          autoFocus
        />

        <label htmlFor="login-password">Contraseña</label>
        <input
          id="login-password"
          name="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          minLength={PASSWORD_MIN_LENGTH}
          maxLength={PASSWORD_MAX_LENGTH}
          required
        />

        <div className="auth-actions">
          <button type="submit" className="primary-button" disabled={sending}>
            {sending ? "Ingresando…" : "Ingresar"}
          </button>
        </div>
      </form>

      <div className="auth-links">
        <p>
          ¿No tenés cuenta?{" "}
          <AuthNavLink onClick={onGoRegister}>
            Registrate con una invitación
          </AuthNavLink>
        </p>
        <p>
          <AuthNavLink onClick={onGoRequestReset}>
            Olvidé mi contraseña
          </AuthNavLink>
        </p>
      </div>
    </AuthLayout>
  );
}

// ---------------------------------------------------------------------------
// Registro por invitación
// ---------------------------------------------------------------------------

function RegisterScreen({
  onSuccess,
  onGoLogin,
}: {
  onSuccess: SuccessHandler;
  onGoLogin: () => void;
}) {
  const [businessName, setBusinessName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const submitRef = useRef(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (submitRef.current) return;

    setError(null);
    setHint(null);

    const trimmedName = businessName.trim();
    const emailError = validateEmail(email);
    const passwordError = validatePassword(password);

    if (trimmedName === "") {
      setError("Ingresá el nombre de tu negocio.");
      return;
    }

    if (trimmedName.length > BUSINESS_NAME_MAX_LENGTH) {
      setError(
        `El nombre del negocio no puede superar los ${BUSINESS_NAME_MAX_LENGTH} caracteres.`
      );
      return;
    }

    if (emailError) {
      setError(emailError);
      return;
    }

    if (passwordError) {
      setError(passwordError);
      return;
    }

    if (password !== confirmPassword) {
      setError("Las dos contraseñas no coinciden.");
      return;
    }

    if (inviteCode.trim() === "") {
      setError("Ingresá el código de invitación.");
      return;
    }

    submitRef.current = true;
    setSending(true);

    try {
      const response = await fetch("/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          email: email.trim(),
          password,
          businessName: trimmedName,
          inviteCode: inviteCode.trim(),
        }),
      });

      if (!response.ok) {
        setError(await readErrorMessage(response, REGISTER_ERROR_MESSAGE));

        if (response.status === 403) {
          setHint(
            "Revisá el código de invitación con quien administra Viandas Pro."
          );
        } else if (response.status === 409) {
          setHint(
            "Ese email ya tiene una cuenta. Podés iniciar sesión o usar otro email."
          );
        }

        return;
      }

      const data: unknown = await response.json().catch(() => null);
      const record = asRecord(data);
      const user = parseUser(record?.user);
      const business = parseBusiness(record?.business);

      if (!user || business === "invalid") {
        setError(REGISTER_ERROR_MESSAGE);
        return;
      }

      onSuccess(user, business);
    } catch {
      setError(NETWORK_ERROR_MESSAGE);
    } finally {
      submitRef.current = false;
      setSending(false);
    }
  };

  return (
    <AuthLayout>
      <h2>Creá tu cuenta</h2>
      <p className="auth-intro">
        El registro es por invitación. Pedile el código a quien administra
        Viandas Pro.
      </p>

      {error && (
        <div className="form-error-banner" role="alert">
          {error}
        </div>
      )}

      {hint && <p className="auth-note">{hint}</p>}

      <form
        className="ingredient-form auth-form"
        onSubmit={handleSubmit}
        noValidate
      >
        <label htmlFor="register-business">Nombre del negocio</label>
        <input
          id="register-business"
          name="organization"
          type="text"
          autoComplete="organization"
          value={businessName}
          onChange={(e) => setBusinessName(e.target.value)}
          maxLength={BUSINESS_NAME_MAX_LENGTH}
          required
          autoFocus
        />

        <label htmlFor="register-email">Email</label>
        <input
          id="register-email"
          name="email"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          maxLength={254}
          required
        />

        <label htmlFor="register-password">Contraseña</label>
        <input
          id="register-password"
          name="new-password"
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          minLength={PASSWORD_MIN_LENGTH}
          maxLength={PASSWORD_MAX_LENGTH}
          required
        />
        <span className="form-hint">
          Entre {PASSWORD_MIN_LENGTH} y {PASSWORD_MAX_LENGTH} caracteres.
        </span>

        <label htmlFor="register-password-confirm">Repetí la contraseña</label>
        <input
          id="register-password-confirm"
          name="confirm-password"
          type="password"
          autoComplete="new-password"
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          minLength={PASSWORD_MIN_LENGTH}
          maxLength={PASSWORD_MAX_LENGTH}
          required
        />

        <label htmlFor="register-invite">Código de invitación</label>
        <input
          id="register-invite"
          name="invite-code"
          type="text"
          autoComplete="off"
          value={inviteCode}
          onChange={(e) => setInviteCode(e.target.value)}
          maxLength={200}
          required
        />

        <div className="auth-actions">
          <button type="submit" className="primary-button" disabled={sending}>
            {sending ? "Creando cuenta…" : "Crear cuenta"}
          </button>
        </div>
      </form>

      <div className="auth-links">
        <p>
          ¿Ya tenés cuenta?{" "}
          <AuthNavLink onClick={onGoLogin}>Iniciá sesión</AuthNavLink>
        </p>
      </div>
    </AuthLayout>
  );
}

// ---------------------------------------------------------------------------
// Recupero: solicitar enlace
// ---------------------------------------------------------------------------

function RequestResetScreen({
  onGoLogin,
}: {
  onGoLogin: () => void;
}) {
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [sentMessage, setSentMessage] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const submitRef = useRef(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (submitRef.current) return;

    setError(null);

    const emailError = validateEmail(email);

    if (emailError) {
      setError(emailError);
      return;
    }

    submitRef.current = true;
    setSending(true);

    try {
      const response = await fetch("/api/auth/password/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ email: email.trim() }),
      });

      // El backend responde siempre el mismo 200 para no revelar si la cuenta
      // existe. Cualquier respuesta HTTP se muestra como el mensaje genérico;
      // solo un error de red queda como error recuperable.
      const message = await readMessage(response, PASSWORD_RESET_RESPONSE);
      setSentMessage(message);
    } catch {
      setError(NETWORK_ERROR_MESSAGE);
    } finally {
      submitRef.current = false;
      setSending(false);
    }
  };

  if (sentMessage !== null) {
    return (
      <AuthLayout>
        <div className="auth-card-icon">
          <Mail size={22} />
        </div>
        <h2>Revisá tu correo</h2>
        <p className="auth-intro">{sentMessage}</p>
        <p className="auth-note">
          El enlace vence en 1 hora. Si no lo ves en unos minutos, revisá la
          carpeta de spam o pedí uno nuevo.
        </p>

        <div className="auth-links">
          <p>
            <AuthNavLink onClick={onGoLogin}>
              Volver a iniciar sesión
            </AuthNavLink>
          </p>
          <p>
            <AuthNavLink
              onClick={() => {
                setSentMessage(null);
                setEmail("");
              }}
            >
              Pedir otro enlace
            </AuthNavLink>
          </p>
        </div>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout>
      <h2>Recuperar contraseña</h2>
      <p className="auth-intro">
        Escribí el email de tu cuenta y te enviamos un enlace para elegir una
        contraseña nueva.
      </p>

      {error && (
        <div className="form-error-banner" role="alert">
          {error}
        </div>
      )}

      <form
        className="ingredient-form auth-form"
        onSubmit={handleSubmit}
        noValidate
      >
        <label htmlFor="request-reset-email">Email</label>
        <input
          id="request-reset-email"
          name="email"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          maxLength={254}
          required
          autoFocus
        />

        <div className="auth-actions">
          <button type="submit" className="primary-button" disabled={sending}>
            {sending ? "Enviando…" : "Enviar enlace"}
          </button>
        </div>
      </form>

      <div className="auth-links">
        <p>
          <AuthNavLink onClick={onGoLogin}>
            Volver a iniciar sesión
          </AuthNavLink>
        </p>
      </div>
    </AuthLayout>
  );
}

// ---------------------------------------------------------------------------
// Recupero: restablecer contraseña con el token del fragmento
// ---------------------------------------------------------------------------

function ResetPasswordScreen({
  token,
  onDone,
  onRequestNew,
  onGoLogin,
}: {
  token: string | null;
  onDone: (message: string) => void;
  onRequestNew: () => void;
  onGoLogin: () => void;
}) {
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [linkInvalid, setLinkInvalid] = useState(false);
  const [sending, setSending] = useState(false);
  const submitRef = useRef(false);

  if (token === null) {
    return (
      <AuthLayout>
        <div className="auth-card-icon">
          <KeyRound size={22} />
        </div>
        <h2>Restablecer contraseña</h2>
        <p className="auth-intro">
          El enlace para restablecer la contraseña no está disponible en esta
          página. Abrí el enlace que te llegó por correo o pedí uno nuevo.
        </p>

        <div className="auth-links">
          <p>
            <AuthNavLink onClick={onRequestNew}>
              Pedir un enlace nuevo
            </AuthNavLink>
          </p>
          <p>
            <AuthNavLink onClick={onGoLogin}>
              Volver a iniciar sesión
            </AuthNavLink>
          </p>
        </div>
      </AuthLayout>
    );
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (submitRef.current) return;

    setError(null);

    const passwordError = validatePassword(password);

    if (passwordError) {
      setError(passwordError);
      return;
    }

    if (password !== confirmPassword) {
      setError("Las dos contraseñas no coinciden.");
      return;
    }

    submitRef.current = true;
    setSending(true);

    try {
      // El token viaja solo en el cuerpo JSON; nunca en la URL ni en storage.
      const response = await fetch("/api/auth/password/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ token, newPassword: password }),
      });

      if (!response.ok) {
        setError(await readErrorMessage(response, RESET_ERROR_MESSAGE));

        if (response.status === 400) {
          setLinkInvalid(true);
        }

        return;
      }

      const message = await readMessage(response, PASSWORD_UPDATED_MESSAGE);
      onDone(message);
    } catch {
      setError(NETWORK_ERROR_MESSAGE);
    } finally {
      submitRef.current = false;
      setSending(false);
    }
  };

  return (
    <AuthLayout>
      <div className="auth-card-icon">
        <ShieldCheck size={22} />
      </div>
      <h2>Elegí una nueva contraseña</h2>
      <p className="auth-intro">
        El enlace vence en 1 hora y se puede usar una sola vez.
      </p>

      {error && (
        <div className="form-error-banner" role="alert">
          {error}
        </div>
      )}

      {linkInvalid && (
        <p className="auth-note">
          <AuthNavLink onClick={onRequestNew}>
            Pedir un enlace nuevo
          </AuthNavLink>
        </p>
      )}

      <form
        className="ingredient-form auth-form"
        onSubmit={handleSubmit}
        noValidate
      >
        <label htmlFor="reset-password">Nueva contraseña</label>
        <input
          id="reset-password"
          name="new-password"
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          minLength={PASSWORD_MIN_LENGTH}
          maxLength={PASSWORD_MAX_LENGTH}
          required
          autoFocus
        />
        <span className="form-hint">
          Entre {PASSWORD_MIN_LENGTH} y {PASSWORD_MAX_LENGTH} caracteres.
        </span>

        <label htmlFor="reset-password-confirm">Repetí la contraseña</label>
        <input
          id="reset-password-confirm"
          name="confirm-password"
          type="password"
          autoComplete="new-password"
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          minLength={PASSWORD_MIN_LENGTH}
          maxLength={PASSWORD_MAX_LENGTH}
          required
        />

        <div className="auth-actions">
          <button type="submit" className="primary-button" disabled={sending}>
            {sending ? "Guardando…" : "Guardar contraseña"}
          </button>
        </div>
      </form>

      <div className="auth-links">
        <p>
          <AuthNavLink onClick={onGoLogin}>
            <ArrowLeft size={13} aria-hidden="true" /> Volver a iniciar sesión
          </AuthNavLink>
        </p>
      </div>
    </AuthLayout>
  );
}

// ---------------------------------------------------------------------------
// Sesión válida sin negocio asociado
// ---------------------------------------------------------------------------

function NoBusinessScreen({
  email,
  onLogout,
  loggingOut,
  logoutError,
}: {
  email: string;
  onLogout: () => void;
  loggingOut: boolean;
  logoutError: string | null;
}) {
  return (
    <AuthLayout>
      <div className="auth-card-icon">
        <ShieldCheck size={22} />
      </div>
      <h2>Tu cuenta todavía no tiene un negocio asociado</h2>
      <p className="auth-intro">
        Iniciaste sesión como <strong className="auth-email">{email}</strong>,
        pero tu cuenta todavía no tiene un negocio vinculado. Escribile a quien
        administra Viandas Pro para que lo asocie; después volvé a entrar.
      </p>

      {logoutError && (
        <div className="form-error-banner" role="alert">
          {logoutError}
        </div>
      )}

      <div className="auth-actions">
        <button
          type="button"
          className="primary-button"
          onClick={onLogout}
          disabled={loggingOut}
        >
          <LogOut size={16} aria-hidden="true" />
          {loggingOut ? "Cerrando sesión…" : "Cerrar sesión"}
        </button>
      </div>
    </AuthLayout>
  );
}

// ---------------------------------------------------------------------------
// Gate de sesión
// ---------------------------------------------------------------------------

type GatePhase =
  | { kind: "checking" }
  | { kind: "error"; message: string }
  | { kind: "unauthenticated" }
  | { kind: "no-business"; email: string }
  | { kind: "authenticated"; session: AuthenticatedSession };

type PublicView = "login" | "register" | "request-reset";

export default function AuthGate({ children }: AuthGateProps) {
  const [phase, setPhase] = useState<GatePhase>(() =>
    initialResetLocation.isResetPath
      ? { kind: "unauthenticated" }
      : { kind: "checking" }
  );
  const [view, setView] = useState<PublicView>("login");
  const [notice, setNotice] = useState<string | null>(null);
  const [resetView, setResetView] = useState(
    initialResetLocation.isResetPath
  );
  const [resetToken, setResetToken] = useState<string | null>(
    initialResetLocation.token
  );

  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);

  const initialCheckStartedRef = useRef(false);
  const checkRequestRef = useRef(0);
  const silentCheckRef = useRef(false);
  const logoutRef = useRef(false);

  const applySession = useCallback(
    (user: AuthUser, business: AuthBusiness | null) => {
      if (business === null) {
        setPhase({ kind: "no-business", email: user.email });
      } else {
        setPhase({
          kind: "authenticated",
          session: { user, business },
        });
      }

      setLogoutError(null);
      setNotice(null);
    },
    []
  );

  /** Verificación inicial (o reintento manual): muestra la pantalla de carga. */
  const checkSession = useCallback(async () => {
    const requestId = checkRequestRef.current + 1;
    checkRequestRef.current = requestId;

    setPhase({ kind: "checking" });

    try {
      const response = await fetch("/api/auth/me", {
        credentials: "same-origin",
      });

      if (checkRequestRef.current !== requestId) return;

      if (response.status === 401) {
        setPhase({ kind: "unauthenticated" });
        return;
      }

      if (!response.ok) {
        const message = await readErrorMessage(
          response,
          GENERIC_SESSION_ERROR
        );

        if (checkRequestRef.current !== requestId) return;

        setPhase({ kind: "error", message });
        return;
      }

      const data: unknown = await response.json().catch(() => null);
      const record = asRecord(data);
      const user = parseUser(record?.user);
      const business = parseBusiness(record?.business);

      if (checkRequestRef.current !== requestId) return;

      if (!user || business === "invalid") {
        setPhase({ kind: "error", message: GENERIC_SESSION_ERROR });
        return;
      }

      applySession(user, business);
    } catch {
      if (checkRequestRef.current !== requestId) return;

      setPhase({ kind: "error", message: NETWORK_ERROR_MESSAGE });
    }
  }, [applySession]);

  /**
   * Revalidación silenciosa al volver a la pestaña. No interrumpe la pantalla
   * actual; solo actúa si el servidor confirma que no hay sesión (o que el
   * negocio desapareció). Un error de red se ignora para no cortar el trabajo.
   */
  const revalidateSilently = useCallback(async () => {
    if (silentCheckRef.current || logoutRef.current) return;

    silentCheckRef.current = true;

    try {
      const response = await fetch("/api/auth/me", {
        credentials: "same-origin",
      });

      if (response.status === 401) {
        checkRequestRef.current += 1;
        setPhase({ kind: "unauthenticated" });
        setView("login");
        setNotice(SESSION_EXPIRED_MESSAGE);
        return;
      }

      if (!response.ok) return;

      const data: unknown = await response.json().catch(() => null);
      const record = asRecord(data);
      const user = parseUser(record?.user);
      const business = parseBusiness(record?.business);

      if (!user || business === "invalid") return;

      if (business === null) {
        setPhase({ kind: "no-business", email: user.email });
        return;
      }

      setPhase({ kind: "authenticated", session: { user, business } });
    } catch {
      // Sin conexión: se mantiene la pantalla y se reintenta al volver al foco.
    } finally {
      silentCheckRef.current = false;
    }
  }, []);

  // Verificación inicial una sola vez (StrictMode repite el efecto).
  useEffect(() => {
    if (initialResetLocation.isResetPath) return;
    if (initialCheckStartedRef.current) return;

    initialCheckStartedRef.current = true;
    void checkSession();
  }, [checkSession]);

  // Si aparece un `#token=` con la app ya abierta, se prioriza el reset.
  useEffect(() => {
    const handleHashChange = () => {
      const captured = takeResetTokenFromHash();

      if (captured !== null) {
        setResetToken(captured);
        setResetView(true);
      }
    };

    window.addEventListener("hashchange", handleHashChange);

    return () => window.removeEventListener("hashchange", handleHashChange);
  }, []);

  // Revalidación al recuperar foco: cubre una sesión revocada o vencida.
  useEffect(() => {
    if (phase.kind !== "authenticated") return;

    const handleFocus = () => {
      if (document.visibilityState !== "visible") return;
      void revalidateSilently();
    };

    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleFocus);

    return () => {
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleFocus);
    };
  }, [phase.kind, revalidateSilently]);

  const handleLogout = useCallback(async () => {
    if (logoutRef.current) return;

    logoutRef.current = true;
    setLoggingOut(true);
    setLogoutError(null);

    try {
      const response = await fetch("/api/auth/logout", {
        method: "POST",
        // El backend exige JSON en mutaciones con cookie (guarda CSRF).
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
      });

      if (!response.ok && response.status !== 401) {
        setLogoutError(
          await readErrorMessage(
            response,
            "No pudimos cerrar la sesión. Intentá de nuevo."
          )
        );
        return;
      }

      checkRequestRef.current += 1;
      setResetView(false);
      setResetToken(null);
      setPhase({ kind: "unauthenticated" });
      setView("login");
      setNotice("Cerraste sesión.");
    } catch {
      setLogoutError(
        "No pudimos cerrar la sesión. Revisá tu conexión e intentá de nuevo."
      );
    } finally {
      logoutRef.current = false;
      setLoggingOut(false);
    }
  }, []);

  const goToLogin = useCallback(() => {
    leaveResetPath();
    setResetView(false);
    setResetToken(null);
    setView("login");
    setPhase({ kind: "unauthenticated" });
  }, []);

  const goToRegister = useCallback(() => {
    setNotice(null);
    setView("register");
  }, []);

  const goToRequestReset = useCallback(() => {
    leaveResetPath();
    setResetView(false);
    setResetToken(null);
    setView("request-reset");
    setPhase({ kind: "unauthenticated" });
  }, []);

  const finishReset = useCallback((message: string) => {
    leaveResetPath();
    setResetToken(null);
    setResetView(false);
    setView("login");
    setPhase({ kind: "unauthenticated" });
    setNotice(message);
  }, []);

  if (resetView) {
    return (
      <ResetPasswordScreen
        token={resetToken}
        onDone={finishReset}
        onRequestNew={goToRequestReset}
        onGoLogin={goToLogin}
      />
    );
  }

  if (phase.kind === "checking") {
    return <AuthLoadingScreen />;
  }

  if (phase.kind === "error") {
    return (
      <AuthErrorScreen
        message={phase.message}
        onRetry={() => void checkSession()}
      />
    );
  }

  if (phase.kind === "no-business") {
    return (
      <NoBusinessScreen
        email={phase.email}
        onLogout={() => void handleLogout()}
        loggingOut={loggingOut}
        logoutError={logoutError}
      />
    );
  }

  if (phase.kind === "authenticated") {
    return (
      <>
        {children(phase.session, {
          logout: () => void handleLogout(),
          loggingOut,
          logoutError,
        })}
      </>
    );
  }

  if (view === "register") {
    return <RegisterScreen onSuccess={applySession} onGoLogin={goToLogin} />;
  }

  if (view === "request-reset") {
    return <RequestResetScreen onGoLogin={goToLogin} />;
  }

  return (
    <LoginScreen
      notice={notice}
      onSuccess={applySession}
      onGoRegister={goToRegister}
      onGoRequestReset={goToRequestReset}
    />
  );
}
