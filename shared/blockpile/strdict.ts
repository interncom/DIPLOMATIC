// In-memory dictionary from strings to dense indexes.

// StrDict assigns each distinct string an index.
// The first string is 0. A repeat keeps its index.
// Iteration yields strings in index order.
export class StrDict implements Iterable<string> {
  // byStr means the index of each string.
  #byStr = new Map<string, number>();
  // strs means each string in index order.
  #strs: string[] = [];

  // idx returns the index of s, or undefined when s is unset.
  idx(s: string): number | undefined {
    return this.#byStr.get(s);
  }

  // get returns the string at index i, or undefined when i is unset.
  get(i: number): string | undefined {
    return this.#strs[i];
  }

  // add inserts s and returns its index.
  // add returns the existing index when s is already present.
  add(s: string): number {
    // Return the index when s is already present.
    const hit = this.#byStr.get(s);
    if (hit !== undefined) return hit;

    // Append s at the next index.
    const i = this.#strs.length;
    this.#byStr.set(s, i);
    this.#strs.push(s);
    return i;
  }

  // [Symbol.iterator] yields each string in index order.
  [Symbol.iterator](): Iterator<string> {
    return this.#strs[Symbol.iterator]();
  }
}
