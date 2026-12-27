/** Public projection for the local download window. Excludes the actual file path. */
export interface Entry {
  id: number;
  name: string;
  state: 'progressing' | 'interrupted' | 'cancelled' | 'completed';
  received: number;
  total: number;
}

/** Only anonymous feedback crosses into the remote workbench. */
export interface DownloadStatus {
  active: boolean;
  failed: boolean;
  event?: 'start' | 'completed';
}
