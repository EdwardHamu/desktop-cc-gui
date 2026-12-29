/** Pi desktop tool contract, not a plugin API grant. No approve/policy action
 * is exposed. A pending result is a proposal, never a successful deployment. */
export type StudioDevelopmentRequest =
  | { action: "catalog" }
  | { action: "inspect" | "logs" | "history" | "open"; id: string }
  /** After applied publish/rollback, use the returned revision unless verified is true.
   * Omit revision only to check the current app, not a particular release. */
  | { action: "verify"; id: string; revision?: string }
  | { action: "create"; spec: StudioSpec; summary?: string; draftId?: string }
  | { action: "update"; spec: StudioSpec; revision: string; summary?: string; draftId?: string }
  | { action: "validate" | "preview" | "test" | "diff" | "publish"; draftId: string }
  | { action: "enable" | "disable" | "uninstall"; id: string; revision: string }
  | { action: "rollback"; id: string; revision: string; versionId?: string };

/** Non-executable plugin document accepted by the desktop Studio. This is not
 * a JS manifest: all rendering, storage and agent access belong to the host. */
export interface StudioSpec {
  id: string;
  name: string;
  description: string;
  view: "table" | "cards" | "board";
  fields: StudioField[];
  tools: ("list" | "add")[];
}

export interface StudioField {
  key: string;
  label: string;
  /** Omit for plain text. A board groups by the first field with options. */
  options?: string[];
}
