/** shadcn's Button, in the bricks' look (docs/specs/boards.md, "The design kit"). shadcn's own names: `default`
 * is the one thing a brick is for, `outline` an ordinary control, `ghost` one that steps back, `destructive` one that
 * cannot be undone. Its words wrap, as every label on the page does. The kit's `Action` is this. */
import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import * as Slot from "@radix-ui/react-slot"
import { cn } from "../../lib/utils"

const buttonVariants = cva(
  "inline-block rounded-(--radius-control) border text-left text-(length:--bk-sm) leading-[1.4] font-normal focus-visible:outline-[1.5px] focus-visible:outline-offset-1 focus-visible:outline-ring disabled:opacity-40 aria-pressed:border-foreground aria-pressed:font-medium motion-safe:transition-[border-color,background-color,color] motion-safe:duration-200",
  {
    variants: {
      variant: {
        default:
          "border-primary bg-primary font-medium text-primary-foreground enabled:hover:border-[color-mix(in_srgb,var(--foreground)_30%,transparent)] enabled:hover:bg-[color-mix(in_srgb,var(--primary)_86%,var(--primary-foreground))]",
        destructive:
          "border-[color-mix(in_srgb,var(--destructive)_45%,transparent)] bg-transparent text-destructive enabled:hover:border-destructive enabled:hover:bg-[color-mix(in_srgb,var(--destructive)_9%,transparent)]",
        outline:
          "border-border bg-transparent text-foreground enabled:hover:border-[color-mix(in_srgb,var(--foreground)_30%,transparent)] enabled:hover:bg-accent",
        secondary:
          "border-border bg-secondary text-secondary-foreground enabled:hover:border-[color-mix(in_srgb,var(--foreground)_30%,transparent)]",
        ghost:
          "border-transparent bg-transparent text-muted-foreground enabled:hover:bg-accent enabled:hover:text-foreground",
        link: "border-transparent bg-transparent text-foreground underline decoration-(--faint) underline-offset-[.18em]",
      },
      size: {
        default: "px-(--bk-25) py-(--bk-15)",
        sm: "px-(--bk-2) py-(--bk-0)",
      },
    },
    compoundVariants: [{ variant: "ghost", size: "default", className: "px-(--bk-2)" }],
    defaultVariants: {
      variant: "outline",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "outline",
  size = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot.Root : "button"

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
