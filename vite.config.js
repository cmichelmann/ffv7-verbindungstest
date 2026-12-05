import { defineConfig } from 'vite';

// relative Pfade: die Seite liegt bei GitHub Pages in einem Unterordner (…github.io/ffv7-verbindungstest/)
export default defineConfig({
  base: './',
  server: { port: 5180 },
  preview: { port: 5181 },
});
