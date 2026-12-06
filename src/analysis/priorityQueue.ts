/**
 * Minimal array-backed binary min-heap with a caller-supplied comparator.
 *
 * Determinism: the heap itself adds no tie-breaking. `pop` returns an element
 * that no other element in the heap orders strictly before it, so when the
 * comparator is a strict total order over the live elements (as the routing
 * comparator is), the pop sequence does not depend on insertion order.
 *
 * Iterative only (sift-up / sift-down loops); no recursion.
 *
 * Pure module: no React, Leaflet, or RelateDb imports.
 */

/** Negative when `a` orders before `b`, positive when after, 0 when equal. */
export type Comparator<T> = (a: T, b: T) => number;

export class PriorityQueue<T> {
  private readonly items: T[] = [];

  constructor(private readonly compare: Comparator<T>) {}

  get size(): number {
    return this.items.length;
  }

  isEmpty(): boolean {
    return this.items.length === 0;
  }

  /** The smallest element without removing it, or `undefined` when empty. */
  peek(): T | undefined {
    return this.items[0];
  }

  push(item: T): void {
    const items = this.items;
    let index = items.length;
    items.push(item);
    while (index > 0) {
      const parent = (index - 1) >> 1;
      const parentItem = items[parent] as T;
      if (this.compare(item, parentItem) >= 0) break;
      items[index] = parentItem;
      index = parent;
    }
    items[index] = item;
  }

  /** Removes and returns the smallest element, or `undefined` when empty. */
  pop(): T | undefined {
    const items = this.items;
    const length = items.length;
    if (length === 0) return undefined;
    const top = items[0] as T;
    const last = items.pop() as T;
    const remaining = length - 1;
    if (remaining > 0) {
      let index = 0;
      const half = remaining >> 1;
      while (index < half) {
        let child = 2 * index + 1;
        let childItem = items[child] as T;
        const right = child + 1;
        if (right < remaining) {
          const rightItem = items[right] as T;
          if (this.compare(rightItem, childItem) < 0) {
            child = right;
            childItem = rightItem;
          }
        }
        if (this.compare(last, childItem) <= 0) break;
        items[index] = childItem;
        index = child;
      }
      items[index] = last;
    }
    return top;
  }

  clear(): void {
    this.items.length = 0;
  }
}
