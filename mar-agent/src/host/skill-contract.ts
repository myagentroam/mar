/** Leave bounded room for Host-generated frontmatter on a full 64 KiB source file. */
export const HOST_CATALOG_SKILL_MAX_BYTES = 65 * 1024;

/** Execution-only, revisioned file guidance. The Host owns layout and discovery text. */
export interface HostSkillCatalog {
  readonly source: string;
  readonly revision: string;
  readonly files: readonly {
    name: string;
    path: string;
    boundary: string;
    displayPath?: string;
    description?: string;
    requiredTools?: readonly string[];
    loader?: string;
    excludeSamples?: readonly string[];
  }[];
  describe(input: {
    skills: ReadonlyMap<string, string>;
    tools: ReadonlyMap<string, string>;
  }): string;
}

export interface HostSkill {
  readonly name: string;
  readonly description: string;
  readonly requiredTools: readonly string[];
  load(): Promise<string>;
}
