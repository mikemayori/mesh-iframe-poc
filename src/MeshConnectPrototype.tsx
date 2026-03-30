import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import "./App.css";

type DialogKey = "meshConnect" | "swappedConnect" | null;

type TransferTarget = {
    address: string;
    network: string;
    asset: string;
};

type MeshToken = {
    linkToken: string;
    tokenId: string;
    createdAt: number;
};

type AnalyticsEventName = "deposit_success" | "deposit_exit" | "transfer_finished";

type LogItem = {
    id: number;
    time: string;
    type: string;
    payload?: Record<string, unknown>;
};

type MockMeshInstance = {
    id: string;
    hostId: string;
    initialized: boolean;
    opened: boolean;
    sessionToken: string;
    nextSessionToken: string | null;
    open: () => void;
    close: () => void;
    moveToHost: (hostId: string) => void;
    setNextSessionToken: (linkToken: string) => void;
};

type MeshControllerState = {
    isPreloaded: boolean;
    isReady: boolean;
    isOpening: boolean;
    hasFatalError: boolean;
    activeHostId: string;
    sdkInstanceId: string | null;
};

const TOKEN_TTL_MS = 60 * 60 * 1000;
const TOKEN_REFRESH_AT_MS = 50 * 60 * 1000;
const DEMO_SCALE = 1200;
const CHECK_INTERVAL_MS = 1500;
const HIDDEN_HOST_ID = "mesh-hidden-preload-container";
const VISIBLE_HOST_ID = "mesh-visible-dialog-container";

function makeToken(sequence: number): MeshToken {
    return {
        linkToken: `mesh_link_${sequence}`,
        tokenId: `token_${sequence}`,
        createdAt: Date.now(),
    };
}

function formatDuration(ms: number): string {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds % 60;
    return `${minutes}m ${String(remainder).padStart(2, "0")}s`;
}

function shorten(value: string): string {
    return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

function useNow(intervalMs: number): number {
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        const intervalId = window.setInterval(() => setNow(Date.now()), intervalMs);
        return () => window.clearInterval(intervalId);
    }, [intervalMs]);

    return now;
}

function useEventLog() {
    const [logs, setLogs] = useState<LogItem[]>([]);
    const idRef = useRef(1);

    const pushLog = useCallback((type: string, payload?: Record<string, unknown>) => {
        const id = idRef.current;
        idRef.current += 1;

        setLogs((prev) => [
            {
                id,
                time: new Date().toLocaleTimeString(),
                type,
                payload,
            },
            ...prev,
        ].slice(0, 120));
    }, []);

    const clearLogs = useCallback(() => setLogs([]), []);

    return { logs, pushLog, clearLogs };
}

function createMockServices(pushLog: (type: string, payload?: Record<string, unknown>) => void) {
    const analytics = {
        track(name: AnalyticsEventName, payload: Record<string, unknown>) {
            pushLog(`analytics.${name}`, payload);
        },
    };

    const monitoring = {
        capture(name: string, payload: Record<string, unknown>) {
            pushLog(`monitoring.${name}`, payload);
        },
    };

    const redux = {
        dispatch(type: string, payload: Record<string, unknown>) {
            pushLog("redux.dispatch", { type, ...payload });
        },
    };

    const backend = {
        async fetchMeshLinkToken(shouldFail: boolean, nextSequence: number): Promise<MeshToken> {
            await new Promise((resolve) => window.setTimeout(resolve, 250));
            if (shouldFail) {
                throw new Error("Mock Mesh link token failure");
            }
            const token = makeToken(nextSequence);
            pushLog("backend.mesh.linkToken", { linkToken: token.linkToken, tokenId: token.tokenId });
            return token;
        },
        async revalidateMesh(tokenId: string) {
            await new Promise((resolve) => window.setTimeout(resolve, 150));
            pushLog("backend.mesh.revalidate", { tokenId });
        },
    };

    return { analytics, monitoring, redux, backend };
}

function createMockMeshInstance({
                                    instanceId,
                                    linkToken,
                                    hostId,
                                }: {
    instanceId: string;
    linkToken: string;
    hostId: string;
}): MockMeshInstance {
    return {
        id: instanceId,
        hostId,
        initialized: true,
        opened: false,
        sessionToken: linkToken,
        nextSessionToken: null,
        open() {
            this.opened = true;
        },
        close() {
            this.opened = false;
            if (this.nextSessionToken) {
                this.sessionToken = this.nextSessionToken;
                this.nextSessionToken = null;
            }
        },
        moveToHost(nextHostId: string) {
            this.hostId = nextHostId;
        },
        setNextSessionToken(nextLinkToken: string) {
            this.nextSessionToken = nextLinkToken;
        },
    };
}

function useMeshLinkToken({
                              enabled,
                              isDialogHidden,
                              shouldFailToken,
                              nextSequenceRef,
                              backend,
                              monitoring,
                              pushLog,
                          }: {
    enabled: boolean;
    isDialogHidden: boolean;
    shouldFailToken: boolean;
    nextSequenceRef: React.MutableRefObject<number>;
    backend: ReturnType<typeof createMockServices>["backend"];
    monitoring: ReturnType<typeof createMockServices>["monitoring"];
    pushLog: (type: string, payload?: Record<string, unknown>) => void;
}) {
    const [activeToken, setActiveToken] = useState<MeshToken | null>(null);
    const [nextSessionToken, setNextSessionToken] = useState<MeshToken | null>(null);
    const [isRefreshing, setIsRefreshing] = useState(false);
    const refreshInFlightRef = useRef(false);
    const activeTokenRef = useRef<MeshToken | null>(null);
    const nextSessionTokenRef = useRef<MeshToken | null>(null);

    useEffect(() => {
        activeTokenRef.current = activeToken;
    }, [activeToken]);

    useEffect(() => {
        nextSessionTokenRef.current = nextSessionToken;
    }, [nextSessionToken]);

    const fetchToken = useCallback(async () => {
        const sequence = nextSequenceRef.current;
        nextSequenceRef.current += 1;
        return backend.fetchMeshLinkToken(shouldFailToken, sequence);
    }, [backend, nextSequenceRef, shouldFailToken]);

    const ensureInitialToken = useCallback(async () => {
        if (!enabled) return null;
        if (activeTokenRef.current) return activeTokenRef.current;

        try {
            const token = await fetchToken();
            setActiveToken(token);
            pushLog("mesh.token.initialized", { linkToken: token.linkToken, tokenId: token.tokenId });
            return token;
        } catch (error) {
            monitoring.capture("integrationConnectionError", {
                provider: "mesh",
                stage: "token",
                message: error instanceof Error ? error.message : String(error),
            });
            return null;
        }
    }, [enabled, fetchToken, monitoring, pushLog]);

    const refreshForNextSession = useCallback(async () => {
        if (!enabled || !isDialogHidden || refreshInFlightRef.current) return null;
        refreshInFlightRef.current = true;
        setIsRefreshing(true);

        try {
            const token = await fetchToken();
            setNextSessionToken(token);
            pushLog("mesh.token.refreshed.hidden_only", {
                linkToken: token.linkToken,
                appliesTo: "next_session_only",
            });
            return token;
        } catch (error) {
            monitoring.capture("integrationConnectionError", {
                provider: "mesh",
                stage: "token_refresh",
                message: error instanceof Error ? error.message : String(error),
            });
            return null;
        } finally {
            setIsRefreshing(false);
            refreshInFlightRef.current = false;
        }
    }, [enabled, fetchToken, isDialogHidden, monitoring, pushLog]);

    const commitNextTokenToFutureSession = useCallback(() => {
        const nextToken = nextSessionTokenRef.current;
        if (!nextToken) return null;
        setNextSessionToken(null);
        pushLog("mesh.token.staged_for_future_session", {
            linkToken: nextToken.linkToken,
            tokenId: nextToken.tokenId,
        });
        return nextToken;
    }, [pushLog]);

    return {
        activeToken,
        nextSessionToken,
        isRefreshing,
        ensureInitialToken,
        refreshForNextSession,
        commitNextTokenToFutureSession,
    };
}

function useMeshController({
                               enabled,
                               isOpen,
                               transferTarget,
                               shouldFailInit,
                               shouldFailToken,
                               shouldFailRender,
                               services,
                               pushLog,
                               requestFallback,
                           }: {
    enabled: boolean;
    isOpen: boolean;
    transferTarget: TransferTarget;
    shouldFailInit: boolean;
    shouldFailToken: boolean;
    shouldFailRender: boolean;
    services: ReturnType<typeof createMockServices>;
    pushLog: (type: string, payload?: Record<string, unknown>) => void;
    requestFallback: (reason: string) => void;
}) {
    const nextSequenceRef = useRef(1);
    const instanceRef = useRef<MockMeshInstance | null>(null);
    const initInFlightRef = useRef(false);
    const [state, setState] = useState<MeshControllerState>({
        isPreloaded: false,
        isReady: false,
        isOpening: false,
        hasFatalError: false,
        activeHostId: HIDDEN_HOST_ID,
        sdkInstanceId: null,
    });

    const isDialogHidden = !isOpen;
    const tokenLifecycle = useMeshLinkToken({
        enabled,
        isDialogHidden,
        shouldFailToken,
        nextSequenceRef,
        backend: services.backend,
        monitoring: services.monitoring,
        pushLog,
    });

    const updateState = useCallback((partial: Partial<MeshControllerState>) => {
        setState((prev) => ({ ...prev, ...partial }));
    }, []);

    const emitProviderParityEvents = useCallback((provider: "mesh" | "swapped", event: AnalyticsEventName) => {
        const payload = {
            provider,
            asset: transferTarget.asset,
            network: transferTarget.network,
            address: transferTarget.address,
        };

        if (event === "deposit_success") {
            services.redux.dispatch("deposit/success", payload);
            services.analytics.track("deposit_success", payload);
            return;
        }

        if (event === "deposit_exit") {
            services.redux.dispatch("deposit/exit", payload);
            services.analytics.track("deposit_exit", payload);
            return;
        }

        services.redux.dispatch("transfer/finished", payload);
        services.analytics.track("transfer_finished", payload);
    }, [services, transferTarget]);

    const initialize = useCallback(async () => {
        if (!enabled) return null;
        if (instanceRef.current) return instanceRef.current;
        if (initInFlightRef.current) return null;

        initInFlightRef.current = true;
        pushLog("mesh.controller.initialize.start");

        try {
            const token = await tokenLifecycle.ensureInitialToken();
            if (!token) {
                requestFallback("token_failure");
                return null;
            }

            if (shouldFailInit) {
                throw new Error("Mock Mesh SDK initialization failure");
            }

            const instanceId = `mesh-sdk-${token.tokenId}`;
            const instance = createMockMeshInstance({
                instanceId,
                linkToken: token.linkToken,
                hostId: HIDDEN_HOST_ID,
            });

            instanceRef.current = instance;
            updateState({
                isPreloaded: true,
                isReady: true,
                hasFatalError: false,
                activeHostId: HIDDEN_HOST_ID,
                sdkInstanceId: instance.id,
            });
            pushLog("mesh.controller.initialize.ready", {
                instanceId: instance.id,
                hostId: HIDDEN_HOST_ID,
                transferOptions: {
                    toAddresses: [transferTarget],
                },
            });
            return instance;
        } catch (error) {
            services.monitoring.capture("integrationConnectionError", {
                provider: "mesh",
                stage: "initialize",
                message: error instanceof Error ? error.message : String(error),
            });
            updateState({ hasFatalError: true, isReady: false });
            requestFallback("initialize_failure");
            return null;
        } finally {
            initInFlightRef.current = false;
        }
    }, [enabled, pushLog, requestFallback, services.monitoring, shouldFailInit, tokenLifecycle, transferTarget, updateState]);

    const preload = useCallback(async () => {
        if (!enabled || instanceRef.current || initInFlightRef.current) return;
        await initialize();
    }, [enabled, initialize]);

    const open = useCallback(async () => {
        if (!enabled) return false;
        updateState({ isOpening: true });

        try {
            const instance = instanceRef.current ?? (await initialize());
            if (!instance) return false;
            if (shouldFailRender) {
                throw new Error("Mock Mesh iframe/render failure");
            }
            instance.moveToHost(VISIBLE_HOST_ID);
            instance.open();
            updateState({
                isOpening: false,
                activeHostId: VISIBLE_HOST_ID,
                isReady: true,
            });
            pushLog("mesh.controller.open", {
                instanceId: instance.id,
                hostId: VISIBLE_HOST_ID,
                openTimeTarget: "<300ms after preload",
            });
            return true;
        } catch (error) {
            services.monitoring.capture("integrationConnectionError", {
                provider: "mesh",
                stage: "render_or_open",
                message: error instanceof Error ? error.message : String(error),
            });
            updateState({ hasFatalError: true, isOpening: false });
            requestFallback("render_failure");
            return false;
        }
    }, [enabled, initialize, pushLog, requestFallback, services.monitoring, shouldFailRender, updateState]);

    const close = useCallback(() => {
        const instance = instanceRef.current;
        if (!instance) return;

        const stagedToken = tokenLifecycle.commitNextTokenToFutureSession();
        if (stagedToken) {
            instance.setNextSessionToken(stagedToken.linkToken);
            pushLog("mesh.controller.next_session_token_registered", {
                instanceId: instance.id,
                linkToken: stagedToken.linkToken,
            });
        }

        instance.close();
        instance.moveToHost(HIDDEN_HOST_ID);
        updateState({ activeHostId: HIDDEN_HOST_ID, isOpening: false });
        pushLog("mesh.controller.close", { instanceId: instance.id, hostId: HIDDEN_HOST_ID });
    }, [pushLog, tokenLifecycle, updateState]);

    useEffect(() => {
        if (!enabled) return;
        void preload();
    }, [enabled, preload]);

    useEffect(() => {
        if (!enabled || !tokenLifecycle.activeToken) return;

        const check = () => {
            const activeToken = tokenLifecycle.activeToken;
            if (!activeToken) return;
            const age = (Date.now() - activeToken.createdAt) * (DEMO_SCALE / 1000);

            if (age >= TOKEN_TTL_MS && !isDialogHidden) {
                pushLog("mesh.session.expired_while_active", { tokenId: activeToken.tokenId });
                void services.backend.revalidateMesh(activeToken.tokenId);
                services.monitoring.capture("mesh.revalidation", {
                    provider: "mesh",
                    tokenId: activeToken.tokenId,
                });
                return;
            }

            if (age >= TOKEN_REFRESH_AT_MS && isDialogHidden) {
                void tokenLifecycle.refreshForNextSession();
            }
        };

        check();
        const intervalId = window.setInterval(check, CHECK_INTERVAL_MS);
        return () => window.clearInterval(intervalId);
    }, [enabled, isDialogHidden, pushLog, services.backend, services.monitoring, tokenLifecycle]);

    const onSuccess = useCallback(() => emitProviderParityEvents("mesh", "deposit_success"), [emitProviderParityEvents]);
    const onExit = useCallback(() => emitProviderParityEvents("mesh", "deposit_exit"), [emitProviderParityEvents]);
    const onTransferFinished = useCallback(() => {
        emitProviderParityEvents("mesh", "transfer_finished");
        pushLog("mesh.event.onTransferFinished", {
            instanceId: instanceRef.current?.id ?? null,
            activeHostId: state.activeHostId,
        });
    }, [emitProviderParityEvents, pushLog, state.activeHostId]);

    return {
        state,
        tokenLifecycle,
        preload,
        open,
        close,
        onSuccess,
        onExit,
        onTransferFinished,
        emitProviderParityEvents,
    };
}

function Button({
                    children,
                    onClick,
                    secondary = false,
                    danger = false,
                }: {
    children: React.ReactNode;
    onClick?: () => void;
    secondary?: boolean;
    danger?: boolean;
}) {
    const className = ["button", secondary ? "button-secondary" : "", danger ? "button-danger" : ""]
        .filter(Boolean)
        .join(" ");

    return <button className={className} onClick={onClick}>{children}</button>;
}

function Card({ title, children }: { title?: string; children: React.ReactNode }) {
    return (
        <div className="card">
            {title ? <div className="card-title">{title}</div> : null}
            {children}
        </div>
    );
}

function Progress({ value }: { value: number }) {
    return (
        <div className="progress">
            <div className="progress-bar" style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
        </div>
    );
}

function Separator() {
    return <div className="separator" />;
}

function MockIframe({ hostId, hidden, transferTarget, instanceId }: {
    hostId: string;
    hidden: boolean;
    transferTarget: TransferTarget;
    instanceId: string | null;
}) {
    return (
        <div className={hidden ? "iframe-shell iframe-shell-hidden" : "iframe-shell"}>
            <div className="iframe-label-row">
                <span className="muted">Host</span>
                <strong>{hostId}</strong>
            </div>
            <iframe
                title={`${hostId}-iframe`}
                className="mock-iframe"
                srcDoc={`
          <!doctype html>
          <html>
            <head>
              <style>
                * { box-sizing: border-box; }
                body { margin: 0; font-family: Arial, Helvetica, sans-serif; background: #f8fafc; padding: 18px; color: #0f172a; }
                .shell { background: white; border: 1px solid #e2e8f0; border-radius: 14px; padding: 18px; box-shadow: 0 10px 24px rgba(15,23,42,0.08); }
                .pill { display: inline-block; background: #dcfce7; color: #166534; border-radius: 999px; padding: 4px 8px; font-size: 12px; margin-bottom: 12px; }
                .title { font-size: 22px; font-weight: 700; margin-bottom: 6px; }
                .muted { color: #64748b; font-size: 13px; margin-bottom: 16px; }
                .row { display:flex; justify-content:space-between; gap:12px; padding:10px 0; border-bottom: 1px solid #eef2f7; }
                .row:last-child { border-bottom: 0; }
                .cta { margin-top: 16px; padding: 10px 14px; border: 0; border-radius: 10px; background: #111827; color: white; font-weight: 700; }
              </style>
            </head>
            <body>
              <div class="shell">
                <div class="pill">Mesh SDK iframe simulation</div>
                <div class="title">Transfer</div>
                <div class="muted">Direct landing via transferOptions.toAddresses</div>
                <div class="row"><span>SDK instance</span><strong>${instanceId ?? "not initialized"}</strong></div>
                <div class="row"><span>Asset</span><strong>${transferTarget.asset}</strong></div>
                <div class="row"><span>Network</span><strong>${transferTarget.network}</strong></div>
                <div class="row"><span>Address</span><strong>${shorten(transferTarget.address)}</strong></div>
                <button class="cta">Continue</button>
              </div>
            </body>
          </html>
        `}
            />
        </div>
    );
}

function MeshDialogView({
                            isOpen,
                            onClose,
                            controller,
                            transferTarget,
                        }: {
    isOpen: boolean;
    onClose: () => void;
    controller: ReturnType<typeof useMeshController>;
    transferTarget: TransferTarget;
}) {
    useEffect(() => {
        if (!isOpen) return;
        void controller.open();
        return () => {
            controller.close();
        };
    }, [controller, isOpen]);

    if (!isOpen) return null;

    const { state, tokenLifecycle } = controller;
    const age = tokenLifecycle.activeToken
        ? (Date.now() - tokenLifecycle.activeToken.createdAt) * (DEMO_SCALE / 1000)
        : 0;

    return (
        <div className="overlay">
            <div className="modal">
                <div className="modal-header">
                    <div>
                        <div className="modal-title">MeshConnect</div>
                        <div className="muted">Drop-in provider with single controller authority</div>
                    </div>
                    <Button secondary onClick={() => {
                        controller.onExit();
                        onClose();
                    }}>Close</Button>
                </div>

                <div className="modal-grid">
                    <div>
                        <div className="panel">
                            <div className="row space-between">
                                <strong>Visible Mesh iframe host</strong>
                                <span className={state.isReady ? "ok" : "muted"}>{state.isReady ? "Ready" : "Loading"}</span>
                            </div>
                            <Separator />
                            <MockIframe
                                hostId={VISIBLE_HOST_ID}
                                hidden={false}
                                transferTarget={transferTarget}
                                instanceId={state.sdkInstanceId}
                            />
                        </div>

                        <div className="panel">
                            <strong>Event mapping</strong>
                            <div className="button-row top-gap">
                                <Button onClick={controller.onSuccess}>Trigger onSuccess</Button>
                                <Button secondary onClick={controller.onTransferFinished}>Trigger onTransferFinished</Button>
                                <Button danger onClick={() => {
                                    controller.onExit();
                                    onClose();
                                }}>Trigger onExit</Button>
                            </div>
                        </div>
                    </div>

                    <div>
                        <div className="panel">
                            <strong>Mesh controller state</strong>
                            <Separator />
                            <div className="kv"><span>SDK instance</span><strong>{state.sdkInstanceId ?? "—"}</strong></div>
                            <div className="kv"><span>Mounted host</span><strong>{state.activeHostId}</strong></div>
                            <div className="kv"><span>Current token</span><strong>{tokenLifecycle.activeToken?.linkToken ?? "—"}</strong></div>
                            <div className="kv"><span>Next session token</span><strong>{tokenLifecycle.nextSessionToken?.linkToken ?? "—"}</strong></div>
                            <div className="kv"><span>Token age</span><strong>{formatDuration(age)}</strong></div>
                            <div className="kv"><span>Refreshing</span><strong>{tokenLifecycle.isRefreshing ? "Yes" : "No"}</strong></div>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
}

function SwappedConnectDialog({
                                  isOpen,
                                  onClose,
                                  onComplete,
                              }: {
    isOpen: boolean;
    onClose: () => void;
    onComplete: () => void;
}) {
    if (!isOpen) return null;

    return (
        <div className="overlay">
            <div className="modal modal-small">
                <div className="modal-header">
                    <div>
                        <div className="modal-title">SwappedConnect</div>
                        <div className="muted">Rollback-safe fallback provider</div>
                    </div>
                    <Button secondary onClick={onClose}>Close</Button>
                </div>
                <div className="panel">
                    <p className="muted">This is the unchanged fallback path used when Mesh is disabled or fails.</p>
                    <div className="button-row">
                        <Button onClick={onComplete}>Complete</Button>
                        <Button secondary onClick={onClose}>Cancel</Button>
                    </div>
                </div>
            </div>
        </div>
    );
}

const LazyMeshDialog = lazy(async () => ({
    default: MeshDialogView,
}));

export default function MeshConnectPrototype() {
    const now = useNow(1000);
    const { logs, pushLog, clearLogs } = useEventLog();
    const services = useMemo(() => createMockServices(pushLog), [pushLog]);

    const [dialog, setDialog] = useState<DialogKey>(null);
    const [isMeshEnabled, setIsMeshEnabled] = useState(true);
    const [rolloutPercentage, setRolloutPercentage] = useState(50);
    const [failInit, setFailInit] = useState(false);
    const [failToken, setFailToken] = useState(false);
    const [failRender, setFailRender] = useState(false);

    const transferTarget = useMemo<TransferTarget>(() => ({
        address: "0xA11cE0000bEEF1111222233334444555566667777",
        network: "Ethereum",
        asset: "USDC",
    }), []);

    const requestFallback = useCallback((reason: string) => {
        pushLog("routing.fallbackToSwapped", { reason });
        setDialog("swappedConnect");
    }, [pushLog]);

    const meshController = useMeshController({
        enabled: isMeshEnabled,
        isOpen: dialog === "meshConnect",
        transferTarget,
        shouldFailInit: failInit,
        shouldFailToken: failToken,
        shouldFailRender: failRender,
        services,
        pushLog,
        requestFallback,
    });

    const openDialog = useCallback((key: Exclude<DialogKey, null>) => {
        setDialog(key);
        pushLog("dialog.open", { key });
    }, [pushLog]);

    const closeDialog = useCallback(() => {
        setDialog(null);
        pushLog("dialog.close");
    }, [pushLog]);

    const DIALOGS = useMemo(() => ({
        swappedConnect: SwappedConnectDialog,
        meshConnect: LazyMeshDialog,
    }), []);

    const handleDepositClick = useCallback(() => {
        const targetDialog: Exclude<DialogKey, null> = isMeshEnabled ? "meshConnect" : "swappedConnect";
        openDialog(targetDialog);
    }, [isMeshEnabled, openDialog]);

    const handleFlagChange = useCallback((enabled: boolean) => {
        setIsMeshEnabled(enabled);
        pushLog("featureFlag.updated", {
            CASHIER_MESH_ENABLED: enabled,
            rolloutPercentage,
        });

        if (!enabled && dialog === "meshConnect") {
            pushLog("featureFlag.killSwitch.preventedMeshOpen", {});
            setDialog("swappedConnect");
        }
    }, [dialog, pushLog, rolloutPercentage]);

    const currentTokenAgeMs = meshController.tokenLifecycle.activeToken
        ? (now - meshController.tokenLifecycle.activeToken.createdAt) * (DEMO_SCALE / 1000)
        : 0;
    const tokenProgress = meshController.tokenLifecycle.activeToken
        ? Math.min(100, (currentTokenAgeMs / TOKEN_TTL_MS) * 100)
        : 0;

    const ActiveDialog = dialog ? DIALOGS[dialog] : null;

    return (
        <div className="app-shell">
            <div className="container">
                <div className="page-header">
                    <div>
                        <h1>MeshConnect Fully Compliant Prototype</h1>
                        <p>Implements T-1 through T-4 as a standalone diagram-aligned prototype.</p>
                    </div>
                </div>

                <div className="grid two-up">
                    <Card title="Cashier Domain">
                        <div className="flow-stack">
                            <div className="flow-node">CashierDialog</div>
                            <div className="flow-node">Tabs Controller</div>
                            <div className="flow-node">DepositTab</div>
                            <div className="flow-node">SwappedConnect Button</div>
                        </div>
                        <div className="top-gap">
                            <Button onClick={handleDepositClick}>Deposit</Button>
                        </div>
                    </Card>

                    <Card title="Routing Logic">
                        <div className="kv"><span>Feature flag</span><strong>{isMeshEnabled ? "ON" : "OFF"}</strong></div>
                        <div className="kv"><span>Rollout percentage</span><strong>{rolloutPercentage}%</strong></div>
                        <div className="kv"><span>Open target</span><strong>{isMeshEnabled ? 'openDialog("meshConnect")' : 'openDialog("swappedConnect")'}</strong></div>
                        <div className="top-gap">
                            <label className="toggle"><input type="checkbox" checked={isMeshEnabled} onChange={(e) => handleFlagChange(e.target.checked)} /> CASHIER_MESH_ENABLED</label>
                            <input className="slider" type="range" min={1} max={100} value={rolloutPercentage} onChange={(e) => setRolloutPercentage(Number(e.target.value))} />
                        </div>
                    </Card>
                </div>

                <div className="grid three-up">
                    <Card title="T-1 Registration">
                        <div className="kv"><span>DIALOGS.meshConnect</span><strong>Registered</strong></div>
                        <div className="kv"><span>Lazy loaded</span><strong>Yes</strong></div>
                        <div className="kv"><span>SDK init at import</span><strong>No</strong></div>
                    </Card>

                    <Card title="T-2 Controller Authority">
                        <div className="kv"><span>Single controller</span><strong>useMeshController</strong></div>
                        <div className="kv"><span>SDK instance count</span><strong>{meshController.state.sdkInstanceId ? 1 : 0}</strong></div>
                        <div className="kv"><span>Mounted host</span><strong>{meshController.state.activeHostId}</strong></div>
                    </Card>

                    <Card title="T-4 Rollout Safety">
                        <div className="kv"><span>Fallback</span><strong>SwappedConnect</strong></div>
                        <div className="kv"><span>Kill switch</span><strong>Realtime</strong></div>
                        <div className="kv"><span>Analytics parity</span><strong>Shared event names</strong></div>
                    </Card>
                </div>

                <div className="grid two-up">
                    <Card title="Mesh Provider Domain">
                        <div className="kv"><span>MeshDialog container</span><strong>{dialog === "meshConnect" ? "Open" : "Idle"}</strong></div>
                        <div className="kv"><span>Controller layer</span><strong>Headless</strong></div>
                        <div className="kv"><span>Direct landing config</span><strong>transferOptions.toAddresses</strong></div>
                        <div className="kv"><span>Open target speed</span><strong>&lt;300ms after preload</strong></div>
                        <Separator />
                        <MockIframe
                            hostId={HIDDEN_HOST_ID}
                            hidden={true}
                            transferTarget={transferTarget}
                            instanceId={meshController.state.sdkInstanceId}
                        />
                    </Card>

                    <Card title="Token Lifecycle">
                        <Progress value={tokenProgress} />
                        <div className="top-gap">
                            <div className="kv"><span>Active token</span><strong>{meshController.tokenLifecycle.activeToken?.linkToken ?? "—"}</strong></div>
                            <div className="kv"><span>Next session token</span><strong>{meshController.tokenLifecycle.nextSessionToken?.linkToken ?? "—"}</strong></div>
                            <div className="kv"><span>Token age</span><strong>{formatDuration(currentTokenAgeMs)}</strong></div>
                            <div className="kv"><span>Refresh threshold</span><strong>{formatDuration(TOKEN_REFRESH_AT_MS)}</strong></div>
                            <div className="kv"><span>Dialog hidden</span><strong>{dialog === "meshConnect" ? "No" : "Yes"}</strong></div>
                        </div>
                    </Card>
                </div>

                <div className="grid two-up">
                    <Card title="Failure Injection">
                        <label className="toggle"><input type="checkbox" checked={failInit} onChange={(e) => setFailInit(e.target.checked)} /> Mock init failure</label>
                        <label className="toggle"><input type="checkbox" checked={failToken} onChange={(e) => setFailToken(e.target.checked)} /> Mock token failure</label>
                        <label className="toggle"><input type="checkbox" checked={failRender} onChange={(e) => setFailRender(e.target.checked)} /> Mock render failure</label>
                    </Card>

                    <Card title="Logs & Monitoring">
                        <div className="button-row bottom-gap">
                            <Button secondary onClick={clearLogs}>Clear Logs</Button>
                        </div>
                        <div className="log-list">
                            {logs.map((item) => (
                                <div className="log-item" key={item.id}>
                                    <div className="row space-between">
                                        <strong>{item.type}</strong>
                                        <span className="muted">{item.time}</span>
                                    </div>
                                    {item.payload ? <pre>{JSON.stringify(item.payload, null, 2)}</pre> : null}
                                </div>
                            ))}
                        </div>
                    </Card>
                </div>
            </div>

            <Suspense fallback={null}>
                {ActiveDialog === LazyMeshDialog ? (
                    <LazyMeshDialog
                        isOpen={dialog === "meshConnect"}
                        onClose={closeDialog}
                        controller={meshController}
                        transferTarget={transferTarget}
                    />
                ) : null}
            </Suspense>

            <SwappedConnectDialog
                isOpen={dialog === "swappedConnect"}
                onClose={closeDialog}
                onComplete={() => {
                    meshController.emitProviderParityEvents("swapped", "deposit_success");
                    meshController.emitProviderParityEvents("swapped", "transfer_finished");
                    closeDialog();
                }}
            />
        </div>
    );
}
