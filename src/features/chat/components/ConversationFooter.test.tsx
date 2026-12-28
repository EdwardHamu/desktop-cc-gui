import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { ipc, type PiCompactionSnapshot } from "@/lib/ipc";
import type { AutoCompactControlSettings } from "@/components/application/agent-limits/agent-limits-card";
import { useChatStore } from "../store";
import { sessionKey } from "../store/persistence";
import { EMPTY_SESSION } from "../store/stream";
import {
  setAutoCompactEnabled,
  setAutoCompactThreshold,
} from "../auto-compact-context";
import { ConversationFooter } from "./ConversationFooter";

vi.mock("@/lib/ipc", () => ({
  ipc: {
    piCompactionRead: vi.fn(),
    piCompactionWrite: vi.fn(),
    sendMessage: vi.fn(async () => ({ runId: "run-1", sessionId: null })),
    interruptSession: vi.fn(async () => true),
    rememberSessionModel: vi.fn(async () => {}),
    rememberSessionEffort: vi.fn(async () => {}),
    listSessions: vi.fn(async () => []),
    listArchivedSessions: vi.fn(async () => []),
    listPlanReviews: vi.fn(async () => []),
    archiveSession: vi.fn(async () => {}),
    restoreSession: vi.fn(async () => {}),
    loadSessionPage: vi.fn(async () => ({ messages: [], nextBefore: null, subagentHistory: [] })),
    loadRemoteSessionPage: vi.fn(async () => ({ messages: [], nextBefore: null, subagentHistory: [] })),
    deleteSession: vi.fn(async () => {}),
    deleteRemoteSession: vi.fn(async () => {}),
    getAppSettings: vi.fn(async () => ({})),
    updateAppSettings: vi.fn(async () => {}),
    rescanSessions: vi.fn(async () => {}),
  },
}));
vi.mock("@/lib/transport", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/transport")>(), isWeb: false,
}));
vi.mock("@/lib/events", () => ({
  listenEngineEvents: vi.fn(async () => () => {}),
  listenSessionsChanged: vi.fn(async () => () => {}),
  listenComputerUseEscape: vi.fn(async () => () => {}),
}));
// The footer's heavy children are irrelevant here; only its compaction
// orchestration and the props handed to StatusBar are under test.
const composerProps = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
const statusBarProps = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock("@/components/application/ai-chat/ai-chat-composer", () => ({
  Composer: (props: Record<string, unknown>) => {
    composerProps.current = props;
    return props.cliMenu ?? null;
  },
  StatusBar: (props: Record<string, unknown>) => {
    statusBarProps.current = props;
    return null;
  },
}));
vi.mock("@/components/application/ai-chat/message-queue", () => ({
  MessageQueue: () => null,
}));
vi.mock("@/features/plugins/boundary/composer-slot-extras", () => ({
  ComposerSlotExtras: () => null,
}));
vi.mock("./RunStatusStrip", () => ({ RunStatusStrip: () => null }));
vi.mock("./QuestionDock", () => ({
  QuestionDock: () => null,
  usePendingQuestion: () => null,
}));
vi.mock("./PlanReviewDock", () => ({
  PlanReviewDock: () => null,
  usePendingPlanReview: () => null,
}));
vi.mock("./use-composer-file-drop", () => ({
  useComposerFileDrop: () => ({ dropRef: { current: null }, isDragOver: false }),
}));

const WS = "/tmp/ws";
const TAB_A = { engine: "claude", sessionId: "s-a", workspacePath: WS };
const TAB_B = { engine: "claude", sessionId: "s-b", workspacePath: WS };
const KEY_A = sessionKey(TAB_A.engine, TAB_A.sessionId, TAB_A.workspacePath);
const KEY_B = sessionKey(TAB_B.engine, TAB_B.sessionId, TAB_B.workspacePath);

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const originalCompactContext = useChatStore.getState().compactContext;

function footerProps() {
  return {
    active: TAB_A,
    workspaces: [],
    queue: [],
    onRemoveQueued: () => {},
    onMoveQueued: () => {},
    onSendQueuedNow: () => {},
    imageError: null,
    branchError: null,
    onDismissImageError: () => {},
    onDismissBranchError: () => {},
    images: [],
    previews: {},
    onRemoveImage: () => {},
    draft: "",
    onDraftChange: () => {},
    onSubmit: () => {},
    sendShortcut: "enter",
    onStop: () => {},
    streaming: false,
    noEnabledEngines: false,
    composerInputRef: { current: null },
    addMenu: null,
    cliMenu: null,
    permissionMenu: null,
    supportsImages: false,
    onPasteImages: () => {},
    sessionUsage: { input: 90 },
    contextMax: 100,
    branch: undefined,
    branches: undefined,
    branchRepoName: undefined,
    onBranchSelect: () => {},
    startNewChat: () => {},
  };
}

beforeEach(async () => {
  localStorage.clear();
  await i18n.changeLanguage("zh");
  useChatStore.setState({
    openTabs: [TAB_A, TAB_B],
    active: TAB_A,
    bySession: {
      [KEY_A]: { ...EMPTY_SESSION },
      [TAB_B.engine + "/" + TAB_B.sessionId]: { ...EMPTY_SESSION },
    },
    streamingByKey: {},
    sessions: [],
    compactContext: originalCompactContext,
  });
  // Arm threshold auto-compaction for session A only.
  setAutoCompactEnabled(KEY_A, true);
  setAutoCompactThreshold(KEY_A, 50);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  useChatStore.setState({ compactContext: originalCompactContext });
  vi.restoreAllMocks();
});

describe("Pi 原生压缩", () => {
  const tab = { ...TAB_A, engine: "pi" };
  const key = "pi/s-a";
  const snapshot: PiCompactionSnapshot = {
    enabled: true, reserveTokens: 16384, model: "p/a", revision: "v1",
    enabledScope: "global", reserveScope: "global",
  };
  const controls = () => statusBarProps.current!.autoCompact as AutoCompactControlSettings;
  const render = async (model = "p/a", remote = false) => {
    const piCatalog = { authoritative: true, remote, models: [
      { id: "p/a", provider: "p", contextWindow: 128000 },
      { id: "p/b", provider: "p", contextWindow: 256000 },
    ] };
    await act(async () => root.render(
      <ConversationFooter {...footerProps()} active={tab} piModel={model} piCatalog={piCatalog} />,
    ));
  };
  beforeEach(() => {
    vi.mocked(ipc.piCompactionRead).mockReset().mockResolvedValue(snapshot);
    vi.mocked(ipc.piCompactionWrite).mockReset();
    useChatStore.setState({ active: tab, openTabs: [tab], bySession: { [key]: { ...EMPTY_SESSION } } });
    setAutoCompactEnabled(key, true);
    setAutoCompactThreshold(key, 10);
  });

  it("ignores the session threshold and never sends a continuation after a manual request", async () => {
    const compact = vi.fn(async () => {});
    const send = vi.spyOn(useChatStore.getState(), "send");
    useChatStore.setState({ compactContext: compact });
    await render();
    expect(compact).not.toHaveBeenCalled();
    await act(async () => { (statusBarProps.current!.onCompactContext as () => void)(); });
    expect(compact).toHaveBeenCalledExactlyOnceWith(key, { trigger: "manual" });
    expect(send).not.toHaveBeenCalled();
  });

  it("converts using only the selected model window and sends a revisioned single-field patch", async () => {
    await render();
    expect(ipc.piCompactionRead).toHaveBeenCalledWith(WS, "p/a");
    expect(controls()).toMatchObject({ native: true, enabled: true, threshold: 87.2 });
    const toggle = statusBarProps.current!.onAutoCompactEnabledChange as (v: boolean) => void;
    vi.mocked(ipc.piCompactionWrite).mockResolvedValueOnce({ ...snapshot, enabled: false, revision: "v2" });
    await act(async () => { toggle(false); toggle(false); });
    expect(ipc.piCompactionWrite).toHaveBeenCalledExactlyOnceWith(WS, "p/a", "v1", { enabled: false });
    expect(controls().enabled).toBe(false);
    const change = statusBarProps.current!.onAutoCompactThresholdChange as (v: number) => void;
    vi.mocked(ipc.piCompactionWrite).mockResolvedValueOnce({ ...snapshot, reserveTokens: 12352 });
    await act(async () => { change(87.2); change(90.35); });
    expect(ipc.piCompactionWrite).toHaveBeenCalledTimes(2);
    expect(ipc.piCompactionWrite).toHaveBeenLastCalledWith(WS, "p/a", "v2", { reserveTokens: 12352 });
    expect(controls().threshold).toBe(90.35);
  });

  it("discards stale reads and respects project-controlled fields", async () => {
    const old = Promise.withResolvers<PiCompactionSnapshot>();
    vi.mocked(ipc.piCompactionRead).mockReturnValueOnce(old.promise).mockResolvedValueOnce({
      ...snapshot, model: "p/b", enabledScope: "project", reserveScope: "projectModel",
    });
    await render();
    await render("p/b");
    await act(async () => { old.resolve(snapshot); });
    expect(controls()).toMatchObject({ threshold: 93.6, thresholdDisabled: true, enabledDisabled: true });
    (statusBarProps.current!.onAutoCompactEnabledChange as (v: boolean) => void)(false);
    (statusBarProps.current!.onAutoCompactThresholdChange as (v: number) => void)(95);
    expect(ipc.piCompactionWrite).not.toHaveBeenCalled();
  });

  it("does not use the gauge fallback or write a guessed threshold, and skips remote IPC", async () => {
    vi.mocked(ipc.piCompactionRead).mockResolvedValueOnce({ ...snapshot, model: "p/other" });
    await render("p/other");
    expect(controls()).toMatchObject({ enabled: true, thresholdUnknown: true });
    (statusBarProps.current!.onAutoCompactThresholdChange as (v: number) => void)(50);
    expect(ipc.piCompactionWrite).not.toHaveBeenCalled();
    await render("p/a", true);
    expect(controls().unavailable).toBe(true);
    expect(ipc.piCompactionRead).toHaveBeenCalledTimes(1);
  });

  it("does not substitute a default model when an alias lacks a provider", async () => {
    await render("alias");
    expect(ipc.piCompactionRead).toHaveBeenCalledWith(WS, null);
    expect(controls()).toMatchObject({ enabled: true, thresholdUnknown: true });
  });

  it("reloads after switching away and back during a write", async () => {
    const write = Promise.withResolvers<PiCompactionSnapshot>();
    vi.mocked(ipc.piCompactionWrite).mockReturnValueOnce(write.promise);
    await render();
    await act(async () => { (statusBarProps.current!.onAutoCompactEnabledChange as (v: boolean) => void)(false); });
    await render("p/b");
    await render();
    const saved = { ...snapshot, enabled: false, revision: "new" };
    vi.mocked(ipc.piCompactionRead).mockResolvedValueOnce(saved);
    await act(async () => { write.resolve(saved); });
    expect(controls()).toMatchObject({ enabled: false, unavailable: false, threshold: 87.2 });
    expect(ipc.piCompactionRead).toHaveBeenLastCalledWith(WS, "p/a");
  });

  it("never reports a conflicting save as committed and re-reads on open", async () => {
    vi.mocked(ipc.piCompactionRead).mockRejectedValueOnce(new Error("private path"));
    await render();
    expect(controls().error).toBe(i18n.t("chat.piCompactReadFailed"));
    await act(async () => { controls().onOpen?.(); });
    vi.mocked(ipc.piCompactionWrite).mockRejectedValueOnce(new Error("revision"));
    await act(async () => { (statusBarProps.current!.onAutoCompactEnabledChange as (v: boolean) => void)(false); });
    expect(controls()).toMatchObject({ unavailable: true, error: i18n.t("chat.piCompactWriteFailed") });
    await act(async () => { controls().onOpen?.(); });
    expect(controls()).toMatchObject({ unavailable: false, enabled: true });
  });
});

describe("ConversationFooter 自动压缩续接", () => {
  it("压缩进行中关掉标签页后不发送续接消息，也不落到当前活动会话", async () => {
    // Hold the compaction turn open so the tab can be closed in between.
    const deferred = Promise.withResolvers<void>();
    const compactSpy = vi.fn(() => deferred.promise);
    useChatStore.setState({ compactContext: compactSpy as never });
    const sendSpy = vi.spyOn(useChatStore.getState(), "send");

    await act(async () => {
      root.render(<ConversationFooter {...footerProps()} />);
    });
    expect(compactSpy).toHaveBeenCalledWith(KEY_A, { trigger: "threshold" });

    // The user closes session A's tab while /compact is still running; the
    // store falls back to tab B as the active conversation.
    await act(async () => {
      useChatStore.getState().closeTab(TAB_A.engine, TAB_A.sessionId, TAB_A.workspacePath);
    });
    expect(useChatStore.getState().openTabs.some((t) => t.sessionId === "s-a")).toBe(false);
    expect(useChatStore.getState().active?.sessionId).toBe("s-b");

    await act(async () => {
      deferred.resolve();
      await deferred.promise;
    });

    expect(sendSpy).not.toHaveBeenCalled();
    expect(ipc.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ prompt: i18n.t("chat.autoCompactResume") }),
    );
  });
});

describe("ConversationFooter 压缩状态按会话隔离", () => {
  it("A 压缩进行中切到 B：B 的压缩按钮可用，切回 A 仍显示压缩中", async () => {
    const deferredA = Promise.withResolvers<void>();
    const compactSpy = vi.fn((key: string) =>
      key === KEY_A ? deferredA.promise : Promise.resolve(),
    );
    useChatStore.setState({ compactContext: compactSpy as never });

    // Session A crosses its armed threshold on mount; hold that run open.
    await act(async () => {
      root.render(<ConversationFooter {...footerProps()} />);
    });
    expect(compactSpy).toHaveBeenCalledWith(KEY_A, { trigger: "threshold" });
    expect(statusBarProps.current?.compacting).toBe(true);
    expect(statusBarProps.current?.canCompact).toBe(false);

    // Same pane switches to B: the footer is reused, not remounted.
    await act(async () => {
      root.render(<ConversationFooter {...footerProps()} active={TAB_B} />);
    });
    expect(statusBarProps.current?.compacting).toBe(false);
    expect(statusBarProps.current?.canCompact).toBe(true);

    await act(async () => {
      (statusBarProps.current?.onCompactContext as () => void)();
    });
    expect(compactSpy).toHaveBeenCalledWith(KEY_B, { trigger: "manual" });

    // Back on A: its run is still in flight.
    await act(async () => {
      root.render(<ConversationFooter {...footerProps()} />);
    });
    expect(statusBarProps.current?.compacting).toBe(true);
    expect(statusBarProps.current?.canCompact).toBe(false);

    await act(async () => {
      deferredA.resolve();
      await deferredA.promise;
    });
    expect(statusBarProps.current?.compacting).toBe(false);
  });

  it("A 压缩进行中切到 B：B 越过自己的阈值仍会自动压缩", async () => {
    const deferredA = Promise.withResolvers<void>();
    const compactSpy = vi.fn((key: string) =>
      key === KEY_A ? deferredA.promise : Promise.resolve(),
    );
    useChatStore.setState({ compactContext: compactSpy as never });
    setAutoCompactEnabled(KEY_B, true);
    setAutoCompactThreshold(KEY_B, 50);

    await act(async () => {
      root.render(<ConversationFooter {...footerProps()} />);
    });
    expect(compactSpy).toHaveBeenCalledWith(KEY_A, { trigger: "threshold" });

    await act(async () => {
      root.render(<ConversationFooter {...footerProps()} active={TAB_B} />);
    });
    expect(compactSpy).toHaveBeenCalledWith(KEY_B, { trigger: "threshold" });

    await act(async () => {
      deferredA.resolve();
      await deferredA.promise;
    });
  });
});

describe("ConversationFooter 状态栏文件夹显示", () => {
  const ws = (id: string, path: string) => ({
    id,
    path,
    name: path.split("/").pop() ?? path,
    lastOpenedAt: null,
    sortOrder: null,
    groupId: null,
  });

  beforeEach(() => {
    statusBarProps.current = null;
    // These tests render with the armed threshold from the outer beforeEach;
    // neutralize compaction so it can't fire async noise mid-assertion.
    useChatStore.setState({ compactContext: vi.fn(async () => {}) as never });
  });

  it("仅为当前格已登记且启用的本机 Pi 显示目标模式", async () => {
    const engines = useChatStore.getState().engines;
    const pi = { id: "pi", available: true, enabled: true, supportsImages: true, permissions: [] };
    async function render(workspacePath: string, remote = false, engine = "pi") {
      const workspaces = [{ ...ws("a", WS), meta: remote ? { wsl: {} } : undefined }];
      await act(async () => root.render(
        <ConversationFooter {...footerProps()} active={{ ...TAB_A, engine, workspacePath }} workspaces={workspaces} />,
      ));
      return container.textContent?.includes(i18n.t("chat.piRuntime.goalMode"));
    }
    try {
      useChatStore.setState({ engines: [pi] });
      expect(await render(WS)).toBe(true);
      expect(await render(WS, true)).toBe(false);
      expect(await render(WS, false, "omp")).toBe(false);
      expect(await render("/not-registered")).toBe(false);
      await act(async () => useChatStore.setState({ engines: [{ ...pi, enabled: false }] }));
      expect(await render(WS)).toBe(false);
    } finally {
      await act(async () => useChatStore.setState({ engines }));
    }
  });

  it("只向已启用的本地 agy 会话提供快照入口，传递当前格的运行状态", async () => {
    const engines = useChatStore.getState().engines;
    const agy = { id: "agy", available: true, enabled: true, supportsImages: true, permissions: [] };
    const render = async (engine: string, remote = false, workspacePath = WS) => {
      const workspaces = [{ ...ws("a", workspacePath), meta: remote ? { wsl: {} } : undefined }];
      await act(async () => {
        root.render(
          <ConversationFooter {...footerProps()} active={{ ...TAB_A, engine, workspacePath }} workspaces={workspaces} streaming />,
        );
      });
      return statusBarProps.current!.contextExtra;
    };
    try {
      useChatStore.setState({ engines: [agy] });
      expect(await render("agy")).toMatchObject({
        props: { workspacePath: WS, sessionId: TAB_A.sessionId, running: true },
      });
      expect(statusBarProps.current!.contextLabel).toBe(i18n.t("chat.agyUsage.estimatedContext"));
      expect(await render("agy", true)).toBeUndefined();
      expect(await render("agy", false, "//?/UNC/wsl.localhost/Ubuntu/ws")).toBeUndefined();
      expect(await render("agy", false, "//wsl$/Ubuntu/ws")).toBeUndefined();
      expect(await render("claude")).toBeUndefined();
      await act(async () => useChatStore.setState({ engines: [{ ...agy, enabled: false }] }));
      expect(await render("agy")).toBeUndefined();
    } finally {
      await act(async () => useChatStore.setState({ engines }));
    }
  });

  it("agy 同一会话只按所属工作区读取，断开保留末值，图片沿用引擎能力", async () => {
    const engines = useChatStore.getState().engines;
    const agy = { id: "agy", available: true, enabled: true, supportsImages: true, permissions: [] };
    const active = { ...TAB_A, engine: "agy" };
    const key = "agy/s-a";
    const agyUsage = { runId: "acp", workspacePath: WS, tier: "Pro", used: 17614, size: 1048576, seq: {} };
    const paste = vi.fn();
    const render = async (streaming: boolean, workspacePath = WS, supportsImages = true) => {
      await act(async () => {
        root.render(<ConversationFooter {...footerProps()} active={{ ...active, workspacePath }}
          streaming={streaming} workspaces={[ws("a", workspacePath)]}
          supportsImages={supportsImages} onPasteImages={paste} />);
      });
    };
    try {
      useChatStore.setState({ engines: [agy], bySession: { [key]: { ...EMPTY_SESSION, agyUsage } } });
      await render(true);
      expect(statusBarProps.current).toMatchObject({
        usagePct: 1.68, contextMax: 1048576, customContext: true,
        contextLabel: i18n.t("chat.agyUsage.liveContext"), canCompact: false,
      });
      expect(composerProps.current?.onPasteImages).toBe(paste);
      await render(false, WS, false);
      expect(composerProps.current?.onPasteImages).toBeUndefined();
      expect(statusBarProps.current).toMatchObject({
        usagePct: 1.68, contextLabel: i18n.t("chat.agyUsage.lastContext"), canCompact: true,
      });
      expect(statusBarProps.current?.onRefreshUsage).toBeUndefined();
      await render(false, "/other");
      expect(statusBarProps.current?.usagePct).toBeNull();
      expect(statusBarProps.current?.contextExtra).toMatchObject({ props: { reading: undefined } });
    } finally {
      await act(async () => useChatStore.setState({ engines }));
    }
  });

  it("agy 只有 ACP 读数触发阈值，压缩后用量升高不重复触发", async () => {
    const engines = useChatStore.getState().engines;
    const agy = { id: "agy", available: true, enabled: true, supportsImages: true, permissions: [] };
    const active = { ...TAB_A, engine: "agy" };
    const key = "agy/s-a";
    const compact = vi.fn(async () => {});
    const report = async (used: number) => {
      const agyUsage = { runId: "turn", workspacePath: WS, seq: {}, used, size: 100 };
      await act(async () => useChatStore.setState({ bySession: { [key]: { ...EMPTY_SESSION, agyUsage } } }));
    };
    try {
      setAutoCompactEnabled(key, true);
      setAutoCompactThreshold(key, 80);
      useChatStore.setState({ engines: [agy], compactContext: compact });
      await act(async () => {
        root.render(<ConversationFooter {...footerProps()} active={active} workspaces={[ws("a", WS)]} />);
      });
      expect(statusBarProps.current?.usagePct).toBe(90);
      expect(compact).not.toHaveBeenCalled();
      await report(85);
      expect(compact).toHaveBeenCalledWith(key, { trigger: "threshold" });
      await report(96);
      expect(compact).toHaveBeenCalledTimes(1);
      await report(50);
      await report(90);
      expect(compact).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => useChatStore.setState({ engines }));
    }
  });

  it("文件夹列表与当前项优先显示工作区别名，未设别名回退到文件夹名", async () => {
    const workspaces = [ws("w1", "/tmp/alpha"), ws("w2", WS)];
    useChatStore.setState({
      workspaces,
      workspaceAliases: { w2: "我的项目" },
      archivedWorkspaces: [],
    });

    await act(async () => {
      root.render(<ConversationFooter {...footerProps()} workspaces={workspaces} />);
    });

    const props = statusBarProps.current!;
    // w1 has no alias → folder basename; w2 (the active workspace) → alias.
    expect(props.folders).toEqual(["alpha", "我的项目"]);
    expect(props.selectedFolder).toBe("我的项目");
  });

  it("重名工作区按下标选择目标，不会字符串匹配到第一个同名项", async () => {
    const startNewChat = vi.fn();
    const workspaces = [ws("w1", "/tmp/one/app"), ws("w2", "/tmp/two/app")];
    useChatStore.setState({ workspaces, workspaceAliases: {}, archivedWorkspaces: [] });

    await act(async () => {
      root.render(
        <ConversationFooter {...footerProps()} workspaces={workspaces} startNewChat={startNewChat} />,
      );
    });

    const props = statusBarProps.current!;
    expect(props.folders).toEqual(["app", "app"]);
    act(() => {
      (props.onFolderSelect as (index: number) => void)(1);
    });
    expect(startNewChat).toHaveBeenCalledWith("/tmp/two/app");
  });
});
