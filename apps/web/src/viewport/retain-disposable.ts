interface Disposable {
  dispose(): void;
}

const owners = new WeakMap<Disposable, number>();

/**
 * Keeps a GPU resource alive for one mounted component; returns the (idempotent) release for the
 * effect cleanup. The resource is disposed after the last release, in a microtask: React StrictMode
 * runs cleanup and mount again in the same task with the same memoized resource, and disposing it
 * right in the cleanup would free a geometry or material that is still on screen (#50).
 */
export function retainDisposable(resource: Disposable): () => void {
  owners.set(resource, (owners.get(resource) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    owners.set(resource, (owners.get(resource) ?? 1) - 1);
    queueMicrotask(() => {
      if (owners.get(resource) !== 0) return; // in use again, or already disposed
      owners.delete(resource);
      resource.dispose();
    });
  };
}
