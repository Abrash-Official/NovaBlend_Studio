import { useEffect, useRef } from "react";
import { TriangleAlert } from "lucide-react";
import { create } from "zustand";

/**
 * Dark in-app replacement for the native OS confirm (`ask()` from the Tauri
 * dialog plugin). Usage:
 *
 *   const ok = await confirmDialog({ title: "Delete Project", message: "…",
 *                                    confirmLabel: "Delete", danger: true });
 *
 * <ConfirmDialogHost /> is mounted once in App (home + editor).
 */
export type ConfirmOptions = {
  title: string;
  message: string;
  /** Optional highlighted subject (e.g. a project name), wrapped safely. */
  subject?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Destructive action: red confirm button + warning icon. */
  danger?: boolean;
};

type Pending = ConfirmOptions & { resolve: (ok: boolean) => void };

const useConfirmStore = create<{ pending: Pending | null }>(() => ({
  pending: null,
}));

export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    // A newer dialog replaces an open one; the old one resolves as "cancel".
    useConfirmStore.getState().pending?.resolve(false);
    useConfirmStore.setState({ pending: { ...opts, resolve } });
  });
}

function close(ok: boolean) {
  const p = useConfirmStore.getState().pending;
  useConfirmStore.setState({ pending: null });
  p?.resolve(ok);
}

export function ConfirmDialogHost() {
  const pending = useConfirmStore((s) => s.pending);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!pending) return;
    // Destructive dialogs focus Cancel so a stray Enter never deletes.
    (pending.danger ? cancelRef : confirmRef).current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close(false);
      } else if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        // Enter activates the focused button (Cancel or Confirm).
        close(document.activeElement === confirmRef.current);
      }
    };
    // Capture phase: editor hotkeys never see keys meant for the dialog.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [pending]);

  if (!pending) return null;

  return (
    <div className="modal-backdrop" onMouseDown={() => close(false)}>
      <div
        className="modal-card confirm-card"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        aria-describedby="confirm-message"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="confirm-head">
          {pending.danger && (
            <span className="confirm-icon" aria-hidden>
              <TriangleAlert size={16} strokeWidth={1.75} />
            </span>
          )}
          <div id="confirm-title" className="confirm-title">
            {pending.title}
          </div>
        </div>
        <p id="confirm-message" className="confirm-message">
          {pending.message}
        </p>
        {pending.subject && (
          <div className="confirm-subject" title={pending.subject}>
            {pending.subject}
          </div>
        )}
        <div className="confirm-actions">
          <button
            ref={cancelRef}
            type="button"
            className="btn"
            onClick={() => close(false)}
          >
            {pending.cancelLabel ?? "Cancel"}
          </button>
          <button
            ref={confirmRef}
            type="button"
            className={`btn ${pending.danger ? "btn-danger-solid" : "btn-accent"}`}
            onClick={() => close(true)}
          >
            {pending.confirmLabel ?? "OK"}
          </button>
        </div>
      </div>
    </div>
  );
}
