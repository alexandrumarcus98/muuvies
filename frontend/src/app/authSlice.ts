import { createAsyncThunk, createSlice, type PayloadAction } from '@reduxjs/toolkit';
import { ApiError, apiFetch } from '@/lib/api';
import {
  normalizeWebAuthnError,
  prepareRequestOptions,
  serializeAuthenticationCredential,
} from '@/lib/passkeys';
import type { AuthActionResponse, AuthConfigResponse, AuthMeResponse } from '@/types/api';

export const DEFAULT_AUTH_CONFIG: AuthConfigResponse = {
  allow_registration: false,
  invite_required: false,
  require_email_verification: false,
  vault_timeout_minutes: 15,
};

interface AuthState {
  session: AuthMeResponse | null;
  config: AuthConfigResponse;
  loggingOut: boolean;
}

const initialState: AuthState = {
  session: null,
  config: DEFAULT_AUTH_CONFIG,
  loggingOut: false,
};

export const loadSessionThunk = createAsyncThunk<AuthMeResponse, void>(
  'auth/loadSession',
  async (_arg, { signal }) => {
    try {
      return await apiFetch<AuthMeResponse>('/api/auth/me', { signal });
    } catch {
      return { authenticated: false };
    }
  },
);

export const loadAuthConfigThunk = createAsyncThunk<AuthConfigResponse, void>(
  'auth/loadConfig',
  async (_arg, { signal }) => {
    return await apiFetch<AuthConfigResponse>('/api/auth/config', { signal });
  },
);

export const loginThunk = createAsyncThunk<
  AuthActionResponse,
  { username: string; password: string },
  { rejectValue: string }
>('auth/login', async (payload, { dispatch, rejectWithValue }) => {
  try {
    const res = await apiFetch<AuthActionResponse>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    await dispatch(loadSessionThunk(undefined));
    return res;
  } catch (err) {
    return rejectWithValue(
      err instanceof ApiError || err instanceof Error ? err.message : 'Sign in failed.',
    );
  }
});

export const passkeyLoginThunk = createAsyncThunk<
  AuthActionResponse,
  { username?: string },
  { rejectValue: string }
>('auth/passkeyLogin', async ({ username }, { dispatch, rejectWithValue }) => {
  try {
    const start = await apiFetch<{ challenge_id: string; options: Record<string, unknown> }>(
      '/api/auth/passkeys/login/options',
      {
        method: 'POST',
        body: JSON.stringify(username?.trim() ? { username: username.trim() } : {}),
      },
    );
    const credential = (await navigator.credentials.get({
      publicKey: prepareRequestOptions(start.options),
    })) as PublicKeyCredential | null;

    if (!credential) {
      return rejectWithValue('Passkey sign-in was cancelled.');
    }

    const verify = await apiFetch<AuthActionResponse>('/api/auth/passkeys/login/verify', {
      method: 'POST',
      body: JSON.stringify({
        challenge_id: start.challenge_id,
        credential: serializeAuthenticationCredential(credential),
      }),
    });
    await dispatch(loadSessionThunk(undefined));
    return verify;
  } catch (err) {
    return rejectWithValue(
      err instanceof ApiError ? err.message : normalizeWebAuthnError(err),
    );
  }
});

export const logoutThunk = createAsyncThunk<void, void>('auth/logout', async () => {
  try {
    await apiFetch('/api/auth/logout', { method: 'POST' });
  } catch {
    // Clear local state regardless of network outcome
  }
});

const authSlice = createSlice({
  name: 'auth',
  initialState,
  reducers: {
    setSession(state, action: PayloadAction<AuthMeResponse | null>) {
      state.session = action.payload;
    },
    clearSession(state) {
      state.session = { authenticated: false };
    },
  },
  extraReducers: (builder) => {
    builder
      .addCase(loadSessionThunk.fulfilled, (state, action) => {
        state.session = action.payload;
      })
      .addCase(loadSessionThunk.rejected, (state, action) => {
        if (!action.meta.aborted) {
          state.session = { authenticated: false };
        }
      })
      .addCase(loadAuthConfigThunk.fulfilled, (state, action) => {
        state.config = action.payload;
      })
      .addCase(logoutThunk.pending, (state) => {
        state.loggingOut = true;
      })
      .addCase(logoutThunk.fulfilled, (state) => {
        state.loggingOut = false;
        state.session = { authenticated: false };
      })
      .addCase(logoutThunk.rejected, (state) => {
        state.loggingOut = false;
        state.session = { authenticated: false };
      });
  },
});

export const { setSession, clearSession } = authSlice.actions;
export default authSlice.reducer;
