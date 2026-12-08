import { createAsyncThunk, createSlice, type PayloadAction } from '@reduxjs/toolkit';
import { ApiError, apiFetch } from '@/lib/api';
import {
  normalizeWebAuthnError,
  prepareRequestOptions,
  serializeAuthenticationCredential,
} from '@/lib/passkeys';
import {
  authActionResponseSchema,
  authConfigResponseSchema,
  authMeResponseSchema,
  parseWithSchema,
  passkeyOptionsResponseSchema,
} from '@/lib/schemas';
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
      const raw = await apiFetch<unknown>('/api/auth/me', { signal });
      return parseWithSchema(authMeResponseSchema, raw, 'Unexpected session response.');
    } catch {
      return { authenticated: false };
    }
  },
);

export const loadAuthConfigThunk = createAsyncThunk<AuthConfigResponse, void>(
  'auth/loadConfig',
  async (_arg, { signal }) => {
    const raw = await apiFetch<unknown>('/api/auth/config', { signal });
    return parseWithSchema(authConfigResponseSchema, raw, 'Unexpected auth config response.');
  },
);

export const loginThunk = createAsyncThunk<
  AuthActionResponse,
  { username: string; password: string },
  { rejectValue: string }
>('auth/login', async (payload, { dispatch, rejectWithValue }) => {
  try {
    const raw = await apiFetch<unknown>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const res = parseWithSchema(authActionResponseSchema, raw, 'Unexpected login response.');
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
    const rawStart = await apiFetch<unknown>('/api/auth/passkeys/login/options', {
      method: 'POST',
      body: JSON.stringify(username?.trim() ? { username: username.trim() } : {}),
    });
    const start = parseWithSchema(
      passkeyOptionsResponseSchema,
      rawStart,
      'Unexpected passkey options response.',
    );
    const credential = (await navigator.credentials.get({
      publicKey: prepareRequestOptions(start.options),
    })) as PublicKeyCredential | null;

    if (!credential) {
      return rejectWithValue('Passkey sign-in was cancelled.');
    }

    const rawVerify = await apiFetch<unknown>('/api/auth/passkeys/login/verify', {
      method: 'POST',
      body: JSON.stringify({
        challenge_id: start.challenge_id,
        credential: serializeAuthenticationCredential(credential),
      }),
    });
    const verify = parseWithSchema(
      authActionResponseSchema,
      rawVerify,
      'Unexpected passkey verification response.',
    );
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
