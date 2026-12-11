import { useSyncExternalStore } from "react";
import { IconAlertTriangle, IconCheck, IconCircleX, IconInfoCircle } from "@tabler/icons-react";
import { Toast } from "radix-ui";
import { AlertConfirm } from "./components/ui/alert-confirm";
import { feedback } from "./feedback";
import { messages } from "./i18n";

const icons = { info: IconInfoCircle, success: IconCheck, warning: IconAlertTriangle, error: IconCircleX };

export function FeedbackHost() {
  const { toasts, alerts } = useSyncExternalStore(feedback.subscribe, feedback.snapshot);
  const alert = alerts[0];
  return (
    <>
      <Toast.Provider label={messages.toastNotifications}>
        {toasts.map(({ id, message, tone }) => {
          const Icon = icons[tone];
          return (
            <Toast.Root key={id} defaultOpen duration={tone === "error" ? 7000 : 5000}
              type={tone === "info" || tone === "success" ? "background" : "foreground"}
              data-tone={tone} className="feedback-toast"
              onOpenChange={open => { if (!open) feedback.dismissToast(id); }}>
              <Icon size={20} className="shrink-0" aria-hidden="true" />
              <Toast.Description>{message}</Toast.Description>
            </Toast.Root>
          );
        })}
        <Toast.Viewport label={`${messages.toastNotifications} ({hotkey})`} className="toast-viewport" />
      </Toast.Provider>
      {alert && <AlertConfirm key={alert.id} {...alert} onClose={() => feedback.dismissAlert(alert.id)} />}
    </>
  );
}
