<script lang="ts">
  import { onMount } from 'svelte';
  import type { Snippet } from 'svelte';

  let {
    role,
    labelledby,
    describedby,
    busy,
    opener,
    oncancel,
    children,
  }: {
    role: 'dialog' | 'alertdialog';
    labelledby: string;
    describedby: string;
    busy: boolean;
    opener?: HTMLElement | undefined;
    oncancel: () => void;
    children: Snippet;
  } = $props();

  let dialog = $state<HTMLDialogElement>();

  onMount(() => {
    const target = opener ?? document.activeElement;
    dialog?.showModal();

    return () => {
      if (target instanceof HTMLElement) {
        target.focus();
      }
    };
  });
</script>

<dialog
  bind:this={dialog}
  {role}
  aria-labelledby={labelledby}
  aria-describedby={describedby}
  onkeydown={(event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!busy) oncancel();
    }
  }}
  oncancel={(event) => {
    if (busy) event.preventDefault();
  }}
  onclose={() => {
    if (busy) dialog?.showModal();
    else oncancel();
  }}
>
  {@render children()}
</dialog>

<style>
  dialog {
    width: min(32rem, calc(100% - 2rem));
    max-width: none;
    max-height: calc(100dvh - 2rem);
    box-sizing: border-box;
    padding: 1.25rem 1.25rem 1rem;
    border: 1px solid var(--line);
    border-radius: 14px;
    background: rgb(36 47 62 / 0.97);
    color: var(--text);
    box-shadow: 0 18px 48px rgb(0 0 0 / 0.45);
    animation: rise 160ms ease-out;
  }
  dialog::backdrop {
    background: rgb(8 12 18 / 0.6);
  }
  dialog :global(h2) {
    text-transform: none;
    letter-spacing: 0;
    font-size: 1.125rem;
  }
  dialog :global(label.check) {
    margin: 1rem 0 0.25rem;
    cursor: pointer;
  }
  dialog :global(.actions) {
    justify-content: flex-end;
  }
  @keyframes rise {
    from {
      opacity: 0;
      transform: translateY(6px);
    }
  }
</style>
