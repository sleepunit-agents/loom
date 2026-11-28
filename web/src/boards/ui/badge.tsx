/** shadcn's Badge, in the bricks' look (docs/specs/boards.md, "The design kit"). Two of its variants are the kit's
 * own words: `dot` is a `State` (a mark in the state's tone and its word in ink: the mark alone carries the tone), and
 * `outline` is a `Chip` (a hairline round a reference). `default`, `secondary` and `destructive` are shadcn's filled
 * badges on the page's tokens, for a brick that is given one. Its words wrap where the kit's do. */
import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import * as Slot from "@radix-ui/react-slot"
import { cn } from "../../lib/utils"

const badgeVariants = cva("inline-flex text-(length:--bk-sm)", {
  variants: {
    variant: {
      default: "items-center gap-(--bk-15) rounded-(--radius-pill) border border-primary bg-primary px-(--bk-2) leading-[1.5] font-medium text-primary-foreground",
      secondary: "items-center gap-(--bk-15) rounded-(--radius-pill) border border-transparent bg-accent px-(--bk-2) leading-[1.5] text-foreground",
      destructive: "items-center gap-(--bk-15) rounded-(--radius-pill) border border-[color-mix(in_srgb,var(--destructive)_45%,transparent)] px-(--bk-2) leading-[1.5] text-destructive",
      outline:
        "max-w-full items-center gap-(--bk-15) rounded-[min(var(--radius-pill),.8rem)] border border-border bg-[color-mix(in_srgb,var(--popover)_75%,transparent)] px-(--bk-2) text-left leading-[1.5] wrap-anywhere text-foreground hover:border-ring focus-visible:border-ring",
      dot: "items-baseline gap-(--bk-15) leading-[1.4] whitespace-nowrap text-foreground before:size-1.5 before:flex-none before:self-center before:rounded-full before:bg-[var(--tone,var(--tone-neutral))] before:content-['']",
    },
    /** The six tones of a state, and no others. */
    tone: {
      neutral: "[--tone:var(--tone-neutral)]",
      working: "[--tone:var(--tone-working)] motion-safe:before:animate-[board-breathe_2.4s_ease-in-out_infinite]",
      waiting: "[--tone:var(--tone-waiting)]",
      good: "[--tone:var(--tone-good)]",
      bad: "[--tone:var(--tone-bad)]",
      muted: "text-muted-foreground [--tone:transparent] before:shadow-[inset_0_0_0_1px_var(--faint)]",
    },
  },
  defaultVariants: { variant: "secondary" },
})

function Badge({
  className,
  variant = "secondary",
  tone,
  asChild = false,
  ...props
}: React.ComponentProps<"span"> & VariantProps<typeof badgeVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : "span"

  return (
    <Comp
      data-slot="badge"
      data-variant={variant}
      className={cn(badgeVariants({ variant, tone }), className)}
      {...props}
    />
  )
}

export { Badge, badgeVariants }
