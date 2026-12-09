import Footer from "@/components/Footer";
import Navbar from "@/components/navbar";
import AssistantLauncher from "@/components/assistant/AssistantLauncher";
import { AssistantPlannerProvider } from "@/components/map/AssistantPlannerProvider";
import { CountryProvider } from "@/components/country/CountryProvider";
import { FeatureProvider } from "@/components/features/FeatureProvider";
import { DEFAULT_COUNTRY } from "@/lib/country-config";
import { getServerFeatures } from "@/lib/env";
import { getRequestCountry, getRequestSession } from "@/lib/request-context";

// The navbar and footer belong to the product surface, not to the auth flow —
// see app/(auth)/layout.tsx, which is full-bleed and carries its own footer
// line.
//
// The country is resolved once here and shared through CountryProvider, so the
// planner, the place autocomplete and the fare panel all read the same value
// without each fetching it. The session and profile behind it are the same
// reads the navbar and the page use (see lib/request-context.ts). A signed-out
// visitor has no profile and gets the default until the page redirects them.
export default async function MainLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await getRequestSession();
  const country = session ? await getRequestCountry(session.user.id) : DEFAULT_COUNTRY;

  return (
    <CountryProvider country={country}>
      {/* Which optional features have keys on this server, so a screen can say
          one is not set up instead of offering a control that cannot work. */}
      <FeatureProvider features={getServerFeatures(process.env)}>
        <AssistantPlannerProvider scope={`${session?.user.id ?? "guest"}:${country}`}>
          {/* The first stop on Tab: skips the eight header controls. Hidden
              above the viewport until focused. */}
          <a
            href="#content"
            className="fixed top-3 left-3 z-50 -translate-y-[200%] rounded-xl bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground shadow-lg outline-none focus:translate-y-0 focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            Skip to content
          </a>
          <Navbar />
          {/* The skip link's target. Every page here renders its own <main>,
              so this sits just after the header rather than on each one. */}
          <div id="content" tabIndex={-1} className="scroll-mt-(--app-header-height) outline-none" />
          {children}
          <Footer />
          {/* The trip assistant shows on signed-in pages when a chat provider is configured. */}
          {session && <AssistantLauncher />}
        </AssistantPlannerProvider>
      </FeatureProvider>
    </CountryProvider>
  );
}
