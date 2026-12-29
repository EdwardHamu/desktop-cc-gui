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
