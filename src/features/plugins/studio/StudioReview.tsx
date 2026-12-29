import { useTranslation } from "react-i18next";
import ShieldCheck from "lucide-react/dist/esm/icons/shield-check";
import { Button } from "@/components/base/buttons/button";
import { ModalShell } from "@/components/dialogs";
import type { StudioApp, StudioSpec } from "./api";

export interface Review {
  action: "apply" | "rollback" | "enable" | "uninstall";
  current?: StudioApp;
  spec: StudioSpec;
}

export function Permissions({ spec }: { spec: StudioSpec }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center gap-2 text-body-2-regular">
      <ShieldCheck aria-hidden className="size-4" />
      <span className="font-medium">{t("pluginsStudio.permissions")}</span>
      {spec.tools.length === 0 && <span className="text-text-secondary">{t("pluginsStudio.noTools")}</span>}
      {spec.tools.map((tool) => (
        <span key={tool} className="rounded-md bg-text-primary/5 px-2 py-1">
          {t(`pluginsStudio.${tool}Tool`)} <code>({tool})</code>
        </span>
      ))}
    </div>
  );
}

export function StudioReview({ review, workspacePath, stale, onCancel, onConfirm }: {
  review: Review;
  workspacePath: string;
  stale: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  const { action, current, spec } = review;
  const title = t(`pluginsStudio.${action}`);
  const previous = current?.spec;
  const keys = ["name", "description", "view", "fields", "tools"] as const;
  const changes = keys.filter((key) => JSON.stringify(previous?.[key]) !== JSON.stringify(spec[key]));
  return (
    <ModalShell
      label={title}
      onClose={onCancel}
      className="flex max-h-[calc(100dvh-48px)] w-[640px] max-w-[calc(100vw-32px)] flex-col"
      dialogClassName="flex min-h-0 flex-col gap-3 text-body-2-regular text-text-primary"
    >
      <div className="wrap-anywhere">
        <h2 className="text-body-medium">{title} · <bdi>{spec.name}</bdi></h2>
        <div className="mt-1 text-text-secondary"><bdi>{workspacePath}</bdi> · <code>{spec.id}</code></div>
      </div>
      <div className="min-h-0 space-y-3 overflow-auto">
        {action === "uninstall" ? (
          <p className="text-text-error-primary">{t("pluginsStudio.uninstallWarning")}</p>
        ) : (
          <>
            <p>{t("pluginsStudio.scope")}</p>
            <Permissions spec={spec} />
            {!previous || action === "enable" ? (
              <div>
                <h3 className="mb-1 font-medium">{t(previous ? "pluginsStudio.after" : "pluginsStudio.newApp")}</h3>
                <pre className="rounded-lg bg-text-primary/5 p-3 whitespace-pre-wrap wrap-anywhere">
                  {JSON.stringify(spec, null, 2)}
                </pre>
              </div>
            ) : changes.length === 0 ? (
              <p>{t("pluginsStudio.sameSpec")}</p>
            ) : (
              <table className="w-full table-fixed text-left">
                <thead>
                  <tr>
                    <th scope="col" className="p-2 font-medium">{t("pluginsStudio.before")}</th>
                    <th scope="col" className="p-2 font-medium">{t("pluginsStudio.after")}</th>
                  </tr>
                </thead>
                <tbody>
                  {changes.map((key) => (
                    <tr key={key} className="border-t border-text-primary/10 align-top">
                      {[previous, spec].map((source, index) => (
                        <td key={index} className="p-2 even:bg-text-primary/5">
                          <code className="text-text-secondary">{key}</code>
                          <pre className="whitespace-pre-wrap wrap-anywhere">{JSON.stringify(source[key], null, 2)}</pre>
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </div>
      {stale && <p role="alert" className="text-text-error-primary">{t("pluginsStudio.studio_conflict")}</p>}
      <div className="flex justify-end gap-2">
        <Button variant="secondary" size="small" onClick={onCancel}>{t("common.cancel")}</Button>
        <Button size="small" disabled={stale} onClick={onConfirm}>{title}</Button>
      </div>
    </ModalShell>
  );
}
