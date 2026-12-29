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

export interface DevDraft {
  draftId: string;
  id: string;
  spec: StudioSpec;
  revision: string | null;
  summary: string;
  preview: StudioRow[];
}

export interface DevProposal extends Omit<DevDraft, "draftId"> {
  proposalId: string;
  action: "publish" | "rollback" | "enable" | "disable" | "uninstall";
}

export interface DevState {
  mode: "manual" | "smart" | "auto";
  enabled: boolean;
  forceVerification?: boolean;
  drafts: DevDraft[];
  pending: DevProposal[];
}

export interface DevVersion {
  versionId: string;
  spec: StudioSpec;
  summary: string;
  createdAt: number;
}

export interface DevReceipt {
  status: "pending" | "applied" | "rejected" | "draft" | "verified" | "preview" | "open";
  action: string;
  id: string;
  revision: string | null;
  proposalId?: string;
  draftId?: string;
  spec?: StudioSpec;
  preview?: StudioRow[];
  summary?: string;
  enabled?: boolean;
  checks?: string[];
  verified?: boolean;
}

export function studioRequest<T>(workspacePath: string, request: Record<string, unknown>): Promise<T> {
  if (isWeb) return Promise.reject(new Error("STUDIO_DESKTOP_ONLY"));
  return invoke<T>("studio_request", { workspacePath, request });
}
