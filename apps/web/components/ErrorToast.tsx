"use client";

/**
 * Ties a component's error state to the top-right toast: shown once each time the message changes
 * to a non-empty value. Replaces the old inline red boxes:
 *   const [error, setError] = useState<string | null>(null);
 *   <ErrorToast message={error} />
 * To show the same message again, clear the error in between (setError(null)); actions already
 * clear it when they start.
 */
import { useEffect } from "react";
import { toast } from "@/lib/toast";

export function ErrorToast({ message }: { message: string | null | undefined | false }) {
  useEffect(() => {
    if (message) toast.error(message);
  }, [message]);
  return null;
}
