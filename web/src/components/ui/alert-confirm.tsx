import { AlertDialog } from "radix-ui";
import { messages } from "../../i18n";
import { Button } from "./button";

export function AlertConfirm({ title, message, action, returnFocus, onClose }: {
  title: string;
  message: string;
  action?: { label: string; run: () => void };
  returnFocus?: HTMLElement | undefined;
  onClose: () => void;
}) {
  return (
    <AlertDialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
      <AlertDialog.Portal>
        <AlertDialog.Overlay data-slot="dialog-overlay" className="fixed inset-0 z-[70] bg-black/30 backdrop-blur-xs" />
        <AlertDialog.Content data-slot="dialog-content"
          className="fixed top-1/2 left-1/2 z-[71] w-[calc(100%-2*var(--gutter))] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-2xl border bg-popover p-6 text-popover-foreground shadow-xl"
          onEscapeKeyDown={event => { if (!action) event.preventDefault(); }}
          onCloseAutoFocus={event => {
            if (returnFocus?.isConnected) {
              event.preventDefault();
              returnFocus.focus();
            }
          }}>
          <AlertDialog.Title className="text-xl font-semibold">{title}</AlertDialog.Title>
          <AlertDialog.Description className="mt-3 break-words text-sm leading-relaxed text-muted-foreground">
            {message}
          </AlertDialog.Description>
          <div className="mt-6 flex flex-wrap justify-end gap-2">
            <AlertDialog.Cancel asChild>
              <Button variant={action ? "outline" : "default"}>{action ? messages.alertCancel : messages.alertAcknowledge}</Button>
            </AlertDialog.Cancel>
            {action && <AlertDialog.Action asChild>
              <Button onClick={action.run}>{action.label}</Button>
            </AlertDialog.Action>}
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
