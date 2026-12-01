/** shadcn's Command (cmdk), in the bricks' look: a search box over a list of options in named groups, which scrolls at a
 * fixed height, with the option under the keys drawn as the active row. CommandDialog is the same in shadcn's Dialog,
 * at the middle of the page. cmdk makes the box a combobox over one listbox, the option under the keys its active
 * descendant, and moves it with the arrow keys, Home and End. */
import * as React from "react"
import { Command as CommandPrimitive } from "cmdk"
import { SearchIcon } from "lucide-react"
import { cn } from "../../lib/utils"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./dialog"

function Command({ className, ...props }: React.ComponentProps<typeof CommandPrimitive>) {
  return (
    <CommandPrimitive
      data-slot="command"
      className={cn("flex h-full w-full flex-col overflow-hidden rounded-(--radius-frame) bg-popover text-popover-foreground", className)}
      {...props}
    />
  )
}

function CommandDialog({
  title = "Command menu",
  description = "Search for a brick, an action or a conversation",
  children,
  className,
  container,
  contentProps,
  ...props
}: React.ComponentProps<typeof Dialog> & {
  title?: string
  description?: string
  className?: string
  /** Where it is drawn: inside the page, whose tokens it wears. */
  container?: Element | null
  contentProps?: Omit<React.ComponentProps<typeof DialogContent>, "container" | "children">
}) {
  return (
    <Dialog {...props}>
      <DialogContent container={container} className={cn("overflow-hidden p-0", className)} {...contentProps}>
        <DialogTitle className="sr-only">{title}</DialogTitle>
        <DialogDescription className="sr-only">{description}</DialogDescription>
        {children}
      </DialogContent>
    </Dialog>
  )
}

function CommandInput({ className, before, ...props }: React.ComponentProps<typeof CommandPrimitive.Input> & { /** Drawn in place of the glass: the second step's Back. */ before?: React.ReactNode }) {
  return (
    <div data-slot="command-input-wrapper" className="flex h-12 items-center gap-(--bk-2) border-b border-border px-(--bk-3)">
      {before ?? <SearchIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />}
      <CommandPrimitive.Input
        data-slot="command-input"
        className={cn("flex h-10 w-full rounded-(--radius-control) bg-transparent py-(--bk-3) text-(length:--bk-md) outline-hidden placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50", className)}
        {...props}
      />
    </div>
  )
}

function CommandList({ className, ...props }: React.ComponentProps<typeof CommandPrimitive.List>) {
  return (
    <CommandPrimitive.List
      data-slot="command-list"
      className={cn("max-h-[min(50dvh,22rem)] scroll-py-(--bk-1) overflow-x-hidden overflow-y-auto [scrollbar-width:thin]", className)}
      {...props}
    />
  )
}

function CommandEmpty({ ...props }: React.ComponentProps<typeof CommandPrimitive.Empty>) {
  return <CommandPrimitive.Empty data-slot="command-empty" className="py-6 text-center text-(length:--bk-sm) text-muted-foreground" {...props} />
}

function CommandGroup({ className, ...props }: React.ComponentProps<typeof CommandPrimitive.Group>) {
  return (
    <CommandPrimitive.Group
      data-slot="command-group"
      className={cn(
        "overflow-hidden p-(--bk-1) text-foreground [&_[cmdk-group-heading]]:px-(--bk-2) [&_[cmdk-group-heading]]:py-(--bk-15) [&_[cmdk-group-heading]]:text-(length:--bk-xs) [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground",
        className
      )}
      {...props}
    />
  )
}

function CommandSeparator({ className, ...props }: React.ComponentProps<typeof CommandPrimitive.Separator>) {
  return <CommandPrimitive.Separator data-slot="command-separator" className={cn("-mx-(--bk-1) h-px bg-border", className)} {...props} />
}

function CommandItem({ className, ...props }: React.ComponentProps<typeof CommandPrimitive.Item>) {
  return (
    <CommandPrimitive.Item
      data-slot="command-item"
      className={cn(
        "relative flex cursor-default flex-wrap items-baseline gap-x-(--bk-2) gap-y-(--bk-0) rounded-(--radius-control) px-(--bk-2) py-(--bk-15) text-(length:--bk-md) outline-hidden select-none data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50 data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground [&_small]:text-muted-foreground",
        className
      )}
      {...props}
    />
  )
}

function CommandShortcut({ className, ...props }: React.ComponentProps<"span">) {
  return <span data-slot="command-shortcut" className={cn("ml-auto text-(length:--bk-xs) tracking-widest text-muted-foreground", className)} {...props} />
}

export { Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator, CommandShortcut }
