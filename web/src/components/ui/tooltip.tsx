import type { ComponentProps } from "react"
import { Tooltip as TooltipPrimitive } from "radix-ui"

const Tooltip = TooltipPrimitive.Root
const TooltipProvider = TooltipPrimitive.Provider
const TooltipTrigger = TooltipPrimitive.Trigger

function TooltipContent({ children, sideOffset = 4, collisionPadding = 8, ...props }: ComponentProps<typeof TooltipPrimitive.Content>) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content data-slot="tooltip-content" sideOffset={sideOffset} collisionPadding={collisionPadding}
        className="z-[60] max-w-56 rounded-md bg-foreground px-3 py-1.5 text-xs text-background" {...props}>
        {children}
        <TooltipPrimitive.Arrow className="fill-foreground" />
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  )
}

export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger }
