// A small router on the History API: the server answers every path with the app.

class Route {
  path = $state(location.pathname);
  search = $state(location.search);

  constructor() {
    addEventListener("popstate", () => this.sync());
  }

  private sync() {
    this.path = location.pathname;
    this.search = location.search;
  }

  go = (to: string, replace = false) => {
    if (to === location.pathname + location.search) return;
    if (replace) history.replaceState(null, "", to);
    else history.pushState(null, "", to);
    this.sync();
    if (!replace) window.scrollTo({ top: 0 });
  };

  get parts(): string[] {
    return this.path.split("/").filter(Boolean).map(decodeURIComponent);
  }

  get params(): URLSearchParams {
    return new URLSearchParams(this.search);
  }
}

export const route = new Route();
