import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { Button } from '../ui';

export interface MobileDrawerProps {
  open: boolean;
  side: 'left' | 'right';
  title: string;
  onClose: () => void;
  children: ReactNode;
}

export function MobileDrawer({ open, side, title, onClose, children }: MobileDrawerProps) {
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) return;
    const previouslyFocused = document.activeElement;
    dialog.showModal();
    closeBtnRef.current?.focus();
    return () => {
      dialog.close();
      if (previouslyFocused instanceof HTMLElement && previouslyFocused.isConnected) previouslyFocused.focus();
    };
  }, [open]);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      className="drawer-backdrop"
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={`drawer-panel drawer-panel--${side}`}>
        <div className="drawer-header">
          <h2 style={{ fontSize: '20px', fontWeight: 800 }}>{title}</h2>
          <Button
            ref={closeBtnRef}
            variant="ghost"
            iconOnly
            aria-label={`Close ${title.toLowerCase()}`}
            onClick={onClose}
          >
            <X size={22} strokeWidth={2.4} />
          </Button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
