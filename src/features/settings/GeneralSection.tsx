import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/base/buttons/button";
import { ipc } from "@/lib/ipc";
import { isWeb } from "@/lib/platform";
import { queueSettingsEdit } from "./settings-write";
import { Select, SelectItem } from "@/components/base/select/select";
import { Switch } from "@/components/base/switch/switch";
import {
  SettingsCard,
  SettingsRow,
  SettingsSectionLabel,
} from "@/components/application/settings/settings-rows";
import type { AppSettings } from "@/lib/ipc";
import { notificationAnchor, visibleNotifications } from "./settings-catalog";
import { AppearanceCard, SELECT_TRIGGER } from "./GeneralAppearance";
import { useGeneralSettings, type GeneralSettings } from "./useGeneralSettings";
import { PromptHistoryManager, PromptHistoryToggleRow } from "./PromptHistorySettings";
import { CompletionNotificationSettings } from "./CompletionNotificationSettings";
import { FileTreeHideIgnoredRow } from "./FileTreeHideIgnoredRow";

export { LANGUAGE_STORAGE_KEY } from "./useGeneralSettings";

type Behavior = GeneralSettings["behavior"];

function BehaviorSwitch({
  field, anchor = field, selected, onChange,
}: {
  field: keyof AppSettings;
  anchor?: string;
  selected: boolean;
  onChange: (value: boolean) => void;
}) {
  const { t } = useTranslation();
  const label = t(`settings.${field}`);
  return (
    <SettingsRow anchor={anchor} label={label} description={t(`settings.${field}Desc`)}>
      <Switch size="sm" aria-label={label} isSelected={selected} onChange={onChange} />
    </SettingsRow>
  );
}

function ReplyMarkdownDirectoryRow({ initialDirectory }: { initialDirectory?: string | null }) {
  const { t } = useTranslation();
  const [directory, setDirectory] = useState(initialDirectory ?? null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = t("settings.replyMarkdownDirectory");

  const choose = (reset: boolean) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    // Reopening General must wait for the picker to persist and invalidate the
    // settings cache. Cancellation returns the unchanged directory.
    void queueSettingsEdit(async () => {
      try {
        setDirectory(await ipc.chooseReplyMarkdownDirectory(label, reset));
        return true;
      } catch (e) {
        setError(String(e));
        return false;
      } finally {
        pending.current = false;
        setBusy(false);
      }
    });
  };

  return (
    <SettingsRow
      anchor="replyMarkdownDirectory"
      label={label}
      description={t("settings.replyMarkdownDirectoryDesc")}
    >
      <div className="flex max-w-[55%] shrink-0 flex-col items-end gap-1" aria-busy={busy}>
        <div className="flex max-w-full flex-wrap justify-end gap-1">
          <Button size="small" variant="secondary" disabled={busy} onClick={() => choose(false)}>
            {t("settings.replyMarkdownDirectoryChoose")}
          </Button>
          {directory && (
            <Button size="small" variant="ghost" disabled={busy} onClick={() => choose(true)}>
              {t("settings.replyMarkdownDirectoryReset")}
            </Button>
          )}
        </div>
        <span className="max-w-full truncate text-body-2-regular text-text-secondary" title={directory ?? undefined}>
          {directory ?? t("settings.replyMarkdownDirectoryDefault")}
        </span>
        {error !== null && (
          <p role="alert" className="wrap-anywhere text-body-2-regular text-text-error-primary">
            {t("settings.replyMarkdownDirectoryFailed", { error })}
          </p>
        )}
      </div>
    </SettingsRow>
  );
}

/** Behavior card: composer send shortcut, thinking auto-collapse, prompt
 *  history, hiding Git-ignored files in the file tree. */
function BehaviorCard({
  settings,
  onSendShortcutChange,
  onThinkingAutoCollapseChange,
  onThinkingDefaultCollapsedChange,
  onAlwaysShowReplyDetailsChange,
  onNotificationPrefChange,
}: { settings: AppSettings } & Behavior) {
  const { t } = useTranslation();
  return (
    <div className="flex w-full flex-col gap-2">
      <SettingsSectionLabel>{t("settings.behavior")}</SettingsSectionLabel>
      <SettingsCard>
        <SettingsRow anchor="sendShortcut" label={t("settings.sendShortcut")}>
          <Select
            aria-label={t("settings.sendShortcut")}
            selectedKey={settings.composerSendShortcut ?? "enter"}
            onSelectionChange={onSendShortcutChange}
            triggerClassName={SELECT_TRIGGER}
          >
            <SelectItem id="enter">{t("settings.sendShortcutEnter")}</SelectItem>
            {/* macOS sends with ⌘+Enter, other platforms Ctrl+Enter
                (composer-editable reads metaKey || ctrlKey). */}
            <SelectItem id="cmdEnter">
              {t(navigator.platform.includes("Mac")
                ? "settings.sendShortcutCmdEnter"
                : "settings.sendShortcutCmdEnterCtrl")}
            </SelectItem>
          </Select>
        </SettingsRow>

        <BehaviorSwitch
          field="thinkingDefaultCollapsed"
          selected={settings.thinkingDefaultCollapsed ?? false}
          onChange={onThinkingDefaultCollapsedChange}
        />
        <BehaviorSwitch
          field="thinkingAutoCollapse"
          selected={settings.thinkingAutoCollapse ?? true}
          onChange={onThinkingAutoCollapseChange}
        />
        <BehaviorSwitch
          field="alwaysShowReplyDetails"
          selected={settings.alwaysShowReplyDetails === true}
          onChange={onAlwaysShowReplyDetailsChange}
        />
        {!isWeb && <ReplyMarkdownDirectoryRow initialDirectory={settings.replyMarkdownDirectory} />}
        {visibleNotifications.map(({ field }) => {
          if (field !== "notificationsEnabled" && !(settings.notificationsEnabled ?? true)) return null;
          return (
            <BehaviorSwitch
              key={field}
              field={field}
              anchor={notificationAnchor(field)}
              selected={settings[field] ?? (field !== "notificationSoundEnabled")}
              onChange={(enabled) => onNotificationPrefChange({ [field]: enabled })}
            />
          );
        })}
        <PromptHistoryToggleRow />
        <FileTreeHideIgnoredRow />
      </SettingsCard>
    </div>
  );
}

/** General page: appearance (theme/language/thread limit) + behavior
 *  (composer send shortcut). */
export function GeneralSection() {
  const { t } = useTranslation();
  const { settings, error, appearance, behavior } = useGeneralSettings();
  return (
    <div className="flex w-full flex-col gap-6">
      {error && (
        <p role="alert" className="text-body-regular text-text-error-primary">
          {t("common.error")}: {error}
        </p>
      )}
      {!settings && !error && (
        <p className="text-body-regular text-text-tertiary">{t("common.loading")}</p>
      )}
      {settings && <AppearanceCard settings={settings} appearance={appearance} />}
      {settings && <BehaviorCard settings={settings} {...behavior} />}
      {settings && !isWeb && (
        <CompletionNotificationSettings settings={settings} onSave={behavior.onCompletionSave} />
      )}
      {settings && <PromptHistoryManager />}
    </div>
  );
}
