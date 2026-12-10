import { build } from "esbuild";
import { createPluginBundlerPresets } from "@paperclipai/plugin-sdk/bundlers";

const { esbuild } = createPluginBundlerPresets({ uiEntry: "src/ui/index.tsx" });
await Promise.all([
  build(esbuild.manifest),
  build(esbuild.worker),
  build({ ...esbuild.ui, entryNames: "index", loader: { ".css": "text" } }),
]);
