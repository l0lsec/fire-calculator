"use client";
// Tries the page again every few seconds, with a button to try now. While
// Supabase is still down the middleware shows this page again, at once.
import { useEffect, useState } from "react";
import { Button } from "@/components/ui";

export const RETRY_SECONDS = 5;

export function RetrySoon({ href }: { href: string }) {
  const [left, setLeft] = useState(RETRY_SECONDS);
  const [trying, setTrying] = useState(false);

  useEffect(() => {
    const go = () => {
      setTrying(true);
      window.location.assign(href);
    };
    if (left <= 0) {
      go();
      return;
    }
    const t = setTimeout(() => setLeft((n) => n - 1), 1_000);
    return () => clearTimeout(t);
  }, [left, href]);

  return (
    <div className="flex flex-col gap-2">
      <Button
        data-testid="unavailable-retry"
        disabled={trying}
        onClick={() => {
          setTrying(true);
          window.location.assign(href);
        }}
      >
        {trying ? "Trying again..." : "Try again now"}
      </Button>
      <p className="text-center text-xs text-ink-2" aria-live="polite" data-testid="unavailable-countdown">
        {trying ? "Checking..." : `Trying again by itself in ${left} ${left === 1 ? "second" : "seconds"}.`}
      </p>
    </div>
  );
}
