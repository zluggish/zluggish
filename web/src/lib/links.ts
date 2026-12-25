export const plainClick = (event: MouseEvent) =>
  event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

export function follow(event: MouseEvent, to: string, navigate: (to: string) => Promise<void>) {
  if (plainClick(event)) {
    event.preventDefault();
    void navigate(to);
  }
}
