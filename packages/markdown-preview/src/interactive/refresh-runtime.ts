import * as refresh from 'react-refresh/runtime';

// Run before ReactDOM initializes, in the preview iframe only.
refresh.injectIntoGlobalHook(window);
export { refresh };
