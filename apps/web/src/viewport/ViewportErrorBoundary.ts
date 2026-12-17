import { Component, createElement, type CSSProperties, type ReactElement, type ReactNode } from 'react';

const messageStyle: CSSProperties = {
  display: 'grid',
  placeItems: 'center',
  height: '100%',
  padding: 24,
  textAlign: 'center',
  background: '#1d1f24',
  color: '#fff',
  font: '14px system-ui, sans-serif',
};

/**
 * Keeps the page alive when the 3D viewer cannot start: the browser has no WebGL (React Three Fiber
 * throws while creating the renderer) or the viewer chunk could not be downloaded. Without a boundary
 * React unmounts the whole tree, so the sidebar and the comments would disappear too.
 */
export class ViewportErrorBoundary extends Component<{ children?: ReactNode }, { failed: boolean }> {
  public state = { failed: false };

  public static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  public render(): ReactElement | ReactNode {
    if (!this.state.failed) return this.props.children;
    return createElement(
      'div',
      { role: 'alert', style: messageStyle },
      'Không hiển thị được khung 3D. Hãy kiểm tra WebGL của trình duyệt hoặc tải lại trang. Danh sách pin và bình luận vẫn dùng được.',
    );
  }
}
