import { defineConfig } from "vite";
import fs from "node:fs";
import path from "node:path";

function copyExtensionManifest() {
  return {
    name: "copy-extension-manifest",
    closeBundle() {
      const manifestPath = path.resolve(__dirname, "src/manifest.json");
      const outManifestPath = path.resolve(__dirname, "dist/manifest.json");

      if (!fs.existsSync(manifestPath)) return;

      const raw = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));

      if (raw.background?.service_worker) {
        raw.background.service_worker = "service-worker.js";
      }
      if (raw.action?.default_popup) {
        raw.action.default_popup = "src/vision/tracker-page.html";
      }
      if (Array.isArray(raw.content_scripts)) {
        for (const cs of raw.content_scripts) {
          if (Array.isArray(cs.js)) {
            cs.js = cs.js.map((entry: string) =>
              entry.includes("content.ts") ? "content.js" : entry
            );
          }
        }
      }

      fs.mkdirSync(path.dirname(outManifestPath), { recursive: true });
      fs.writeFileSync(outManifestPath, JSON.stringify(raw, null, 2));
    },
  };
}

export default defineConfig({
  publicDir: "public",
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        tracker: path.resolve(__dirname, "src/vision/tracker-page.html"),
        "service-worker": path.resolve(__dirname, "src/background/service-worker.ts"),
        content: path.resolve(__dirname, "src/overlay/content.ts"),
      },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
  plugins: [copyExtensionManifest()],
});