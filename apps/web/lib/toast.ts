/**
 * A small notification store for error (and short info) messages across the site. Toaster shows
 * them top right (components/Toaster.tsx, in the root layout). Components can call
 * toast.error("…") directly or bind an error state with <ErrorToast message={error} />.
 */
export type ToastKind = "error" | "success" | "info";
export type Toast = { id: number; kind: ToastKind; message: string; duration: number };

type Listener = (toasts: Toast[]) => void;

let toasts: Toast[] = [];
let nextId = 1;
const listeners = new Set<Listener>();
const emit = () => listeners.forEach((l) => l(toasts));

function show(kind: ToastKind, message: string, duration?: number): number {
  // If the same message is already on screen, bring it forward instead of adding another (double clicks, etc.)
  const same = toasts.find((t) => t.kind === kind && t.message === message);
  if (same) {
    toasts = [...toasts.filter((t) => t !== same), { ...same, id: nextId++ }];
    emit();
    return toasts[toasts.length - 1]!.id;
  }
  const id = nextId++;
  // Reading time: 5 s for a short message, a little more per word for long ones
  const auto = Math.min(12_000, 4_000 + message.split(/\s+/).length * 180);
  // At most 4 messages stacked
  toasts = [...toasts, { id, kind, message, duration: duration ?? auto }].slice(-4);
  emit();
  return id;
}

export const toast = {
  error: (message: string, duration?: number) => show("error", message, duration),
  success: (message: string, duration?: number) => show("success", message, duration),
  info: (message: string, duration?: number) => show("info", message, duration),
  dismiss(id: number) {
    toasts = toasts.filter((t) => t.id !== id);
    emit();
  },
  subscribe(l: Listener): () => void {
    listeners.add(l);
    l(toasts);
    return () => {
      listeners.delete(l);
    };
  },
};
