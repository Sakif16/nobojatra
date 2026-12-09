import { cn } from "@/lib/utils";

/**
 * The one input shape in the app — auth forms, the trip form and profile all
 * use it (rounded-xl, dark fill, generous padding) so every surface reads
 * as one design rather than several. Text is 16px on phones, so iOS does not
 * zoom in on focus, and 14px from sm up. Its 44px height matches the `form` button
 * size in ./button so submits line up with the fields above them.
 */
export function fieldClassName(hasError?: boolean, extra?: string) {
  return cn(
    "w-full rounded-xl border bg-background/60 px-4 py-3 text-base text-foreground transition outline-none placeholder:text-muted-foreground focus:bg-background focus:ring-2 disabled:cursor-not-allowed disabled:opacity-60",
    hasError
      ? "border-destructive focus:border-destructive focus:ring-destructive/30"
      : "border-input focus:border-ring focus:ring-ring/30",
    // 16px on phones: iOS zooms the page into any field under 16px.
    "sm:text-sm",
    extra
  );
}
