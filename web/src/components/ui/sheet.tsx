import type { ComponentProps } from "react"
import { Dialog as SheetPrimitive } from "radix-ui"

const Sheet = SheetPrimitive.Root
const SheetTrigger = SheetPrimitive.Trigger
const SheetTitle = SheetPrimitive.Title
const SheetClose = SheetPrimitive.Close

function SheetContent(props: ComponentProps<typeof SheetPrimitive.Content>) {
  return (
    <SheetPrimitive.Portal>
      <SheetPrimitive.Overlay data-slot="sheet-overlay" className="fixed inset-0 z-50 bg-black/40" />
      <SheetPrimitive.Content data-slot="sheet-content" {...props} />
    </SheetPrimitive.Portal>
  )
}

export { Sheet, SheetTrigger, SheetTitle, SheetClose, SheetContent }
