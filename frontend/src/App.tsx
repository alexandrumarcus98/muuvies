import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import {
  clearSession,
  loadAuthConfigThunk,
  loadSessionThunk,
} from '@/app/authSlice';
import { useAppDispatch, useAppSelector } from '@/app/hooks';
import { toggleTheme } from '@/app/themeSlice';
import { applyTheme } from '@/lib/theme';

const AuthPage = lazy(() => import('@/features/auth'));
const LandingPage = lazy(() => import('@/features/landing'));
const WorkspaceShell = lazy(() => import('@/features/shell'));

function isAuthRoute(pathname: string): boolean {
  return (
    pathname.startsWith('/login') ||
    pathname.startsWith('/register') ||
    pathname.startsWith('/reset-password')
  );
}

export default function App() {
  const dispatch = useAppDispatch();
  const auth = useAppSelector((state) => state.auth.session);
  const authConfig = useAppSelector((state) => state.auth.config);
  const theme = useAppSelector((state) => state.theme.mode);

  const [pathname, setPathname] = useState(() => window.location.pathname);
  const isInitialTheme = useRef(true);

  useEffect(() => {
    const animate = !isInitialTheme.current;
    isInitialTheme.current = false;
    applyTheme(theme, animate);
  }, [theme]);

  useEffect(() => {
    const onPopState = () => setPathname(window.location.pathname);
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    const sessionPromise = dispatch(loadSessionThunk(undefined));
    const configPromise = dispatch(loadAuthConfigThunk(undefined));
    return () => {
      sessionPromise.abort();
      configPromise.abort();
    };
  }, [dispatch]);

  const handleToggleTheme = useCallback(() => {
    dispatch(toggleTheme());
  }, [dispatch]);

  const handleAuthenticated = useCallback(async () => {
    await dispatch(loadSessionThunk(undefined));
    if (isAuthRoute(window.location.pathname)) {
      window.history.replaceState({}, '', '/');
      setPathname('/');
    }
  }, [dispatch]);

  const handleLoggedOut = useCallback(() => {
    dispatch(clearSession());
    if (window.location.pathname !== '/') {
      window.history.replaceState({}, '', '/');
      setPathname('/');
    }
  }, [dispatch]);

  if (!auth) {
    return <div className="bp-shell" aria-busy="true" />;
  }

  const onAuthRoute = isAuthRoute(pathname);

  return (
    <Suspense fallback={<div className="bp-shell" aria-busy="true" />}>
      {onAuthRoute && !auth.authenticated ? (
        <AuthPage
          allowRegistration={authConfig.allow_registration}
          inviteRequired={authConfig.invite_required}
          theme={theme}
          onToggleTheme={handleToggleTheme}
          onAuthenticated={handleAuthenticated}
        />
      ) : auth.authenticated ? (
        <WorkspaceShell
          auth={auth}
          authConfig={authConfig}
          theme={theme}
          onToggleTheme={handleToggleTheme}
          onLoggedOut={handleLoggedOut}
        />
      ) : (
        <LandingPage
          allowRegistration={authConfig.allow_registration}
          theme={theme}
          onToggleTheme={handleToggleTheme}
        />
      )}
    </Suspense>
  );
}
