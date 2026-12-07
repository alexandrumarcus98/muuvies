import { useEffect, useState } from 'react';
import { Modal } from '@/components/ui';
import { ApiError, apiFetch } from '@/lib/api';
import type { VaultStatusResponse } from '@/types/api';
import { usePasskeyFlow } from './usePasskeyFlow';

interface VaultModalProps {
  open: boolean;
  unlocked?: boolean;
  onClose: () => void;
  onChanged: () => void;
}

export function VaultModal({ open, unlocked = false, onClose, onChanged }: VaultModalProps) {
  const [pin, setPin] = useState('');
  const [pinBusy, setPinBusy] = useState(false);
  const {
    busy: passkeyBusy,
    error,
    setError,
    clearError,
    passkeyReady,
    unlockVaultWithPasskey,
  } = usePasskeyFlow();

  const busy = pinBusy || passkeyBusy;

  useEffect(() => {
    if (!open) {
      setPin('');
      clearError();
    }
  }, [open, clearError]);

  async function handlePinUnlock(e: React.FormEvent) {
    e.preventDefault();
    if (!pin.trim()) return;
    setPinBusy(true);
    clearError();
    try {
      await apiFetch<VaultStatusResponse>('/api/vault/unlock', {
        method: 'POST',
        body: JSON.stringify({ pin: pin.trim() }),
      });
      setPin('');
      onChanged();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to unlock Vault.');
    } finally {
      setPinBusy(false);
    }
  }

  async function handlePasskeyUnlock() {
    const ok = await unlockVaultWithPasskey();
    if (ok) {
      onChanged();
      onClose();
    }
  }

  async function handleLock() {
    setPinBusy(true);
    clearError();
    try {
      await apiFetch<VaultStatusResponse>('/api/vault/lock', { method: 'POST' });
      onChanged();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to lock Vault.');
    } finally {
      setPinBusy(false);
    }
  }

  return (
    <Modal open={open} onClose={onClose} label="Adult Vault">
      <div className="bp-row">
        <div>
          <p className="bp-kicker">Stealth vault</p>
          <h2 style={{ margin: '0.2rem 0 0' }}>{unlocked ? 'Vault Unlocked' : 'Unlock Vault'}</h2>
        </div>
        <button type="button" className="bp-pill bp-pill-ghost" onClick={onClose}>
          Close
        </button>
      </div>

      {error ? (
        <div className="bp-alert" role="alert" style={{ marginTop: '1rem' }}>
          {error}
        </div>
      ) : null}

      {unlocked ? (
        <div className="bp-list" style={{ marginTop: '1.25rem' }}>
          <p className="bp-muted" style={{ margin: 0 }}>
            Stealth mode is currently disengaged for this session.
          </p>
          <button type="button" className="bp-pill bp-pill-accent" disabled={busy} onClick={handleLock}>
            {busy ? 'Locking…' : 'Lock Vault Now'}
          </button>
        </div>
      ) : (
        <form className="bp-list" style={{ marginTop: '1.25rem' }} onSubmit={handlePinUnlock}>
          <label>
            <span className="bp-kicker">Vault PIN</span>
            <input
              type="password"
              inputMode="numeric"
              className="bp-input"
              style={{ marginTop: '0.4rem' }}
              placeholder="Enter Vault PIN"
              value={pin}
              onChange={(e) => setPin(e.target.value)}
              autoFocus
            />
          </label>
          <div className="bp-nav-actions">
            <button type="submit" className="bp-pill bp-pill-solid" disabled={busy || !pin.trim()}>
              {busy ? 'Unlocking…' : 'Unlock with PIN'}
            </button>
            {passkeyReady ? (
              <button
                type="button"
                className="bp-pill bp-pill-ghost"
                disabled={busy}
                onClick={handlePasskeyUnlock}
              >
                Unlock with Passkey
              </button>
            ) : null}
          </div>
        </form>
      )}
    </Modal>
  );
}
