/**
 * Ref-counted GPU resources shared by every binding of the same source.
 * `graceMs` keeps a released resource for a moment, so a binding that is
 * dropped and re-created (a re-mark, a remount) picks up the loaded resource
 * instead of uploading it again.
 */
export function createResourceCache<T extends { destroy(): void }>(
  load: (source: string) => Promise<T>,
  { graceMs = 0 }: { graceMs?: number } = {},
) {
  type Entry = { refs: number; ready: Promise<T>; resource?: T; timer?: ReturnType<typeof setTimeout>; dead?: boolean };
  const entries = new Map<string, Entry>();
  return {
    acquire(source: string) {
      let entry = entries.get(source);
      if (!entry) {
        const next: Entry = { refs: 0, ready: null! };
        next.ready = load(source).then(resource => {
          next.resource = resource;
          if (next.dead) resource.destroy();
          return resource;
        }).catch(error => {
          if (entries.get(source) === next) entries.delete(source);
          throw error;
        });
        entries.set(source, next); entry = next;
      }
      if (entry.timer) { clearTimeout(entry.timer); entry.timer = undefined; }
      entry.refs++;
      const retained = entry;
      let released = false;
      return { ready: retained.ready, release() {
        if (released) return; released = true;
        if (--retained.refs > 0) return;
        const drop = () => {
          retained.timer = undefined;
          if (retained.refs > 0) return;
          if (entries.get(source) === retained) entries.delete(source);
          retained.dead = true;
          retained.resource?.destroy();
        };
        if (graceMs > 0) retained.timer = setTimeout(drop, graceMs);
        else drop();
      } };
    },
  };
}
