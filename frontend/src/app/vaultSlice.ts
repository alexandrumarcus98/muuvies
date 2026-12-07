import { createAsyncThunk, createSlice, type PayloadAction } from '@reduxjs/toolkit';
import { logoutThunk } from '@/app/authSlice';
import { ApiError, apiFetch } from '@/lib/api';
import {
  normalizeWebAuthnError,
  prepareCreationOptions,
  prepareRequestOptions,
  serializeAuthenticationCredential,
  serializeRegistrationCredential,
} from '@/lib/passkeys';
import type { VaultStatusResponse } from '@/types/api';

interface VaultState {
  unlocked: boolean;
  expiresIn: number;
  sessionEpoch: number;
}

interface EpochVaultResult {
  status: VaultStatusResponse | null;
  epoch: number;
}

const initialState: VaultState = {
  unlocked: false,
  expiresIn: 0,
  sessionEpoch: 0,
};

function readSessionEpoch(getState: () => unknown): number {
  return (getState() as { vault?: VaultState }).vault?.sessionEpoch ?? 0;
}

export const syncVaultStatusThunk = createAsyncThunk<EpochVaultResult, AbortSignal | undefined>(
  'vault/syncStatus',
  async (signal, { getState }) => {
    const epoch = readSessionEpoch(getState);
    try {
      const status = await apiFetch<VaultStatusResponse>('/api/vault/status', { signal });
      return { status, epoch };
    } catch {
      return { status: null, epoch };
    }
  },
);

export const unlockVaultPinThunk = createAsyncThunk<
  EpochVaultResult,
  string,
  { rejectValue: string }
>('vault/unlockPin', async (pin, { getState, rejectWithValue }) => {
  const epoch = readSessionEpoch(getState);
  try {
    await apiFetch('/api/vault/unlock', {
      method: 'POST',
      body: JSON.stringify({ pin }),
    });
    const status = await apiFetch<VaultStatusResponse>('/api/vault/status').catch(() => null);
    return { status, epoch };
  } catch (err) {
    return rejectWithValue(
      err instanceof ApiError || err instanceof Error ? err.message : 'Unable to unlock Vault.',
    );
  }
});

export const unlockVaultPasskeyThunk = createAsyncThunk<
  EpochVaultResult,
  void,
  { rejectValue: string }
>('vault/unlockPasskey', async (_, { getState, rejectWithValue }) => {
  const epoch = readSessionEpoch(getState);
  try {
    const start = await apiFetch<{ challenge_id: string; options: Record<string, unknown> }>(
      '/api/vault/unlock/passkey/options',
      { method: 'POST' },
    );
    const credential = (await navigator.credentials.get({
      publicKey: prepareRequestOptions(start.options),
    })) as PublicKeyCredential | null;
    if (!credential) {
      return rejectWithValue('Passkey prompt was cancelled.');
    }
    await apiFetch('/api/vault/unlock/passkey/verify', {
      method: 'POST',
      body: JSON.stringify({
        challenge_id: start.challenge_id,
        credential: serializeAuthenticationCredential(credential),
      }),
    });
    const status = await apiFetch<VaultStatusResponse>('/api/vault/status').catch(() => null);
    return { status, epoch };
  } catch (err) {
    return rejectWithValue(
      err instanceof ApiError ? err.message : normalizeWebAuthnError(err),
    );
  }
});

export const lockVaultThunk = createAsyncThunk<void, void, { rejectValue: string }>(
  'vault/lock',
  async (_, { rejectWithValue }) => {
    try {
      await apiFetch('/api/vault/lock', { method: 'POST' });
    } catch (err) {
      return rejectWithValue(
        err instanceof ApiError || err instanceof Error ? err.message : 'Could not lock vault.',
      );
    }
  },
);

export const registerPasskeyThunk = createAsyncThunk<
  void,
  string | undefined,
  { rejectValue: string }
>('vault/registerPasskey', async (deviceName, { rejectWithValue }) => {
  try {
    const start = await apiFetch<{ challenge_id: string; options: Record<string, unknown> }>(
      '/api/auth/passkeys/register/options',
      { method: 'POST' },
    );
    const credential = (await navigator.credentials.create({
      publicKey: prepareCreationOptions(start.options),
    })) as PublicKeyCredential | null;
    if (!credential) {
      return rejectWithValue('Passkey registration was cancelled.');
    }
    await apiFetch('/api/auth/passkeys/register/verify', {
      method: 'POST',
      body: JSON.stringify({
        challenge_id: start.challenge_id,
        device_name: deviceName?.trim() || 'Passkey',
        credential: serializeRegistrationCredential(credential),
      }),
    });
  } catch (err) {
    return rejectWithValue(
      err instanceof ApiError ? err.message : normalizeWebAuthnError(err),
    );
  }
});

const vaultSlice = createSlice({
  name: 'vault',
  initialState,
  reducers: {
    setVaultState(state, action: PayloadAction<{ unlocked: boolean; expiresIn?: number }>) {
      state.unlocked = action.payload.unlocked;
      if (action.payload.expiresIn !== undefined) {
        state.expiresIn = action.payload.expiresIn;
      } else if (!action.payload.unlocked) {
        state.expiresIn = 0;
      }
    },
    tickVaultCountdown(state) {
      if (!state.unlocked || state.expiresIn <= 0) return;
      if (state.expiresIn <= 1) {
        state.unlocked = false;
        state.expiresIn = 0;
      } else {
        state.expiresIn -= 1;
      }
    },
    ensureVaultExpiry(state, action: PayloadAction<number>) {
      if (state.unlocked && state.expiresIn <= 0 && action.payload > 0) {
        state.expiresIn = action.payload;
      }
    },
    resetVaultState(state) {
      state.unlocked = false;
      state.expiresIn = 0;
      state.sessionEpoch += 1;
    },
  },
  extraReducers: (builder) => {
    builder
      .addCase(logoutThunk.pending, (state) => {
        state.unlocked = false;
        state.expiresIn = 0;
        state.sessionEpoch += 1;
      })
      .addCase(syncVaultStatusThunk.fulfilled, (state, action) => {
        if (action.payload.epoch !== state.sessionEpoch || !action.payload.status) return;
        state.unlocked = Boolean(action.payload.status.unlocked);
        state.expiresIn = action.payload.status.unlocked
          ? Math.max(0, action.payload.status.expires_in_seconds || 0)
          : 0;
      })
      .addCase(unlockVaultPinThunk.fulfilled, (state, action) => {
        if (action.payload.epoch !== state.sessionEpoch) return;
        state.unlocked = true;
        if (action.payload.status) {
          state.expiresIn = Math.max(0, action.payload.status.expires_in_seconds || 0);
        }
      })
      .addCase(unlockVaultPasskeyThunk.fulfilled, (state, action) => {
        if (action.payload.epoch !== state.sessionEpoch) return;
        state.unlocked = true;
        if (action.payload.status) {
          state.expiresIn = Math.max(0, action.payload.status.expires_in_seconds || 0);
        }
      })
      .addCase(lockVaultThunk.fulfilled, (state) => {
        state.unlocked = false;
        state.expiresIn = 0;
      });
  },
});

export const { setVaultState, tickVaultCountdown, ensureVaultExpiry, resetVaultState } = vaultSlice.actions;
export default vaultSlice.reducer;
