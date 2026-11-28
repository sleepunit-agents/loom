/** shadcn's Select (Radix), in the bricks' look: the chosen one in a hairline control, and the rest in a list that
 * floats over the page beside it, so opening it moves nothing. The kit's `Menu` is this. Every choice's words wrap;
 * the list is as wide as its control at the least and scrolls where it is long. */
import * as React from "react"
import * as SelectPrimitive from "@radix-ui/react-select"
import { cn } from "../../lib/utils"

function Select({ ...props }: React.ComponentProps<typeof SelectPrimitive.Root>) {
  return <SelectPrimitive.Root data-slot="select" {...props} />
}

function SelectValue({ ...props }: React.ComponentProps<typeof SelectPrimitive.Value>) {
  return <SelectPrimitive.Value data-slot="select-value" {...props} />
}

function SelectTrigger({ className, children, ...props }: React.ComponentProps<typeof SelectPrimitive.Trigger>) {
  return (
    <SelectPrimitive.Trigger
      data-slot="select-trigger"
      className={cn(
        "group/select-trigger inline-flex items-center gap-(--bk-15) rounded-(--radius-control) border border-border py-(--bk-15) pr-(--bk-2) pl-(--bk-25) text-left text-(length:--bk-sm) leading-[1.4] text-foreground enabled:hover:bg-accent",
        className
      )}
      {...props}
    >
      {children}
      <SelectPrimitive.Icon asChild>
        <svg viewBox="0 0 16 16" aria-hidden="true" className="size-[.8rem] flex-none fill-none stroke-(--faint) stroke-[1.5] [stroke-linecap:round] [stroke-linejoin:round] group-data-[state=open]/select-trigger:rotate-180"><path d="m4 6 4 4 4-4" /></svg>
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  )
}

function SelectContent({
  className,
  children,
  container,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Content> & { /** Where the list is drawn: inside the page, whose tokens it wears. */ container?: Element | null }) {
  return (
    <SelectPrimitive.Portal container={container}>
      <SelectPrimitive.Content
        data-slot="select-content"
        position="popper"
        align="start"
        sideOffset={4}
        className={cn(
          "z-50 max-h-[min(14rem,var(--radix-select-content-available-height))] max-w-[min(24rem,var(--radix-select-content-available-width))] min-w-(--radix-select-trigger-width) overflow-auto rounded-(--radius-inner) border border-border bg-popover p-(--bk-1) text-foreground shadow-(--shadow-float)",
          className
        )}
        {...props}
      >
        <SelectPrimitive.Viewport className="grid">{children}</SelectPrimitive.Viewport>
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  )
}

function SelectItem({ className, children, ...props }: React.ComponentProps<typeof SelectPrimitive.Item>) {
  return (
    <SelectPrimitive.Item
      data-slot="select-item"
      className={cn(
        "flex cursor-default items-baseline justify-between gap-(--bk-3) rounded-(--radius-small) px-(--bk-2) py-(--bk-15) text-left text-(length:--bk-sm) leading-[1.4] outline-hidden select-none data-[disabled]:opacity-45 data-[highlighted]:bg-accent data-[state=checked]:font-medium",
        className
      )}
      {...props}
    >
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
      <SelectPrimitive.ItemIndicator className="flex-none text-(--board-accent)">✓</SelectPrimitive.ItemIndicator>
    </SelectPrimitive.Item>
  )
}

export { Select, SelectContent, SelectItem, SelectTrigger, SelectValue }
