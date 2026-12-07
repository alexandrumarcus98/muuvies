import { CloseIcon, Modal } from '@/components/ui';
import type { AdminUserItem, AdminUserUpdateRequest } from '@/types/api';

interface EditUserModalProps {
  user: AdminUserItem | null;
  isSelf: boolean;
  busy: boolean;
  draftRole: 'admin' | 'user';
  draftActive: boolean;
  error: string;
  onChangeRole: (role: 'admin' | 'user') => void;
  onChangeActive: (active: boolean) => void;
  onClose: () => void;
  onRevokeSessions: (user: AdminUserItem, payload: AdminUserUpdateRequest, label: string, fromModal: boolean) => Promise<void>;
  onSave: () => Promise<void>;
}

export function EditUserModal({
  user,
  isSelf,
  busy,
  draftRole,
  draftActive,
  error,
  onChangeRole,
  onChangeActive,
  onClose,
  onRevokeSessions,
  onSave,
}: EditUserModalProps) {
  return (
    <Modal open={Boolean(user)} onClose={onClose} label={user ? `Edit user ${user.username}` : 'Edit user'}>
      {user && (
        <div className="ws-detail-modal">
          <div className="ws-detail-head">
            <div style={{ minWidth: 0 }}>
              <h2 className="ws-detail-title">Edit User · {user.username}</h2>
              <p className="ws-detail-raw">
                {user.email || 'No email'} · {user.passkey_count}{' '}
                {user.passkey_count === 1 ? 'passkey' : 'passkeys'}
              </p>
            </div>
            <button
              type="button"
              className="bp-icon-btn"
              aria-label="Close user editor"
              onClick={onClose}
            >
              <CloseIcon />
            </button>
          </div>

          {error && (
            <div className="bp-alert" role="alert">
              {error}
            </div>
          )}

          <div className="ws-rank-field">
            <span className="ws-rank-label">Role assignment</span>
            <div className="ws-role-choices" role="radiogroup" aria-label="User role">
              <label
                className={`ws-role-choice${draftRole === 'admin' ? ' is-selected' : ''}${isSelf ? ' is-disabled' : ''}`}
              >
                <input
                  type="radio"
                  name="admin-user-role"
                  value="admin"
                  checked={draftRole === 'admin'}
                  disabled={isSelf || busy}
                  onChange={() => onChangeRole('admin')}
                />
                <span className="ws-role-choice-title">Admin</span>
                <span className="ws-role-choice-desc">Full config, users &amp; maintenance</span>
              </label>

              <label
                className={`ws-role-choice${draftRole === 'user' ? ' is-selected' : ''}${isSelf ? ' is-disabled' : ''}`}
              >
                <input
                  type="radio"
                  name="admin-user-role"
                  value="user"
                  checked={draftRole === 'user'}
                  disabled={isSelf || busy}
                  onChange={() => onChangeRole('user')}
                />
                <span className="ws-role-choice-title">User</span>
                <span className="ws-role-choice-desc">Search, queue &amp; stream</span>
              </label>
            </div>
            {isSelf && (
              <span className="bp-kicker">You cannot change your own role or active status.</span>
            )}
          </div>

          <label className="ws-confirm-check">
            <input
              type="checkbox"
              checked={draftActive}
              disabled={isSelf || busy}
              onChange={(e) => onChangeActive(e.target.checked)}
            />
            <span>Account active (allow user to authenticate to Muuvies)</span>
          </label>

          <div className="ws-detail-footer">
            <button
              type="button"
              className="bp-pill bp-pill-ghost"
              disabled={busy}
              onClick={() => void onRevokeSessions(user, { revoke_sessions: true }, 'sessions revoked', true)}
            >
              Revoke sessions
            </button>

            <div className="ws-detail-footer-actions">
              <button
                type="button"
                className="bp-pill bp-pill-ghost"
                disabled={busy}
                onClick={onClose}
              >
                Cancel
              </button>
              <button
                type="button"
                className="bp-pill bp-pill-accent"
                disabled={busy}
                onClick={() => void onSave()}
              >
                {busy ? 'Saving…' : 'Save user'}
              </button>
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}
