const KiB = 1024;
const MiB = 1024 * KiB;

export const PLUGIN_SCHEMA = "magnet-stream.search-plugin/1";
export const LIST_SCHEMA = "magnet-stream.search-list/1";
export const RESULTS_SCHEMA = "magnet-stream.search-results/1";

export const MAX_MANIFEST_BYTES = 64 * KiB;
export const MAX_LIST_BYTES = 256 * KiB;
export const MAX_RESULTS_BYTES = 2 * MiB;
export const MAX_RESOLVED_BYTES = 16 * MiB;

export const DOCUMENT_TIMEOUT_S = 10;
/** The browser may be asking for permission to reach this computer meanwhile. */
export const OWN_COMPUTER_DOCUMENT_TIMEOUT_S = 60;
export const SEARCH_TIMEOUT_S = 15;
export const RESOLVE_TIMEOUT_S = 20;

export const MAX_LISTED_PLUGINS = 100;
export const MAX_INSTALLED_PLUGINS = 20;
export const MAX_RESULTS_PER_PAGE = 200;
export const MAX_ROWS = 1000;

/** Lengths count Unicode characters, not UTF-16 units. */
export const MAX_NAME_LENGTH = 60;
export const MAX_VERSION_LENGTH = 32;
export const MAX_DESCRIPTION_LENGTH = 300;
export const MAX_QUERY_LENGTH = 200;
export const MAX_TITLE_LENGTH = 512;
export const MAX_NEXT_LENGTH = 512;
export const MAX_REF_LENGTH = 1024;
