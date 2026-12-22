import React, { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';

interface ModalProps {
  /** Visible title; also used as the accessible name of the dialog */
  title: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
  maxWidth?: string;
  /** Click on the dark backdrop closes the dialog (set false when a form has unsaved input) */
  dismissOnBackdrop?: boolean;
  /** Hide the X button in the header */
  hideClose?: boolean;
}

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/** Accessible modal: role=dialog, focus trap, Escape, focus restore. */
export const Modal: React.FC<ModalProps> = ({ title, onClose, children, maxWidth, dismissOnBackdrop = true, hideClose }) => {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const dialog = dialogRef.current;
    if (dialog && !dialog.contains(document.activeElement)) {
      const first = dialog.querySelector<HTMLElement>('[autofocus],input,textarea,select') || dialog.querySelector<HTMLElement>(FOCUSABLE);
      (first || dialog).focus();
    }
    return () => {
      if (previous && document.contains(previous)) previous.focus();
    };
  }, []);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onCloseRef.current();
      return;
    }
    if (e.key !== 'Tab' || !dialogRef.current) return;
    const items = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(el => el.offsetParent !== null);
    if (items.length === 0) { e.preventDefault(); return; }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || !dialogRef.current.contains(active))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (active === last || !dialogRef.current.contains(active))) { e.preventDefault(); first.focus(); }
  };

  return (
    <div className="modal-backdrop overlay-scroll" onMouseDown={(e) => { if (dismissOnBackdrop && e.target === e.currentTarget) onClose(); }}>
      <div
        ref={dialogRef}
        className="modal-dialog"
        style={maxWidth ? { maxWidth } : undefined}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <div className="modal-header">
          <h3 id={titleId} style={{ fontSize: '16px', display: 'flex', alignItems: 'center', gap: '8px' }}>{title}</h3>
          {!hideClose && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={onClose} aria-label="Close dialog"><X size={16} /></button>
          )}
        </div>
        {children}
      </div>
    </div>
  );
};
