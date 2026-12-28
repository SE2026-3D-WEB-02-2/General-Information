import { type ReactNode, useEffect, useSyncExternalStore } from 'react';
import type { ModelSummaryDto } from '@spriter/shared';
import type {
  LiveModelSessionController,
  LiveModelSessionState,
} from './live-model-session.ts';

export interface LiveViewportRenderContext {
  modelUrl: string;
  modelId: string;
  urlRefreshCount: number;
  onRequestNewUrl: () => Promise<string | null>;
  onNotice: (message: string) => void;
}

export interface LiveWorkspaceRenderContext {
  state: LiveModelSessionState;
  viewport: ReactNode;
  onModelUploaded: (model: ModelSummaryDto, localObjectUrl?: string) => void;
  onSelectModel: (modelId: string, fallbackName?: string) => Promise<void>;
  onLogoutReset: () => void;
  onDismissViewportNotice: () => void;
}

export interface LiveWorkspaceShellProps {
  controller: LiveModelSessionController;
  renderViewport: (ctx: LiveViewportRenderContext) => ReactNode;
  renderWorkspace: (ctx: LiveWorkspaceRenderContext) => ReactNode;
}

/**
 * Hexagonal React composition root connecting `LiveModelSessionController` to an injected
 * 3D viewport renderer (Stream B) and 2D collaboration workspace (Stream C) via render props.
 *
 * Keeps `apps/web/src/app/` strictly independent of `three`, `@react-three/*`, `features/`,
 * and `adapters/` (`R4` / `R5`), while ensuring owned blob URLs are disposed on unmount.
 */
export function LiveWorkspaceShell({
  controller,
  renderViewport,
  renderWorkspace,
}: LiveWorkspaceShellProps): ReactNode {
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  useEffect(() => {
    return () => {
      controller.dispose();
    };
  }, [controller]);

  const viewport = renderViewport({
    modelUrl: state.modelUrl,
    modelId: state.activeModelId,
    urlRefreshCount: state.urlRefreshCount,
    onRequestNewUrl: controller.requestNewUrl,
    onNotice: controller.reportViewportNotice,
  });

  return renderWorkspace({
    state,
    viewport,
    onModelUploaded: controller.handleModelUploaded,
    onSelectModel: controller.loadModel,
    onLogoutReset: controller.resetOnLogout,
    onDismissViewportNotice: controller.clearViewportNotice,
  });
}
