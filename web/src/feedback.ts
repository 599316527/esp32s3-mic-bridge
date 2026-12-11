type ToastTone = "info" | "success" | "warning" | "error";
type ToastNotice = { id: number; message: string; tone: ToastTone };
type AlertNotice = {
  title: string;
  message: string;
  action?: { label: string; run: () => void };
};
type QueuedAlert = AlertNotice & { id: number; returnFocus: HTMLElement | undefined };

let nextId = 0;
let state: { toasts: ToastNotice[]; alerts: QueuedAlert[] } = { toasts: [], alerts: [] };
const listeners = new Set<() => void>();

function publish(next: typeof state): void {
  state = next;
  for (const listener of listeners) listener();
}

export const feedback = {
  snapshot: () => state,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  toast(tone: ToastTone, message: string) {
    publish({ ...state, toasts: [...state.toasts.slice(-3), { id: ++nextId, tone, message }] });
  },
  alert(alert: AlertNotice) {
    const focused = document.activeElement;
    const returnFocus = focused instanceof HTMLElement ? focused : undefined;
    publish({ ...state, alerts: [...state.alerts, { ...alert, id: ++nextId, returnFocus }] });
  },
  dismissToast(id: number) {
    publish({ ...state, toasts: state.toasts.filter(toast => toast.id !== id) });
  },
  dismissAlert(id: number) {
    publish({ ...state, alerts: state.alerts.filter(alert => alert.id !== id) });
  },
};
