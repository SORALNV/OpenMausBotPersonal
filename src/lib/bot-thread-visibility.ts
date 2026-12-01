/** True in a Personal build, where each bot shows one conversation instead of its thread tree. */
export function personalSingleThread(): boolean {
  return import.meta.env.VITE_OMB_PERSONAL === "1";
}

export function botThreadsShown(configured: boolean): boolean {
  return !personalSingleThread() && configured;
}
