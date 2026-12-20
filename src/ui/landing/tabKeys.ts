/** The tab a key moves to in a row of `count` tabs from tab `index`, as the WAI-ARIA tabs pattern has it, or null for any other key. */
export function tabAfterKey(key: string, index: number, count: number): number | null {
  switch (key) {
    // Both arrows wrap around.
    case "ArrowRight":
      return (index + 1) % count;
    case "ArrowLeft":
      return (index - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}
