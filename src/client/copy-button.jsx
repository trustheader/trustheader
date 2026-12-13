import { CopyIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { toast } from "sonner";
const actionClass =
  "min-h-0 border border-border bg-raised px-3 py-1.5 text-sm font-medium text-ink hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2";
export function CopyButton({ value, name = undefined, label = undefined }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={`inline-flex items-center gap-1 ${actionClass}`}
      onClick={async () => {
        try {
          await globalThis.navigator.clipboard.writeText(value);
          setCopied(true);
        } catch {
          setCopied(false);
          toast.error("Could not copy the value. Select and copy it directly instead.");
        }
      }}
      aria-label={label ?? `${copied ? "Copied" : "Copy"} value for ${name}`}
    >
      <CopyIcon aria-hidden="true" size={14} />
      {copied ? "Copied" : "Copy value"}
    </button>
  );
}
