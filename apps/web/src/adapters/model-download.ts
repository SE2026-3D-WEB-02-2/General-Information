interface ActiveModelDownload {
  activeModelId: string;
  modelUrl: string;
  isRefreshingUrl: boolean;
}

/** Refresh once if the current model download returns 403. A successful download rearms recovery. */
export function createModelDownloadFetch(
  getActiveModel: () => ActiveModelDownload,
  requestNewUrl: () => Promise<string | null>,
  fetchModel: typeof fetch = globalThis.fetch.bind(globalThis),
): typeof fetch {
  let refreshedModelId: string | null = null;
  return async (input, init) => {
    const response = await fetchModel(input, init);
    const { activeModelId, modelUrl, isRefreshingUrl } = getActiveModel();
    if (init?.signal?.aborted || input !== modelUrl) return response;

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
