// Installing the web app on a device: the browser's own prompt where there is one (Chrome,
// Edge, Android), the steps on an iPhone or iPad, nothing once it runs installed.

interface InstallPrompt extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

class Install {
  /** The browser's prompt, kept until the user asks for it. */
  private event: InstallPrompt | undefined = $state();
  installed = $state(false);

  constructor() {
    if (typeof window === "undefined") return;
    this.installed =
      window.matchMedia("(display-mode: standalone)").matches ||
      (navigator as Navigator & { standalone?: boolean }).standalone === true;
    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      this.event = e as InstallPrompt;
    });
    window.addEventListener("appinstalled", () => {
      this.installed = true;
      this.event = undefined;
    });
  }

  /** "prompt": the browser can install it; "ios": Share → Add to Home Screen; else nothing. */
  get way(): "prompt" | "ios" | undefined {
    if (this.installed) return undefined;
    if (this.event) return "prompt";
    return /iphone|ipad|ipod/i.test(navigator.userAgent) ? "ios" : undefined;
  }

  async prompt(): Promise<void> {
    const event = this.event;
    if (!event) return;
    this.event = undefined;
    await event.prompt();
    if ((await event.userChoice).outcome === "accepted") this.installed = true;
  }
}

export const install = new Install();
