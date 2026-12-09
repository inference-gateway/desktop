import { useEffect, useState } from "react";
import { Check, Copy, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const COPY_STATUS_MS = 5000;

export function CopyButton({ text, label = "Copy message text" }: { text: string; label?: string }) {
  const [status, setStatus] = useState<"idle" | "copied" | "error">("idle");

  const copy = () => {
    if (status === "copied") return;
    navigator.clipboard.writeText(text).then(
      () => setStatus("copied"),
      () => setStatus("error"),
    );
  };

  useEffect(() => {
    if (status === "idle") return;
    const t = setTimeout(() => setStatus("idle"), COPY_STATUS_MS);
    return () => clearTimeout(t);
  }, [status]);

  const Icon = status === "copied" ? Check : status === "error" ? X : Copy;

  return (
    <Button
      type="button"
      size="icon-sm"
      variant="secondary"
      onClick={copy}
      disabled={status === "copied"}
      aria-label={label}
      className={cn(
        "self-start transition-opacity",
        status === "copied" && "text-green-600 dark:text-green-500",
        status === "error" && "text-destructive",
      )}
    >
      <Icon />
    </Button>
  );
}
