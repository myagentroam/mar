export const errorPresentationEnUS = {
  errors: {
    USAGE_BUSY: 'Usage statistics are busy. Please try again shortly.',
    NETWORK_PROXY_RESPONSE_INVALID: 'Invalid network proxy response. Refresh and try again.',
    NETWORK_PROXY_DELETED:
      'The network proxy was deleted. Choose another proxy or, if optional, select “No proxy”.',
    NETWORK_PROXY_DISABLED: 'The network proxy is disabled.',
    NETWORK_PROXY_ACCESS_DENIED: 'You do not have permission to use this network proxy.',
    NETWORK_PROXY_INVALID: 'Check the network proxy configuration.',
    NETWORK_PROXY_CONFLICT: 'The network proxy changed. Refresh and try again.',
    NETWORK_PROXY_REFERENCE_CHANGED:
      'The number of affected configurations changed. Review the impact and confirm again.',
    NETWORK_PROXY_TEST_FAILED:
      'The server could not connect through the proxy. Check the address, credentials and network.',
    NETWORK_PROXY_NAME_EXISTS: 'This owner already has a proxy with that name.',
    NETWORK_PROXY_NOT_FOUND: 'The network proxy was not found.',
    NETWORK_PROXY_RESOLUTION_FAILED: 'The network proxy could not be resolved.',
    CONNECTOR_UPLOAD_INVALID: 'Invalid ZIP. Check the package manifest, files and size limits.',
    CONNECTOR_UPLOAD_INCOMPATIBLE:
      'Check the package ID, increase the version and keep the configuration and credential definitions unchanged.',
    CONNECTOR_REVISION_CONFLICT: 'The connector changed. Refresh and try again.',
    CONNECTOR_ALREADY_CONFIGURED: 'This owner already has this connector.',
    CONNECTOR_CONFIG_INVALID: 'Check the connector configuration.',
    CONNECTOR_INSTANCE_NOT_FOUND: 'This connector is unavailable.',
    CONNECTOR_TARGET_FORBIDDEN: 'You cannot configure this target.',
    USER_API_KEY_NOT_FOUND: 'This key is no longer available.',
    USER_API_KEY_INVALID: 'Check the key name and expiration.',
    USER_API_KEY_FORBIDDEN: 'This key does not permit this operation.',
    SECRET_NOT_FOUND:
      'Secret expired or unavailable. Remove the reference and choose or create another secret.',
    COMPOSER_TAG_INVALID:
      'The selected references are invalid or exceed the limit. Remove some references and try again.',
    COMPOSER_MESSAGE_TOO_LARGE:
      'The message and its context exceed the size limit. Shorten the message or remove some references or skills.',
    COMPOSER_IMAGE_CONVERSION_FAILED:
      'Could not convert this BMP image to PNG. Save it as PNG and try again.',
    COMPOSER_IMAGE_LIMIT_EXCEEDED:
      'The BMP image exceeds 16 megapixels. Save a smaller PNG and try again.',
    CONVERSATION_DIRECTORY_NOT_FOUND:
      'This conversation is no longer in your history. Refresh and try again.',
    CONVERSATION_PROJECT_NOT_FOUND:
      'Project not found. Choose another project or leave the conversation ungrouped.',
    CONVERSATION_PROJECT_NAME_CONFLICT:
      'A project with this name already exists. Choose another name.',
    CONVERSATION_PROJECT_NAME_INVALID: 'Enter a project name of 1 to 128 characters.',
    CONVERSATION_PROJECT_PATCH_EMPTY: 'Choose a project setting to change.',
    CONVERSATION_CREATE_INTENT_CONFLICT:
      'This request does not match the original selection. Start a new conversation.',
    CONVERSATION_CHANGE_VERSION_GAP: 'Conversation changes are still syncing. Try again later.',
    CONVERSATION_NOT_AUTHORIZED: 'You do not have access to this conversation.',
    CONVERSATION_NOT_FOUND: 'Conversation not found.',
    CONVERSATION_INPUT_INVALID: 'Invalid conversation request. Refresh and try again.',
    CONVERSATION_RESPONSE_INVALID: 'Invalid conversation response. Refresh and try again.',
    CONVERSATION_TEMPLATE_CONFLICT:
      'The environment changed. Wait for the refresh, then select again.',
    SESSION_PAGINATION_NO_PROGRESS:
      'Could not load more sessions because the page did not advance. Retry to continue.',
    SESSION_SHARE_CREDENTIAL_INVALID:
      'The password or saved share credential is invalid. Enter the password again.',
    SESSION_SHARE_RATE_LIMITED: 'Too many password attempts. Try again later.',
    SESSION_SHARE_NOT_FOUND: 'This share was deleted or does not exist.',
    SESSION_SHARE_EXPIRED: 'This share has expired.',
    SESSION_SHARE_ACCESS_INVALID: 'Access to this share is no longer available.',
    SESSION_PROMPT_INVALID:
      'Session Prompt must be text of at most 20,000 characters. Leave it blank to clear.',
    MAR_AGENT_AUTO_UNSUPPORTED:
      'This Node does not support MAR Agent Auto. Upgrade the Node or explicitly choose Full access.',
    attachmentExpired: 'File has expired',
    FILE_IS_DIRECTORY: 'Folders cannot be previewed as files.',
    FILE_NOT_FOUND: 'File not found.',
    PERMISSION_DENIED: 'You do not have permission to access this resource.',
    CAPABILITY_UNAVAILABLE: 'This feature is unavailable on the current Node.',
    IMAGE_PREVIEW_FAILED: 'Unable to preview this image. Try again or download the file.',
    IMAGE_MODEL_NOT_FOUND: 'This image model no longer exists. Refresh the list and try again.',
    IMAGE_MODEL_RESOURCE_ADMIN_REQUIRED: 'You do not have permission to manage this image model.',
    DESKTOP_UNAVAILABLE: 'Remote desktop is unavailable on this Node.',
    DESKTOP_DESCRIPTION_INVALID: 'The Node returned an invalid desktop description.',
    DESKTOP_NOT_AUTHORIZED: 'You do not have permission to use this desktop.',
    DESKTOP_CONTROL_UNAVAILABLE: 'The remote desktop control connection is unavailable.',
    DESKTOP_CONNECTION_REPLACED:
      'This desktop connection was replaced by a new remote desktop connection.',
    DESKTOP_TRANSPORT_ERROR: 'The remote desktop data transport failed.',
    DESKTOP_BACKEND_START_FAILED: 'The desktop backend could not start.',
    DESKTOP_BACKEND_AUTH_UNAVAILABLE:
      'The desktop backend does not offer the required authentication method.',
    DESKTOP_BACKEND_AUTH_FAILED: 'The desktop backend rejected authentication.',
    DESKTOP_BACKEND_CONFIG_INVALID: 'The desktop backend configuration is invalid.',
    DESKTOP_BACKEND_SOCKET_INVALID: 'The desktop backend socket did not pass a safety check.',
    DESKTOP_BACKEND_CLOSED: 'The desktop backend is closed.',
    DESKTOP_BACKEND_STOP_FAILED: 'The desktop backend could not be stopped.',
    DESKTOP_BACKEND_STOP_TIMEOUT: 'The desktop backend did not stop before the timeout.',
    DESKTOP_SETUP_TIMEOUT: 'Remote desktop setup timed out.',
    DESKTOP_SETUP_CANCELLED: 'Remote desktop setup was cancelled.',
    DESKTOP_TOPOLOGY_UNAVAILABLE: 'The desktop display layout is unavailable.',
    DESKTOP_RFB_INVALID: 'The remote desktop protocol data is invalid.',
    DESKTOP_RFB_CLOSED: 'The remote desktop input stream is closed.',
    DESKTOP_INPUT_DENIED: 'This remote desktop connection cannot send input.',
    DESKTOP_CONTROL_LOST: 'Remote desktop control was lost.',
    DESKTOP_BACKPRESSURE: 'The remote desktop transport could not keep up with input.',
    DESKTOP_NATIVE_CHANNEL_CLOSED: 'The native desktop control channel is closed.',
    DESKTOP_NATIVE_ID_UNAVAILABLE: 'A unique native desktop attachment ID could not be created.',
    DESKTOP_NATIVE_WAIT_IN_PROGRESS: 'Native desktop cleanup is already in progress.',
    DESKTOP_NATIVE_CLEANUP_TIMEOUT: 'Desktop connection cleanup timed out.',
    DESKTOP_NATIVE_CLEANUP_FAILED: 'Desktop connection cleanup failed.',
    DESKTOP_NATIVE_ATTACHMENTS_ACTIVE: 'Desktop attachments are still active.',
    withDiagnostics: '{summary}\n{diagnostics}',
    diagnosticCode: 'Code: {value}',
    diagnosticDetails: 'Details: {value}',
    diagnosticRequestId: 'Request ID: {value}',
    diagnosticUpstreamRequestId: 'Node request ID: {value}',
    subscription_sharing_usage_limit_exceeded:
      'Your ChatGPT plan or this app has reached a usage limit. Open https://chatgpt.com/settings/usage to review usage and adjust available limits.',
    UNAUTHENTICATED: 'Your session has expired. Sign in again.',
    INVALID_CREDENTIALS: 'The account or password is incorrect.',
    PASSWORD_CHANGE_REQUIRED: 'Change the initial password before continuing.',
    CSRF_INVALID: 'The security token has expired. Try again.',
    ADMIN_REQUIRED: 'This operation requires system administrator access.',
    FORBIDDEN: 'You do not have permission to perform this operation.',
    GIT_SUBMODULE_MAPPING_MISSING:
      'The parent repository tracks this directory as a submodule, but .gitmodules has no complete path and URL mapping.',
    GIT_SUBMODULE_MAPPING_INVALID: 'The .gitmodules configuration cannot be read or parsed.',
    GIT_REPOSITORY_UNREADABLE:
      'This repository cannot be read. Check its directory, Git metadata, and permissions.',
    GIT_SUBMODULE_DISCOVERY_FAILED:
      'Some submodules could not be listed. Other available repository changes are still shown.',
    GIT_WORKTREE_DISCOVERY_FAILED:
      'Linked worktrees could not be listed. Other available repository changes are still shown.',
    GIT_SUBMODULE_LIMIT_EXCEEDED:
      'The submodule discovery limit was reached. Some repositories are not shown.',
    GIT_NOT_FOUND:
      'Git was not found in the Node runtime environment. Check its installation and PATH.',
    NODE_OFFLINE: 'The Node is offline. Confirm that the Node service is running.',
    NODE_DISABLED: 'The Node is disabled. Contact an administrator.',
    WORKSPACE_BUSY: 'The Workspace is busy. Try again shortly.',
    WORKSPACE_NOT_FOUND: 'The Workspace does not exist or is no longer accessible.',
    WORKSPACE_CONVERSATION_TEMPLATE_REFERENCE_EXISTS:
      'This Workspace is still used as the source Workspace of a conversation template and cannot be removed.',
    SESSION_NOT_FOUND: 'The session does not exist or has been removed.',
    RUN_NOT_FOUND: 'The run does not exist or has already ended.',
    SCHEDULE_NOT_FOUND: 'This scheduled task or execution record is no longer available.',
    SCHEDULE_HISTORY_CHANGED: 'Execution records changed while loading. Retry this page.',
    SCHEDULE_TASK_PAGE_CHANGED: 'Scheduled tasks changed while loading. Retry this page.',
    SCHEDULE_REVISION_CONFLICT:
      'This task has changed. Reopen the task before making further changes.',
    SCHEDULE_ADMISSION_IN_PROGRESS:
      'An execution may still be entering the queue. Retry after it settles or the Node reconnects.',
    SCHEDULE_NEXT_TIME_UNAVAILABLE: 'Set a future time or enable Webhook.',
    AUTOMATION_WEBHOOK_SECRET_REQUIRED: 'Create a Secret before enabling Webhook.',
    SCHEDULE_SESSION_NOT_FOUND: 'The target session is no longer available.',
    SESSION_AUTOMATION_PIN_REQUIRED:
      'Pause or reschedule upcoming automations before unpinning this session.',
    SCHEDULE_SESSION_BUSY: 'The target session was busy at the scheduled time.',
    SCHEDULE_CONTROL_UNAVAILABLE: 'The Node could not reach the Server at the scheduled time.',
    SCHEDULE_EXPIRED: 'The start deadline passed before the task could run.',
    SCHEDULE_TASK_CHANGED: 'The task changed before this execution could start.',
    SCHEDULE_NODE_RESTARTED: 'The Node restarted before this execution could start.',
    SCHEDULE_NODE_STOPPED: 'The Node stopped before this execution could start.',
    SCHEDULE_RESTART_OUTCOME_UNKNOWN:
      'The Node restarted while the execution was being submitted; it was not retried.',
    MESSAGE_INPUT_NOT_CONFIRMED:
      'Could not confirm whether the message was saved. Check the conversation before resending.',
    SCHEDULE_SUBMISSION_OUTCOME_UNKNOWN:
      'The Node could not confirm submission; it was not retried.',
    SCHEDULE_EXECUTION_FAILED: 'The Node could not start the scheduled execution.',
    SCHEDULE_MODEL_UNAVAILABLE: 'The configured model was not available for this execution.',
    SCHEDULE_RUN_FAILED: 'The scheduled run failed.',
    SCHEDULE_RUN_CANCELLED: 'The scheduled run was cancelled.',
    WATCH_REQUEST_TIMEOUT: 'The subscription request timed out. Reload to try again.',
    SESSION_WATCH_SNAPSHOT_TIMEOUT:
      'Timed out waiting for the initial session snapshot. Reload to try again.',
    SESSION_HISTORY_INITIAL_FAILED: 'Unable to load conversation history. Reload it to try again.',
    SESSION_HISTORY_SEARCH_INTERRUPTED: 'Search interrupted. Retry',
    SESSION_HISTORY_INPUT_INVALID: 'Enter a valid search query or message location.',
    SESSION_HISTORY_ANCHOR_NOT_FOUND: 'This message can no longer be located. Search again.',
    SESSION_WORKSPACE_MISMATCH: 'This session is not in the current Workspace.',
    sessionReferenceUnavailable: 'The referenced message can no longer be located.',
    SESSION_HISTORY_SCAN_LIMIT: 'The history location could not be read within the scan limit.',
    SESSION_HISTORY_UNAVAILABLE: 'Some history is temporarily unavailable. Try again.',
    UPLOAD_CANCELLED: 'The upload was cancelled.',
    UPLOAD_CLEANUP_UNCONFIRMED:
      'Temporary upload cleanup could not be confirmed. The task has been kept. Retry or ask an administrator to check the Node.'
  },
  common: { unknownError: 'Unknown error' }
} as const;
