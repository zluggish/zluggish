<script lang="ts">
  let {
    accept,
    title,
    detail,
    disabled,
    onfile,
  }: {
    accept: string;
    title: string;
    detail: string;
    disabled: boolean;
    onfile: (file: File) => void;
  } = $props();

  let dragging = $state(false);
  let input: HTMLInputElement;

  export function focus() {
    input.focus();
  }

  function dropped(event: DragEvent) {
    event.preventDefault();
    dragging = false;
    const file = event.dataTransfer?.files[0];

    if (file && !disabled) {
      onfile(file);
    }
  }
</script>

<label
  class="drop"
  class:dragging
  class:disabled
  ondragover={(event) => {
    event.preventDefault();
    dragging = !disabled;
  }}
  ondragleave={() => (dragging = false)}
  ondrop={dropped}
>
  <input
    bind:this={input}
    type="file"
    {accept}
    {disabled}
    onchange={() => {
      const file = input.files?.[0];

      if (file) onfile(file);

      input.value = '';
    }}
  />
  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4m0 0-5 5m5-5 5 5M5 20h14" /></svg>
  <span class="title">{title}</span>
  <span class="detail">{detail}</span>
</label>

<style>
  .drop {
    position: relative;
    display: grid;
    justify-items: center;
    gap: 0.3rem;
    margin: 0;
    padding: 1.5rem 1rem;
    border: 2px dashed var(--line);
    border-radius: 12px;
    background: var(--well);
    text-align: center;
    cursor: pointer;
  }
  .drop input {
    position: absolute;
    inset: 0;
    opacity: 0;
    cursor: pointer;
  }
  .drop:hover,
  .drop.dragging,
  .drop:focus-within {
    border-color: var(--orange);
  }
  .drop:focus-within {
    outline: 2px solid var(--orange);
    outline-offset: 2px;
  }
  .drop.disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .drop.disabled input {
    cursor: not-allowed;
  }
  .drop svg {
    width: 2rem;
    height: 2rem;
    fill: none;
    stroke: var(--orange);
    stroke-width: 2.25;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .drop .title {
    color: var(--text);
    font-weight: 800;
    font-size: 1.0625rem;
  }
  .drop .detail {
    color: var(--muted);
    font-size: 0.875rem;
  }
</style>
