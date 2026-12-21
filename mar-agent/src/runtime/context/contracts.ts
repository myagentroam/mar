export interface EnvironmentContextState {
  platform: string;
  architecture?: string;
  shell?: { readonly name: string; readonly path: string };
  guaranteedCommands?: Readonly<Record<string, string>>;
  workspace: string;
  currentDate?: string;
  timezone?: string;
}

/** Leave bounded room for Host-generated frontmatter on a full 64 KiB source file. */
export const HOST_CATALOG_SKILL_MAX_BYTES = 65 * 1024;
