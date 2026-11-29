<script lang="ts">
import type { Snippet } from "svelte";
import Icon from "./Icon.svelte";

let {
  open = $bindable(false),
  title,
  width = 480,
  children,
  actions,
}: {
  open?: boolean;
  title: string;
  width?: number;
  children: Snippet;
  actions?: Snippet;
} = $props();

let dialog: HTMLDialogElement | undefined = $state();

$effect(() => {
  if (!dialog) return;
  if (open && !dialog.open) {
    dialog.showModal();
    // What asks for it (and shows), else straight into the first field, if there is one.
    const asked = dialog.querySelector<HTMLElement>(".body [data-autofocus]");
    (asked?.offsetParent
      ? asked
      : dialog.querySelector<HTMLElement>(".body :is(input:not([type=hidden]), select, textarea)")
    )?.focus();
  }
  if (!open && dialog.open) dialog.close();
});
</script>

<dialog
  bind:this={dialog}
  style:--w="{width}px"
  onclose={() => (open = false)}
  onclick={(e) => {
    if (e.target === dialog) open = false;
  }}
>
  {#if open}
    <div class="box">
      <header>
        <h2>{title}</h2>
        <button class="icon-btn" type="button" aria-label="Close" onclick={() => (open = false)}>
          <Icon name="close" />
        </button>
      </header>
      <div class="body">{@render children()}</div>
      {#if actions}<footer>{@render actions()}</footer>{/if}
    </div>
  {/if}
</dialog>

<style>
  dialog {
    padding: 0;
    border: 0;
    background: transparent;
    width: min(var(--w), calc(100vw - 32px));
    max-height: calc(100dvh - 48px);
    overflow: visible;
    color: inherit;
  }
  dialog::backdrop {
    background: rgb(20 15 10 / 0.45);
    backdrop-filter: blur(4px);
  }
  dialog[open] .box {
    animation: rise 0.28s var(--ease);
  }
  @keyframes rise {
    from {
      opacity: 0;
      transform: translateY(12px) scale(0.98);
    }
  }
  .box {
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: 18px;
    box-shadow: var(--shadow-lg);
    max-height: calc(100dvh - 48px);
    display: flex;
    flex-direction: column;
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 18px 18px 6px 24px;
  }
  h2 {
    font: 500 22px/1.2 var(--display);
  }
  .body {
    padding: 12px 24px 20px;
    overflow: auto;
    display: grid;
    /* Long names inside shrink to the dialog, not widen it. */
    grid-template-columns: minmax(0, 1fr);
    gap: 16px;
  }
  footer {
    display: flex;
    justify-content: flex-end;
    gap: 10px;
    padding: 14px 24px 20px;
    border-top: 1px solid var(--line);
  }
</style>
