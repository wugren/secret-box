// Chrome serializes this function for execution in the page's JavaScript world.
export function observeScriptValues(enabled: boolean, revision: number): void {
  const property = 'value';
  const prototype = HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, property);
  if (!descriptor?.set || !descriptor.get || !descriptor.configurable) return;

  const key = Symbol.for('secret-box.script-value-observer');
  const world = globalThis as typeof globalThis & Record<symbol, { revision: number; stop?(): void } | undefined>;
  const previous = world[key];
  if (previous && previous.revision > revision) return;
  if (!enabled) {
    previous?.stop?.();
    world[key] = { revision };
    return;
  }
  if (previous?.stop) {
    previous.revision = revision;
    return;
  }

  const original: PropertyDescriptor = descriptor;
  const read = descriptor.get;
  const write = descriptor.set;
  const range = Object.getOwnPropertyDescriptor(prototype, 'setRangeText');
  const dispatch = EventTarget.prototype.dispatchEvent;
  const Signal = Event;
  const stopSignal = 'secret-box-stop-script-observer';
  function stop() {
    if (Object.getOwnPropertyDescriptor(prototype, property)?.set === set) {
      Object.defineProperty(prototype, property, original);
    }
    if (range && Object.getOwnPropertyDescriptor(prototype, 'setRangeText')?.value === setRangeText) {
      Object.defineProperty(prototype, 'setRangeText', range);
    }
    document.removeEventListener(stopSignal, stop);
    const current = world[key];
    if (current?.stop === stop) delete current.stop;
  }
  function set(this: HTMLInputElement, value: string) {
    const oldValue = read.call(this);
    write.call(this, value);
    if (this.isConnected && read.call(this) !== oldValue) {
      dispatch.call(this, new Signal('secret-box-script-value', { bubbles: true, composed: true }));
    }
  }
  // Range edits bypass the value setter. Invalidate on each actual change, even if
  // a later edit restores the original text before the submit handler runs.
  function setRangeText(this: HTMLInputElement, ...args: unknown[]) {
    const before = read.call(this);
    const result = Reflect.apply(range!.value, this, args);
    if (this.isConnected && read.call(this) !== before) {
      dispatch.call(this, new Signal('secret-box-range-edited', { bubbles: true, composed: true }));
    }
    return result;
  }
  Object.defineProperty(prototype, property, { ...descriptor, set });
  if (range?.configurable && typeof range.value === 'function') {
    Object.defineProperty(prototype, 'setRangeText', { ...range, value: setRangeText });
  }
  world[key] = { revision, stop };
  document.addEventListener(stopSignal, stop);
}
