/// <reference types="vite/client" />
import "@allod/web-ui/tokens.css";
import { mount } from "svelte";
import App from "./App.svelte";
import PublicShare from "./PublicShare.svelte";

// A share link (/s/<token>) opens on its own, without an account; everything else is the app.
const shared = location.pathname.startsWith("/s/");
mount(shared ? PublicShare : App, {
  target: document.getElementById("app") as HTMLElement,
});

// Installable, with the app's own files kept on the device (see sw.js). Not while developing, and
// not for a share link: whoever opens one gets nothing kept (and on the port for the internet,
// the app's own pages aren't there to keep).
if ("serviceWorker" in navigator && import.meta.env.PROD && !shared) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}
