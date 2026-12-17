// The page's own copy of the code (https://www.runapps.ai/sdk/agent-latest.js).
const loaded = () => {
  const g = globalThis.RunAppsAgent;
  if (!g) throw new Error("The RunApps agent harness is not loaded. Add <script src=\"https://www.runapps.ai/sdk/agent-latest.js\"></script> to the page's <head>, before your own scripts.");
  return g;
};

/** `name` of the script's global: itself when the script has run, else (a
 *  server render, a test) a stand-in that looks it up when it is used. */
export const pick = (name) => globalThis.RunAppsAgent?.[name] ?? new Proxy(function () {}, {
  get: (_, key) => loaded()[name][key],
  has: (target, key) => key in target || key in loaded()[name],
  apply: (_, self, args) => Reflect.apply(loaded()[name], self, args),
  construct: (_, args, target) => Reflect.construct(loaded()[name], args, typeof target === "function" && target.prototype !== loaded()[name].prototype ? target : loaded()[name]),
});
