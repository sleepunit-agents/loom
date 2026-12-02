/** shadcn's Textarea, in the bricks' look: the Input's, as tall as its words (two lines at the least). */
import * as React from "react"
import { cn } from "../../lib/utils"
import { fieldLook } from "./input"

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(fieldLook, "block field-sizing-content min-h-[3.6em] resize-y", className)}
      {...props}
    />
  )
}

export { Textarea }
