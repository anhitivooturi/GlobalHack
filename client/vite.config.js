import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "0.0.0.0",
    allowedHosts: [
      "mothball-bolt-deflation.ngrok-free.dev"
    ],
    proxy: {
      "/context": "http://127.0.0.1:3000",
      "/demo": "http://127.0.0.1:3000",
      "/health": "http://127.0.0.1:3000",
      "/location": "http://127.0.0.1:3000",
      "/status": "http://127.0.0.1:3000",
      "/trigger": "http://127.0.0.1:3000",
      "/webhook": "http://127.0.0.1:3000",
      "/synthesize": "http://127.0.0.1:3000"
    }
  }
});
