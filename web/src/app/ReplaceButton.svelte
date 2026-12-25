<script lang="ts">
  let { label, disabled, onclick }: { label: string; disabled: boolean; onclick: () => void } = $props();
</script>

<button type="button" {disabled} {onclick}>
  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4m0 0-5 5m5-5 5 5M5 20h14" /></svg>
  {label}
</button>

<style>
  button {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
  }
  button svg {
    width: 1.1rem;
    height: 1.1rem;
    fill: none;
    stroke: var(--orange);
    stroke-width: 2.5;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  button:disabled svg {
    stroke: currentColor;
  }
</style>
