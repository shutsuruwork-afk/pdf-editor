import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// GitHub Pages では /pdf-editor/ 配下に置かれるため、配信先のパスを外から渡す。
export default defineConfig({ base: process.env.BASE_PATH ?? "/", plugins: [react()] });
