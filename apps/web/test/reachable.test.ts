import { afterEach, describe, expect, it } from "vitest";
import {
  DOWN_FOR_MS,
  forgetReachable,
  supabaseReachable,
  UP_FOR_MS,
  unavailablePath,
  within,
} from "../src/lib/auth/reachable";

const URL = "http://127.0.0.1:58321";
const answer = (status: number) => async () => new Response("{}", { status });
const refused = async (): Promise<Response> => {
  throw new TypeError("fetch failed");
};

afterEach(() => forgetReachable());

describe("supabaseReachable", () => {
  it("is up when the auth health check answers, even 401 without a key", async () => {
    expect(await supabaseReachable(URL, { fetchImpl: answer(200), fresh: true })).toBe(true);
    expect(await supabaseReachable(URL, { fetchImpl: answer(401), fresh: true })).toBe(true);
  });

  it("is down when the connection is refused or the gateway says auth is not there", async () => {
    expect(await supabaseReachable(URL, { fetchImpl: refused, fresh: true })).toBe(false);
    for (const s of [502, 503, 504])
      expect(await supabaseReachable(URL, { fetchImpl: answer(s), fresh: true })).toBe(false);
  });

  it("asks the health check with the anon key", async () => {
    const seen: { url: string; key: string | null }[] = [];
    await supabaseReachable(`${URL}/`, {
      anonKey: "anon",
      fresh: true,
      fetchImpl: async (u, init) => {
        seen.push({ url: u, key: new Headers(init?.headers).get("apikey") });
        return new Response("{}", { status: 200 });
      },
    });
    expect(seen).toEqual([{ url: `${URL}/auth/v1/health`, key: "anon" }]);
  });

  it("remembers up for 15 s and down for only 2 s", async () => {
    let t = 1_000_000;
    let calls = 0;
    const counting = (status: number | "refused") => async () => {
      calls++;
      if (status === "refused") throw new TypeError("fetch failed");
      return new Response("{}", { status });
    };
    const now = () => t;
    expect(await supabaseReachable(URL, { fetchImpl: counting("refused"), now })).toBe(false);
    t += DOWN_FOR_MS - 1;
    expect(await supabaseReachable(URL, { fetchImpl: counting(200), now })).toBe(false);
    expect(calls).toBe(1);
    t += 1;
    expect(await supabaseReachable(URL, { fetchImpl: counting(200), now })).toBe(true);
    expect(calls).toBe(2);
    t += UP_FOR_MS - 1;
    expect(await supabaseReachable(URL, { fetchImpl: counting("refused"), now })).toBe(true);
    expect(calls).toBe(2);
    t += 1;
    expect(await supabaseReachable(URL, { fetchImpl: counting("refused"), now })).toBe(false);
    expect(calls).toBe(3);
  });

  it("has nothing to check when Supabase is not configured", async () => {
    expect(await supabaseReachable(undefined, { fetchImpl: refused })).toBe(true);
  });
});

describe("within", () => {
  it("gives the value when it comes in time, and the fallback when it does not", async () => {
    expect(await within(Promise.resolve("claims"), 50, "late")).toBe("claims");
    expect(await within(new Promise(() => {}), 10, "late")).toBe("late");
  });
});

describe("unavailablePath", () => {
  it("keeps the page and its query to go back to", () => {
    expect(unavailablePath("/safe-to-spend", "?tab=bills")).toBe(
      "/unavailable?from=%2Fsafe-to-spend%3Ftab%3Dbills",
    );
  });
});
