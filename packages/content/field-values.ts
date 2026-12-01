/** The complete received representation, including unsupported node properties. */
export type RawFieldValue = null | string | boolean | number | RawFieldValue[] | { [key: string]: RawFieldValue };
export type RawObject = { [key: string]: RawFieldValue };

/** No stringify coercion, accessors, sparse arrays, exotic objects or cycles. */
export function assertRawFieldValue(value: unknown): asserts value is RawFieldValue {
  const active = new Set<object>(); let remaining = 100000;
  function visit(item: unknown, depth: number): void {
    if (--remaining < 0 || depth > 64) throw new Error('Raw JSON exceeds supported bounds');
    if (item === null || typeof item === 'string' || typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item)) return;
    if (!item || typeof item !== 'object' || active.has(item)) throw new Error('Raw value must be finite JSON');
    const array = Array.isArray(item);
    if (Object.getPrototypeOf(item) !== (array ? Array.prototype : Object.prototype)) throw new Error('Raw JSON cannot contain prototypes');
    const keys = Reflect.ownKeys(item);
    if (keys.some(key => typeof key !== 'string') || array && (keys.length !== item.length + 1 || !Array.from({length:item.length},(_,i)=>Object.hasOwn(item,i)).every(Boolean))) throw new Error('Raw JSON cannot contain symbols or sparse arrays');
    active.add(item);
    for (const key of keys) {
      if (array && key === 'length') continue;
      const descriptor = Object.getOwnPropertyDescriptor(item,key)!;
      if (!descriptor.enumerable || !Object.hasOwn(descriptor,'value')) throw new Error('Raw JSON cannot contain accessors or hidden properties');
      visit(descriptor.value,depth+1);
    }
    active.delete(item);
  }
  visit(value,0);
}
export function canonicalJson(value: unknown): string {
  assertRawFieldValue(value);
  const ordered = (v: RawFieldValue): RawFieldValue => Array.isArray(v) ? v.map(ordered) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(key=>[key,ordered(v[key])])) : v;
  return JSON.stringify(ordered(value));
}
/** Frozen canonical deep copy: never keeps caller-owned references. */
export function immutableJson<T>(value: T): T {
  const copied = JSON.parse(canonicalJson(value)) as T;
  function freeze(v: unknown): void { if (v && typeof v === 'object') { for (const item of Object.values(v)) freeze(item); Object.freeze(v); } }
  freeze(copied); return copied;
}
