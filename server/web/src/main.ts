/// <reference types="vite/client" />
import "@allod/web-ui/tokens.css";
import { mount } from "svelte";
import App from "./App.svelte";

mount(App, { target: document.getElementById("app") as HTMLElement });

// Installable, with the app's own files kept on the device (see sw.js). Not while developing.
if ("serviceWorker" in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}
