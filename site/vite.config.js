import { resolve } from "node:path";
import { defineConfig } from "vite";

const page = (p) => resolve(import.meta.dirname, p);

export default defineConfig({
  base: "./",
  build: {
    rollupOptions: {
      input: {
        main: page("index.html"),
        docs: page("docs/index.html"),
        install: page("install/index.html"),
        changelog: page("changelog/index.html"),
        demo: page("demo/index.html"),
      },
    },
  },
});
