import type { StudioSpec } from "@ccgui/plugin-sdk";
import { invoke, isWeb } from "@/lib/transport";

export type { StudioSpec, StudioField } from "@ccgui/plugin-sdk";

export interface StudioRow {
  id: string;
  values: Record<string, string>;
}

export interface StudioApp {
  spec: StudioSpec;
  revision: string;
  enabled: boolean;
  previous: StudioSpec | null;
  rows: StudioRow[];
  logs: string[];
}

export function studioRequest<T>(workspacePath: string, request: Record<string, unknown>): Promise<T> {
  if (isWeb) return Promise.reject(new Error("STUDIO_DESKTOP_ONLY"));
  return invoke<T>("studio_request", { workspacePath, request });
}
