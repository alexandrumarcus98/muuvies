import { useCallback, useState } from 'react';
import { ApiError, apiFetch } from '@/lib/api';
import {
  isPasskeySupported,
  normalizeWebAuthnError,
  prepareCreationOptions,
  prepareRequestOptions,
  serializeAuthenticationCredential,
  serializeRegistrationCredential,
} from '@/lib/passkeys';
import type { PasskeyItem, VaultStatusResponse } from '@/types/api';

export function usePasskeyFlow() {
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
      const res = await apiFetch<{ passkeys: PasskeyItem[] }>('/api/auth/passkeys');
      setPasskeys(res.passkeys || []);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load passkeys.');
    } finally {
      setLoading(false);
    }
  }, []);

  const registerPasskey = useCallback(
    async (deviceName: string): Promise<boolean> => {
      setBusy(true);
      setError(null);
      try {
        const optRes = await apiFetch<{ challenge_id: string; options: Record<string, unknown> }>(
          '/api/auth/passkeys/register/options',
          { method: 'POST' },
        );
        const cred = (await navigator.credentials.create({
          publicKey: prepareCreationOptions(optRes.options),
        })) as PublicKeyCredential | null;
        if (!cred) {
          throw new Error('Passkey registration was cancelled.');
        }
        await apiFetch<PasskeyItem>('/api/auth/passkeys/register/verify', {
          method: 'POST',
          body: JSON.stringify({
            challenge_id: optRes.challenge_id,
            credential: serializeRegistrationCredential(cred),
            device_name: deviceName.trim() || 'Passkey',
          }),
        });
        await loadPasskeys();
        return true;
      } catch (err) {
        setError(err instanceof ApiError ? err.message : normalizeWebAuthnError(err));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [loadPasskeys],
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
      const optRes = await apiFetch<{ challenge_id: string; options: Record<string, unknown> }>(
        '/api/vault/unlock/passkey/options',
        { method: 'POST' },
      );
      const cred = (await navigator.credentials.get({
        publicKey: prepareRequestOptions(optRes.options),
      })) as PublicKeyCredential | null;
      if (!cred) {
        throw new Error('Passkey prompt was cancelled.');
      }
      await apiFetch<VaultStatusResponse>('/api/vault/unlock/passkey/verify', {
        method: 'POST',
        body: JSON.stringify({
          challenge_id: optRes.challenge_id,
          credential: serializeAuthenticationCredential(cred),
        }),
      });
      return true;
    } catch (err) {
      setError(err instanceof ApiError ? err.message : normalizeWebAuthnError(err));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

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
