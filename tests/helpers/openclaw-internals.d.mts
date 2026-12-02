// Types for ./openclaw-internals.mjs (plain JavaScript, so a separate node process can import it).

export interface InstalledOpenClaw {
  readonly dir: string
  readonly version: string
}

export interface OpenClawInternal {
  /** The OpenClaw source files that define it, newest first (a release may have split it out). */
  readonly sources: readonly string[]
  /** The public `openclaw/plugin-sdk/<subpath>` tried first. */
  readonly sdk?: string
  /** The first release the harness needs it on. */
  readonly from?: string
  /** The first release the harness no longer needs it on. */
  readonly before?: string
}

export type OpenClawInternalName =
  | 'materializeBundleMcpToolsForRun'
  | 'toToolDefinitions'
  | 'createAgentSession'
  | 'SessionManager'
  | 'SettingsManager'
  | 'ModelRegistry'
  | 'AuthStorage'
  | 'DefaultResourceLoader'
  | 'guardSessionManager'
  | 'createToolSearchCatalogRef'
  | 'applyToolSearchCatalog'
  | 'createToolSearchTools'
  | 'ToolSearchRuntime'
  | 'resolveToolSearchConfig'
  | 'setRuntimeConfigSnapshot'
  | 'readRecentSessionMessagesWithStatsAsync'

export declare const OPENCLAW_INTERNALS: Readonly<Record<OpenClawInternalName, OpenClawInternal>>

export declare function versionAtLeast(a: string, b: string): boolean

export declare function openclawInternalsNeeded(version: string): OpenClawInternalName[]

export declare class OpenClawInternalMissing extends Error {
  readonly internal: OpenClawInternalName
  readonly openclawVersion: string
}

export declare function loadOpenClawInternal<T>(openclaw: InstalledOpenClaw, name: OpenClawInternalName): Promise<T>
