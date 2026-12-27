import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/base/buttons/button";
import { ModalShell } from "@/components/dialogs";
import { isVideoWallpaper, wallpaperUrl } from "@/features/theme/workspaceWallpaper";

export function WallpaperLinkDialog({
  initial,
  onApply,
  onClose,
}: {
  initial: string;
  onApply: (url: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(initial);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<"invalid" | "failed" | null>(null);

  const failed = () => {
    setPending(null);
    setError("failed");
  };

  useEffect(() => {
    if (!pending) return;
    const timeout = window.setTimeout(failed, 20000);
    return () => window.clearTimeout(timeout);
  }, [pending]);

  return (
    <ModalShell
      label={t("settings.wallpaperLink")}
      onClose={onClose}
      className="w-[440px] max-w-[calc(100vw-32px)]"
    >
      <form
        className="flex flex-col gap-3"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (pending) return;
          const url = wallpaperUrl(draft.trim());
          if (!url) {
            setError("invalid");
            return;
          }
          setError(null);
          setPending(url.href);
        }}
      >
        <label className="flex flex-col gap-2 text-body-medium text-text-primary">
          {t("settings.wallpaperLink")}
          <input
            autoFocus
            type="url"
            autoComplete="off"
            spellCheck={false}
            placeholder="https://example.com/wallpaper.jpg"
            className="h-9 rounded-lg border border-border-button-default bg-transparent px-2 text-body-regular focus-visible:ring-2 focus-visible:ring-border-focus-ring"
            value={draft}
            disabled={!!pending}
            aria-invalid={!!error}
            onChange={(event) => {
              setDraft(event.target.value);
              setError(null);
            }}
          />
        </label>
        <p className="text-body-2-regular text-text-secondary">{t("settings.wallpaperLinkHint")}</p>
        {error && (
          <p role="alert" className="text-body-2-regular text-text-primary">
            {t(error === "invalid" ? "settings.wallpaperInvalidLink" : "settings.wallpaperLinkFailed")}
          </p>
        )}
        {/* Only probe on submit. A viewable source need not support canvas access. */}
        {pending && (isVideoWallpaper(pending) ? (
          <video
            hidden
            muted
            preload="auto"
            src={pending}
            onError={failed}
            onLoadedData={(event) => event.currentTarget.videoWidth ? onApply(pending) : failed()}
          />
        ) : (
          <img hidden alt="" referrerPolicy="no-referrer" src={pending} onError={failed} onLoad={() => onApply(pending)} />
        ))}
        <div className="flex justify-end gap-2">
          <Button type="button" size="small" variant="secondary" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" size="small" variant="primary" disabled={!!pending}>
            {pending ? t("common.loading") : t("settings.wallpaperApply")}
          </Button>
        </div>
      </form>
    </ModalShell>
  );
}
