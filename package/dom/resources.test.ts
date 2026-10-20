import { expect, test } from "bun:test";
import { createResourceCache } from "./resources";
test("shared textures are released only after their last binding", async () => {
  let loads = 0, destroyed = 0;
  const cache = createResourceCache(async () => { loads++; return { destroy() { destroyed++; } }; });
  const a = cache.acquire("a"), b = cache.acquire("a");
  expect(await a.ready).toBe(await b.ready); expect(loads).toBe(1);
  a.release(); a.release(); expect(destroyed).toBe(0);
  b.release(); expect(destroyed).toBe(1);
});
test("a cancelled upload is destroyed on arrival and cannot replace a newer lease", async () => {
  const completions: Array<(r: { destroy(): void }) => void> = [];
  let destroyed = 0;
  const cache = createResourceCache(() => new Promise<{ destroy(): void }>(resolve => completions.push(resolve)));
  const old = cache.acquire("a"); old.release();
  const next = cache.acquire("a");
  completions[0]!({ destroy() { destroyed++; } }); await old.ready;
  expect(destroyed).toBe(1);
  completions[1]!({ destroy() { destroyed++; } }); await next.ready;
  expect(destroyed).toBe(1); next.release(); expect(destroyed).toBe(2);
});
test("within the grace period a released resource is reused, then destroyed", async () => {
  let loads = 0, destroyed = 0;
  const cache = createResourceCache(async () => { loads++; return { destroy() { destroyed++; } }; }, { graceMs: 20 });
  const a = cache.acquire("a"); const first = await a.ready; a.release();
  expect(destroyed).toBe(0);
  const b = cache.acquire("a"); expect(await b.ready).toBe(first); expect(loads).toBe(1);
  b.release(); await new Promise(resolve => setTimeout(resolve, 40));
  expect(destroyed).toBe(1);
  const c = cache.acquire("a"); await c.ready; expect(loads).toBe(2); c.release();
});
