// Types for pages that use the global without an import:
//   /// <reference types="@runappsai/agent/global" />
import type * as core from "./index.js";
import type * as ui from "./ui.js";

declare global {
  var RunAppsAgent: typeof core & typeof ui;
}
