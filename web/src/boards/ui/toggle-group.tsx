/** shadcn's ToggleGroup (Radix), in the bricks' look: a few choices side by side on a wash, the chosen one raised.
 * The kit's `Segmented` is this with one choice held: a radio group, where the arrow keys move between the choices
 * and Tab leaves the group. Its words wrap, and the choices go onto a second line where the placement is narrow. */
import * as React from "react"
import * as ToggleGroupPrimitive from "@radix-ui/react-toggle-group"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "../../lib/utils"

const toggleVariants = cva(
  "rounded-(--radius-small) text-left text-(length:--bk-sm) leading-[1.4] text-muted-foreground enabled:hover:text-foreground disabled:opacity-45 data-[state=on]:bg-popover data-[state=on]:text-foreground data-[state=on]:shadow-(--shadow-raised) motion-safe:transition-[border-color,background-color,color] motion-safe:duration-200",
  {
    variants: {
      size: {
        default: "px-(--bk-25) py-(--bk-1)",
        sm: "px-(--bk-2) py-(--bk-0)",
      },
    },
    defaultVariants: { size: "default" },
  }
)

const ToggleGroupContext = React.createContext<VariantProps<typeof toggleVariants>>({ size: "default" })

function ToggleGroup({
  className,
  size,
  children,
  ...props
}: React.ComponentProps<typeof ToggleGroupPrimitive.Root> & VariantProps<typeof toggleVariants>) {
  return (
    <ToggleGroupPrimitive.Root
      data-slot="toggle-group"
      data-size={size}
      className={cn("inline-flex flex-wrap gap-0.5 rounded-(--radius-inner) bg-accent p-0.5", className)}
      {...props}
    >
      <ToggleGroupContext.Provider value={{ size }}>{children}</ToggleGroupContext.Provider>
    </ToggleGroupPrimitive.Root>
  )
}

function ToggleGroupItem({
  className,
  children,
  size,
  ...props
}: React.ComponentProps<typeof ToggleGroupPrimitive.Item> & VariantProps<typeof toggleVariants>) {
  const context = React.useContext(ToggleGroupContext)
  return (
    <ToggleGroupPrimitive.Item
      data-slot="toggle-group-item"
      data-size={context.size || size}
      className={cn(toggleVariants({ size: context.size || size }), className)}
      {...props}
    >
      {children}
    </ToggleGroupPrimitive.Item>
  )
}

export { ToggleGroup, ToggleGroupItem, toggleVariants }
