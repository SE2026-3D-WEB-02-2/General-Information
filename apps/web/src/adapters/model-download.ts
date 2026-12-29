interface ActiveModelDownload {
  activeModelId: string;
  modelUrl: string;
  isRefreshingUrl: boolean;
  urlRefreshCount: number;
}

/**
 * Refresh once if the current model download returns 403. A successful download, another model or a
 * new session (`urlRefreshCount` back to 0 on logout) rearms recovery.
 */
export function createModelDownloadFetch(
  getActiveModel: () => ActiveModelDownload,
  requestNewUrl: () => Promise<string | null>,
  fetchModel: typeof fetch = globalThis.fetch.bind(globalThis),
): typeof fetch {
  let refreshedModelId: string | null = null;
  return async (input, init) => {
    const started = getActiveModel();
    if (started.activeModelId !== refreshedModelId || started.urlRefreshCount === 0) refreshedModelId = null;
    const response = await fetchModel(input, { ...init, cache: 'no-store' });
    const { activeModelId, modelUrl, isRefreshingUrl, urlRefreshCount } = getActiveModel();
    if (
      init?.signal?.aborted ||
      input !== started.modelUrl ||
      input !== modelUrl ||
      activeModelId !== started.activeModelId ||
      urlRefreshCount !== started.urlRefreshCount
    ) return response;

    if (response.ok) {
      refreshedModelId = null;
    } else if (response.status === 403 && !isRefreshingUrl && activeModelId !== refreshedModelId) {
      // If the replacement URL is forbidden too, leave the viewer's manual retry available.
      refreshedModelId = activeModelId;
      await requestNewUrl();
    }
    return response;
  };
}
