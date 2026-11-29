"use client";

import { WifiOff } from "lucide-react";
import { useSyncExternalStore } from "react";

function subscribe(onChange: () => void) {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);

  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

/**
 * Says when the device has no connection, and clears when it is back. It only
 * informs: nothing is sent again on its own, least of all a save.
 *
 * The status element is always on the page, because screen readers announce
 * changes inside one but can miss one that is added already filled in. It
 * floats below the header, so the map's full-height layout doesn't move.
 */
export default function OfflineBar() {
  const online = useSyncExternalStore(subscribe, () => navigator.onLine, () => true);

  return (
    <div
      role="status"
      className="pointer-events-none fixed inset-x-0 top-[calc(var(--app-header-height)+0.5rem)] z-[60] flex justify-center px-4"
    >
      {!online && (
        <p className="flex items-center gap-2 rounded-xl border border-primary/50 bg-popover px-4 py-2 text-sm text-popover-foreground shadow-lg">
          <WifiOff aria-hidden="true" className="size-4 shrink-0 text-primary" />
          You&apos;re offline. Some things won&apos;t load or save until you reconnect.
        </p>
      )}
    </div>
  );
}
