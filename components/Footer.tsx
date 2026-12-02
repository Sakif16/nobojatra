import Link from "next/link";
import { Bookmark, CalendarClock, History, Route, UserRound, Video } from "lucide-react";

const linkGroups = [
  {
    title: "Plan & explore",
    links: [
      { href: "/", label: "Plan a route", icon: Route },
      { href: "/scheduled-trips", label: "Scheduled trips", icon: CalendarClock },
      { href: "/live-cams", label: "Live cams", icon: Video },
    ],
  },
  {
    title: "Your account",
    links: [
      { href: "/saved-trips", label: "Saved trips", icon: Bookmark },
      { href: "/trip-history", label: "Trip history", icon: History },
      { href: "/profile", label: "Profile", icon: UserRound },
    ],
  },
];

const creditLinkClassName =
  "rounded-sm underline decoration-border underline-offset-3 transition-colors hover:text-foreground hover:decoration-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

export default function Footer() {
  return (
    <footer className="mt-auto border-t border-border bg-card">
      <div className="grid gap-6 px-4 py-7 sm:px-6 md:grid-cols-[minmax(0,1fr)_minmax(20rem,0.85fr)] md:gap-10 md:py-9">
        <div>
          <p className="flex items-center gap-3 text-lg font-semibold tracking-tight text-foreground">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
              <Route aria-hidden="true" className="size-5" />
            </span>
            NoboJatra
          </p>
          <p className="mt-3 max-w-xs text-sm leading-relaxed text-muted-foreground">
            Fares and travel times are estimates, not quotes.
          </p>
        </div>

        <nav aria-label="Footer" className="grid grid-cols-2 gap-4 sm:gap-8">
          {linkGroups.map(({ title, links }) => (
            <div key={title}>
              <h2 className="mb-1 text-xs font-semibold tracking-wide text-foreground">{title}</h2>
              <ul>
                {links.map(({ href, label, icon: Icon }) => (
                  <li key={href}>
                    <Link
                      href={href}
                      className="group -mx-1 inline-flex min-h-11 max-w-full items-center gap-2.5 rounded-md px-1 text-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:min-h-9"
                    >
                      <Icon aria-hidden="true" className="size-4 shrink-0 text-primary/75 transition-colors group-hover:text-primary" />
                      {label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
      </div>

      <div className="border-t border-border bg-background/50 px-4 py-4 sm:px-6">
        {/* Keep the credits and copyright clear of the floating assistant. */}
        <div className="flex flex-col gap-2 pr-16 text-xs leading-relaxed text-muted-foreground md:flex-row md:items-start md:justify-between md:gap-8">
          {/* Required by HeiGIT's terms for routes and place suggestions. */}
          <p>
            Routes and place search ©{" "}
            <a href="https://openrouteservice.org/" target="_blank" rel="noreferrer" className={creditLinkClassName}>openrouteservice</a>
            {" "}by HeiGIT | Data from{" "}
            <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer" className={creditLinkClassName}>OpenStreetMap</a>
            , OpenAddresses, GeoNames and Who’s On First
          </p>
          <p className="shrink-0">© {new Date().getFullYear()} NoboJatra. All rights reserved.</p>
        </div>
      </div>
    </footer>
  );
}
