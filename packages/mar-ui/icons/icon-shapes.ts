// Reviewed static SVG geometry. Shared by Vue and trusted Markdown controls.
export const iconShapes = {
  subtract: '<path d="M5.25 12h13.5"/>',
  play: '<path d="M8 5.6a.75.75 0 0 1 1.14-.64l10.04 6.4a.75.75 0 0 1 0 1.28l-10.04 6.4A.75.75 0 0 1 8 18.4Z"/>',
  // The sparkle replaces the right binding and matches the navigation stroke.
  automation:
    '<path d="M11.4 4.5H6.5A3.5 3.5 0 0 0 3 8v9.5A3.5 3.5 0 0 0 6.5 21h11a3.5 3.5 0 0 0 3.5-3.5v-5.3M7.5 2.5v4M3 9.5h9.3M7.2 13.5h9.3M7.2 17.1h5.7"/><path d="M17.5 1.8C18.355 4.95 18.85 5.445 22 6.3 18.85 7.155 18.355 7.65 17.5 10.8 16.645 7.65 16.15 7.155 13 6.3 16.15 5.445 16.645 4.95 17.5 1.8Z" stroke-width="1.55"/>',
  github:
    '<path fill="currentColor" stroke="none" d="M12 .75a11.25 11.25 0 0 0-3.56 21.92c.56.1.77-.24.77-.54v-2.1c-3.13.68-3.79-1.33-3.79-1.33-.51-1.3-1.25-1.64-1.25-1.64-1.02-.7.08-.69.08-.69 1.13.08 1.72 1.16 1.72 1.16 1 1.72 2.63 1.22 3.27.94.1-.73.39-1.22.72-1.5-2.5-.29-5.13-1.25-5.13-5.56 0-1.23.44-2.24 1.16-3.03-.12-.28-.5-1.43.11-2.98 0 0 .95-.3 3.1 1.16a10.8 10.8 0 0 1 5.65 0c2.15-1.46 3.1-1.16 3.1-1.16.61 1.55.23 2.7.11 2.98.72.79 1.16 1.8 1.16 3.03 0 4.32-2.63 5.27-5.14 5.55.41.36.77 1.04.77 2.09v3.08c0 .3.2.65.78.54A11.25 11.25 0 0 0 12 .75Z"/>',
  gitlab:
    '<path fill="currentColor" stroke="none" d="m22.55 9.45-.03-.08-3-7.82a.78.78 0 0 0-1.47.08l-2.02 6.2H7.97L5.95 1.63a.78.78 0 0 0-1.47-.08l-3 7.82-.03.08a5.57 5.57 0 0 0 1.85 6.44l.01.01.03.02 4.56 3.41 2.26 1.71 1.37 1.04a.8.8 0 0 0 .94 0l1.37-1.04 2.26-1.71 4.59-3.43.01-.01a5.57 5.57 0 0 0 1.85-6.44Z"/>',
  calendar:
    '<rect x="3.75" y="4.75" width="16.5" height="14.75" rx="2.75"/><path d="M8 3.25v3.5m8-3.5v3.5M3.75 9h16.5"/>',
  'calendar-check':
    '<path d="M20.25 9V7.5a2.75 2.75 0 0 0-2.75-2.75h-11A2.75 2.75 0 0 0 3.75 7.5v9.25A2.75 2.75 0 0 0 6.5 19.5h4.25m-7-10.5h16.5M8 3.25v3.5m8-3.5v3.5"/><circle cx="16.75" cy="16.5" r="4.15"/><path d="M16.75 14.35v2.2l1.4.8" stroke-width="1.45"/>',
  'chevrons-left': '<path d="m10.4 6.5-5.5 5.5 5.5 5.5m8.3-11-5.5 5.5 5.5 5.5"/>',
  'chevrons-right': '<path d="m5.3 6.5 5.5 5.5-5.5 5.5m8.3-11 5.5 5.5-5.5 5.5"/>',
  workspace:
    '<rect x="3.5" y="4.75" width="17" height="11.75" rx="2.6"/><path d="m7.5 8.4 2.5 2.2-2.5 2.2m5.3 0h3.4"/><path d="M12 16.5v3.75m-3.75 0h7.5"/>',
  desktop:
    '<rect x="3.5" y="4.75" width="17" height="11.75" rx="2.6"/><path d="M12 16.5v3.75m-3.75 0h7.5"/><path d="M8.25 7.3v4.7l1.45-1.35 1 1.75 1.05-.6-1-1.8 1.7-.4Z" stroke-width="1"/>',
  node: '<rect x="3.5" y="4.75" width="17" height="11.75" rx="2.6"/><path d="M12 16.5v3.75m-3.75 0h7.5"/>',
  conversation:
    '<path d="M8.35 4.25h7.3c3.18 0 5.1 1.92 5.1 5.1v3.05c0 3.18-1.92 5.1-5.1 5.1h-5.4L5.6 20.15v-3.36c-1.55-.72-2.35-2.2-2.35-4.39V9.35c0-3.18 1.92-5.1 5.1-5.1Z"/><path d="M8.05 9.4h7.9m-7.9 3.65h5"/>',
  administration:
    '<rect x="3.9" y="3.9" width="16.2" height="16.2" rx="2.9"/><path d="M7.9 8.8h8.3m-8.4 6.4h8.3"/><circle cx="8" cy="8.8" r="1.55" fill="currentColor" stroke="none"/><circle cx="16" cy="15.2" r="1.55" fill="currentColor" stroke="none"/>',
  // Keep the gear and bore on the same stroke after centering the outline.
  settings:
    '<path d="M10 3.6h4l.65 2.4 1.85.85 2.2-.7 1.95 3.35-1.75 1.6v1.8l1.75 1.6-1.95 3.35-2.2-.7-1.85.85L14 20.4h-4l-.65-2.4-1.85-.85-2.2.7-1.95-3.35 1.75-1.6v-1.8L3.35 9.5 5.3 6.15l2.2.7L9.35 6Z"/><circle cx="12" cy="12" r="2.85"/>',
  'bar-chart':
    '<path d="M4.25 4.5v13A2.25 2.25 0 0 0 6.5 19.75h13.25M8.65 15.25v-3.2m4.9 3.2V6.5m4.9 8.75V9.8"/>',
  sun: '<circle cx="12" cy="12" r="3.85"/><path d="M12 3v2m0 14v2M3 12h2m14 0h2M5.65 5.65l1.45 1.45m9.8 9.8 1.45 1.45m0-12.7L16.9 7.1m-9.8 9.8-1.45 1.45"/>',
  palette:
    '<path d="M12 3.7a8.3 8.3 0 1 0 0 16.6h1a1.8 1.8 0 0 0 1.35-3 1.66 1.66 0 0 1 1.25-2.75h1.65a3.15 3.15 0 0 0 3.1-3.7A8.3 8.3 0 0 0 12 3.7Z"/><circle cx="7.6" cy="12" r="1.16" fill="currentColor" stroke="none"/><circle cx="9.5" cy="8.45" r="1.16" fill="currentColor" stroke="none"/><circle cx="13.35" cy="8.05" r="1.16" fill="currentColor" stroke="none"/><circle cx="16.52" cy="10.3" r="1.16" fill="currentColor" stroke="none"/>',
  'mini-apps':
    '<rect x="3.25" y="3.75" width="6.75" height="6.75" rx="1.4"/><rect x="13.75" y="3.75" width="6.75" height="6.75" rx="1.4" transform="rotate(45 17.125 7.125)"/><rect x="3.25" y="13.75" width="6.75" height="6.75" rx="1.4"/><rect x="13.25" y="13.75" width="6.75" height="6.75" rx="1.4"/>',
  'activity-inbox':
    '<path d="M3.15 11.75 6.6 5.3A2.5 2.5 0 0 1 8.8 4h6.4a2.5 2.5 0 0 1 2.2 1.3l3.45 6.45v5.5a2.75 2.75 0 0 1-2.75 2.75H5.9a2.75 2.75 0 0 1-2.75-2.75ZM3.2 11.75h4.25l1.6 2.15a1.8 1.8 0 0 0 1.45.72h3a1.8 1.8 0 0 0 1.45-.72l1.6-2.15h4.25"/>',
  'recent-sessions':
    '<path d="M18.3 8.25V6.1A2.7 2.7 0 0 0 15.6 3.4H5.4a2.7 2.7 0 0 0-2.7 2.7v6.4a2.7 2.7 0 0 0 2.7 2.7h.7"/><path d="M6.55 5.85h5.5" stroke-width="1.4"/><rect x="6.1" y="8.25" width="15.15" height="12.35" rx="2.65"/><path d="M10.55 12.6h6.35m-6.35 4.15h4.1"/>',
  notification:
    '<path d="M6.6 9.6a5.4 5.4 0 0 1 10.8 0v3.65l1.85 2.8a.7.7 0 0 1-.59 1.1H5.34a.7.7 0 0 1-.59-1.1l1.85-2.8V9.6ZM10 20.3h4"/>',
  menu: '<path d="M4.5 6.5h15m-15 5.5h15m-15 5.5h15"/>',
  sidebar: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.75"/><path d="M10.25 4.5v15"/>',
  'sidebar-expanded':
    '<path d="M6.25 4.5h4v15h-4a2.75 2.75 0 0 1-2.75-2.75v-9.5A2.75 2.75 0 0 1 6.25 4.5Z" fill="currentColor" stroke="none"/><rect x="3.5" y="4.5" width="17" height="15" rx="2.75"/>',
  'panel-right':
    '<rect x="3.5" y="4.5" width="17" height="15" rx="2.75"/><path d="M13.75 4.5v15"/>',
  'panel-right-expanded':
    '<path d="M17.75 4.5h-4v15h4a2.75 2.75 0 0 0 2.75-2.75v-9.5a2.75 2.75 0 0 0-2.75-2.75Z" fill="currentColor" stroke="none"/><rect x="3.5" y="4.5" width="17" height="15" rx="2.75"/>',
  help: '<circle cx="12" cy="12" r="9.25"/><path d="M9 8.8a3 3 0 0 1 6 0c0 1.55-1.3 2.1-2.2 2.8-.55.45-.8.9-.8 1.8" /><circle cx="12" cy="17" r="1.1" fill="currentColor" stroke="none"/>',
  info: '<circle cx="12" cy="12" r="9.25"/><circle cx="12" cy="7.25" r="1.1" fill="currentColor" stroke="none"/><path d="M12 10.75v6" />',
  power: '<path d="M12 3.4v7.4M7.05 5.7a8.15 8.15 0 1 0 9.9 0"/>',
  folder:
    '<path d="M3.5 17.5V6.75a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.4.58L12.2 7h6.3a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/>',
  'path-relative':
    '<path d="M3.5 17.5V6.75a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.4.58L12.2 7h6.3a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/><circle cx="8" cy="16.45" r="1.14" fill="currentColor" stroke="none"/><path d="m15.2 10.6-3.8 6.2"/>',
  'path-absolute':
    '<path d="M3.5 17.5V6.75a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.4.58L12.2 7h6.3a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/><path d="m13.9 10.6-3.8 6.2"/>',
  'folder-open':
    '<path d="M3.5 17.8V6.75a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.4.58L12.2 7h6a2 2 0 0 1 2 2v1.7M5.05 19.5h12.9a2 2 0 0 0 1.94-1.5l1.38-5.36a1.55 1.55 0 0 0-1.5-1.94H7.35a2 2 0 0 0-1.93 1.47l-1.9 5.46a1.45 1.45 0 0 0 1.53 1.87Z"/>',
  'folder-add':
    '<path d="M3.5 17.5V6.75a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.4.58L12.2 7h6.3a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z"/><path d="M12 10.4v6.25m-3.12-3.12h6.24"/>',
  document:
    '<path d="M13.75 3.75H7.5A2.25 2.25 0 0 0 5.25 6v12a2.25 2.25 0 0 0 2.25 2.25h9A2.25 2.25 0 0 0 18.75 18V8.75l-5-5Zm0 0v3.5a1.5 1.5 0 0 0 1.5 1.5h3.5"/><path d="M8.85 12h6.3m-6.3 4h4.5"/>',
  'sticky-note':
    '<path d="M3 6.75a3.5 3.5 0 0 1 3.5-3.5h11A3.5 3.5 0 0 1 21 6.75v6a8 8 0 0 1-8 8H6.5A3.5 3.5 0 0 1 3 17.25Z M13 20.75Q15.5 19.5 15.5 17v-1a1 1 0 0 1 1-1h1q2.5 0 3.5-2.25M7.75 8.5h8.5M7.75 12.75h4.5"/>',
  'document-add':
    '<path d="M13.75 3.75H7.5A2.25 2.25 0 0 0 5.25 6v12a2.25 2.25 0 0 0 2.25 2.25h9A2.25 2.25 0 0 0 18.75 18V8.75l-5-5Zm0 0v3.5a1.5 1.5 0 0 0 1.5 1.5h3.5"/><path d="M8.9 10.2h2.2M12 12.65v5m-2.5-2.5h5"/>',
  'document-save':
    '<path d="M13.75 3.75H7.5A2.25 2.25 0 0 0 5.25 6v12a2.25 2.25 0 0 0 2.25 2.25h9A2.25 2.25 0 0 0 18.75 18V8.75l-5-5Zm0 0v3.5a1.5 1.5 0 0 0 1.5 1.5h3.5"/><path d="m8.9 14.15 2.15 2.15 4.15-4.15"/>',
  collection:
    '<rect x="6.8" y="7.25" width="13.5" height="13" rx="2.3"/><path d="M16.2 3.75H5.75a2 2 0 0 0-2 2v10.2m6.9-4.65h5.8m-5.8 4h3.9"/>',
  'collaboration-network':
    '<path d="m9.95 10.15-3.1-3.6m3.1 7.3-3.1 3.6M14 12h4"/><circle cx="5.55" cy="5" r="1.9"/><circle cx="5.55" cy="19" r="1.9"/><circle cx="11.5" cy="12" r="2.5"/><circle cx="19.9" cy="12" r="1.9"/>',
  'locate-current':
    '<path d="M8.9 4.25H4.25V8.9m10.85-4.65h4.65V8.9m0 6.2v4.65H15.1m-6.2 0H4.25V15.1"/><circle cx="12" cy="12" r="2.8"/>',
  camera:
    '<path d="M5 7h2.25l1.5-2.5h6.5l1.5 2.5H19a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Z"/><circle cx="12" cy="13" r="3.5"/>',
  image:
    '<rect x="3.75" y="3.75" width="16.5" height="16.5" rx="2.75"/><circle cx="8.55" cy="8.65" r="1.62" fill="currentColor" stroke="none"/><path d="m4 16.85 4.85-4.5 4 3.65 2.85-2.85 4.3 3.7"/>',
  key: '<circle cx="8.35" cy="8.35" r="4.3"/><path d="m11.4 11.4 8.75 8.75m-5.55-5.55 2.15-2.15m.95 5.25 2.15-2.15"/>',
  keyboard:
    '<rect x="3.45" y="5.7" width="17.1" height="12.6" rx="2.5"/><circle cx="7.4" cy="10.15" r="1.1" fill="currentColor" stroke="none"/><circle cx="12" cy="10.15" r="1.1" fill="currentColor" stroke="none"/><circle cx="16.6" cy="10.15" r="1.1" fill="currentColor" stroke="none"/><path d="M8.1 14.3h7.8"/>',
  'environment-link': '<path d="M3 8h17l-4-4M21 16H4l4 4"/>',
  connection:
    '<path d="M8.4 3.65v4.1m7.2-4.1v4.1M6.45 7.75h11.1v3.65a5.55 5.55 0 0 1-11.1 0V7.75ZM12 16.95v3.4"/>',
  // Keep the disconnected glyph in the same plug family; the slash is the state change.
  'connection-off':
    '<path d="M8.4 3.65V5m7.2-1.35v4.1m-3.7 0h5.65v3.65c0 .56-.08 1.1-.24 1.61M6.45 10.5v.9a5.55 5.55 0 0 0 7.9 5.02M12 16.95v3.4M3.75 3.75l16.5 16.5"/>',
  search: '<circle cx="10.45" cy="10.45" r="6.45"/><path d="m15.05 15.05 5 5"/>',
  plus: '<path d="M12 4.25v15.5m-7.75-7.75h15.5"/>',
  speaker: '<path d="M3 9h4l5-4v14l-5-4H3zM15.5 8.5a5 5 0 0 1 0 7M18 5.5a9 9 0 0 1 0 13"/>',
  speakerMuted: '<path d="M3 9h4l5-4v14l-5-4H3zM16 9.5l5 5m0-5-5 5"/>',
  close: '<path d="m6.3 6.3 11.4 11.4m0-11.4L6.3 17.7"/>',
  check: '<path d="m3.9 12 5.5 5.5 10.8-11.1"/>',
  more: '<circle cx="5" cy="12" r="2" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="2" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="2" fill="currentColor" stroke="none"/>',
  edit: '<path d="M4.4 19.6l.9-4.55L15.9 4.45a1.75 1.75 0 0 1 2.48 0l1.17 1.17a1.75 1.75 0 0 1 0 2.48L8.95 18.7l-4.55.9ZM14.4 5.95l3.65 3.65"/>',
  delete:
    '<path d="M4.5 6.75h15m-10.25 0v-2h5.5v2M6.2 7l.9 11.4a2.1 2.1 0 0 0 2.1 1.95h5.6a2.1 2.1 0 0 0 2.1-1.95L17.8 7M10 11v5.3m4-5.3v5.3"/>',
  copy: '<rect x="8.1" y="8.1" width="12.15" height="12.15" rx="2.4"/><path d="M16.1 8.1V6.15a2.4 2.4 0 0 0-2.4-2.4H6.15a2.4 2.4 0 0 0-2.4 2.4v7.55a2.4 2.4 0 0 0 2.4 2.4H8.1"/>',
  paste:
    '<path d="M8.25 5.2h-2A2 2 0 0 0 4.25 7.2v11.05a2 2 0 0 0 2 2h11.5a2 2 0 0 0 2-2V7.2a2 2 0 0 0-2-2h-2m-7 6.9h6.5m-6.5 4h4.35"/><rect x="8.25" y="3.5" width="7.5" height="3.6" rx="1.2"/>',
  clear:
    '<path d="m4.4 13.65 8.55-8.55a1.65 1.65 0 0 1 2.35 0l4.05 4.05a1.65 1.65 0 0 1 0 2.35l-8.55 8.55H8.1l-3.7-3.7a1.9 1.9 0 0 1 0-2.7Zm4.35-4.35 6.65 6.65m-4.6 4.1h8.4"/>',
  'chevron-left': '<path d="m14.65 6.4-5.6 5.6 5.6 5.6"/>',
  'chevron-right': '<path d="m9.35 6.4 5.6 5.6-5.6 5.6"/>',
  'chevron-up': '<path d="m6.4 14.65 5.6-5.6 5.6 5.6"/>',
  'chevron-down': '<path d="m6.4 9.35 5.6 5.6 5.6-5.6"/>',
  'arrow-up': '<path d="M12 19.75V4.25m-5.5 5.5 5.5-5.5 5.5 5.5"/>',
  'arrow-down': '<path d="M12 4.25v15.5m-5.5-5.5 5.5 5.5 5.5-5.5"/>',
  swap: '<path d="M4.4 7.6h15.2m-3.6-3.6 3.6 3.6-3.6 3.6m3.6 5.2H4.4M8 12.8l-3.6 3.6L8 20"/>',
  back: '<path d="M19.75 12H4.25m5.5-5.5L4.25 12l5.5 5.5"/>',
  'to-bottom': '<path d="M12 3.75v11.1m-4.55-4.55L12 14.85l4.55-4.55M5 20.25h14"/>',
  'external-link':
    '<path d="M13.65 4.15h6.2v6.2m0-6.2L10.2 13.8m-.75-8.45h-3a2.3 2.3 0 0 0-2.3 2.3v9.9a2.3 2.3 0 0 0 2.3 2.3h9.9a2.3 2.3 0 0 0 2.3-2.3v-3"/>',
  fullscreen: '<path d="M8.75 4.25h-4.5v4.5m11-4.5h4.5v4.5m0 6.5v4.5h-4.5m-6.5 0h-4.5v-4.5"/>',
  restore: '<path d="M4.25 8.75h4.5v-4.5m6.5 0v4.5h4.5m0 6.5h-4.5v4.5m-6.5 0v-4.5h-4.5"/>',
  'project-add':
    '<path d="M12.5 7H11.5C10 7 10 4.5 8.25 4.5H5.4A2.4 2.4 0 0 0 3 6.9V17.3A2.45 2.45 0 0 0 5.45 19.75H18.05A2.45 2.45 0 0 0 20.5 17.3V11.5M18.5 2.75v5.5m-2.75-2.75h5.5"/>',
  'session-add':
    '<path d="M11.5 4.75H8.25A4.75 4.75 0 0 0 3.5 9.5v3.25a4.75 4.75 0 0 0 1.75 3.6V20l4.25-2.5h6.25a4.75 4.75 0 0 0 4.75-4.75v-1.5m-2-8.3v5.6m-2.8-2.8h5.6"/>',
  star: '<path d="M12 3.35l2.7 5.53 6.1.88-4.4 4.28 1.04 6.07L12 17.25l-5.44 2.86 1.04-6.07-4.4-4.28 6.1-.88L12 3.35Z"/>',
  'star-filled':
    '<path d="M12 3.35l2.7 5.53 6.1.88-4.4 4.28 1.04 6.07L12 17.25l-5.44 2.86 1.04-6.07-4.4-4.28 6.1-.88L12 3.35Z" fill="currentColor" stroke-width="1.2"/>',
  pin: '<path d="M8.8 4.75A1.65 1.65 0 0 1 10.45 3.1h3.1a1.65 1.65 0 0 1 1.65 1.65l-.65 4.05 2.65 3.1a1.6 1.6 0 0 1-1.2 2.65H8a1.6 1.6 0 0 1-1.2-2.65l2.65-3.1-.65-4.05ZM12 14.55v6.65" transform="translate(-.4 .35) rotate(45 12 12)"/>',
  'pin-off':
    '<path d="M9.15 7 8.8 4.75A1.65 1.65 0 0 1 10.45 3.1h3.1a1.65 1.65 0 0 1 1.65 1.65L14.85 7M17.55 12.8A1.6 1.6 0 0 1 16 14.55H8a1.6 1.6 0 0 1-1.55-1.75M12 14.55v6.65" transform="translate(-.4 .35) rotate(45 12 12)"/><path d="M5.65 3.65l14.5 14.5"/>',
  clock: '<circle cx="12" cy="12" r="8.75"/><path d="M12 7.35v4.8l3.35 1.9"/>',
  share:
    '<path d="m8.45 10.65 7.15-4.1m-7.15 6.8 7.15 4.1"/><circle cx="6.25" cy="12" r="2.45"/><circle cx="17.75" cy="5.3" r="2.45"/><circle cx="17.75" cy="18.7" r="2.45"/>',
  link: '<path d="m10 7.2 2.65-2.65a4.8 4.8 0 0 1 6.8 6.8l-2.65 2.65m-2.8 2.8-2.65 2.65a4.8 4.8 0 0 1-6.8-6.8l2.65-2.65m1.5 5.3 6.6-6.6"/>',
  upload:
    '<path d="M12 13.75V3.85m-4.4 4.4 4.4-4.4 4.4 4.4M4.65 15.75v2.5a1.9 1.9 0 0 0 1.9 1.9h10.9a1.9 1.9 0 0 0 1.9-1.9v-2.5"/>',
  download:
    '<path d="M12 3.85v9.9m-4.4-4.4 4.4 4.4 4.4-4.4M4.65 15.75v2.5a1.9 1.9 0 0 0 1.9 1.9h10.9a1.9 1.9 0 0 0 1.9-1.9v-2.5"/>',
  attachment:
    '<path d="M16.8 7v9.7a4.8 4.8 0 0 1-9.6 0v-11a3.2 3.2 0 0 1 6.4 0v10.5a1.6 1.6 0 0 1-3.2 0V7" stroke-width="1.6"/>',
  send: '<path d="M12 19.5V5M5.5 11.5 12 5l6.5 6.5" stroke-width="2.5"/>',
  stop: '<rect x="5.6" y="5.6" width="12.8" height="12.8" rx="2.6" fill="currentColor" stroke="none"/>',
  queue:
    '<path d="M9.1 5.75h10.65M9.1 12h10.65M9.1 18.25h7.4"/><circle cx="4.65" cy="5.75" r="1.26" fill="currentColor" stroke="none"/><circle cx="4.65" cy="12" r="1.26" fill="currentColor" stroke="none"/><circle cx="4.65" cy="18.25" r="1.26" fill="currentColor" stroke="none"/>',
  'quick-prompt':
    '<rect x="3.5" y="3.5" width="17" height="17" rx="3.5"/><path d="M10.9 7 9 17m6-10-1.9 10M7.5 10H17M7 14h9.5" stroke-width="1.55"/>',
  quote: '<path d="M4 4v16" stroke-width="2.5"/><path d="M9 6h11M9 12h8M9 18h11"/>',
  'element-picker':
    '<path d="M19.25 9V6.75a2.5 2.5 0 0 0-2.5-2.5h-10a2.5 2.5 0 0 0-2.5 2.5v10a2.5 2.5 0 0 0 2.5 2.5H9" stroke-dasharray="1 3"/><path d="M12.6 19v-6.4H19m-6.4 0 7.65 7.65"/>',
  adjustments:
    '<path d="M4.3 7.4h2.5m4.5 0h8.4m-15.4 9.2h8.4m4.5 0h2.5"/><circle cx="9.05" cy="7.4" r="2.25"/><circle cx="14.95" cy="16.6" r="2.25"/>',
  reasoning:
    '<path d="M9.85 7.5c.75 4.45 2.15 5.85 6.6 6.6-4.45.75-5.85 2.15-6.6 6.6-.75-4.45-2.15-5.85-6.6-6.6 4.45-.75 5.85-2.15 6.6-6.6Z"/><path d="M18 3c.38 1.83 1.02 2.47 2.85 2.85-1.83.38-2.47 1.02-2.85 2.85-.38-1.83-1.02-2.47-2.85-2.85C16.98 5.47 17.62 4.83 18 3Z"/>',
  'agent-session':
    '<rect x="4" y="7.25" width="16" height="12.25" rx="3.75"/><path d="M12 4v3.25"/><circle cx="9.15" cy="13.25" r="1.19" fill="currentColor" stroke="none"/><circle cx="14.85" cy="13.25" r="1.19" fill="currentColor" stroke="none"/>',
  'agent-settings':
    '<path d="M12 7H7a4 4 0 0 0-4 4v5a4 4 0 0 0 4 4h8a4 4 0 0 0 4-4v-4"/><path fill="currentColor" stroke="none" d="M18 1q.85 4.15 5 5-4.15.85-5 5-.85-4.15-5-5 4.15-.85 5-5Z"/><circle cx="8.1" cy="13.5" r="1.2" fill="currentColor" stroke="none"/><circle cx="13.9" cy="13.5" r="1.2" fill="currentColor" stroke="none"/>',
  'agent-session-off':
    '<path d="M3.5 3.5l17 17M12 4v3.25h4.25A3.75 3.75 0 0 1 20 11v4.75M6.25 7.56A3.75 3.75 0 0 0 4 11v4.75a3.75 3.75 0 0 0 3.75 3.75h8.5q.9 0 1.65-.38"/><circle cx="8.7" cy="13.75" r="1.19" fill="currentColor" stroke="none"/>',
  'agent-collaboration':
    '<path d="M12.75 5.35h4.4a3.6 3.6 0 0 1 3.6 3.6v3.8a3.6 3.6 0 0 1-2.25 3.35M16.65 3v2.35M9.35 6.65v3.05"/><rect x="3.15" y="9.7" width="12.4" height="10.8" rx="3.3"/><circle cx="6.9" cy="14.9" r="1.06" fill="currentColor" stroke="none"/><circle cx="11.8" cy="14.9" r="1.06" fill="currentColor" stroke="none"/><circle cx="18.15" cy="10.7" r="1.04" fill="currentColor" stroke="none"/>',
  terminal:
    '<rect x="3.5" y="4.75" width="17" height="14.5" rx="2.6"/><path d="m7.5 9 2.65 3-2.65 3m5.2 0h3.65"/>',
  'file-change':
    '<path d="M13.75 3.75H7.5A2.25 2.25 0 0 0 5.25 6v12a2.25 2.25 0 0 0 2.25 2.25h9A2.25 2.25 0 0 0 18.75 18V8.75l-5-5Zm0 0v3.5a1.5 1.5 0 0 0 1.5 1.5h3.5"/><path d="M8.8 10h2.15m2.85 1.55 1.6 1.6-3.55 3.55-2.45.75.75-2.45Z"/>',
  'task-list':
    '<path d="m3.8 5.5 1.4 1.4 2.25-2.5M10.4 5.75h9.35M3.8 11.75l1.4 1.4 2.25-2.5M10.4 12h9.35m-15.95 6 1.4 1.4 2.25-2.5m2.95 1.35h9.35"/>',
  skill:
    '<path d="M12 6.1c-2.7-1.85-5.25-2.15-8.15-1.25v14.4c2.9-.9 5.45-.6 8.15 1.25 2.7-1.85 5.25-2.15 8.15-1.25V4.85c-2.9-.9-5.45-.6-8.15 1.25Zm0 0v14.4"/>',
  web: '<circle cx="12" cy="12" r="8.75"/><path d="M3.25 12h17.5M12 3.25c-4.7 4.05-4.7 13.45 0 17.5 4.7-4.05 4.7-13.45 0-17.5Z"/>',
  tool: '<path d="M13.9 4.1a5.55 5.55 0 0 0-5.25 7.45l-4.5 4.6a2.45 2.45 0 0 0 3.47 3.47l4.6-4.5a5.55 5.55 0 0 0 7.68-5.72l-3.55 2.3-4-4.1 1.55-3.5Z"/>',
  refresh:
    '<path d="M20.3 8.75a8.5 8.5 0 0 0-13.8-2.8L4.5 8M4.5 4v4h4m-4.8 7.25a8.5 8.5 0 0 0 13.8 2.8l2-2.05m0 4v-4h-4"/>',
  retry: '<path d="M4.5 8.55a8.25 8.25 0 1 1 .2 7.3M4.5 4.15v4.4h4.4"/>',
  undo: '<path d="M4.5 12a8 8 0 1 0 2.5-5.8L4.5 8.55m0-4.4v4.4h4.4"/>',
  branch:
    '<path d="M6.75 7.4v9.2m0-2.5h4.35a6.15 6.15 0 0 0 6.15-6.15V7.4"/><circle cx="6.75" cy="5.25" r="2.15"/><circle cx="6.75" cy="18.75" r="2.15"/><circle cx="17.25" cy="5.25" r="2.15"/>',
  success: '<circle cx="12" cy="12" r="8.75"/><path d="m7.65 12 2.9 2.9 5.8-5.8"/>',
  'circle-x': '<circle cx="12" cy="12" r="8.75"/><path d="m9.15 9.15 5.7 5.7m0-5.7-5.7 5.7"/>',
  warning:
    '<path d="M10.2 4.8a2.05 2.05 0 0 1 3.6 0l6.9 11.85a2 2 0 0 1-1.73 3H5.03a2 2 0 0 1-1.73-3L10.2 4.8ZM12 9.15v3.85"/><circle cx="12" cy="16.25" r="1.14" fill="currentColor" stroke="none"/>',
  'loading-action':
    '<path d="M12 2.5v4.25" transform="rotate(0 12 12)"/><path d="M12 2.5v4.25" transform="rotate(45 12 12)"/><path d="M12 2.5v4.25" transform="rotate(90 12 12)"/><path d="M12 2.5v4.25" transform="rotate(135 12 12)"/><path d="M12 2.5v4.25" transform="rotate(180 12 12)"/><path d="M12 2.5v4.25" transform="rotate(225 12 12)"/><path d="M12 2.5v4.25" transform="rotate(270 12 12)"/><path d="M12 2.5v4.25" transform="rotate(315 12 12)"/>',
  'loading-content': '<path d="M20.75 12A8.75 8.75 0 1 1 12 3.25"/>',
  lock: '<rect x="4.75" y="9.7" width="14.5" height="10.9" rx="2.45"/><path d="M8.15 9.7V7.15a3.85 3.85 0 0 1 7.7 0V9.7M12 14.05v2.2"/>',
  unlock:
    '<rect x="4.75" y="9.7" width="14.5" height="10.9" rx="2.45"/><path d="M8.15 9.7V7.15a3.85 3.85 0 0 1 7.3-1.7M12 14.05v2.2"/>',
  view: '<path d="M2.85 12C5.2 7.7 8.35 5.75 12 5.75S18.8 7.7 21.15 12c-2.35 4.3-5.5 6.25-9.15 6.25S5.2 16.3 2.85 12Z"/><circle cx="12" cy="12" r="2.6"/>',
  'view-off':
    '<path d="M9.55 6a10 10 0 0 1 2.45-.25c3.65 0 6.8 1.95 9.15 6.25a14 14 0 0 1-3.15 3.75m-3.55 2.25c-.8.17-1.6.25-2.45.25-3.65 0-6.8-1.95-9.15-6.25A14 14 0 0 1 6 8.25M3.75 3.75l16.5 16.5"/>',
  'zoom-in':
    '<circle cx="10.45" cy="10.45" r="6.45"/><path d="m15.05 15.05 5 5M10.45 7.65v5.6m-2.8-2.8h5.6"/>',
  'zoom-out': '<circle cx="10.45" cy="10.45" r="6.45"/><path d="m15.05 15.05 5 5M7.65 10.45h5.6"/>',
  pan: '<path d="M12 3.75v16.5M3.75 12h16.5M9.25 6.5 12 3.75l2.75 2.75m-5.5 11 2.75 2.75 2.75-2.75M6.5 9.25 3.75 12l2.75 2.75m11-5.5L20.25 12l-2.75 2.75"/>',
  'rotate-left': '<path d="M5.75 6.6A8.1 8.1 0 1 1 3.9 12m1.85-8.9v3.5h3.5"/>',
  'rotate-right': '<path d="M18.25 6.6A8.1 8.1 0 1 0 20.1 12m-1.85-8.9v3.5h-3.5"/>',
  fit: '<rect x="7.35" y="7.35" width="9.3" height="9.3" rx="1.4"/><path d="M7.9 3.75H3.75V7.9m12.35-4.15h4.15V7.9m0 8.2v4.15H16.1m-8.2 0H3.75V16.1"/>',
  split:
    '<rect x="3.5" y="4.5" width="17" height="15" rx="2.75"/><path d="M12 4.5v15M6.9 9.3h1.9m-1.9 4.2h1.9m6.4-2.8h1.9m-1.9 4.2h1.9"/>',
  empty:
    '<path d="M3.8 10.25 6.4 5.8A2 2 0 0 1 8.15 4.8h7.7a2 2 0 0 1 1.75 1l2.6 4.45v7.45a2.5 2.5 0 0 1-2.5 2.5H6.3a2.5 2.5 0 0 1-2.5-2.5v-7.45Zm0 0h4.3l1.55 3.35h4.7l1.55-3.35h4.3"/>',
  'source-code': '<path d="m8 6.5-4.65 5.5L8 17.5m8-11 4.65 5.5L16 17.5m-2.1-13-3.8 15"/>',
  tag: '<path d="M4.2 6.25a2.05 2.05 0 0 1 2.05-2.05h4.7a2.05 2.05 0 0 1 1.45.6l7 7a2 2 0 0 1 0 2.83l-4.77 4.77a2 2 0 0 1-2.83 0l-7-7a2.05 2.05 0 0 1-.6-1.45v-4.7Z"/><circle cx="8.18" cy="8.18" r="1.24" fill="currentColor" stroke="none"/>',
  user: '<circle cx="12" cy="7.5" r="3.35"/><path d="M4.7 19.8v-1.25a4.95 4.95 0 0 1 4.95-4.95h4.7a4.95 4.95 0 0 1 4.95 4.95v1.25"/>',
  users:
    '<circle cx="9.1" cy="7.5" r="3.25"/><path d="M3.75 19.85v-1.75a4.5 4.5 0 0 1 4.5-4.5h1.7a4.5 4.5 0 0 1 4.5 4.5v1.75m1.25-15.5a3.25 3.25 0 0 1 0 6.3m2.15 3.2a4.35 4.35 0 0 1 2.4 3.9v2.1"/>',
  organization:
    '<rect x="8.25" y="3.45" width="7.5" height="4.65" rx="1.45"/><path d="M12 8.1v4.85m-5.75 3.2v-3.2h11.5v3.2"/><rect x="3.5" y="16.15" width="5.5" height="4.4" rx="1.35"/><rect x="15" y="16.15" width="5.5" height="4.4" rx="1.35"/>',
  shield:
    '<path d="M12 3.75 19.7 7.1v5.25c0 3.6-2.85 6.15-7.7 8-4.85-1.85-7.7-4.4-7.7-8V7.1L12 3.75Z"/><path d="M12 8.45v6.4"/>',
  grant:
    '<path d="M12 3.75 19.7 7.1v5.25c0 3.6-2.85 6.15-7.7 8-4.85-1.85-7.7-4.4-7.7-8V7.1L12 3.75Z"/><path d="m8.7 12 2.4 2.4 4.2-4.2"/>',
  oauth:
    '<path d="M12.6 4.65h4.05a2.2 2.2 0 0 1 2.2 2.2v10.3a2.2 2.2 0 0 1-2.2 2.2H12.6M4.5 12h9.6m-3.65-3.65L14.1 12l-3.65 3.65"/>',
  license:
    '<path d="M9.5 19.5H6.25a2 2 0 0 1-2-2V5.75a2 2 0 0 1 2-2h11.5a2 2 0 0 1 2 2v2.5M8 7.75h7m-7 4h2.4"/><circle cx="16" cy="13.8" r="3.1"/><path d="m13.95 16.15-.95 4.05 3-1.25 3 1.25-.95-4.05"/>',
  audit:
    '<rect x="3.9" y="3.75" width="16.2" height="16.5" rx="2.4"/><path d="M11.25 8h4.9m-4.9 4h4.9m-4.9 4h3.4"/><circle cx="7.9" cy="8" r="1.02" fill="currentColor" stroke="none"/><circle cx="7.9" cy="12" r="1.02" fill="currentColor" stroke="none"/><circle cx="7.9" cy="16" r="1.02" fill="currentColor" stroke="none"/>',
  model:
    '<path d="M10.95 3.75a2.1 2.1 0 0 1 2.1 0l5.8 3.35a2.1 2.1 0 0 1 1.05 1.82v6.16a2.1 2.1 0 0 1-1.05 1.82l-5.8 3.35a2.1 2.1 0 0 1-2.1 0l-5.8-3.35a2.1 2.1 0 0 1-1.05-1.82V8.92A2.1 2.1 0 0 1 5.15 7.1l5.8-3.35ZM4.55 7.95 12 12.2l7.45-4.25M12 12.2v8.3"/>',
  secret:
    '<rect x="4" y="9.7" width="16" height="10.9" rx="2.45"/><path d="M8.15 9.7V7.15a3.85 3.85 0 0 1 7.7 0V9.7"/><circle cx="8" cy="15.2" r="1.14" fill="currentColor" stroke="none"/><circle cx="12" cy="15.2" r="1.14" fill="currentColor" stroke="none"/><circle cx="16" cy="15.2" r="1.14" fill="currentColor" stroke="none"/>',
  'skill-source':
    '<rect x="4.15" y="6.2" width="15.7" height="14.15" rx="2.4"/><path d="M7.25 3.7h9.5M9.25 6.2v7.25l2.75-1.8 2.75 1.8V6.2"/>',
  mail: '<rect x="3.65" y="5.15" width="16.7" height="13.7" rx="2.6"/><path d="m4.15 6.75 6.4 4.55a2.5 2.5 0 0 0 2.9 0l6.4-4.55"/>',
  system:
    '<rect x="3.5" y="4.5" width="17" height="15" rx="2.75"/><path d="M3.5 8.75h17M12 14.9v1.8"/><circle cx="12" cy="11.95" r="1.03" fill="currentColor" stroke="none"/>'
} as const;

export type MarIconName = keyof typeof iconShapes | 'error' | 'clear-input';

/** Keep control roles distinct while registering their shared geometry only once. */
export function marIconShape(name: MarIconName): string {
  return iconShapes[name === 'error' || name === 'clear-input' ? 'circle-x' : name];
}

/** Only trusted UI code supplies names; no user SVG is accepted. */
export function marIconSvg(name: MarIconName): string {
  return `<svg class="mar-icon" data-mar-icon="${name}" xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${marIconShape(name)}</svg>`;
}
