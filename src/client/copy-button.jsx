import { CopyIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { toast } from "sonner";
import { useStatusAnnouncement } from "./status-announcer.jsx";

const actionClass =
  "min-h-0 border border-border bg-raised px-3 py-1.5 text-sm font-medium text-ink hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2";
export function CopyButton({ value, name = undefined }) {
  const announce = useStatusAnnouncement();
  const [copied, setCopied] = useState(false);
  const text = copied ? "Copied" : "Copy value";
  const subject = copied ? "Copied value" : text;
  return (
    <button
      type="button"
      className={`inline-flex items-center gap-1 ${actionClass}`}
      onClick={async () => {
        try {
          await globalThis.navigator.clipboard.writeText(value);
          setCopied(true);
          announce(name ? `Copied value for ${name}.` : "Copied.");
        } catch {
          setCopied(false);
          toast.error("Could not copy the value. Select and copy it directly instead.");
        }
      }}
      aria-label={name ? `${subject} for ${name}` : undefined}
    >
      <CopyIcon aria-hidden="true" size={14} />
      {text}
    </button>
  );
}
