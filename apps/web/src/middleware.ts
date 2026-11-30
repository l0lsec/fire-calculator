// Edge middleware: sets security headers (nonce-based CSP), refreshes the
// Supabase session cookie, and applies the access policy before any page or
// API route runs. Data access is guarded a second time on the server by
// requireContext(), which is the only way to get a household scope.
//
// When Supabase is not answering, pages show /unavailable (it says what to do
// and tries again) and APIs get a 503, at once: otherwise the session check
// retries for about 30 seconds and then signs you out.
import { createServerClient } from "@supabase/ssr";
import { type NextRequest, NextResponse } from "next/server";
import { aalOf, decideAccess } from "./lib/auth/access";
import { SESSION_TIMEOUT_MS, supabaseReachable, unavailablePath, within } from "./lib/auth/reachable";
import { applySecurityHeaders, buildCsp, makeNonce } from "./lib/security/headers";

export async function middleware(request: NextRequest) {
  const nonce = makeNonce();
  const csp = buildCsp(nonce, {
    dev: process.env.NODE_ENV === "development",
    ...(process.env.NEXT_PUBLIC_SUPABASE_URL ? { supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL } : {}),
  });
  // Next reads the CSP from the request to stamp its own scripts with the nonce.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("content-security-policy", csp);
  const next = () => NextResponse.next({ request: { headers: requestHeaders } });

  let response = next();
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL ?? "",
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "",
    {
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll: (toSet) => {
          for (const { name, value } of toSet) request.cookies.set(name, value);
          response = next();
          for (const { name, value, options } of toSet) response.cookies.set(name, value, options);
        },
      },
    },
  );

  const https = request.nextUrl.protocol === "https:";
  const finish = (res: NextResponse) => {
    for (const c of response.cookies.getAll()) if (res !== response) res.cookies.set(c);
    applySecurityHeaders(res.headers, csp, { https });
    return res;
  };

  const path = request.nextUrl.pathname;
  const unavailable = () =>
    path === "/api" || path.startsWith("/api/")
      ? finish(
          NextResponse.json(
            {
              error: "unavailable",
              message: "Sign-in and your data cannot be reached right now. Try again shortly.",
            },
            { status: 503, headers: { "retry-after": "5" } },
          ),
        )
      : finish(
          NextResponse.rewrite(new URL(unavailablePath(path, request.nextUrl.search), request.url), {
            request: { headers: requestHeaders },
          }),
        );
  // The page that says so needs no session.
  if (path === "/unavailable") return finish(response);
  if (
    !(await supabaseReachable(process.env.NEXT_PUBLIC_SUPABASE_URL, {
      ...(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
        ? { anonKey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY }
        : {}),
    }))
  )
    return unavailable();

  const claims = await within(
    supabase.auth
      .getClaims()
      .then(({ data }) => (data?.claims as Record<string, unknown> | undefined) ?? null)
      .catch(() => null),
    SESSION_TIMEOUT_MS,
    "late" as const,
  );
  if (claims === "late") return unavailable();
  const aal = aalOf(claims);
  const decision = decideAccess(path, aal);
  if (decision.kind === "unauthorized")
    return finish(NextResponse.json({ error: "unauthorized" }, { status: 401 }));
  if (decision.kind === "redirect") return finish(NextResponse.redirect(new URL(decision.to, request.url)));
  return finish(response);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)"],
};
