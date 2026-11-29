<script lang="ts">
import type { Snippet } from "svelte";

let {
  mark,
  title,
  children,
  actions,
}: { mark?: string; title: string; children?: Snippet; actions?: Snippet } = $props();
</script>

<div class="empty">
  {#if mark}<img src={mark} alt="" width="72" height="72" />{/if}
  <h2>{title}</h2>
  {#if children}<p>{@render children()}</p>{/if}
  {#if actions}<div class="actions">{@render actions()}</div>{/if}
</div>

<style>
  .empty {
    display: grid;
    justify-items: center;
    text-align: center;
    gap: 12px;
    padding: clamp(48px, 12vh, 120px) 24px;
    max-width: 460px;
    margin: 0 auto;
  }
  img {
    filter: drop-shadow(0 14px 18px rgb(60 30 10 / 0.2));
    margin-bottom: 8px;
    transform: rotate(-6deg);
  }
  h2 {
    font: 500 26px/1.15 var(--display);
  }
  p {
    margin: 0;
    color: var(--muted);
  }
  .actions {
    display: flex;
    gap: 10px;
    margin-top: 8px;
  }
</style>
