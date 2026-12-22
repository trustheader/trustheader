import { useEffect, useRef } from "react";

/** A modal that starts on `data-dialog-initial-focus` and gives focus back when it closes. */
export function AlertDialog({
  labelledBy,
  describedBy,
  critical = false,
  busy,
  onClose,
  children,
}) {
  const dialogRef = useRef(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    dialog.showModal();
    (dialog.querySelector("[data-dialog-initial-focus]") ?? dialog).focus();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);
  return (
    <dialog
      aria-describedby={describedBy}
      aria-labelledby={labelledBy}
      aria-modal="true"
      className={`m-auto w-[calc(100%_-_2rem)] border border-strong bg-raised p-0 text-ink shadow-sm backdrop:bg-inverse/20 ${critical ? "max-w-md" : "max-w-2xl"}`}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) {
          event.currentTarget.close();
          onClose();
        }
      }}
      ref={dialogRef}
      role={critical ? "alertdialog" : undefined}
      tabIndex={-1}
    >
      {children}
    </dialog>
  );
}

export function closeAlertDialog(event, onClose) {
  event.currentTarget.closest("dialog").close();
  onClose();
}
