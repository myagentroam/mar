import { MarMessageBox, type MarMessageBoxOptions } from '@myagentroam/web-core/MessageBoxService';

/** Dismissing a detached prompt cancels the choice, not a revoke already sent to the server. */
export async function confirmGrantRevocation(
  message: string,
  title: string,
  options: Omit<MarMessageBoxOptions, 'submit' | 'type'> & {
    signal: AbortSignal;
    submit: () => Promise<void>;
  }
) {
  let pending: Promise<void> | undefined;
  try {
    await MarMessageBox.confirm(message, title, {
      ...options,
      type: 'danger',
      submit: async () => {
        if (options.signal.aborted) throw 'cancel';
        pending = options.submit();
        try {
          await pending;
        } catch (error) {
          // While attached, the dialog presents this failure and owns any retry.
          if (!options.signal.aborted) pending = undefined;
          throw error;
        }
      }
    });
  } catch (error) {
    if (error !== 'cancel' || !options.signal.aborted || !pending) throw error;
    await pending;
  }
}
