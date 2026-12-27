import { useEffect, useRef } from "react";

import { StatusAnnouncerProvider } from "./status-announcer.jsx";

/** A modal that starts on `data-dialog-initial-focus` and gives focus back when it closes. */
export function AlertDialog({
  labelledBy,
  describedBy,
  critical = false,
  busy,
  onClose,
  wrapFocus = false,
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
      onKeyDown={wrapFocus ? containDialogKeys : undefined}
      ref={dialogRef}
      role={critical ? "alertdialog" : undefined}
      tabIndex={-1}
    >
      <StatusAnnouncerProvider>{children}</StatusAnnouncerProvider>
    </dialog>
  );
}

function containDialogKeys(event) {
  // Let the native cancel event handle Escape, not an enclosing detail panel.
  if (event.key === "Escape") event.stopPropagation();
  if (event.key !== "Tab") return;
  const dialog = event.currentTarget;
  const stops = Array.from(
    dialog.querySelectorAll("button, input, select, textarea, a[href], [tabindex]"),
  ).filter(
    (control) =>
      control.tabIndex >= 0 && !control.matches(":disabled") && control.getClientRects().length > 0,
  );
  const edge = event.shiftKey ? stops[0] : stops.at(-1);
  if (edge === undefined || dialog.ownerDocument.activeElement === edge) {
    event.preventDefault();
    ((event.shiftKey ? stops.at(-1) : stops[0]) ?? dialog).focus();
  }
}

export function closeAlertDialog(event, onClose) {
  event.currentTarget.closest("dialog").close();
  onClose();
}
