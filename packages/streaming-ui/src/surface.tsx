import { Component, type ReactElement, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { Revision, type Frame } from './module.js';

class Boundary extends Component<
  { children: ReactNode; onError: () => void },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch() {
    this.props.onError();
  }
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

/** A synchronous root commit is the publication point, not completion of import.
 * Interaction errors occur outside that commit and belong to the visible tree. */
export function createSurface(
  container: HTMLElement,
  interactionFailed: () => void,
  wrap?: (element: ReactElement) => ReactElement
) {
  const root = createRoot(container, { onCaughtError: () => {} });
  let generation = 0;
  function commit(frame: Frame) {
    let applying = true,
      failed = false;
    function onError() {
      generation++;
      if (applying) failed = true;
      else queueMicrotask(interactionFailed);
    }
    flushSync(() =>
      root.render(
        <Boundary key={generation} onError={onError}>
          <Revision.Provider value={frame.view}>
            {wrap ? wrap(frame.element) : frame.element}
          </Revision.Provider>
        </Boundary>
      )
    );
    applying = false;
    return !failed;
  }
  return { commit, dispose: () => root.unmount() };
}
