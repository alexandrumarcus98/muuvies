import { useCallback, useState } from 'react';
import { useAppDispatch } from '@/app/hooks';
import { registerPasskeyThunk, unlockVaultPasskeyThunk } from '@/app/vaultSlice';
import { ApiError, apiFetch } from '@/lib/api';
import { isPasskeySupported } from '@/lib/passkeys';
import { parseWithSchema, passkeyListResponseSchema } from '@/lib/schemas';
import type { PasskeyItem } from '@/types/api';

export function usePasskeyFlow() {
  const dispatch = useAppDispatch();
  const [passkeys, setPasskeys] = useState<PasskeyItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const passkeyReady = isPasskeySupported();

  const clearError = useCallback(() => setError(null), []);

  const loadPasskeys = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const raw = await apiFetch<unknown>('/api/auth/passkeys');
      const res = parseWithSchema(
        passkeyListResponseSchema,
        raw,
        'Unexpected passkeys response from server.',
      );
      setPasskeys(res.passkeys);
    } catch (err) {
      setError(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : 'Unable to load passkeys.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  const registerPasskey = useCallback(
    async (deviceName: string): Promise<boolean> => {
      setBusy(true);
      setError(null);
      try {
        await dispatch(registerPasskeyThunk(deviceName)).unwrap();
        await loadPasskeys();
        return true;
      } catch (err) {
        setError(typeof err === 'string' ? err : 'Unable to register passkey.');
        return false;
      } finally {
        setBusy(false);
      }
    },
    [dispatch, loadPasskeys],
  );

  const deletePasskey = useCallback(async (id: number) => {
    setBusy(true);
    setError(null);
    try {
      await apiFetch(`/api/auth/passkeys/${id}`, { method: 'DELETE' });
      setPasskeys((prev) => prev.filter((pk) => pk.id !== id));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to delete passkey.');
    } finally {
      setBusy(false);
    }
  }, []);

  const unlockVaultWithPasskey = useCallback(async (): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await dispatch(unlockVaultPasskeyThunk()).unwrap();
      return true;
    } catch (err) {
      setError(typeof err === 'string' ? err : 'Unable to unlock Vault with passkey.');
      return false;
    } finally {
      setBusy(false);
    }
  }, [dispatch]);

  return {
    passkeys,
    loading,
    busy,
    error,
    setError,
    clearError,
    passkeyReady,
    loadPasskeys,
    registerPasskey,
    deletePasskey,
    unlockVaultWithPasskey,
  };
}
