import * as React from "react";

import { cn } from "@/lib/utils";

/** An on/off toggle: a native checkbox drawn as a pill, so it keeps the
 * checkbox's form and accessibility behaviour. */
function Switch({ className, ...props }: Omit<React.ComponentProps<"input">, "type">) {
  return (
    <input
      type="checkbox"
      role="switch"
      data-slot="switch"
      className={cn(
        "relative h-5 w-9 shrink-0 cursor-pointer appearance-none rounded-full bg-muted-foreground/40 transition-colors checked:bg-primary focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50",
        "before:absolute before:top-0.5 before:left-0.5 before:h-4 before:w-4 before:rounded-full before:bg-background before:shadow before:transition-transform checked:before:translate-x-4",
        className,
      )}
      {...props}
    />
  );
}

export { Switch };
