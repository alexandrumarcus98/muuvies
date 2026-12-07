import { useEffect, useState } from 'react';
import { Modal } from '@/components/ui';
import { usePasskeyFlow } from './usePasskeyFlow';

interface PasskeysModalProps {
  open: boolean;
  onClose: () => void;
}

export function PasskeysModal({ open, onClose }: PasskeysModalProps) {
  const [deviceName, setDeviceName] = useState('');
  const {
    passkeys,
    loading,
    busy,
    error,
    clearError,
    passkeyReady,
    loadPasskeys,
    registerPasskey,
    deletePasskey,
  } = usePasskeyFlow();

  useEffect(() => {
    if (open) {
      void loadPasskeys();
    } else {
      setDeviceName('');
      clearError();
    }
  }, [open, loadPasskeys, clearError]);

  async function handleRegister(e: React.FormEvent) {
    e.preventDefault();
    const ok = await registerPasskey(deviceName);
    if (ok) setDeviceName('');
  }

  return (
    <Modal open={open} onClose={onClose} label="Passkeys">
      <div className="bp-row">
        <div>
          <p className="bp-kicker">WebAuthn credentials</p>
          <h2 style={{ margin: '0.2rem 0 0' }}>Passkeys</h2>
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

      {passkeyReady ? (
        <form className="bp-row" style={{ marginTop: '1rem' }} onSubmit={handleRegister}>
          <input
            type="text"
            className="bp-input"
            style={{ flex: '1 1 200px' }}
            placeholder="Device name (e.g. MacBook Touch ID)"
            value={deviceName}
            onChange={(e) => setDeviceName(e.target.value)}
          />
          <button type="submit" className="bp-pill bp-pill-solid" disabled={busy}>
            {busy ? 'Registering…' : 'Register Passkey'}
          </button>
        </form>
      ) : (
        <p className="bp-muted" style={{ marginTop: '1rem' }}>
          Passkeys require HTTPS or localhost in a WebAuthn-capable browser.
        </p>
      )}

      <hr className="bp-hr" />

      {loading ? (
        <p className="bp-muted">Loading passkeys…</p>
      ) : passkeys.length === 0 ? (
        <p className="bp-muted">No passkeys registered yet.</p>
      ) : (
        <div className="bp-list">
          {passkeys.map((pk) => (
            <div key={pk.id} className="bp-row">
              <div>
                <p style={{ margin: 0, fontWeight: 600 }}>{pk.device_name}</p>
                <p className="bp-muted" style={{ margin: '0.2rem 0 0', fontVariantNumeric: 'tabular-nums', fontSize: 13 }}>
                  Added {pk.created_at ? new Date(pk.created_at).toLocaleDateString() : '—'}
                  {pk.last_used_at ? ` · Last used ${new Date(pk.last_used_at).toLocaleDateString()}` : ''}
                </p>
              </div>
              <button
                type="button"
                className="bp-pill bp-pill-ghost"
                disabled={busy}
                onClick={() => void deletePasskey(pk.id)}
              >
                Revoke
              </button>
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}
