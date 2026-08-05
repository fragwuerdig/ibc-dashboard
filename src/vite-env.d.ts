/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Base URL for the indexer API. Empty means same-origin. */
  readonly VITE_API_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
