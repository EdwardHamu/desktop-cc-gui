import { useState } from "react";
import { useTranslation } from "react-i18next";
import Columns2 from "lucide-react/dist/esm/icons/columns-2";
import { Button } from "@/components/base/buttons/button";
import { dismissCenterSurfaces } from "@/features/chat/center-surfaces";
import { useChatStore } from "@/features/chat/store";
import { sessionTitle } from "@/lib/session-title";
import { usePluginHubStore, type WebChatBinding } from "../hub/store";
import { localPi, matchesWorkspace, piAvailable } from "./web-chat";

type PageTarget = Omit<WebChatBinding, "sessionId" | "sessionTitle">;

export function WebSessionPicker({ page, disabled, onStart }: {
  page: PageTarget;
  disabled: boolean;
  onStart: () => void;
}) {
  const { t } = useTranslation();
  const sessions = useChatStore(s => s.sessions);
  const available = useChatStore(s => piAvailable(s.engines));
  const [chosen, setChosen] = useState(() => {
    const { active } = useChatStore.getState();
    return active?.engine === "pi" && active.workspacePath === page.workspacePath ? active.sessionId ?? "" : "";
  });
  const [failed, setFailed] = useState(false);
  const options = sessions.filter(session => localPi(session, page.workspacePath));
  const selected = options.find(session => session.sessionId === chosen);
  const fallback = t("chat.untitledSession");

  function start() {
    if (disabled || !selected) return;
    const chat = useChatStore.getState();
    const meta = chat.sessions.find(s => s.sessionId === chosen && localPi(s, page.workspacePath));
    if (!meta || !matchesWorkspace(page, chat.workspaces) || !piAvailable(chat.engines)) {
      setFailed(true);
      return;
    }
    onStart();
    dismissCenterSurfaces();
    // selectSession activates synchronously, before history I/O. Never follow
    // a late history promise back into a tab the user has already left.
    void chat.selectSession("pi", chosen, page.workspacePath);
    usePluginHubStore.setState({
      webChat: { ...page, sessionId: chosen, sessionTitle: sessionTitle(meta, fallback) },
    });
  }

  if (!available || !options.length) {
    return <span className="text-caption-1-regular text-text-secondary">
      {t(available ? "webChat.empty" : "webChat.unavailable")}
    </span>;
  }
  return (
    <>
      <select
        aria-label={t("webChat.session")} disabled={disabled}
        className="h-7 min-w-0 max-w-full flex-1 truncate rounded-lg border border-separator-border bg-background-primary-default px-2 text-body-2-regular focus-visible:ring-2 focus-visible:ring-border-focus-ring"
        value={selected?.sessionId ?? ""}
        onChange={event => { setChosen(event.target.value); setFailed(false); }}
      >
        <option disabled value="">{t("webChat.session")}</option>
        {options.map(session => (
          <option key={session.sessionId} value={session.sessionId}>
            {sessionTitle(session, fallback)} · {session.sessionId.slice(-8)}
          </option>
        ))}
      </select>
      <Button size="xs" variant="secondary" leadingIcon={Columns2}
        disabled={disabled || !selected} onClick={start}>
        {t("webChat.start")}
      </Button>
      {failed && <span role="alert" className="text-text-error-primary">{t("webChat.changed")}</span>}
    </>
  );
}
