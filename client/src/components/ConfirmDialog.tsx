import React from 'react';
import { Modal } from './Modal';

/** Replacement for window.confirm(): accessible, focus-trapped, Escape cancels. */
export const ConfirmDialog: React.FC<{
  title: string;
  message: React.ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}> = ({ title, message, confirmLabel = 'Confirm', danger, onConfirm, onCancel }) => (
  <Modal title={title} onClose={onCancel} maxWidth="460px">
    <div className="modal-body">
      <div style={{ fontSize: '13px', color: 'var(--text-secondary)', lineHeight: 1.5 }}>{message}</div>
    </div>
    <div className="modal-footer">
      <button type="button" className="btn btn-secondary" onClick={onCancel}>Cancel</button>
      <button
        type="button"
        className={danger ? 'btn btn-danger' : 'btn btn-primary'}
        style={danger ? { background: 'var(--color-danger)', color: '#fff', borderColor: 'var(--color-danger)' } : undefined}
        onClick={onConfirm}
      >{confirmLabel}</button>
    </div>
  </Modal>
);
