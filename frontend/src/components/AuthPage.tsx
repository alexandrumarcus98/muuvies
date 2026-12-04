import { FormEvent, useEffect, useMemo, useState } from 'react';
import { ApiError, apiFetch } from '../lib/api';
import {
  isPasskeySupported,
  normalizeWebAuthnError,
  prepareRequestOptions,
  serializeAuthenticationCredential,
} from '../lib/passkeys';
import type { AuthActionResponse, ThemeMode } from '../types/api';
import { MoonIcon, SunIcon } from './Icons';
import '../styles/auth.scss';

const POSTER_WALL_STILLS: readonly string[] = [
  '/static/media/ribbon/red-metropolis.jpg',
  '/static/media/ribbon/bw-nosferatu.jpg',
  '/static/media/ribbon/red-general.jpg',
  '/static/media/ribbon/bw-caligari.jpg',
  '/static/media/ribbon/bw-moon.jpg',
  '/static/media/ribbon/red-safety-last.jpg',
  '/static/media/ribbon/bw-metropolis.jpg',
  '/static/media/ribbon/red-nosferatu.jpg',
  '/static/media/ribbon/bw-general.jpg',
  '/static/media/ribbon/red-caligari.jpg',
  '/static/media/ribbon/red-moon.jpg',
  '/static/media/ribbon/bw-safety-last.jpg',
];

function useIsDesktopWall(): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(min-width: 900px)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(min-width: 900px)');
    const onChange = (event: MediaQueryListEvent) => setMatches(event.matches);
    setMatches(mql.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  return matches;
}

type AuthMode = 'login' | 'register' | 'forgot' | 'reset';

interface AuthPageProps {
  allowRegistration: boolean;
  inviteRequired: boolean;
  theme: ThemeMode;
  onToggleTheme: () => void;
  onAuthenticated: () => Promise<void>;
}

interface PasskeyLoginOptionsResponse {
  challenge_id: string;
  options: Record<string, unknown>;
}

function getSafeNextUrl(): string {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get('next') || '/';
  if (
    raw.startsWith('/') &&
    !raw.startsWith('//') &&
    !raw.startsWith('/login') &&
    !raw.startsWith('/register') &&
    !raw.startsWith('/reset-password')
  ) {
    return raw;
  }
  return '/';
}

function getInitialMode(allowRegistration: boolean): AuthMode {
  const path = window.location.pathname;
  if (path.startsWith('/reset-password')) return 'reset';
  if (path.startsWith('/register') && allowRegistration) return 'register';
  return 'login';
}

async function postJsonWithStatus(
  path: string,
  body?: unknown,
): Promise<{ ok: boolean; status: number; data: AuthActionResponse | null }> {
  const resp = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  let data: AuthActionResponse | null = null;
  try {
    data = (await resp.json()) as AuthActionResponse;
  } catch {
    data = null;
  }

  return { ok: resp.ok, status: resp.status, data };
}

export default function AuthPage({
  allowRegistration,
  inviteRequired,
  theme,
  onToggleTheme,
  onAuthenticated,
}: AuthPageProps) {
  const initialParams = useMemo(() => new URLSearchParams(window.location.search), []);
  const [mode, setMode] = useState<AuthMode>(() => getInitialMode(allowRegistration));
  const [resetToken, setResetToken] = useState<string>(() => initialParams.get('token') || '');

  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const [loading, setLoading] = useState(false);
  const [passkeyLoading, setPasskeyLoading] = useState(false);
  const [error, setError] = useState<string>(() => {
    if (initialParams.get('verify_error') === '1') {
      return 'Verification link is invalid or has expired. Please request a new one.';
    }
    if (window.location.pathname.startsWith('/reset-password') && !initialParams.get('token')) {
      return 'Password reset link is missing or invalid.';
    }
    return '';
  });
  const [verifiedBanner, setVerifiedBanner] = useState<boolean>(
    () => initialParams.get('verified') === '1',
  );
  const [verificationSentEmail, setVerificationSentEmail] = useState('');
  const [showResend, setShowResend] = useState<boolean>(
    () => initialParams.get('verify_error') === '1',
  );
  const [resendEmail, setResendEmail] = useState('');
  const [resendLoading, setResendLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');

  const passkeySupported = isPasskeySupported();
  const showPosterWall = useIsDesktopWall();

  useEffect(() => {
    if (!allowRegistration && mode === 'register') {
      setMode('login');
    }
  }, [allowRegistration, mode]);

  const switchMode = (nextMode: AuthMode, keepStatus = false) => {
    if (nextMode === 'register' && !allowRegistration) return;
    setMode(nextMode);
    setError('');
    setVerifiedBanner(false);
    setVerificationSentEmail('');
    setShowResend(false);
    if (!keepStatus) setStatusMessage('');
    setShowPassword(false);
  };

  const completeSignIn = async () => {
    await onAuthenticated();
    window.location.assign(getSafeNextUrl());
  };

  const handleResendVerification = async (e: FormEvent) => {
    e.preventDefault();
    const targetEmail = (resendEmail || verificationSentEmail).trim();
    if (!targetEmail || !targetEmail.includes('@')) {
      setError('Please enter the email address associated with your account.');
      return;
    }
    if (resendLoading) return;

    setResendLoading(true);
    setStatusMessage('');
    try {
      const res = await apiFetch<AuthActionResponse>('/api/auth/resend-verification', {
        method: 'POST',
        body: JSON.stringify({ email: targetEmail }),
      });
      setError('');
      setStatusMessage(res.message || 'Verification email sent. Please check your inbox.');
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : 'Could not resend verification email right now.',
      );
    } finally {
      setResendLoading(false);
    }
  };

  const handlePasskeyLogin = async () => {
    if (!passkeySupported || passkeyLoading || loading) return;
    setPasskeyLoading(true);
    setError('');
    setVerifiedBanner(false);
    setShowResend(false);
    setStatusMessage('');

    try {
      const optData = await apiFetch<PasskeyLoginOptionsResponse>('/api/auth/passkeys/login/options', {
        method: 'POST',
      });

      const credential = await navigator.credentials.get({
        publicKey: prepareRequestOptions(optData.options),
      });

      if (!credential || !(credential instanceof PublicKeyCredential)) {
        setError('No passkey credential selected.');
        return;
      }

      const { ok, status, data } = await postJsonWithStatus('/api/auth/passkeys/login/verify', {
        challenge_id: optData.challenge_id,
        credential: serializeAuthenticationCredential(credential),
      });

      if (ok) {
        await completeSignIn();
        return;
      }

      if (status === 403 && data?.code === 'EMAIL_UNVERIFIED') {
        setShowResend(true);
        setError('Email not verified. Check your inbox or resend the verification email.');
        return;
      }

      setError(data?.detail || 'Passkey sign-in failed.');
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError(normalizeWebAuthnError(err));
      }
    } finally {
      setPasskeyLoading(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (loading) return;

    setLoading(true);
    setError('');
    setVerifiedBanner(false);
    setVerificationSentEmail('');
    setShowResend(false);
    setStatusMessage('');

    try {
      if (mode === 'forgot') {
        const trimmedEmail = email.trim();
        const res = await apiFetch<AuthActionResponse>('/api/auth/forgot-password', {
          method: 'POST',
          body: JSON.stringify({ email: trimmedEmail }),
        });
        setStatusMessage(
          res.message || 'If an account matches that email, a password reset link has been sent.',
        );
        return;
      }

      if (mode === 'reset') {
        if (!resetToken) {
          setError('Password reset link is missing or invalid.');
          return;
        }
        if (password.length < 8) {
          setError('Password must be at least 8 characters long.');
          return;
        }
        if (confirmPassword && password !== confirmPassword) {
          setError('Passwords do not match.');
          return;
        }
        const res = await apiFetch<AuthActionResponse>('/api/auth/reset-password', {
          method: 'POST',
          body: JSON.stringify({ token: resetToken, new_password: password }),
        });
        setPassword('');
        setConfirmPassword('');
        setResetToken('');
        setStatusMessage(res.message || 'Password reset successfully. Please sign in.');
        switchMode('login', true);
        if (window.location.pathname.startsWith('/reset-password')) {
          window.history.replaceState({}, '', '/login');
        }
        return;
      }

      if (mode === 'register') {
        const payload: Record<string, string> = {
          username: username.trim(),
          password,
          email: email.trim(),
          invite_code: inviteCode.trim(),
        };
        const res = await apiFetch<AuthActionResponse>('/api/auth/register', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        if (res.status === 'verification_sent') {
          const sentTo = res.email || payload.email;
          setVerificationSentEmail(sentTo);
          setResendEmail(sentTo);
          setPassword('');
          return;
        }
        await completeSignIn();
        return;
      }

      // mode === 'login'
      const { ok, status, data } = await postJsonWithStatus('/api/auth/login', {
        username: username.trim(),
        password,
      });

      if (ok) {
        await completeSignIn();
        return;
      }

      if (status === 403 && data?.code === 'EMAIL_UNVERIFIED') {
        setShowResend(true);
        setResendEmail(username.includes('@') ? username.trim() : email.trim());
        setError('Email not verified. Check your inbox or resend the verification email.');
        return;
      }

      setError(data?.detail || 'Authentication failed. Please check your credentials.');
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : 'Network error connecting to authentication service.',
      );
    } finally {
      setLoading(false);
    }
  };

  const heading =
    mode === 'register'
      ? 'Create an account'
      : mode === 'forgot'
        ? 'Reset your password'
        : mode === 'reset'
          ? 'Choose a new password'
          : 'Sign in';

  const subtitle =
    mode === 'register'
      ? 'You will need an approved email address.'
      : mode === 'forgot'
        ? 'We will email you a link. It works for 30 minutes.'
        : mode === 'reset'
          ? 'At least 8 characters.'
          : 'Access your private cinema workspace.';

  const submitLabel = loading
    ? 'Submitting…'
    : mode === 'register'
      ? 'Create account'
      : mode === 'forgot'
        ? 'Send reset link'
        : mode === 'reset'
          ? 'Update password'
          : 'Sign in';

  return (
    <div className="auth-page">
      {showPosterWall && (
        <div className="auth-wall" aria-hidden="true">
          <div className="auth-wall-grid">
            {POSTER_WALL_STILLS.map((src) => (
              <div key={src} className="auth-wall-tile">
                <img src={src} alt="" loading="lazy" decoding="async" draggable={false} />
              </div>
            ))}
          </div>
          <div className="auth-wall-scrim" />
        </div>
      )}

      <main className="auth-panel">
        <div className="auth-body">
          <header className="auth-header">
            <a href="/" className="bp-brand auth-brand">
              <span className="bp-brand-dot" aria-hidden="true" />
              <span>Muuvies</span>
            </a>
            <h1 className="bp-page-title">{heading}</h1>
            <p className="auth-subtitle">{subtitle}</p>
          </header>

          {allowRegistration && (mode === 'login' || mode === 'register') && (
            <div className="bp-segmented auth-mode-tabs" role="tablist" aria-label="Authentication mode">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'login'}
                className={`bp-seg-btn ${mode === 'login' ? 'is-active' : ''}`}
                onClick={() => switchMode('login')}
              >
                Sign in
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'register'}
                className={`bp-seg-btn ${mode === 'register' ? 'is-active' : ''}`}
                onClick={() => switchMode('register')}
              >
                Register
              </button>
            </div>
          )}

          {verifiedBanner && (
            <div className="bp-alert auth-alert-ok" role="status">
              Email verified. You can sign in now.
            </div>
          )}

          {verificationSentEmail && (
            <div className="bp-alert auth-alert-ok" role="status">
              Verification link sent to <strong>{verificationSentEmail}</strong>. Check your inbox before signing in.
            </div>
          )}

          {statusMessage && (
            <div className="bp-alert auth-alert-ok" role="status">
              {statusMessage}
            </div>
          )}

          {error && (
            <div className="bp-alert" role="alert">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="auth-form">
            {(mode === 'login' || mode === 'register') && (
              <div className="auth-field">
                <label htmlFor="auth-username" className="bp-kicker">
                  Username
                </label>
                <input
                  id="auth-username"
                  type="text"
                  className="bp-input"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  autoComplete="username"
                  required
                />
              </div>
            )}

            {(mode === 'register' || mode === 'forgot') && (
              <div className="auth-field">
                <label htmlFor="auth-email" className="bp-kicker">
                  Email
                </label>
                <input
                  id="auth-email"
                  type="email"
                  className="bp-input"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  autoComplete="email"
                  required
                />
              </div>
            )}

            {(mode === 'login' || mode === 'register' || mode === 'reset') && (
              <div className="auth-field">
                <div className="auth-field-head">
                  <label htmlFor="auth-password" className="bp-kicker">
                    {mode === 'reset' ? 'New password' : 'Password'}
                  </label>
                  <button
                    type="button"
                    className="auth-toggle-pw"
                    onClick={() => setShowPassword((prev) => !prev)}
                  >
                    {showPassword ? 'Hide' : 'Show'}
                  </button>
                </div>
                <input
                  id="auth-password"
                  type={showPassword ? 'text' : 'password'}
                  className="bp-input"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                  minLength={mode === 'reset' ? 8 : undefined}
                  required
                />
              </div>
            )}

            {mode === 'reset' && (
              <div className="auth-field">
                <label htmlFor="auth-confirm-password" className="bp-kicker">
                  Confirm password
                </label>
                <input
                  id="auth-confirm-password"
                  type={showPassword ? 'text' : 'password'}
                  className="bp-input"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  autoComplete="new-password"
                  minLength={8}
                  required
                />
              </div>
            )}

            {mode === 'register' && (inviteRequired || inviteCode.length > 0) && (
              <div className="auth-field">
                <label htmlFor="auth-invite" className="bp-kicker">
                  Invite code{inviteRequired ? '' : ' (optional)'}
                </label>
                <input
                  id="auth-invite"
                  type="text"
                  className="bp-input"
                  value={inviteCode}
                  onChange={(e) => setInviteCode(e.target.value)}
                  required={inviteRequired}
                />
              </div>
            )}

            <div className="auth-actions">
              <button
                type="submit"
                disabled={loading || passkeyLoading}
                className="bp-pill bp-pill-solid auth-btn-full"
              >
                {submitLabel}
              </button>

              {mode === 'login' && passkeySupported && (
                <button
                  type="button"
                  disabled={passkeyLoading || loading}
                  onClick={handlePasskeyLogin}
                  className="bp-pill bp-pill-ghost auth-btn-full"
                >
                  {passkeyLoading ? 'Waiting for passkey…' : 'Sign in with passkey'}
                </button>
              )}
            </div>
          </form>

          <div className="auth-forgot-wrap">
            {mode === 'login' ? (
              <button
                type="button"
                className="auth-accent-link"
                onClick={() => switchMode('forgot')}
              >
                Forgot password?
              </button>
            ) : (
              <button
                type="button"
                className="auth-accent-link"
                onClick={() => switchMode('login')}
              >
                Back to sign in
              </button>
            )}
          </div>

          {(showResend || Boolean(verificationSentEmail)) && (
            <form onSubmit={handleResendVerification} className="auth-resend">
              <label htmlFor="auth-resend-email" className="bp-kicker">
                Resend verification email
              </label>
              <input
                id="auth-resend-email"
                type="email"
                className="bp-input"
                placeholder="you@example.com"
                value={resendEmail}
                onChange={(e) => setResendEmail(e.target.value)}
                required
              />
              <button
                type="submit"
                disabled={resendLoading}
                className="bp-pill bp-pill-ghost auth-btn-full"
              >
                {resendLoading ? 'Sending…' : 'Resend verification'}
              </button>
            </form>
          )}
        </div>

        <footer className="auth-footer">
          <button
            type="button"
            onClick={onToggleTheme}
            className="auth-footer-link"
            aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
          >
            {theme === 'dark' ? <SunIcon /> : <MoonIcon />}
            <span>{theme === 'dark' ? 'Light theme' : 'Dark theme'}</span>
          </button>
          <a href="/" className="auth-footer-link">
            Home
          </a>
        </footer>
      </main>
    </div>
  );
}
