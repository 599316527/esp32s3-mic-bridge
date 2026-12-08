import type { ComponentProps } from "react"
import { Dialog as DialogPrimitive } from "radix-ui"

const Dialog = DialogPrimitive.Root
const DialogTrigger = DialogPrimitive.Trigger
const DialogTitle = DialogPrimitive.Title
const DialogDescription = DialogPrimitive.Description
const DialogClose = DialogPrimitive.Close

function DialogContent(props: ComponentProps<typeof DialogPrimitive.Content>) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay data-slot="dialog-overlay" className="fixed inset-0 z-50 bg-black/30 backdrop-blur-xs" />
      <DialogPrimitive.Content data-slot="dialog-content" {...props} />
    </DialogPrimitive.Portal>
  )
}

export { Dialog, DialogTrigger, DialogTitle, DialogDescription, DialogClose, DialogContent }
