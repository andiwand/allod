<script lang="ts">
import { bytes, get, Icon, put } from "@allod/web-ui";

interface Info {
  dataDir: string;
  configDir: string;
  disk: { total: number; free: number };
  tools: Record<string, boolean>;
}

let info: Info | undefined = $state();
let version = $state("");
let roots: string[] = $state([]);
let draft = $state("");
let saved = $state(false);
let autoTags = $state(false);
let error = $state("");

async function load() {
  try {
    info = await get<Info>("/api/admin/server");
    version = (await get<{ version: string }>("/api/version")).version;
    const settings = await get<{ importRoots: string[]; autoTags: boolean }>("/api/admin/settings");
    roots = settings.importRoots;
    autoTags = settings.autoTags;
    draft = roots.join("\n");
  } catch (e) {
    error = (e as Error).message;
  }
}
load();

async function save() {
  error = "";
  saved = false;
  try {
    roots = (
      await put<{ importRoots: string[] }>("/api/admin/settings", {
        importRoots: draft.split("\n"),
      })
    ).importRoots;
    draft = roots.join("\n");
    saved = true;
  } catch (e) {
    error = (e as Error).message;
  }
}

async function setAutoTags(box: HTMLInputElement) {
  error = "";
  try {
    autoTags = (await put<{ autoTags: boolean }>("/api/admin/settings", { autoTags: box.checked }))
      .autoTags;
  } catch (e) {
    error = (e as Error).message;
  }
  // The box shows what the server has, also when saving failed.
  box.checked = autoTags;
}

const TOOLS: Record<string, string> = {
  ffmpeg: "ffmpeg — video previews",
  heifConvert: "heif-convert — iPhone photos (HEIC)",
  sips: "sips — HEIC on macOS",
};
</script>

{#if error}<p class="error-box">{error}</p>{/if}
{#if info}
  {@const used = info.disk.total - info.disk.free}
  <div class="grid">
    <section class="card box">
      <h3><Icon name="server" size={18} /> Storage</h3>
      <p class="big">{bytes(info.disk.free)} <small>free of {bytes(info.disk.total)}</small></p>
      <div class="bar"><i style:width="{info.disk.total ? (used / info.disk.total) * 100 : 0}%"></i></div>
      <dl>
        <dt>Data</dt><dd><code>{info.dataDir}</code></dd>
        <dt>Accounts and settings</dt><dd><code>{info.configDir}</code></dd>
        <dt>Version</dt><dd>{version}</dd>
      </dl>
    </section>

    <section class="card box">
      <h3><Icon name="image" size={18} /> Previews</h3>
      <p class="muted">Allod makes thumbnails itself. These helpers cover the formats it can't read alone.</p>
      <ul class="tools">
        {#each Object.entries(info.tools) as [tool, ok] (tool)}
          <li><span class="chip" class:good={ok} class:warn={!ok}>{ok ? "ready" : "missing"}</span> {TOOLS[tool] ?? tool}</li>
        {/each}
      </ul>
    </section>

    <section class="card box">
      <h3><Icon name="tag" size={18} /> Tags and search</h3>
      <p class="muted">
        A model on this server looks at new photos: it tags them (people, animals, landscapes, food, documents, memes
        and more) and makes them searchable by what is in them ("a dog on the beach"). Where it isn't sure of a tag,
        it asks under Photos → Needs you. The model (about 150 MB) is downloaded once from Hugging Face; your photos
        never leave the server.
      </p>
      <label class="check"><input type="checkbox" checked={autoTags} onchange={(e) => setAutoTags(e.currentTarget)} /> Look at new photos after each import</label>
    </section>

    <section class="card box wide">
      <h3><Icon name="folder" size={18} /> Import folders</h3>
      <p class="muted">Folders on the server that admins can import from without uploading, one per line. With Docker, mount them into the container (for example <code>/import</code>).</p>
      <textarea class="input area" bind:value={draft} oninput={() => (saved = false)} rows="4" placeholder="/import" aria-label="Import folders"></textarea>
      <div class="row">
        <button class="btn" onclick={save}>Save</button>
        {#if saved}<span class="ok"><Icon name="check" size={16} /> Saved</span>{/if}
      </div>
    </section>
  </div>
{/if}

<style>
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(340px, 100%), 1fr));
    gap: 14px;
  }
  .box {
    padding: 20px;
    display: grid;
    gap: 12px;
    align-content: start;
  }
  .wide {
    grid-column: 1 / -1;
  }
  h3 {
    display: flex;
    align-items: center;
    gap: 8px;
    font: 600 15px var(--body);
  }
  .big {
    margin: 0;
    font: 500 30px/1.1 var(--display);
  }
  .big small,
  .muted {
    color: var(--muted);
    font: 400 14px var(--body);
    margin: 0;
  }
  dl {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 6px 14px;
    margin: 6px 0 0;
    font-size: 14px;
  }
  dt {
    color: var(--muted);
  }
  dd {
    margin: 0;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .tools {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 8px;
  }
  .area {
    height: auto;
    padding: 10px 12px;
    font-family: var(--mono);
    font-size: 13px;
    resize: vertical;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .ok {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--good);
  }
</style>
