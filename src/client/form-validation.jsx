import { useEffect, useId, useRef, useState } from "react";

// Invalid borders use the same width as the default border.
export const validationControlClass =
  "aria-invalid:border-fail aria-invalid:ring-3 aria-invalid:ring-fail/20";

export class FormValidationError extends Error {
  constructor(message, detail) {
    super(message);
    this.detail = detail;
  }
}

export function formApiError(status, body, fallback) {
  const message = typeof body?.error?.message === "string" ? body.error.message : fallback;
  return status === 400 && body?.status === "error" && body.error?.code === "invalid-request"
    ? new FormValidationError(message, body.error.detail)
    : new Error(message);
}

export function useFormValidation() {
  const formRef = useRef(null);
  const pendingFocus = useRef(false);
  const prefix = useId();
  const [validation, setValidation] = useState(null);
  const [announcement, setAnnouncement] = useState("");
  const fieldId = (field) => `${prefix}-${field}-error`;

  useEffect(() => {
    if (!pendingFocus.current) return;
    pendingFocus.current = false;
    const form = formRef.current;
    if (!form || !validation) return;
    const field = form.querySelector('[aria-invalid="true"]:not(:disabled)');
    if (field === null) return;
    // If the field already has focus (for example on Enter), no new focus event
    // will announce its changed description. Use the mounted live region instead.
    if (form.ownerDocument.activeElement === field) {
      const fieldName = field.getAttribute("data-validation-field");
      setAnnouncement(validation.fields[fieldName] ?? "");
    } else {
      field.focus();
    }
  }, [validation]);

  function clear() {
    pendingFocus.current = false;
    setValidation(null);
    setAnnouncement("");
  }

  function clearField(field) {
    setValidation((current) => {
      if (!current?.fields[field]) return current;
      const { [field]: _cleared, ...fields } = current.fields;
      return { ...current, fields };
    });
    setAnnouncement("");
  }

  function showError(cause, allowedFields, fallback) {
    const fields = {};
    if (cause instanceof FormValidationError) {
      for (const field of allowedFields) {
        const message = cause.detail?.[field];
        if (typeof message === "string" && message.trim() !== "") fields[field] = message;
      }
    }
    pendingFocus.current = Object.keys(fields).length > 0;
    setAnnouncement("");
    setValidation({
      fields,
      message: pendingFocus.current ? "" : cause instanceof Error ? cause.message : fallback,
    });
  }

  return {
    formRef,
    clear,
    clearField,
    showError,
    feedback: validation?.message ?? "",
    announcement,
    fieldError(field) {
      return { id: fieldId(field), message: validation?.fields[field] ?? "" };
    },
    fieldAttributes(field, descriptionId) {
      const invalid = Boolean(validation?.fields[field]);
      return {
        "aria-invalid": invalid || undefined,
        "aria-describedby":
          [descriptionId, ...(invalid ? [fieldId(field)] : [])].filter(Boolean).join(" ") ||
          undefined,
        "data-validation-field": field,
      };
    },
  };
}

// Reserve two lines for a short error. At high zoom the text can still wrap; no clipping.
export function FieldError({ id, message }) {
  return (
    <p id={id} className="min-h-[2lh] min-w-0 wrap-anywhere text-xs text-fail">
      {message}
    </p>
  );
}

export function FormError({ feedback, announcement }) {
  return (
    <p className="min-w-0 wrap-anywhere text-sm text-fail" role="alert">
      {feedback}
      <span className="sr-only">{announcement}</span>
    </p>
  );
}
