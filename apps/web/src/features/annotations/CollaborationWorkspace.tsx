import {
  Fragment, type ReactNode, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
} from 'react';
import { flushSync } from 'react-dom';
import {
  ALLOWED_TRANSITIONS,
  type AnnotationDomainSnapshot,
  type AnnotationStatus,
  type AuthSessionResponseDto,
  type ExportFileV1,
  type ImportItemError,
  type ModelSummaryDto,
  type UserRole,
  canActorModifyAnnotation,
  evaluateAnnotationMutation,
} from '@spriter/shared';
import { AnnotationWorkspaceStore } from '../../app/annotation-store.ts';
import { ApiClientError } from '../../adapters/http-annotation-api.ts';
import { ModelUploadService } from '../../adapters/model-upload.ts';
import { SocketRealtimeAdapter, type SocketLike } from '../../adapters/socket-realtime-adapter.ts';
import type { ViewportBridge } from '@spriter/shared';
import { AnnotationThreadPanelController } from './AnnotationThreadController.ts';
import { trappedFocusTarget } from './focus-trap.ts';
import { importErrorText, parseImportFile } from './import-file.ts';
import { fetchLatestAnnotation } from './latest-annotation.ts';
import { loadModelAnnotations } from './load-annotations.ts';
import { mergeModels } from './model-list.ts';
import type { WorkspaceApiPort } from './workspace-ports.ts';
import {
  annotationListMessage, annotationTitle, avatarTone, computeFloatingCardPosition, countAnnotationsByStatus, displayName,
  formatDate, initials, matchesAnnotationQuery, nextVisibleAnnotationId, shortDisplayName, statusLabels, workspaceShortcut,
} from './annotation-view.ts';
import './collaboration.css';

type Filter = 'ALL' | AnnotationStatus;
type SessionMode = 'demo' | 'live';
type WorkspaceOperation = 'comment' | 'upload' | 'other';
type SocketFactory = (token: string) => { socket: SocketLike; disconnect(): void };
type StatusConflict = { controller: AnnotationThreadPanelController; error: string };

const deletedPinNotice = 'Pin đang xử lý xung đột đã bị xóa.';
const sessionExpiredMessage = 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.';

const demoSession: AuthSessionResponseDto = {
  user: { id: 'user-ui-hieu', name: 'Hồ Trọng Hiếu', email: 'hieu@spriter.local', role: 'REVIEWER' },
  accessToken: 'demo-only-token', expiresInSeconds: 86_400,
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Đã xảy ra lỗi. Vui lòng thử lại.';
}

function policyMessage(reason?: string): string {
  switch (reason) {
    case 'MISSING_RESOLUTION_COMMENT': return 'Cần ít nhất một bình luận giải thích dài từ 10 ký tự.';
    case 'ANNOTATION_ARCHIVED_IMMUTABLE': return 'Pin đã lưu trữ, không thể sửa.';
    case 'SPATIAL_LOCKED_WHEN_RESOLVED': return 'Mở lại pin trước khi đổi vị trí 3D.';
    case 'INVALID_STATE_TRANSITION': return 'Không thể chuyển sang trạng thái này.';
    case 'FORBIDDEN_OPERATION': return 'Bạn không có quyền lưu trữ pin này.';
    default: return 'Thao tác chưa hợp lệ.';
  }
}

function isAnnotationNotFound(error: unknown): boolean {
  return error instanceof ApiClientError && error.statusCode === 404 && error.detail.errorCode === 'ANNOTATION_NOT_FOUND';
}

function statusChangeError(error: unknown): string {
  const message = errorMessage(error);
  if (message.startsWith('CONCURRENCY_CONFLICT:') || message === 'API_REJECTED:CONCURRENCY_CONFLICT') {
    return 'Pin vừa được cập nhật lần nữa. Hãy xem bản mới nhất trước khi thử lại.';
  }
  if (message.startsWith('DOMAIN_PRECHECK_REJECTED:') || message.startsWith('API_REJECTED:')) {
    return policyMessage(message.split(':')[1]);
  }
  return message;
}

function Avatar({ name }: { name: string }) {
  return <span className={`avatar avatar--${avatarTone(name)}`} aria-hidden="true">{initials(name)}</span>;
}

const iconPaths = {
  arrow: 'M3 8h10M9 4l4 4-4 4',
  export: 'M8 10V2M5 5l3-3 3 3M2.5 9.5v3a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-3',
  focus: 'M2.5 5.5v-3h3M10.5 2.5h3v3M13.5 10.5v3h-3M5.5 13.5h-3v-3M8 6.4a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2Z',
  import: 'M8 2v8M5 7l3 3 3-3M2.5 9.5v3a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-3',
  model: 'm8 1.8 5.4 3.1v6.2L8 14.2l-5.4-3.1V4.9L8 1.8ZM2.6 4.9 8 8l5.4-3.1M8 8v6.2',
  pin: 'M8 14.2S3.2 10 3.2 6.5a4.8 4.8 0 0 1 9.6 0C12.8 10 8 14.2 8 14.2ZM8 8.1a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2Z',
  sidebar: 'M3.5 2.5h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1ZM10 2.5v11',
  search: 'M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10ZM10.6 10.6 14 14',
  trash: 'M2.5 4.3h11M6 4.3V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.3M12.2 4.3l-.6 8.4a1.3 1.3 0 0 1-1.3 1.3H5.7a1.3 1.3 0 0 1-1.3-1.3l-.6-8.4M6.7 7.2v3.8M9.3 7.2v3.8',
} as const;

function Icon({ name }: { name: keyof typeof iconPaths }) {
  return <svg className="icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={iconPaths[name]} /></svg>;
}

type ElementSize = { width: number; height: number };
const unknownSize: ElementSize = { width: 0, height: 0 };

/** Layout size of an element, measured before paint and kept up to date. Pass the setter as the element's ref. */
function useElementSize(): [ElementSize, (element: HTMLElement | null) => void] {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [size, setSize] = useState(unknownSize);
  useLayoutEffect(() => {
    if (!element) return;
    const measure = () => {
      const { offsetWidth: width, offsetHeight: height } = element;
      setSize((current) => current.width === width && current.height === height ? current : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return [size, setElement];
}

function pinNumber(index: number): string {
  return String(index + 1).padStart(2, '0');
}

/** Space kept free for the viewer's top line, footer and side edges. */
const floatingMargin = { top: 64, bottom: 68, side: 18 };
/** With the sidebar hidden, the floating controls take the space under the top line. */
const floatingMarginBelowControls = { ...floatingMargin, top: 108 };

const roleLabels: Record<UserRole, string> = { PROJECT_LEAD: 'Lead', REVIEWER: 'Reviewer' };

function CoordinateChip({ position }: { position: readonly [number, number, number] }) {
  return <span className="coord-chip"><span className="sr-only">Tọa độ: </span>{position.map((value, index) => <span key={index}><b>{'XYZ'[index]}</b> {value.toFixed(2)}</span>)}</span>;
}

function StatusBadge({ status }: { status: AnnotationStatus }) {
  return <span className="status-badge" data-pin-status={status}>{statusLabels[status]}</span>;
}

function Dialog({ title, onClose, children, role = 'dialog', descriptionId, restoreFocus }: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  role?: 'dialog' | 'alertdialog';
  descriptionId?: string;
  restoreFocus?: () => void;
}) {
  const modalRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; });
  useEffect(() => {
    const opener = document.activeElement;
    closeRef.current?.focus();
    return () => {
      if (opener instanceof HTMLElement && opener !== document.body && opener.isConnected) {
        opener.focus();
        if (document.activeElement === opener) return;
      }
      restoreFocus?.();
    };
  }, []);
  // On the document, because focus leaves the dialog when its text is clicked or its focused button is disabled.
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      const modal = modalRef.current;
      if (!modal || event.isComposing || Array.from(document.querySelectorAll('.modal')).at(-1) !== modal) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
      } else if (event.key === 'Tab') {
        const controls = Array.from(modal.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),textarea:not(:disabled),select:not(:disabled),a[href]'));
        const target = trappedFocusTarget<Element>(controls, document.activeElement, event.shiftKey);
        if (!(target instanceof HTMLElement)) return;
        event.preventDefault();
        target.focus();
      }
    }
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, []);
  return (
    <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section ref={modalRef} className="modal" role={role} aria-modal="true" aria-label={title} aria-describedby={descriptionId} tabIndex={-1}>
        <div className="modal__header"><h2>{title}</h2><button type="button" ref={closeRef} className="icon-button" onClick={onClose} aria-label="Đóng hộp thoại">×</button></div>
        {children}
      </section>
    </div>
  );
}

export interface CollaborationWorkspaceProps {
  api: WorkspaceApiPort;
  store: AnnotationWorkspaceStore;
  bridge: ViewportBridge;
  modelId: string;
  modelName?: string;
  modelNotice?: string | null;
  modelUrlError?: string | null;
  onDismissModelNotice?: () => void;
  onModelUploaded?: (model: ModelSummaryDto, localObjectUrl?: string) => void;
  onSelectModel?: (modelId: string, fallbackName?: string) => Promise<void>;
  onLogoutReset?: () => void;
  mode: SessionMode;
  createSocket?: SocketFactory;
  onDemoPick?: () => void;
  /** Real 3D viewer (Stream B <ModelViewport />). When absent, the placeholder is shown. */
  viewport?: ReactNode;
  /** Pin under the pointer, in pixels from the top-left corner of the viewer. */
  hoveredPin?: { annotationId: string; x: number; y: number } | null;
  /** The pointer entered or left a pin row of the sidebar. */
  onSidebarPinHover?: (annotationId: string | null) => void;
  /** Where the selected pin is drawn, in pixels from the top-left corner of the viewer. */
  selectedPinScreenPos?: { annotationId: string; x: number; y: number; visible: boolean } | null;
  pinPopoverOpen?: boolean;
  onDismissPinPopover?: () => void;
  isDraggingPin?: boolean;
}

export function CollaborationWorkspace(props: CollaborationWorkspaceProps) {
  const [session, setSession] = useState<AuthSessionResponseDto | null>(props.mode === 'demo' ? demoSession : null);
  const [signInAlert, setSignInAlert] = useState('');
  // Demo mode has no storage: the chosen files are the only copies of the uploaded models. Kept across sign-outs, like the demo API data.
  const [demoModelFiles] = useState(() => new Map<string, File>());

  function signIn(result: AuthSessionResponseDto) {
    props.api.setAccessToken(result.accessToken);
    setSession(result);
    setSignInAlert('');
    if (props.mode === 'live') void props.onSelectModel?.(props.modelId);
  }

  function handleSignOut(alert: string) {
    setSignInAlert(alert);
    setSession(null);
  }

  if (!session) return <WorkspaceSignIn api={props.api} alert={signInAlert} onSignIn={signIn} />;
  return <SignedInWorkspace {...props} session={session} demoModelFiles={demoModelFiles} onSignOut={handleSignOut} />;
}

function WorkspaceSignIn({ api, alert, onSignIn }: {
  api: WorkspaceApiPort;
  /** Why the previous session ended, if the user did not end it. */
  alert: string;
  onSignIn: (session: AuthSessionResponseDto) => void;
}) {
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authName, setAuthName] = useState('');
  const [working, setWorking] = useState(false);
  const [workspaceError, setWorkspaceError] = useState('');

  async function submitAuth(event: React.FormEvent) {
    event.preventDefault();
    setWorking(true); setWorkspaceError('');
    try {
      const result = authMode === 'login'
        ? await api.login({ email: authEmail, password: authPassword })
        : await api.register({ email: authEmail, password: authPassword, name: authName });
      onSignIn(result);
    } catch (error) { setWorkspaceError(errorMessage(error)); }
    finally { setWorking(false); }
  }

  return <div className="auth-screen"><form className="auth-card" onSubmit={(event) => void submitAuth(event)}>
    <div className="brand"><span className="brand__mark"><span /></span><span>spriter<span className="brand__period">.</span></span></div>
    <p className="auth-card__tagline">Đánh giá mô hình 3D glTF/GLB cộng tác thời gian thực</p>
    <p className="eyebrow">KHÔNG GIAN CỘNG TÁC</p>
    <h1>{authMode === 'login' ? 'Đăng nhập để review' : 'Tạo tài khoản review'}</h1>
    {alert && <p className="form-error" role="alert">{alert}</p>}
    {authMode === 'register' && <label>Họ tên<input required value={authName} onChange={(event) => setAuthName(event.target.value)} autoComplete="name" /></label>}
    <label>Email<input required type="email" value={authEmail} onChange={(event) => setAuthEmail(event.target.value)} autoComplete="email" /></label>
    <label>Mật khẩu<input required type="password" minLength={authMode === 'register' ? 8 : undefined} value={authPassword} onChange={(event) => setAuthPassword(event.target.value)} autoComplete={authMode === 'login' ? 'current-password' : 'new-password'} /></label>
    {workspaceError && <p className="form-error" role="alert">{workspaceError}</p>}
    <button className="primary-button" disabled={working} type="submit">{working ? 'Đang xử lý...' : authMode === 'login' ? 'Đăng nhập' : 'Đăng ký'}</button>
    <button className="text-button" type="button" onClick={() => { setAuthMode(authMode === 'login' ? 'register' : 'login'); setWorkspaceError(''); }}>{authMode === 'login' ? 'Chưa có tài khoản? Đăng ký' : 'Đã có tài khoản? Đăng nhập'}</button>
  </form></div>;
}

function SignedInWorkspace({
  api, store, bridge, modelId, modelName, modelNotice, modelUrlError, onDismissModelNotice,
  onModelUploaded, onSelectModel, onLogoutReset, mode, createSocket, onDemoPick, viewport, session, demoModelFiles, onSignOut,
  hoveredPin, onSidebarPinHover, selectedPinScreenPos, pinPopoverOpen = false, onDismissPinPopover, isDraggingPin = false,
}: CollaborationWorkspaceProps & {
  session: AuthSessionResponseDto;
  demoModelFiles: Map<string, File>;
  /** `alert` tells the user why they were signed out; empty when they asked for it. */
  onSignOut: (alert: string) => void;
}) {
  const revision = useSyncExternalStore(store.subscribe, store.getRevision, store.getRevision);
  const [sessionLifetime] = useState(() => new AbortController());
  const sessionSignal = sessionLifetime.signal;
  const [localModel, setLocalModel] = useState<ModelSummaryDto | null>(null);
  const activeModelId = localModel?.id ?? modelId;
  const activeModelName = localModel?.name ?? modelName ?? 'turbine_housing_v1.glb';
  const [availableModels, setAvailableModels] = useState<ModelSummaryDto[]>([]);
  const [filter, setFilter] = useState<Filter>('ALL');
  const [query, setQuery] = useState('');
  const [isLoadingAnnotations, setLoadingAnnotations] = useState(true);
  const [annotationLoadError, setAnnotationLoadError] = useState('');
  const [annotationLoadAttempt, setAnnotationLoadAttempt] = useState(0);
  const [operation, setOperation] = useState<WorkspaceOperation | null>(null);
  const [notice, setNotice] = useState('');
  const [workspaceError, setWorkspaceError] = useState('');
  const [realtimeError, setRealtimeError] = useState<{ modelId: string; message: string } | null>(null);
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>({});
  const [initialComment, setInitialComment] = useState('');
  const [placementArmed, setPlacementArmed] = useState(false);
  const [conflicts, setConflicts] = useState<ReadonlyMap<string, StatusConflict>>(() => new Map());
  const [conflictDialogId, setConflictDialogId] = useState<string | null>(null);
  const [pendingImport, setPendingImport] = useState<ExportFileV1 | null>(null);
  const [hashMismatch, setHashMismatch] = useState<{ expected: string; actual: string } | null>(null);
  const [importErrors, setImportErrors] = useState<ImportItemError[] | null>(null);
  const [showUpload, setShowUpload] = useState(false);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadError, setUploadError] = useState('');
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState('');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [viewerSize, viewerRef] = useElementSize();
  const [hoverPillSize, hoverPillRef] = useElementSize();
  const [popoverSize, popoverRef] = useElementSize();
  const sidebarRef = useRef<HTMLElement>(null);
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  const detailsRef = useRef<HTMLElement>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const annotationListRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLSelectElement>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  /** Model whose pins are in the store. */
  const storeModelIdRef = useRef<string | null>(null);
  const removedDuringLoadRef = useRef(new Set<string>());
  const conflictDescriptionId = useId();
  const deleteDescriptionId = useId();
  const statusDescriptionId = useId();

  const working = operation !== null;
  const activeError = workspaceError || (realtimeError?.modelId === activeModelId ? realtimeError.message : '');
  const isSubmittingComment = operation === 'comment';
  const isUploadingModel = operation === 'upload';

  const annotations = useMemo(() => store.getAnnotations(), [store, revision]);
  const selected = store.getSelectedAnnotation();
  const commentDraft = selected ? commentDrafts[selected.id] ?? '' : '';
  const pendingPick = store.getPendingPick();
  const matches = useMemo(() => annotations.filter((item) => matchesAnnotationQuery(item, query)), [annotations, query]);
  const statusCounts = useMemo(() => countAnnotationsByStatus(matches), [matches]);
  const visible = useMemo(() => matches
    .filter((item) => filter === 'ALL' || item.status === filter)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), [matches, filter]);
  const selectedIndex = visible.findIndex((item) => item.id === selected?.id);
  const selectedIsVisible = selectedIndex >= 0;
  const listMessage = annotationListMessage(isLoadingAnnotations, annotationLoadError,
    annotations.length, visible.length);
  const selectedHasConflict = selected !== undefined && conflicts.has(selected.id);
  const conflictedPins = useMemo(() => annotations.filter((item) => conflicts.has(item.id)), [annotations, conflicts]);
  const visibleConflict = conflictedPins.find((item) => item.id === conflictDialogId);
  const activeConflict = visibleConflict && conflicts.get(visibleConflict.id);
  const deleteTarget = annotations.find((item) => item.id === deleteTargetId);
  const dialogOpen = Boolean(visibleConflict || pendingImport || importErrors || showUpload || deleteTarget);

  const canShowPinOverlays = viewerSize.width > 0 && !placementArmed && !pendingPick && !isDraggingPin && !dialogOpen;
  const overlayMargin = sidebarOpen ? floatingMargin : floatingMarginBelowControls;
  const popoverAnchor = canShowPinOverlays && pinPopoverOpen && selectedIsVisible && selectedPinScreenPos?.visible &&
    selectedPinScreenPos.annotationId === selected?.id ? selectedPinScreenPos : null;
  const popoverPosition = popoverAnchor &&
    computeFloatingCardPosition(popoverAnchor, viewerSize, popoverSize, overlayMargin);
  const hoveredIndex = hoveredPin ? visible.findIndex((item) => item.id === hoveredPin.annotationId) : -1;
  const previewPin = canShowPinOverlays && !(pinPopoverOpen && selected?.id === hoveredPin?.annotationId)
    ? visible[hoveredIndex] : undefined;
  const previewPosition = previewPin && hoveredPin &&
    computeFloatingCardPosition(hoveredPin, viewerSize, hoverPillSize, overlayMargin, { gap: 16, prefer: ['top', 'bottom'] });

  useEffect(() => { api.setAccessToken(session.accessToken); }, [api, session]);

  // No dependency list: signOut uses the props of the latest render.
  useEffect(() => {
    api.onUnauthorized = () => signOut(sessionExpiredMessage);
    return () => { api.onUnauthorized = undefined; };
  });

  useEffect(() => {
    // Without the model list the workspace still works on the current model, so a failure is not reported.
    api.listModels?.().then(({ items }) => {
      if (!sessionSignal.aborted) setAvailableModels((current) => mergeModels(items, current));
    }, () => {});
  }, [api, sessionSignal]);

  useEffect(() => {
    let cancelled = false;
    const isCancelled = () => cancelled || sessionSignal.aborted;
    const removedIds = new Set<string>();
    removedDuringLoadRef.current = removedIds;
    if (storeModelIdRef.current !== activeModelId) {
      storeModelIdRef.current = activeModelId;
      store.replaceAll([]);
    }
    setLoadingAnnotations(true);
    setAnnotationLoadError('');
    async function load() {
      try {
        await loadModelAnnotations({ api, store, modelId: activeModelId, removedIds, isCancelled });
        if (!isCancelled() && !store.getSelectedId()) {
          const latest = store.getAnnotations().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
          if (latest) store.selectAnnotation(latest.id, false);
        }
      } catch (error) {
        if (!isCancelled()) setAnnotationLoadError(errorMessage(error));
      } finally {
        if (!isCancelled()) setLoadingAnnotations(false);
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [api, sessionSignal, activeModelId, store, annotationLoadAttempt]);

  useEffect(() => {
    if (mode !== 'live' || !createSocket) return;
    const connection = createSocket(session.accessToken);
    const realtime = new SocketRealtimeAdapter(
      connection.socket, activeModelId, store, api,
      (error) => setRealtimeError({
        modelId: activeModelId, message: `Đồng bộ thời gian thực gặp lỗi: ${errorMessage(error)}`,
      }),
      () => setRealtimeError(null),
      (annotationId) => removedDuringLoadRef.current.add(annotationId),
    );
    const disconnect = () => {
      realtime.stop();
      connection.disconnect();
    };
    realtime.start();
    sessionSignal.addEventListener('abort', disconnect, { once: true });
    return () => {
      sessionSignal.removeEventListener('abort', disconnect);
      if (!sessionSignal.aborted) disconnect();
    };
  }, [session, sessionSignal, mode, createSocket, activeModelId, api, store]);

  function signOut(alert = '') {
    if (sessionSignal.aborted) return;
    sessionLifetime.abort();
    api.setAccessToken(null);
    if (onLogoutReset) onLogoutReset();
    else {
      bridge.setPlacementMode(false);
      store.clearAll();
    }
    onSignOut(alert);
  }

  useEffect(() => {
    if (!pendingPick) return;
    setPlacementArmed(false);
    setSidebarOpen(true); // the form for the new pin is in the sidebar
  }, [pendingPick]);

  useEffect(() => {
    if (conflictedPins.length === conflicts.size) return;
    const remaining = new Map<string, StatusConflict>();
    for (const pin of conflictedPins) {
      const conflict = conflicts.get(pin.id);
      if (conflict) remaining.set(pin.id, conflict);
    }
    setConflicts(remaining);
    if (conflictDialogId && !remaining.has(conflictDialogId)) setConflictDialogId(null);
    setNotice(deletedPinNotice);
  }, [conflicts, conflictedPins, conflictDialogId]);

  useEffect(() => {
    if (deleteTargetId && !deleteTarget) setDeleteTargetId(null); // the pin is gone, whoever deleted it
  }, [deleteTargetId, deleteTarget]);

  async function createAnnotation(event: React.FormEvent) {
    event.preventDefault();
    if (!pendingPick || !initialComment.trim()) return;
    setOperation('other'); setNotice(''); setWorkspaceError('');
    try {
      const item = await api.createAnnotation(activeModelId, { ...pendingPick, initialComment: initialComment.trim() });
      if (sessionSignal.aborted) return;
      store.upsertSnapshot(item);
      store.selectAnnotation(item.id, false);
      store.clearPendingPick();
      setInitialComment('');
      setNotice('Đã tạo pin mới.');
    } catch (error) { setWorkspaceError(errorMessage(error)); }
    finally { setOperation(null); }
  }

  async function addComment(event: React.FormEvent) {
    event.preventDefault();
    if (!selected || working || !commentDraft.trim()) return;
    setOperation('comment'); setNotice(''); setWorkspaceError('');
    try {
      const item = await api.addComment(selected.id, { content: commentDraft.trim() });
      if (sessionSignal.aborted) return;
      store.upsertSnapshot(item);
      setCommentDrafts((drafts) => ({ ...drafts, [selected.id]: '' }));
    } catch (error) { setWorkspaceError(errorMessage(error)); }
    finally { setOperation(null); }
  }

  function clearConflict(annotationId: string) {
    setConflicts((current) => {
      if (!current.has(annotationId)) return current;
      const next = new Map(current);
      next.delete(annotationId);
      return next;
    });
    setConflictDialogId((current) => current === annotationId ? null : current);
  }

  function removePin(annotationId: string, message: string) {
    // Before the store changes: a conflict on a missing pin is reported as "deleted by someone else".
    flushSync(() => clearConflict(annotationId));
    removedDuringLoadRef.current.add(annotationId);
    store.removeAnnotation(annotationId);
    setNotice(message);
  }

  /** Why the user cannot delete this pin now, or undefined when they can. */
  function deleteBlockedReason(pin: AnnotationDomainSnapshot): string | undefined {
    if (!canActorModifyAnnotation(session.user, pin, 'DELETE')) return 'Bạn không có quyền xóa pin này.';
    return working ? 'Đang xử lý thao tác.' : undefined;
  }

  function askToDelete(pin: AnnotationDomainSnapshot) {
    setDeleteError('');
    setDeleteTargetId(pin.id);
  }

  async function confirmDelete() {
    if (!deleteTarget || !api.deleteAnnotation || deleteBlockedReason(deleteTarget)) return;
    const { id } = deleteTarget;
    setOperation('other'); setNotice(''); setWorkspaceError(''); setDeleteError('');
    try {
      await api.deleteAnnotation(id);
      if (sessionSignal.aborted) return;
      onDismissPinPopover?.();
      removePin(id, 'Đã xóa pin.');
    } catch (error) {
      if (sessionSignal.aborted) return;
      if (isAnnotationNotFound(error)) removePin(id, 'Pin này đã bị xóa.');
      else setDeleteError(errorMessage(error));
    } finally { setOperation(null); }
  }

  function findPin({ id, modelId }: AnnotationDomainSnapshot) {
    return store.getAnnotations().find((item) => item.id === id && item.modelId === modelId);
  }

  async function saveStatus(
    controller: AnnotationThreadPanelController,
    submit: () => Promise<void>,
    retrying = false,
  ) {
    const pin = controller.getSnapshot();
    setOperation('other'); setNotice(''); setWorkspaceError('');
    try {
      await submit();
      if (sessionSignal.aborted || !findPin(pin)) return;
      store.upsertSnapshot(controller.getSnapshot());
      clearConflict(pin.id);
    } catch (error) {
      if (sessionSignal.aborted || !findPin(pin)) return;
      if (isAnnotationNotFound(error)) {
        removePin(pin.id, 'Pin này đã bị xóa.');
        return;
      }

      const serverSnapshot = controller.getConflictState();
      const message = statusChangeError(error);
      if (serverSnapshot) {
        store.upsertSnapshot(serverSnapshot);
        setConflicts((current) => new Map(current).set(pin.id, { controller, error: retrying ? message : '' }));
        if (!retrying) setConflictDialogId(pin.id);
      } else {
        clearConflict(pin.id);
        setWorkspaceError(message);
      }
    } finally { setOperation(null); }
  }

  async function changeStatus(status: AnnotationStatus) {
    if (!selected || working || selectedHasConflict || !selectedIsVisible) return;
    const controller = new AnnotationThreadPanelController(selected, api, { onAnnotationUpdated: () => {} });
    await saveStatus(controller, () => controller.updateStatus(status));
  }

  /** Shared by the sidebar and the popover, so both always allow the same status changes for the same reasons. */
  function statusTransition(pin: AnnotationDomainSnapshot, target: AnnotationStatus) {
    const check = evaluateAnnotationMutation(pin, { status: target });
    const canArchive = target !== 'ARCHIVED' || canActorModifyAnnotation(session.user, pin, 'ARCHIVE');
    const reason = canArchive ? check.reasonCode : 'FORBIDDEN_OPERATION';
    return {
      disabled: working || selectedHasConflict || !check.allowed || !canArchive,
      description: reason ? policyMessage(reason) : working ? 'Đang xử lý thao tác.' :
        selectedHasConflict ? 'Hãy xử lý xung đột phiên bản của pin này trước.' : undefined,
    };
  }

  function resolutionHint(pin: AnnotationDomainSnapshot): string | undefined {
    if (!ALLOWED_TRANSITIONS[pin.status].includes('RESOLVED')) return;
    const check = evaluateAnnotationMutation(pin, { status: 'RESOLVED' });
    return check.allowed ? undefined : policyMessage(check.reasonCode);
  }

  function toggleSidebar() {
    if (sidebarOpen) {
      // A hidden row sends no mouseleave, and hidden controls cannot keep the focus.
      onSidebarPinHover?.(null);
      if (sidebarRef.current?.contains(document.activeElement)) sidebarToggleRef.current?.focus();
    }
    setSidebarOpen(!sidebarOpen);
  }

  function openPinDetails() {
    flushSync(() => {
      setSidebarOpen(true);
      onDismissPinPopover?.();
    });
    detailsRef.current?.scrollIntoView({ block: 'nearest' });
    detailsRef.current?.focus({ preventScroll: true });
  }

  function acceptServer() {
    if (!visibleConflict) return;
    // The 409 snapshot and any later realtime updates are already in the store.
    // Accepting only discards the attempted change, so it cannot restore a deleted pin.
    clearConflict(visibleConflict.id);
    if (findPin(visibleConflict)) setNotice('Đã dùng bản mới nhất từ server.');
  }

  async function retryConflict() {
    if (!visibleConflict || !activeConflict || working) return;
    const { controller } = activeConflict;
    await saveStatus(controller, async () => {
      const fresh = await fetchLatestAnnotation(api, visibleConflict, sessionSignal);
      if (sessionSignal.aborted || !findPin(visibleConflict)) return;
      if (fresh) store.upsertSnapshot(fresh);
      await controller.retryPendingStatusOnLatestVersion(findPin(visibleConflict));
    }, true);
  }

  async function exportJson() {
    setOperation('other'); setNotice(''); setWorkspaceError('');
    try {
      const payload = await api.exportAnnotations(activeModelId);
      if (sessionSignal.aborted) return;
      const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url; link.download = `spriter-${activeModelId}-annotations.json`; link.click();
      URL.revokeObjectURL(url);
    } catch (error) { setWorkspaceError(errorMessage(error)); }
    finally { setOperation(null); }
  }

  async function runImport(payload: ExportFileV1, force = false) {
    setOperation('other'); setNotice(''); setWorkspaceError('');
    try {
      const result = await api.importAnnotations(activeModelId, { mode: force ? 'FORCE_HASH_MISMATCH' : 'STRICT', payload });
      if (sessionSignal.aborted) return;
      store.upsertMany(result.annotations);
      if (!store.getSelectedId() && result.annotations[0]) store.selectAnnotation(result.annotations[0].id, false);
      setPendingImport(null);
      setHashMismatch(null);
      setImportErrors(null);
      setAnnotationLoadError('');
      setAnnotationLoadAttempt((attempt) => attempt + 1);
      setNotice(`Đã nhập ${result.importedCount} pin.`);
    } catch (error) {
      if (error instanceof ApiClientError && error.detail.errorCode === 'IMPORT_MODEL_HASH_MISMATCH') {
        setPendingImport(payload);
        setHashMismatch({ expected: error.detail.expectedFileHash || '—', actual: error.detail.actualFileHash || '—' });
        return;
      }
      // Close the hash dialog, or it would stay on top of the error it caused.
      setPendingImport(null);
      setHashMismatch(null);
      if (error instanceof ApiClientError && error.detail.errorCode === 'IMPORT_VALIDATION_FAILED') setImportErrors(error.detail.itemErrors ?? []);
      else setWorkspaceError(errorMessage(error));
    } finally { setOperation(null); }
  }

  async function readImport(file: File | undefined) {
    if (!file) return;
    setNotice(''); setWorkspaceError(''); setImportErrors(null);
    try {
      const content = await file.text();
      if (sessionSignal.aborted) return;
      const { payload, itemErrors } = parseImportFile(content);
      if (itemErrors) { setImportErrors(itemErrors); return; }
      await runImport(payload);
    } catch (error) { setWorkspaceError(errorMessage(error)); }
    finally { if (importInputRef.current) importInputRef.current.value = ''; }
  }

  /** Drops everything that belongs to the model under review, before another model opens. */
  function resetReview() {
    bridge.setPlacementMode(false);
    store.clearPendingPick();
    // Before the pins go: a conflict on a missing pin is reported as "deleted by someone else".
    flushSync(() => {
      setConflicts(new Map());
      setConflictDialogId(null);
    });
    setDeleteTargetId(null);
    setPlacementArmed(false);
    setInitialComment('');
    setCommentDrafts({});
    setFilter('ALL');
    setQuery('');
    onDismissPinPopover?.();
    onSidebarPinHover?.(null);
    onDismissModelNotice?.();
  }

  function openUploadedModel(model: ModelSummaryDto, file: File) {
    store.clearAll();
    if (onModelUploaded) onModelUploaded(model, model.downloadUrl ? undefined : URL.createObjectURL(file));
    else setLocalModel(model);
  }

  async function selectModel(nextId: string) {
    const next = availableModels.find((model) => model.id === nextId);
    if (!next || nextId === activeModelId || working) return;
    resetReview();
    setNotice(''); setWorkspaceError('');
    const demoFile = demoModelFiles.get(nextId);
    if (demoFile) { openUploadedModel(next, demoFile); return; }
    if (!onSelectModel) { setLocalModel(next); return; }
    // The pins stay until the model has changed: when it cannot be loaded, the current one stays open.
    setOperation('other');
    try {
      await onSelectModel(nextId, next.name);
    } catch (error) {
      if (!sessionSignal.aborted) setWorkspaceError(errorMessage(error));
    } finally { setOperation(null); }
  }

  function closeUploadDialog() {
    if (uploadAbortRef.current) {
      uploadAbortRef.current.abort();
      uploadAbortRef.current = null;
      setOperation(null);
    }
    setUploadFile(null);
    setUploadError('');
    setUploadProgress(0);
    setShowUpload(false);
  }

  async function uploadModel(event: React.FormEvent) {
    event.preventDefault();
    if (!uploadFile || working) return;
    const upload = new AbortController();
    const { signal } = upload;
    uploadAbortRef.current = upload;
    const abortUpload = () => upload.abort();
    sessionSignal.addEventListener('abort', abortUpload, { once: true });
    setOperation('upload'); setNotice(''); setWorkspaceError(''); setUploadError(''); setUploadProgress(0);
    try {
      const demoUpload = async (_url: string, _file: File, onProgress: (percent: number) => void) => { onProgress(100); };
      const uploader = mode === 'demo' ? new ModelUploadService(api, demoUpload) : new ModelUploadService(api);
      const model = await uploader.upload(uploadFile, (progress) => {
        if (!signal.aborted) setUploadProgress(progress);
      }, signal);
      if (sessionSignal.aborted) return;
      // Cancelled too late: the model is stored, so it can be selected, but it does not replace the current one.
      if (mode === 'demo') demoModelFiles.set(model.id, uploadFile);
      setAvailableModels((current) => mergeModels(current, [model]));
      if (signal.aborted) return;
      resetReview();
      openUploadedModel(model, uploadFile);
      setShowUpload(false); setUploadFile(null);
      setNotice('Model đã sẵn sàng để review.');
    } catch (error) {
      if (!signal.aborted) setUploadError(errorMessage(error));
    } finally {
      sessionSignal.removeEventListener('abort', abortUpload);
      if (uploadAbortRef.current === upload) {
        uploadAbortRef.current = null;
        setOperation(null);
      }
    }
  }

  function armPlacement() {
    setPlacementArmed(true);
    bridge.setPlacementMode(true);
    setNotice('');
  }

  function cancelPlacement() {
    bridge.setPlacementMode(false);
    store.clearPendingPick();
    setPlacementArmed(false);
    setInitialComment('');
  }

  function restoreListFocus() {
    if (!sidebarOpen) { sidebarToggleRef.current?.focus(); return; }
    const target = annotationListRef.current?.querySelector<HTMLButtonElement>('[tabindex="0"]') ??
      filterRef.current;
    target?.focus();
  }

  useEffect(() => {
    function handleWorkspaceKeyDown(event: KeyboardEvent) {
      if (sessionSignal.aborted || dialogOpen) return;
      const target = event.target;
      const editing = target instanceof HTMLElement &&
        (target.isContentEditable || Boolean(target.closest('input, textarea, select')));
      const shortcut = workspaceShortcut(event, {
        editing,
        listFocused: target instanceof Node && Boolean(annotationListRef.current?.contains(target)),
        placingPin: Boolean(pendingPick),
      });
      if (shortcut === 'cancel') {
        if (placementArmed || pendingPick) cancelPlacement();
        else if (pinPopoverOpen) onDismissPinPopover?.();
        else if (store.getSelectedId()) store.selectAnnotation(null, false);
        else return;
      } else if (shortcut === 'place') {
        if (working || placementArmed || pendingPick) return;
        armPlacement();
      } else if (shortcut === 'toggle-sidebar') {
        toggleSidebar();
      } else if (shortcut === 'next' || shortcut === 'previous') {
        const focusedOption = target instanceof Element
          ? target.closest<HTMLButtonElement>('button[role="option"]')
          : null;
        const id = nextVisibleAnnotationId(visible,
          focusedOption?.dataset.annotationId ?? store.getSelectedId(),
          shortcut === 'next' ? 1 : -1);
        if (!id) return;
        store.selectAnnotation(id, true);
        const option = Array.from(annotationListRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? [])
          .find((button) => button.dataset.annotationId === id);
        option?.focus();
      } else return;
      event.preventDefault();
    }
    window.addEventListener('keydown', handleWorkspaceKeyDown);
    return () => window.removeEventListener('keydown', handleWorkspaceKeyDown);
  }, [placementArmed, pendingPick, sessionSignal, working, store, bridge, dialogOpen, visible, sidebarOpen,
    pinPopoverOpen, onDismissPinPopover, onSidebarPinHover]);

  const selectedDeleteBlocked = selected && deleteBlockedReason(selected);
  const attemptedSnapshot = activeConflict?.controller.getSnapshot();
  const pendingStatus = activeConflict?.controller.getPendingStatusAttempt();

  // Shown in the sidebar, or over the viewer while the sidebar is hidden, so an error is never missed.
  const notices = <>
    {activeError && <div className="notice notice--error">
      <span role="alert">{activeError}</span>
      <button type="button" onClick={() => workspaceError ? setWorkspaceError('') : setRealtimeError(null)} aria-label="Đóng thông báo lỗi">×</button>
    </div>}
    {modelUrlError && <div className="notice notice--error"><span role="alert">{modelUrlError}</span></div>}
    {modelNotice && <div className="notice">
      <span role="status">{modelNotice}</span>
      {onDismissModelNotice && <button type="button" onClick={onDismissModelNotice} aria-label="Đóng thông báo 3D">×</button>}
    </div>}
    {notice && <div className="notice">
      <span role="status">{notice}</span>
      <button type="button" onClick={() => setNotice('')} aria-label="Đóng thông báo">×</button>
    </div>}
    {conflictedPins.map((pin) => <div className="notice" key={pin.id}>
      <div>
        <span role="status">Pin có xung đột phiên bản: {annotationTitle(pin)}</span>
        <button type="button" className="notice-link" onClick={() => setConflictDialogId(pin.id)}>Xem xung đột</button>
      </div>
    </div>)}
  </>;

  return <div className="app-shell">
    <header className="topbar">
      <div className="brand"><span className="brand__mark" aria-hidden="true"><span /></span><span>spriter<span className="brand__period">.</span></span></div>
      <span className="topbar__divider" />
      {availableModels.length > 1
        ? <div className="project-title project-title--switcher"><span>Không gian đánh giá</span>
          <select value={activeModelId} onChange={(event) => void selectModel(event.target.value)} disabled={working} aria-label="Chọn mô hình 3D" title={activeModelName}>
            {!availableModels.some((model) => model.id === activeModelId) && <option value={activeModelId}>{activeModelName}</option>}
            {availableModels.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
          </select></div>
        : <div className="project-title"><span>Không gian đánh giá</span><strong>{activeModelName}</strong></div>}
      <div className="topbar__spacer" />
      <span className="demo-pill"><span /> {mode === 'demo' ? 'Dữ liệu mẫu' : 'API trực tiếp'}</span>
      <button className="toolbar-button" type="button" onClick={() => void exportJson()} disabled={working}><Icon name="export" /><span>Xuất JSON</span></button>
      <button className="toolbar-button" type="button" onClick={() => importInputRef.current?.click()} disabled={working}><Icon name="import" /><span>Nhập JSON</span></button>
      <input ref={importInputRef} className="sr-only" tabIndex={-1} type="file" accept=".json,application/json" aria-label="Chọn file JSON để nhập" onChange={(event) => void readImport(event.target.files?.[0])} />
      <button className="toolbar-button" type="button" onClick={() => setShowUpload(true)}><Icon name="model" /><span>{isUploadingModel ? 'Đang tải model…' : 'Tải model'}</span></button>
      <button ref={sidebarToggleRef} className="toolbar-button sidebar-toggle" type="button" onClick={toggleSidebar} aria-expanded={sidebarOpen} aria-controls="workspace-sidebar" aria-keyshortcuts="B" title={sidebarOpen ? 'Ẩn thanh bên (B)' : 'Hiện thanh bên (B)'}><Icon name="sidebar" /><span className="sidebar-toggle__label">{sidebarOpen ? 'Ẩn bảng' : 'Hiện bảng'}</span></button>
      <div className="topbar__user">
        <span className="user-chip" title={session.user.name}>
          <span className="user-chip__name">{shortDisplayName(session.user.name)}</span>
          <span className="role-pill" data-role={session.user.role}>{roleLabels[session.user.role]}</span>
        </span>
        <button className={`avatar avatar--${avatarTone(session.user.name)} avatar-button`} type="button" title="Đăng xuất" aria-label={`Đăng xuất ${session.user.name}`} onClick={() => signOut()}>{initials(session.user.name)}</button>
      </div>
    </header>

    <main className={`workspace${sidebarOpen ? '' : ' workspace--sidebar-collapsed'}`}>
      <section ref={viewerRef} className="viewer" aria-label="Vùng dành cho 3D viewer">
        <div className="viewer__topline"><span className="viewer__label"><span className="viewer__label-dot" /> VIEWPORT</span><span>{viewport ? '3D viewer' : mode === 'demo' ? 'FakeViewportBridge' : 'Chờ viewer của nhóm'}</span></div>
        {viewport ? (
          <div className="viewer__canvas">{viewport}</div>
        ) : (
          <div className="viewer__center">
            <div className="viewer__placeholder-icon" aria-hidden="true"><svg viewBox="0 0 64 64" fill="none"><path d="m32 5 24 13.5v27L32 59 8 45.5v-27L32 5Z" stroke="currentColor" strokeWidth="1.5"/><path d="M8 18.5 32 32l24-13.5M32 32v27" stroke="currentColor" strokeWidth="1.5"/></svg></div>
            <p className="viewer__eyebrow">DÀNH CHO 3D VIEWER</p><h1>Không gian 3D đang chờ kết nối</h1>
            <p>Pin và góc camera được đồng bộ qua ViewportBridge. Viewer thật sẽ được ghép tại đây.</p>
            {placementArmed && onDemoPick && <button type="button" className="primary-button demo-pick" onClick={onDemoPick}>Mô phỏng chọn bề mặt</button>}
          </div>
        )}
        <div className="viewer__footer"><span>SPRITER / COLLABORATION UI</span><span>{annotations.length} pin trong workspace</span></div>

        {!sidebarOpen && <div className="viewer__floating-controls">
          <div className="viewer__floating-buttons">
            <button type="button" className="floating-pill" onClick={toggleSidebar} aria-expanded={false} aria-controls="workspace-sidebar"><Icon name="sidebar" /><span>Hiện bảng</span><span className="floating-pill__count">{annotations.length}</span></button>
            <button type="button" className="floating-pill floating-pill--primary" onClick={armPlacement} disabled={working || placementArmed || Boolean(pendingPick)}>+ Thêm pin</button>
          </div>
          {notices}
        </div>}

        {/* Repeats what the sidebar row already says, so it is hidden from assistive technology. */}
        {previewPin && previewPosition && <div ref={hoverPillRef} className="pin-hover-pill" data-pin-status={previewPin.status} data-placement={previewPosition.placement} style={{ left: previewPosition.left, top: previewPosition.top }} aria-hidden="true">
          <div className="pin-hover-pill__title"><span className="pin-index">#{pinNumber(hoveredIndex)}</span><span className="pin-dot" /><strong>{annotationTitle(previewPin)}</strong></div>
          <div className="pin-hover-pill__meta"><span>{previewPin.meshName ?? `${previewPin.comments.length} bình luận`}</span><span>Nhấn để xem nhanh</span></div>
        </div>}

        {selected && popoverPosition && <div ref={popoverRef} key={selected.id} className="pin-popover" role="region" aria-label="Tổng quan nhanh pin" data-pin-status={selected.status} data-placement={popoverPosition.placement} style={{ left: popoverPosition.left, top: popoverPosition.top, maxHeight: viewerSize.height - overlayMargin.top - overlayMargin.bottom }}>
          <div className="pin-popover__header">
            <span className="pin-index">#{pinNumber(selectedIndex)}</span>
            <StatusBadge status={selected.status} />
            <span className="pin-popover__version">v{selected.version}</span>
            <span className="pin-popover__mesh" title={selected.meshName}>{selected.meshName ?? 'Pin 3D'}</span>
            {api.deleteAnnotation && <>
              <button type="button" className="pin-popover__delete" onClick={() => askToDelete(selected)} disabled={Boolean(selectedDeleteBlocked)}
                title={selectedDeleteBlocked ?? 'Xóa pin'} aria-label="Thao tác nhanh: xóa pin" aria-describedby={selectedDeleteBlocked ? `${deleteDescriptionId}-popover` : undefined}><Icon name="trash" /></button>
              {selectedDeleteBlocked && <span className="sr-only" id={`${deleteDescriptionId}-popover`}>{selectedDeleteBlocked}</span>}
            </>}
            <button type="button" className="pin-popover__close" onClick={() => onDismissPinPopover?.()} aria-label="Đóng hộp xem nhanh">×</button>
          </div>
          <p className="pin-popover__title">{annotationTitle(selected)}</p>
          <div className="pin-popover__meta">
            <Avatar name={displayName(selected.authorName, selected.authorId)} />
            <span className="pin-popover__author">{shortDisplayName(displayName(selected.authorName, selected.authorId))}</span>
            <span className="pin-popover__comments">{selected.comments.length} bình luận</span>
          </div>
          <CoordinateChip position={selected.position} />
          {selectedHasConflict && <div className="pin-popover__conflict"><span>Pin có xung đột phiên bản.</span><button type="button" onClick={() => setConflictDialogId(selected.id)}>Xem xung đột</button></div>}
          {ALLOWED_TRANSITIONS[selected.status].length > 0 && <div className="pin-popover__actions" role="group" aria-label="Chuyển trạng thái nhanh">
            {ALLOWED_TRANSITIONS[selected.status].map((target) => {
              const { disabled, description } = statusTransition(selected, target);
              const descriptionId = `${statusDescriptionId}-popover-${target}`;
              return <Fragment key={target}>
                <button type="button" className="pin-popover__status" data-pin-status={target} disabled={disabled} title={description} aria-describedby={description ? descriptionId : undefined}
                  aria-label={`Thao tác nhanh: chuyển pin sang ${statusLabels[target]}`} onClick={() => void changeStatus(target)}><span className="pin-dot" />{statusLabels[target]}</button>
                {description && <span className="sr-only" id={descriptionId}>{description}</span>}
              </Fragment>;
            })}
          </div>}
          {resolutionHint(selected) && <p className="pin-popover__hint">{resolutionHint(selected)}</p>}
          <div className="pin-popover__footer">
            <button type="button" onClick={() => store.selectAnnotation(selected.id, true)}><Icon name="focus" />Tập trung góc nhìn</button>
            <button type="button" onClick={openPinDetails}>Mở chi tiết<Icon name="arrow" /></button>
          </div>
        </div>}
      </section>

      <aside ref={sidebarRef} id="workspace-sidebar" className="sidebar" aria-label="Annotations" hidden={!sidebarOpen}>
        <div className="sidebar__header">
          <h2>Annotations <span>{annotations.length}</span></h2>
          <button type="button" className="primary-button" onClick={armPlacement} disabled={working || placementArmed || Boolean(pendingPick)} aria-label="Thêm annotation bằng cách chọn bề mặt 3D" aria-keyshortcuts="N"><Icon name="pin" /><span>+ Thêm annotation</span><kbd aria-hidden="true">N</kbd></button>
        </div>
        <div className="sidebar__controls">
          <label className="search-field"><Icon name="search" /><span className="sr-only">Tìm pin theo nội dung</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Tìm pin..." /></label>
          <div className="filter-field"><select ref={filterRef} value={filter} onChange={(event) => setFilter(event.target.value as Filter)} aria-label="Lọc pin theo trạng thái"><option value="ALL">Tất cả trạng thái</option>{(Object.keys(statusLabels) as AnnotationStatus[]).map((status) => <option key={status} value={status}>{statusLabels[status]}</option>)}</select></div>
          <div className="status-counts" role="group" aria-label="Số pin theo trạng thái">
            {(Object.keys(statusLabels) as AnnotationStatus[]).map((status) => <button key={status} type="button" className="status-count" data-pin-status={status} aria-label={`${statusLabels[status]}: ${statusCounts[status]} pin`} aria-pressed={filter === status} onClick={() => setFilter(filter === status ? 'ALL' : status)}><span>{statusLabels[status]}</span><strong>{statusCounts[status]}</strong></button>)}
          </div>
        </div>
        {sidebarOpen && notices}
        <div className="list-section"><div className="section-heading"><h3>Danh sách pin</h3><span>{visible.length} pin</span></div>
          {listMessage?.kind === 'error' && <div className="list-message list-message--error">
            <p role="alert">{listMessage.text}</p>
            <button type="button" className="secondary-button" onClick={() => {
              setLoadingAnnotations(true);
              setAnnotationLoadAttempt((attempt) => attempt + 1);
              filterRef.current?.focus();
            }}>Thử tải lại danh sách</button>
          </div>}
          {listMessage && listMessage.kind !== 'error' && <p className="list-message" role="status">{listMessage.text}</p>}
          <div ref={annotationListRef} className="annotation-list" role="listbox" aria-label="Danh sách pin" aria-busy={isLoadingAnnotations} aria-keyshortcuts="ArrowUp ArrowDown J K">
            {visible.map((item, index) => <button type="button" role="option" data-annotation-id={item.id} key={item.id} className={`annotation-item${selected?.id === item.id ? ' annotation-item--selected' : ''}${hoveredPin?.annotationId === item.id ? ' annotation-item--hovered' : ''}`} aria-selected={selected?.id === item.id} tabIndex={selected?.id === item.id || (!selectedIsVisible && index === 0) ? 0 : -1} onClick={() => store.selectAnnotation(item.id, true)} onMouseEnter={() => onSidebarPinHover?.(item.id)} onMouseLeave={() => onSidebarPinHover?.(null)}>
              <span className="pin-marker">{pinNumber(index)}</span>
              <span className="annotation-item__body"><span className="annotation-item__title">{annotationTitle(item)}</span><span className="annotation-item__meta"><Avatar name={displayName(item.authorName, item.authorId)} /><span className="annotation-item__author">{displayName(item.authorName, item.authorId)}</span></span></span>
              <span className="annotation-item__right"><StatusBadge status={item.status} /><span className="comment-count">{item.comments.length} bình luận</span></span>
            </button>)}
          </div>
        </div>
        <section ref={detailsRef} className="details-section" aria-label="Chi tiết pin" tabIndex={-1}><div className="section-heading"><h3>Chi tiết pin</h3><span>{selected && selectedIsVisible ? `v${selected.version}` : '—'}</span></div>
          {pendingPick ? <form className="details-content" onSubmit={(event) => void createAnnotation(event)}><p className="eyebrow">PIN MỚI</p><h3>Thêm góp ý tại điểm đã chọn</h3><div className="details-meta"><CoordinateChip position={pendingPick.position} /><span>{pendingPick.meshName ?? 'Bề mặt 3D'}</span></div><label className="form-field">Bình luận đầu tiên<textarea required value={initialComment} onChange={(event) => setInitialComment(event.target.value)} rows={4} placeholder="Mô tả điều cần xem lại..." /></label><div className="actions"><button type="submit" className="primary-button" disabled={working || !initialComment.trim()}>Lưu pin</button><button type="button" className="secondary-button" onClick={cancelPlacement}>Hủy</button></div></form>
          : selected && selectedIsVisible ? <div className="details-content"><div className="details-heading"><span className="eyebrow">{selected.meshName ?? 'PIN 3D'}</span><StatusBadge status={selected.status} /></div><h3>{annotationTitle(selected)}</h3><div className="details-meta"><CoordinateChip position={selected.position} /><span>Cập nhật {formatDate(selected.updatedAt)}</span></div><div className="details-author"><Avatar name={displayName(selected.authorName, selected.authorId)} /><span><strong>{displayName(selected.authorName, selected.authorId)}</strong><small>Tạo ngày {formatDate(selected.createdAt)}</small></span>
                {api.deleteAnnotation && <>
                  <button type="button" className="danger-button" onClick={() => askToDelete(selected)} disabled={Boolean(selectedDeleteBlocked)}
                    title={selectedDeleteBlocked} aria-describedby={selectedDeleteBlocked ? deleteDescriptionId : undefined}><Icon name="trash" />Xóa pin</button>
                  {selectedDeleteBlocked && <span className="sr-only" id={deleteDescriptionId}>{selectedDeleteBlocked}</span>}
                </>}</div>
              <div className="status-actions"><h4>Chuyển trạng thái</h4><div className="actions">{ALLOWED_TRANSITIONS[selected.status].map((target) => {
                const { disabled, description } = statusTransition(selected, target);
                const descriptionId = `${statusDescriptionId}-${target}`;
                return <div key={target}>
                  <button type="button" className="secondary-button" disabled={disabled} aria-disabled={disabled}
                    title={description} aria-describedby={description ? descriptionId : undefined}
                    aria-label={`Chuyển pin sang ${statusLabels[target]}`} onClick={() => void changeStatus(target)}>
                    {statusLabels[target]}
                  </button>
                  {description && <span className="sr-only" id={descriptionId}>{description}</span>}
                </div>;
              })}{selected.status === 'ARCHIVED' && <span className="muted-text">Pin đã lưu trữ.</span>}</div>
              {resolutionHint(selected) && <p className="policy-hint">{resolutionHint(selected)}</p>}
              </div>
              <div className="comments-heading"><h4>Bình luận <span>{selected.comments.length}</span></h4></div>
              <div className="comments-list">{selected.comments.length === 0 ? <p className="empty-comments">Chưa có bình luận.</p> : selected.comments.map((comment) => <article className="comment" key={comment.id}><Avatar name={displayName(comment.authorName, comment.authorId)} /><div className="comment__body"><div className="comment__heading"><strong>{displayName(comment.authorName, comment.authorId)}</strong><time dateTime={comment.createdAt}>{formatDate(comment.createdAt)}</time></div><p>{comment.content}</p></div></article>)}</div>
              {isSubmittingComment && <p className="comment-progress" role="status">Đang gửi bình luận…</p>}
              {selected.status !== 'ARCHIVED' && <form className="comment-form" aria-busy={isSubmittingComment} onSubmit={(event) => void addComment(event)}>
                <label className="form-field">Thêm bình luận
                  <textarea rows={3} readOnly={isSubmittingComment} value={commentDraft}
                    onChange={(event) => setCommentDrafts((drafts) => ({ ...drafts, [selected.id]: event.target.value }))}
                    placeholder="Viết phản hồi..." />
                </label>
                <button type="submit" className="primary-button" disabled={working || !commentDraft.trim()}>Gửi bình luận</button>
              </form>}
            </div> : <div className="details-placeholder">{selected ? 'Pin đang chọn bị ẩn bởi bộ lọc hoặc từ khóa.' : 'Chọn một pin để xem chi tiết.'}</div>}
        </section>
      </aside>
    </main>

    {placementArmed && !pendingPick && <div className="placement-banner" role="status">Đang chờ chọn bề mặt trên viewer <button type="button" onClick={cancelPlacement}>Hủy</button></div>}

    {visibleConflict && activeConflict && <Dialog title="Có thay đổi mới từ người khác" role="alertdialog" descriptionId={conflictDescriptionId} restoreFocus={restoreListFocus} onClose={() => setConflictDialogId(null)}><p className="modal__intro" id={conflictDescriptionId}>Bản bạn đang sửa đã cũ. Thao tác <strong>{pendingStatus ? statusLabels[pendingStatus] : 'đổi trạng thái'}</strong> vẫn được giữ để bạn quyết định.</p><div className="conflict-summary"><div><span>Bản của bạn</span><strong>{attemptedSnapshot ? statusLabels[attemptedSnapshot.status] : '—'} · v{attemptedSnapshot?.version}</strong></div><div><span>Bản trên server</span><strong>{statusLabels[visibleConflict.status]} · v{visibleConflict.version}</strong></div></div>{activeConflict.error && <p className="form-error" role="alert">{activeConflict.error}</p>}<div className="actions"><button type="button" className="secondary-button" disabled={working} onClick={acceptServer}>Chấp nhận bản server</button><button type="button" className="primary-button" onClick={() => void retryConflict()} disabled={working}>Thử lại trên bản mới</button></div></Dialog>}

    {deleteTarget && <Dialog title="Xóa pin này?" role="alertdialog" descriptionId={`${deleteDescriptionId}-dialog`} restoreFocus={restoreListFocus} onClose={() => setDeleteTargetId(null)}><p className="modal__intro" id={`${deleteDescriptionId}-dialog`}>Pin <strong>{annotationTitle(deleteTarget)}</strong> và {deleteTarget.comments.length} bình luận sẽ bị xóa với mọi người. Không thể hoàn tác.</p>{deleteError && <p className="form-error" role="alert">{deleteError}</p>}<div className="actions"><button type="button" className="secondary-button" onClick={() => setDeleteTargetId(null)}>Hủy</button><button type="button" className="danger-button" disabled={working} onClick={() => void confirmDelete()}>Xác nhận xóa</button></div></Dialog>}

    {pendingImport && <Dialog title="Model trong file JSON không khớp" onClose={() => setPendingImport(null)}><p className="modal__intro">Mã băm file 3D khác model hiện tại. Chỉ tiếp tục nếu bạn chắc các pin vẫn thuộc đúng mô hình.</p><div className="hash-comparison"><span>Model hiện tại: {hashMismatch?.expected}</span><span>File JSON: {hashMismatch?.actual}</span></div><div className="actions"><button type="button" className="secondary-button" onClick={() => setPendingImport(null)}>Hủy import</button><button type="button" className="primary-button" disabled={working} onClick={() => void runImport(pendingImport, true)}>Nhập dù khác model</button></div></Dialog>}

    {importErrors && <Dialog title="File JSON có lỗi" onClose={() => setImportErrors(null)}><p className="modal__intro">Chưa nhập pin nào. Hãy sửa các dòng sau rồi thử lại:</p><ul className="error-list">{importErrors.map((item) => <li key={`${item.index}-${item.annotationId}`}>{importErrorText(item)}</li>)}</ul></Dialog>}

    {showUpload && <Dialog title="Tải mô hình 3D" onClose={closeUploadDialog}><form aria-busy={isUploadingModel} onSubmit={(event) => void uploadModel(event)}><p className="modal__intro">File được gửi trực tiếp tới kho lưu trữ qua URL do API cấp.</p><label className="form-field">Chọn tệp .glb hoặc .gltf<input type="file" disabled={isUploadingModel} accept=".glb,.gltf,model/gltf-binary,model/gltf+json" onChange={(event) => setUploadFile(event.target.files?.[0] ?? null)} /></label>{uploadError && <p className="form-error" role="alert">{uploadError}</p>}{isUploadingModel && <div className="upload-progress" role="progressbar" aria-label="Tiến độ tải mô hình 3D" aria-valuemin={0} aria-valuemax={100} aria-valuenow={uploadProgress}><span style={{ width: `${uploadProgress}%` }} /></div>}<div className="actions"><button type="button" className="secondary-button" onClick={closeUploadDialog}>Hủy</button><button type="submit" className="primary-button" disabled={working || !uploadFile}>{isUploadingModel ? `${uploadProgress}%` : 'Tải lên'}</button></div></form></Dialog>}
  </div>;
}
