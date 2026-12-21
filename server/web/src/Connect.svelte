<script lang="ts">
// Approving an app that asked to connect (the phone backup): it gets an app password of its own,
// which ends 90 days after its last use. See "Connecting an app" in spec/files.md.
import { get, Icon, post } from "@allod/web-ui";

let { code, navigate }: { code: string; navigate: (to: string) => void } = $props();

let name = $state<string | null>(null);
let error = $state("");
let answered = $state<"approved" | "denied" | null>(null);

$effect(() => {
  get<{ name: string }>(`/api/connect/${encodeURIComponent(code)}`).then(
    (r) => (name = r.name),
    (e) => (error = (e as Error).message),
  );
});

async function answer(approve: boolean) {
  error = "";
  try {
    await post(`/api/connect/${encodeURIComponent(code)}`, { approve });
    answered = approve ? "approved" : "denied";
  } catch (e) {
    error = (e as Error).message;
  }
}
</script>

<section class="connect">
  <h1 class="title">Connect an app</h1>
  {#if answered === "approved"}
    <p><Icon name="check" size={18} /> <strong>{name}</strong> is connected. You can close this tab.</p>
    <p class="muted">
      It stops working 90 days after it was last used, or when you revoke it under your name → Devices and apps.
    </p>
  {:else if answered === "denied"}
    <p><strong>{name}</strong> was not connected.</p>
  {:else if error}
    <p class="error-box">{error}</p>
  {:else if name}
    <p><strong>{name}</strong> asks to send files to your places and to ask Photos what it has.</p>
    <p class="code">{code}</p>
    <p class="muted">
      Only allow it if you just started this in that app and it shows the same code. It gets an app password of its own:
      no access to your account password, revoked under Devices and apps, and it ends 90 days after its last use.
    </p>
    <div class="actions">
      <button class="btn" onclick={() => answer(true)}>Allow</button>
      <button class="btn ghost" onclick={() => answer(false)}>Don't allow</button>
    </div>
  {/if}
  <p><a href="/" onclick={(e) => { e.preventDefault(); navigate("/"); }}>Go to Allod</a></p>
</section>

<style>
  .connect {
    max-width: 520px;
    margin: 40px auto;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .code {
    font-family: var(--mono);
    font-size: 28px;
    letter-spacing: 0.08em;
    margin: 0;
  }
  .muted {
    color: var(--muted);
    font-size: 14px;
  }
  .actions {
    display: flex;
    gap: 8px;
  }
  p {
    margin: 0;
  }
</style>
