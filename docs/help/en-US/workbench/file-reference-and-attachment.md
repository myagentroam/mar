---
title: References, Folders, and Attachments
lastUpdated: 2027-01-01
---

# References, Folders, and Attachments

`@` references and attachments serve different purposes. A reference lets the Agent use a Workspace file, folder, or session through its existing tools and permissions. An attachment uploads a separate copy with your message. Neither grants additional access.

## Add a file, folder, or session reference

1. At the start of the message or after a space, type `@` followed immediately by part of a file name or path, such as `@src`. Select a file or folder from the results. Typing `@` alone does not search files. The picker shows a limited number of results; if it reports a limit, narrow your search. Before referencing a folder, make sure its scope is needed for the task.
2. In regular work mode, the same picker can search registered main Sessions in the current Node and Workspace. Matching Sessions appear before files. Type `@session` or `@session keyword` to search only Sessions. The current and child Sessions are excluded. Conversations and shared-session entries do not provide the ordinary Session directory.
3. Selected items appear as removable tags, not message text. Up to 128 file, folder, and Session references can be selected together and restored with the current Workspace draft. Review the tags before sending. Select a tag to remove it, or press Backspace with an empty body to remove the last one.

A Session reference retains the Session ID and name as they were when selected, and is sent with file references as a resource input. It does not import history, send collaboration messages, or automatically read the source Session. Any read still depends on the Agent's existing tools and permissions. A Session cannot be added twice; Sessions with the same name are distinguished by ID. Editing the body of a queued message keeps its references.

## Add attachments

Select **+** at the bottom left of the message box and choose **Files**. Depending on your browser, you may also see **Take photo** for a single shot or **Photos** for selecting images. Your device controls the picker. If there’s no camera option, take a photo with the camera app and upload it through **Files**.

In **Work**, each message accepts up to five files. Size limits are the same as for Workspace file uploads. Wait for every upload to finish before sending. Review the attachment list and do not upload credentials or secret files. In [Chat](hosted-conversations.md), you can attach up to 32 files per message, subject to the template’s per-file upload limit.

The Agent receives ordinary files and large images by path. Vision models can also receive PNG, JPEG, GIF, and WebP images directly (up to five images, 5 MiB each and 10 MiB total). These are not upload limits. Reduce larger images if you need the model to see them directly.

If a single paste contains at least 3,000 characters, Composer automatically adds it as a TXT attachment and leaves the existing message body unchanged.

On desktop, focus the message field in **Work** or **Chat** and press `Ctrl+Alt+V` to attach clipboard text as a TXT file, even if it has fewer than 3,000 characters. This keeps your message and selection intact and does not send the message. Allow clipboard access if your browser prompts you.

In regular Workspaces and conversations, BMP images are converted to PNG in the browser without changing their resolution. The attachment name changes to `.png`; the local original is unchanged. The image must not exceed 16 megapixels. Upload limits apply to the resulting PNG. Images are not resized automatically. If conversion fails or exceeds a limit, save a smaller PNG and try again. PNG, JPEG, GIF, and WebP are not converted.

## Quote a selected excerpt

A quote saves the text you currently see as a snapshot. Unlike an `@` file reference, it does not require the Agent to reread the source file.

- Select text in a text file or Diff, then choose **Quote** from the content menu. **Select all** includes only the body loaded on the current page; it does not read other files or send anything.
- In Chat, select text in an Agent reply and use the nearby **Quote** button. Supported browsers may also offer a Copy/Quote menu. Text in your own message can be copied but not quoted. Links, images, and other native targets keep their normal browser menus.
- When reading, select text with the mouse and start typing an optional note (up to 2,000 characters). When editing a file or using a touchscreen, tap the note field beside the selection. Use `Shift+Enter` for a new line and `Enter` or **Quote** to add it to your draft. The Agent receives the note with the excerpt; it is not a private annotation. Leave the note blank to quote without one, or press `Esc` to cancel. You can send a quote without a message body.
- The file or Diff stays open so you can quote more passages. Close the window with **×** when done and respond to any prompt about unsaved changes. Closing the window keeps your quotes.
- Select a numbered marker to edit its note. Choose **Save** to apply your changes or **Cancel** to discard them. The trash button removes the entire quote. If nearby markers are grouped, choose the number you want. Preview the tag in the message box to see the snapshot or **Locate source**. Reopening the same file restores markers for quotes still in your draft. If the source changed and the excerpt cannot be located unambiguously, the tag still shows the snapshot. Sending clears the corresponding draft markers.
- Each excerpt is limited to 8,000 characters. All references share a 128-item and encoded-size limit. Reduce the selection or remove references if a limit is reached; text is never silently truncated. A saved quote does not change when its source changes.
- After sending, the source, note, and read-only excerpt appear above your message. Long previews show up to 500 characters followed by an ellipsis; the saved snapshot and sent content remain complete.

## Attachment retention

These time limits apply to attachments in regular Workspaces in **Work**. In [Chat](hosted-conversations.md), message attachments are temporary. Upload files separately to **Related files** to keep them.

Sent attachments remain available while the Session is preparing, queued, or executing work, then for 30 minutes after it becomes idle. Completed uploads that have not been sent expire after one hour. Removing an attachment deletes its temporary upload early. Viewing history, switching Sessions, or opening a preview does not extend retention.

In **Work** and **Chat**, if MAR Agent saved an image with the session and can match it to the attachment, you can still view the image after the temporary file expires. Select the thumbnail in the original message to see the image as sent. This does not restore the temporary file. Upload it again if the preview is unavailable or you need to attach it to another message.

In a regular Workspace, selecting any other sent attachment opens a preview and checks whether the file is still available. If not, follow the prompt to retry. The message entry remains after expiry, but upload the file again to use it. Normal Node shutdown also removes temporary attachments, so old preview links may not work after a restart. If an unfinished or queued message includes an empty file, an attachment over 5 MiB, or more than 10 MiB of attachments in total, MAR Agent cannot preserve all attachments and will not resume that session automatically after restart. Check the history and results before uploading again.

Attachments are stored under `temp-files/` in the Node private data directory. They do not create a `.mar` directory in the Workspace or change Git ignore rules. Attachments can be previewed and downloaded while retained, but cannot be edited as Workspace files.

## Troubleshooting

- **A file is missing:** Check its path and access in the current Workspace file tree. References do not bypass directory permissions.
- **An upload fails:** Check the network and file-size guidance in the interface, then select the file again. If the send result is unclear, check the conversation before retrying.
- **A reference limit is reached:** Remove unused tags or select a smaller excerpt.

In a signed-in regular Workspace, revoking access does not interrupt an active direct or relayed file/attachment transfer. A direct transfer may also start on the original connection within five minutes of authorization, but only for the original file and authorized range. Relayed transfers check access again before starting. Images and native browser previews keep their existing access checks.

Next: [Browse, search, and manage files](files.md).
