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
  const dispatch = EventTarget.prototype.dispatchEvent;
  const Signal = Event;
  const stopSignal = 'secret-box-stop-script-observer';
  function stop() {
    if (Object.getOwnPropertyDescriptor(prototype, property)?.set === set) {
      Object.defineProperty(prototype, property, original);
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
  Object.defineProperty(prototype, property, { ...descriptor, set });
  world[key] = { revision, stop };
  document.addEventListener(stopSignal, stop);
}
