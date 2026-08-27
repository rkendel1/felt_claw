import { PLUGIN_INSTALL_ERROR_CODE } from "./install.js";

export function isUnavailableNpmTarget(result: {
  ok: false;
  code?: string;
  error: string;
}): boolean {
  return (
    result.code === PLUGIN_INSTALL_ERROR_CODE.NPM_PACKAGE_NOT_FOUND ||
    /\b(ETARGET|notarget)\b|No matching version found|Package not found on npm:|dist-tag|tag .*not found/i.test(
      result.error,
    )
  );
}
