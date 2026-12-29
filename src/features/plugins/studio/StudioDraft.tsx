import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import Columns3 from "lucide-react/dist/esm/icons/columns-3";
import LayoutGrid from "lucide-react/dist/esm/icons/layout-grid";
import Table2 from "lucide-react/dist/esm/icons/table-2";
import { Button } from "@/components/base/buttons/button";
import { TextArea } from "@/components/base/input/textarea";
import { ModalShell } from "@/components/dialogs";
import { studioRequest, type StudioApp, type StudioRow, type StudioSpec } from "./api";
import { Permissions, type Review } from "./StudioReview";
import { StudioRows } from "./StudioRows";
import { errorKey } from "./use-studio-apps";

export function useWorkspaceDraft(workspacePath: string) {
  const key = `ccgui.studio.draft.v1:${workspacePath}`;
  const [{ text, unsaved }, setDraft] = useState(() => {
    try {
      return { text: localStorage.getItem(key) ?? "", unsaved: false };
    } catch {
      return { text: "", unsaved: true };
    }
  });
  const [incoming, setIncoming] = useState<string | null>(null);

  function change(next: string) {
    try {
      localStorage.setItem(key, next);
      setDraft({ text: next, unsaved: false });
    } catch {
      setDraft({ text: next, unsaved: true });
    }
  }
  function offer(next: string) {
    if (text.trim() && text !== next) setIncoming(next);
    else change(next);
  }
  return { text, unsaved, change, offer, incoming, setIncoming };
}

type Draft = ReturnType<typeof useWorkspaceDraft>;

export function ReplaceDraft({ draft }: { draft: Draft }) {
  const { t } = useTranslation();
  const close = () => draft.setIncoming(null);
  const incoming = draft.incoming;
  if (incoming === null) return null;
  return (
    <ModalShell onClose={close} label={t("pluginsStudio.replace")} className="w-[480px] max-w-[90vw]">
      <p className="text-body-medium text-text-primary">{t("pluginsStudio.replaceHint")}</p>
      <pre className="my-3 max-h-[45vh] overflow-auto rounded-lg bg-text-primary/5 p-3 text-body-2-regular whitespace-pre-wrap text-text-secondary wrap-anywhere">
        {incoming}
      </pre>
      <div className="flex justify-end gap-2">
        <Button size="small" variant="secondary" onClick={close}>{t("pluginsStudio.keep")}</Button>
        <Button size="small" onClick={() => { draft.change(incoming); close(); }}>{t("pluginsStudio.replace")}</Button>
      </div>
    </ModalShell>
  );
}

const templates = [
  { id: "tasks", view: "board", icon: Columns3 },
  { id: "notes", view: "cards", icon: LayoutGrid },
  { id: "issues", view: "table", icon: Table2 },
] as const;

function compatible(spec: StudioSpec, current: StudioSpec) {
  return current.fields.length === spec.fields.length && spec.fields.every(({ key, options }) =>
    current.fields.some((field) => key === field.key && JSON.stringify(field.options) === JSON.stringify(options)),
  );
}

export function SampleRows({ spec, preview }: { spec: StudioSpec; preview?: StudioRow[] }) {
  const { t } = useTranslation();
  const rows: StudioRow[] = preview ?? [1, 2, 3].map((number) => ({
    id: String(number),
    values: Object.fromEntries(spec.fields.map(({ key, options }) => [
      key,
      options ? options[(number - 1) % options.length] : t("pluginsStudio.example", { number }),
    ])),
  }));
  return <StudioRows spec={spec} rows={rows} />;
}

function Preview({ spec }: { spec: StudioSpec }) {
  return (
    <>
      <div className="wrap-anywhere">
        <h3 className="text-body-medium">{spec.name} <code className="text-text-secondary">{spec.id}</code></h3>
        <p className="whitespace-pre-wrap text-text-secondary">{spec.description}</p>
      </div>
      <SampleRows spec={spec} />
      <Permissions spec={spec} />
    </>
  );
}

export function StudioDraft({ workspacePath, draft, apps, busy, onReview }: {
  workspacePath: string;
  draft: Draft;
  apps: StudioApp[];
  busy: boolean;
  onReview: (review: Review) => void;
}) {
  const { t } = useTranslation();
  const [spec, setSpec] = useState<StudioSpec | null>(null);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const version = useRef(0);
  useEffect(() => {
    setSpec(null);
    setChecking(false);
    setError("");
    return () => { version.current++; };
  }, [draft.text]);

  function loadTemplate({ id, view }: typeof templates[number]) {
    const template: StudioSpec = {
      id,
      view,
      name: t(`pluginsStudio.${id}`),
      description: "",
      fields: [
        { key: "title", label: t("pluginsStudio.title") },
        view === "cards"
          ? { key: "details", label: t("pluginsStudio.details") }
          : {
              key: "status",
              label: t("pluginsStudio.status"),
              options: [t("pluginsStudio.todo"), t("pluginsStudio.doing"), t("pluginsStudio.done")],
            },
      ],
      tools: [],
    };
    draft.offer(JSON.stringify(template, null, 2));
  }

  async function check() {
    const token = ++version.current;
    setSpec(null);
    setError("");
    let parsed: unknown;
    try {
      parsed = JSON.parse(draft.text);
    } catch {
      setError("pluginsStudio.invalidJson");
      return;
    }
    setChecking(true);
    try {
      const normalized = await studioRequest<StudioSpec>(workspacePath, { action: "check", spec: parsed });
      if (version.current === token) setSpec(normalized);
    } catch (reason) {
      if (version.current === token) setError(errorKey(reason));
    } finally {
      if (version.current === token) setChecking(false);
    }
  }

  const current = apps.find((app) => app.spec.id === spec?.id);
  const incompatible = spec && current && !compatible(spec, current.spec);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-1 text-text-secondary">{t("pluginsStudio.templates")}</span>
        {templates.map((template) => (
          <Button
            key={template.id}
            variant="secondary"
            size="small"
            leadingIcon={template.icon}
            onClick={() => loadTemplate(template)}
          >
            {t(`pluginsStudio.${template.id}`)}
          </Button>
        ))}
      </div>
      <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,22rem),1fr))] gap-5">
        <div className="min-w-0 space-y-3">
          <TextArea
            label={t("pluginsStudio.draft")}
            mono
            spellCheck={false}
            value={draft.text}
            onChange={draft.change}
            fieldClassName="bg-text-primary/5"
            rows={16}
            hint={t("pluginsStudio.draftHint")}
          />
          {error && <p role="alert" className="text-text-error-primary">{t(error)}</p>}
          <Button size="small" onClick={check} disabled={checking}>
            {t(checking ? "pluginsStudio.checking" : "pluginsStudio.check")}
          </Button>
        </div>
        <div className="min-w-0 space-y-3">
          <h2 className="text-body-medium">{t("pluginsStudio.preview")}</h2>
          {spec ? (
            <>
              <Preview spec={spec} />
              {incompatible ? (
                <p role="alert" className="text-text-error-primary">{t("pluginsStudio.studio_incompatible_fields")}</p>
              ) : (
                <Button size="small" disabled={busy} onClick={() => onReview({ action: "apply", current, spec })}>
                  {t("pluginsStudio.review")}
                </Button>
              )}
            </>
          ) : (
            <p className="rounded-xl border border-dashed border-text-primary/15 p-5 text-text-secondary">
              {t("pluginsStudio.placeholder")}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
