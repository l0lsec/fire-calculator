// Shown in place of any page while Supabase is not answering (the middleware
// sends it here). It says what to do and tries again every few seconds, then
// goes back to the page you asked for.
import { redirect } from "next/navigation";
import { safeNext } from "@/lib/auth/access";
import { supabaseReachable } from "@/lib/auth/reachable";
import { RetrySoon } from "./retry-soon";

export const metadata = { title: "Can't reach your data | FIRE Planner" };

const LOCAL = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?/;

export default async function Unavailable({ searchParams }: { searchParams: Promise<{ from?: string }> }) {
  const { from } = await searchParams;
  const back = safeNext(from, "/dashboard");
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  // Back up already (or opened by hand): go where you were headed.
  if (
    await supabaseReachable(url, {
      fresh: true,
      ...(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
        ? { anonKey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY }
        : {}),
    })
  )
    redirect(back);
  const local = LOCAL.test(url ?? "");

  return (
    <div className="flex flex-col gap-4" data-testid="unavailable">
      <h1 className="text-lg font-semibold">Can't reach your data</h1>
      {local ? (
        <p className="text-sm text-ink-2">
          The local database is not running, so FIRE Planner cannot sign you in or load your accounts. Start
          Docker Desktop, then run <code className="rounded bg-surface-2 px-1">pnpm db:up</code> in the
          project folder. Nothing you saved is lost.
        </p>
      ) : (
        <p className="text-sm text-ink-2">
          The sign-in service is not answering, so FIRE Planner cannot load your accounts right now. Nothing
          you saved is lost.
        </p>
      )}
      <RetrySoon href={back} />
    </div>
  );
}
