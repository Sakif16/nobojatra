"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Popover } from "@base-ui/react/popover";
import { Menu } from "lucide-react";
import { useState } from "react";
import { isCurrentPath, PRIMARY_LINKS } from "@/lib/navigation";
import { cn } from "@/lib/utils";

const WAKE_GAP_MS = 10 * 60_000;
let camsAskedAt = -Infinity;

/** The live cams are on another site that sleeps, so it starts when their link is reached. */
function wakeLiveCams() {
  if (performance.now() - camsAskedAt < WAKE_GAP_MS) return;
  camsAskedAt = performance.now();
  void fetch("/api/live-cams/wake", { method: "POST" }).catch(() => {});
}

/** The same signed-in destinations in the desktop bar and mobile menu. */
export default function PrimaryNav({ className }: { className?: string }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const links = PRIMARY_LINKS.map((link) => {
    const current = isCurrentPath(link.href, pathname);
    const wake = link.href === "/live-cams" ? wakeLiveCams : undefined;
    return (
      <li key={link.href}>
        <Link
          href={link.href}
          aria-current={current ? "page" : undefined}
          onNavigate={() => setOpen(false)}
          onPointerEnter={wake}
          onFocus={wake}
          className={cn(
            "flex min-h-11 items-center rounded-lg px-3 text-sm font-medium transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none lg:rounded-full lg:whitespace-nowrap",
            current
              ? "bg-primary/10 text-primary"
              : "text-muted-foreground hover:bg-muted hover:text-foreground",
          )}
        >
          {link.label}
        </Link>
      </li>
    );
  });

  return (
    <div className={className}>
      <nav aria-label="Primary" className="hidden lg:block">
        <ul className="flex items-center gap-1">{links}</ul>
      </nav>
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger className="inline-flex min-h-11 items-center gap-2 rounded-full border border-border bg-background px-3 text-sm font-medium text-foreground transition-colors hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none lg:hidden">
          <Menu className="size-4 shrink-0" aria-hidden="true" /> Menu
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner side="bottom" align="start" sideOffset={8} className="z-50 lg:hidden">
            <Popover.Popup aria-label="Navigation" className="w-56 max-w-(--available-width) max-h-(--available-height) overflow-y-auto rounded-xl border border-border bg-popover p-1.5 text-popover-foreground outline-none motion-safe:transition-[opacity,translate] motion-safe:duration-150 data-[ending-style]:-translate-y-1 data-[ending-style]:opacity-0 data-[starting-style]:-translate-y-1 data-[starting-style]:opacity-0">
              <nav aria-label="Primary">
                <ul className="space-y-0.5">{links}</ul>
              </nav>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
