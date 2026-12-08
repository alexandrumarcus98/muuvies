import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useAppDispatch } from '@/app/hooks';
import { lockVaultThunk, unlockVaultPinThunk } from '@/app/vaultSlice';
import { Modal } from '@/components/ui';
import { vaultPinFormSchema, type VaultPinFormValues } from '@/lib/schemas';
import { usePasskeyFlow } from './usePasskeyFlow';

interface VaultModalProps {
  open: boolean;
  unlocked?: boolean;
  onClose: () => void;
  onChanged: () => void;
}

export function VaultModal({ open, unlocked = false, onClose, onChanged }: VaultModalProps) {
  const dispatch = useAppDispatch();
  const [pinBusy, setPinBusy] = useState(false);
  const {
    busy: passkeyBusy,
    error,
    setError,
    clearError,
    passkeyReady,
    unlockVaultWithPasskey,
  } = usePasskeyFlow();

  const {
    register,
    handleSubmit,
    reset,
    watch,
    formState: { errors },
  } = useForm<VaultPinFormValues>({
    resolver: zodResolver(vaultPinFormSchema),
    defaultValues: { pin: '' },
  });

  const pinValue = watch('pin');
  const busy = pinBusy || passkeyBusy;

  useEffect(() => {
    if (!open) {
      reset({ pin: '' });
      clearError();
    }
  }, [open, reset, clearError]);

  const handlePinUnlock = handleSubmit(
    async ({ pin }) => {
      setPinBusy(true);
      clearError();
      try {
        await dispatch(unlockVaultPinThunk(pin)).unwrap();
        reset({ pin: '' });
        onChanged();
        onClose();
      } catch (err) {
        setError(typeof err === 'string' ? err : 'Unable to unlock Vault.');
      } finally {
        setPinBusy(false);
      }
    },
    () => {
      clearError();
    },
  );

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
      await dispatch(lockVaultThunk()).unwrap();
      onChanged();
      onClose();
    } catch (err) {
      setError(typeof err === 'string' ? err : 'Unable to lock Vault.');
    } finally {
      setPinBusy(false);
    }
  }

  const displayError = error || errors.pin?.message || null;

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

      {displayError ? (
        <div className="bp-alert" role="alert" style={{ marginTop: '1rem' }}>
          {displayError}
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
              autoFocus
              {...register('pin')}
            />
          </label>
          <div className="bp-nav-actions">
            <button type="submit" className="bp-pill bp-pill-solid" disabled={busy || !pinValue.trim()}>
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
