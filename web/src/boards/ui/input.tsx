/** shadcn's Input, in the bricks' look (docs/specs/boards.md, "The design kit"): a hairline round a field a shade
 * lighter than its card. The kit's `Field` is this under its label. */
import * as React from "react"
import { cn } from "../../lib/utils"

/** What a field of one line and a field of many share. */
const fieldLook =
  "w-full min-w-32 flex-1 rounded-(--radius-control) border border-input bg-[color-mix(in_srgb,var(--popover)_70%,transparent)] px-(--bk-25) py-(--bk-15) text-(length:--bk-md) leading-[1.45] text-foreground placeholder:text-(color:--faint) enabled:hover:border-[color-mix(in_srgb,var(--foreground)_22%,transparent)]"

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(fieldLook, className)}
      {...props}
    />
  )
}

export { Input, fieldLook }
