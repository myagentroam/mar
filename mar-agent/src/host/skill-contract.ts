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
    /** Associate a visible Skill with its exact rendered line in the returned text. */
    skillRow?: (name: string, row: string) => void;
  }): string;
}

export interface HostSkill {
  /** Bind pending reads to this revision. Delivered snapshots change only on explicit reload. */
  readonly revision?: string;
  readonly name: string;
  readonly description: string;
  readonly requiredTools: readonly string[];
  load(): Promise<string>;
}
