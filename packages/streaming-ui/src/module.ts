import {
  createContext,
  createElement,
  isValidElement,
  useContext,
  type ReactElement,
  type ComponentType
} from 'react';
import type { Program } from './program.js';

export type ResolveModule = (name: string) => object;
type View = (locals: object) => unknown;
export const Revision = createContext<View | null>(null);
function useView() {
  return useContext(Revision);
}
export interface Frame {
  program: Program;
  element: ReactElement;
  view: View | null;
}

type Factory = (
  resolve: ResolveModule,
  react: object,
  render: (value: unknown) => void,
  read: typeof useView,
  set: (value: View) => void,
  jsx: object
) => ComponentType | undefined;

// A unique import() URL leaves an entry in the document module map even
// after revocation. A classic script instead hands a strict factory back on
// its own transient element. No global registry or eval permission is needed.
export function prepare(program: Program, signal: AbortSignal): Promise<Factory> {
  const script: HTMLScriptElement & { factory?: Factory } = document.createElement('script');
  const factory = `"use strict";
 document.currentScript.factory=function(require,React,render,__marRead,__marSet,__marJSX){
 const exports={};
 ((require,exports)=>{\n${program.code}\n})(require,exports);
 return exports.default;
 };`;
  const url = URL.createObjectURL(new Blob([factory], { type: 'text/javascript' }));
  let cancel: () => void;
  return new Promise<Factory>((resolve, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    script.onload = () =>
      script.factory ? resolve(script.factory) : reject(new Error('Invalid preview factory'));
    script.onerror = () => reject(new Error('Preview script unavailable'));
    script.src = url;
    document.head.append(script);
  }).finally(() => {
    signal.removeEventListener('abort', cancel);
    script.remove();
    URL.revokeObjectURL(url);
  });
}

export function evaluate(
  program: Program,
  init: Awaited<ReturnType<typeof prepare>>,
  resolve: ResolveModule,
  previous?: Frame
): Frame {
  let entry: unknown,
    view: View | null = null;
  const component = init(
    resolve,
    resolve('react'),
    (value) => {
      entry = value;
    },
    useView,
    (value) => {
      view = value;
    },
    resolve('react/jsx-runtime')
  );
  const element = component != null ? createElement(component) : entry;
  if (!isValidElement<Record<string, unknown>>(element)) throw new Error('Missing preview entry');
  if (
    program.identity &&
    previous?.program.identity === program.identity &&
    typeof element.type !== 'string' &&
    typeof previous.element.type !== 'string' &&
    // A new module's objects and callbacks must not be passed to the old
    // module's component. Primitive props are independent of their origin.
    Object.values(element.props).every(
      (value) => value === null || (typeof value !== 'object' && typeof value !== 'function')
    )
  ) {
    return {
      program,
      view,
      element: createElement(previous.element.type, {
        ...element.props,
        key: element.key ?? undefined
      })
    };
  }
  return { program, view, element };
}
