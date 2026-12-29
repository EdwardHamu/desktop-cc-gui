import { useState } from "react";
import { useTranslation } from "react-i18next";
import Plus from "lucide-react/dist/esm/icons/plus";
import Trash2 from "lucide-react/dist/esm/icons/trash-2";
import { Button } from "@/components/base/buttons/button";
import { Input } from "@/components/base/input/input";
import { Select, SelectItem } from "@/components/base/select/select";
import type { StudioApp, StudioRow, StudioSpec } from "./api";
import type { StudioWrite } from "./use-studio-apps";

interface RowProps {
  spec: StudioSpec;
  rows: StudioRow[];
  busy?: boolean;
  onRemove?: (id: string) => void;
}

export function StudioRows({ spec, rows, busy, onRemove }: RowProps) {
  const { t } = useTranslation();
  const remove = (row: StudioRow) => onRemove && (
    <Button
      iconOnly
      size="xs"
      variant="ghost"
      leadingIcon={Trash2}
      aria-label={t("pluginsStudio.remove")}
      title={t("pluginsStudio.remove")}
      disabled={busy}
      onClick={() => onRemove(row.id)}
    />
  );

  if (rows.length === 0 && spec.view !== "board") {
    return <p className="py-6 text-center text-text-tertiary">{t("pluginsStudio.empty")}</p>;
  }
  if (spec.view === "table") {
    return (
      <div className="max-h-[55vh] overflow-auto rounded-xl border border-text-primary/10">
        <table className="w-full text-left text-body-2-regular">
          <thead className="bg-text-primary/5 text-text-secondary">
            <tr>
              {spec.fields.map((field) => (
                <th key={field.key} scope="col" className="min-w-28 max-w-72 p-3 font-medium wrap-anywhere">
                  {field.label}
                </th>
              ))}
              {onRemove && <th aria-label={t("pluginsStudio.remove")} />}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className="border-t border-text-primary/10 hover:bg-text-primary/5">
                {spec.fields.map((field) => (
                  <td key={field.key} className="max-w-72 px-3 py-2 whitespace-pre-wrap wrap-anywhere">
                    {row.values[field.key]}
                  </td>
                ))}
                {onRemove && <td className="w-10 p-1">{remove(row)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  const card = (row: StudioRow) => (
    <article key={row.id} className="flex items-start gap-1 rounded-xl border border-text-primary/10 bg-text-primary/5 p-3">
      <dl className="min-w-0 flex-1 space-y-2 wrap-anywhere">
        {spec.fields.map((field) => (
          <div key={field.key}>
            <dt className="text-caption-1-regular text-text-tertiary">{field.label}</dt>
            <dd className="whitespace-pre-wrap">{row.values[field.key]}</dd>
          </div>
        ))}
      </dl>
      {remove(row)}
    </article>
  );

  const group = spec.fields.find((field) => field.options);
  if (spec.view === "board" && group?.options) {
    return (
      <div className="flex items-start gap-3 overflow-x-auto pb-2">
        {group.options.map((option) => {
          const column = rows.filter((row) => row.values[group.key] === option);
          return (
            <section key={option} className="min-w-48 flex-1 space-y-2 rounded-xl bg-text-primary/5 p-2">
              <h4 className="flex justify-between gap-2 px-1 py-1 font-medium wrap-anywhere">
                {option}
                <span className="text-text-secondary tabular-nums">{column.length}</span>
              </h4>
              {column.map(card)}
            </section>
          );
        })}
      </div>
    );
  }
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,13rem),1fr))] gap-3">
      {rows.map(card)}
    </div>
  );
}

export function AppRows({ app, busy, save }: {
  app: StudioApp;
  busy: boolean;
  save: (request: StudioWrite) => Promise<StudioApp | undefined>;
}) {
  const { t } = useTranslation();
  const [values, setValues] = useState<Record<string, string>>({});
  const [invalid, setInvalid] = useState(false);
  const identity = { id: app.spec.id, revision: app.revision };

  const add = async () => {
    if (busy || !app.enabled) return;
    const trimmed = Object.fromEntries(app.spec.fields.map(({ key }) => [key, (values[key] ?? "").trim()]));
    if (Object.values(trimmed).some((value) => !value || [...value].length > 1000)) {
      setInvalid(true);
      return;
    }
    const updated = await save({ action: "add", ...identity, values: trimmed });
    if (updated) setValues({});
  };

  return (
    <>
      <h3 className="text-body-medium">{t("pluginsStudio.rows")} · {app.rows.length}</h3>
      {app.enabled && (
        <form className="flex flex-wrap items-end gap-3" onSubmit={(event) => {
          event.preventDefault();
          void add();
        }}>
          {app.spec.fields.map(({ key, label, options }) => {
            const change = (value: string) => {
              setInvalid(false);
              setValues((old) => ({ ...old, [key]: value }));
            };
            return options ? (
              <div key={key} className="flex min-w-0 flex-[1_1_10rem] flex-col gap-1">
                <span className="text-body-2-medium wrap-anywhere">{label}</span>
                <Select
                  aria-label={label}
                  size="sm"
                  isDisabled={busy}
                  placeholder={t("pluginsStudio.choose")}
                  selectedKey={values[key] ?? null}
                  onSelectionChange={(option) => change(String(option ?? ""))}
                >
                  {options.map((option) => (
                    <SelectItem key={option} id={option} textValue={option}>
                      <span className="wrap-anywhere">{option}</span>
                    </SelectItem>
                  ))}
                </Select>
              </div>
            ) : (
              <Input
                key={key}
                size="small"
                className="min-w-0 flex-[1_1_10rem] wrap-anywhere"
                label={label}
                value={values[key] ?? ""}
                onChange={change}
                isDisabled={busy}
              />
            );
          })}
          <Button type="submit" size="small" leadingIcon={Plus} disabled={busy}>
            {t("pluginsStudio.add")}
          </Button>
          {invalid && <p role="alert" className="w-full text-text-error-primary">{t("pluginsStudio.studio_invalid_values")}</p>}
        </form>
      )}
      <StudioRows
        spec={app.spec}
        rows={app.rows}
        busy={busy}
        onRemove={app.enabled ? (rowId) => void save({ action: "remove", ...identity, rowId }) : undefined}
      />
    </>
  );
}
