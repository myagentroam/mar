import { onScopeDispose, type Ref } from 'vue';

/** The page owns the directory, domain services retain their own lifetimes.
 * Publishing a reference must not evaluate lazy services or copy their state. */
export function mountWorkbenchServices(account: Readonly<Ref<string>>, services: object) {
  const directory = Object.freeze(services);
  const get = () => (account.value ? directory : undefined);
  Object.defineProperty(window, 'marServices', { configurable: true, get });
  onScopeDispose(() => {
    if (Object.getOwnPropertyDescriptor(window, 'marServices')?.get === get)
      Reflect.deleteProperty(window, 'marServices');
  });
}
