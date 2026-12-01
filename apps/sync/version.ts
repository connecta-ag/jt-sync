// The bundle build replaces these two names with literals; under tsx they stay undefined.
declare const __JT_SYNC_COMMIT__: string | undefined;
declare const __JT_SYNC_BUILT_AT__: string | undefined;
export const version = {
  commit: typeof __JT_SYNC_COMMIT__ === 'string' ? __JT_SYNC_COMMIT__ : 'dev',
  builtAt: typeof __JT_SYNC_BUILT_AT__ === 'string' ? __JT_SYNC_BUILT_AT__ : null
};
