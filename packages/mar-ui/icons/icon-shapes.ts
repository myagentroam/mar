// Reviewed static SVG geometry. Shared by Vue and trusted Markdown controls.
export const iconShapes = {
  subtract: '<path d="M5 12h14" />',
  automation:
    '<path d="M14.2 19.7H6.1a3 3 0 0 1-3-3V7.8a3 3 0 0 1 3-3h10.6a3 3 0 0 1 3 3v4.35M7.5 3.2v3.2m7.8-3.2v3.2M3.1 9.25h16.6"/><path d="m17.65 11.7-4.85 5.15h4l-.85 4.65 5.35-6.4h-4Z" stroke-width="1.55"/>',
  eye: '<path d="M2.5 12s3.5-5.5 9.5-5.5 9.5 5.5 9.5 5.5-3.5 5.5-9.5 5.5S2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.3"/>',
  'eye-off':
    '<path d="M3.5 3.5l17 17m-4.3-4.3c-1.2.8-2.6 1.3-4.2 1.3C6 17.5 2.5 12 2.5 12s1.1-1.8 3.4-3.4m3-1.6c1-.3 2-.5 3.1-.5 6 0 9.5 5.5 9.5 5.5s-.7 1.1-2 2.4"/>',
  github:
    '<path fill="currentColor" stroke="none" d="M12 .75a11.25 11.25 0 0 0-3.56 21.92c.56.1.77-.24.77-.54v-2.1c-3.13.68-3.79-1.33-3.79-1.33-.51-1.3-1.25-1.64-1.25-1.64-1.02-.7.08-.69.08-.69 1.13.08 1.72 1.16 1.72 1.16 1 1.72 2.63 1.22 3.27.94.1-.73.39-1.22.72-1.5-2.5-.29-5.13-1.25-5.13-5.56 0-1.23.44-2.24 1.16-3.03-.12-.28-.5-1.43.11-2.98 0 0 .95-.3 3.1 1.16a10.8 10.8 0 0 1 5.65 0c2.15-1.46 3.1-1.16 3.1-1.16.61 1.55.23 2.7.11 2.98.72.79 1.16 1.8 1.16 3.03 0 4.32-2.63 5.27-5.14 5.55.41.36.77 1.04.77 2.09v3.08c0 .3.2.65.78.54A11.25 11.25 0 0 0 12 .75Z"/>',
  gitlab:
    '<path fill="currentColor" stroke="none" d="m22.55 9.45-.03-.08-3-7.82a.78.78 0 0 0-1.47.08l-2.02 6.2H7.97L5.95 1.63a.78.78 0 0 0-1.47-.08l-3 7.82-.03.08a5.57 5.57 0 0 0 1.85 6.44l.01.01.03.02 4.56 3.41 2.26 1.71 1.37 1.04a.8.8 0 0 0 .94 0l1.37-1.04 2.26-1.71 4.59-3.43.01-.01a5.57 5.57 0 0 0 1.85-6.44Z"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2.5"/><path d="M3 10h18M8 3v4m8-4v4" />',
  'calendar-check':
    '<path d="M10.7 19.7H6.1a3 3 0 0 1-3-3V7.8a3 3 0 0 1 3-3h10.6a3 3 0 0 1 3 3v2M7.5 3.2v3.2m7.8-3.2v3.2M3.3 9.25h8.15"/><circle cx="16.6" cy="16.4" r="4.45"/><path d="M16.6 14.35v2.2l1.4.85" stroke-width="1.45"/>',
  'chevrons-left': '<path d="m11 6-6 6 6 6m8-12-6 6 6 6" />',
  'chevrons-right': '<path d="m5 6 6 6-6 6m8-12 6 6-6 6" />',
  workspace:
    '<rect x="3.5" y="4" width="17" height="12.5" rx="2.5"/><path d="m7 8 2.75 2.25L7 12.5m5.5 0h4M12 16.5v4M8 20.5h8"/>',
  desktop:
    '<rect x="3.5" y="4" width="17" height="12.5" rx="2.5"/><path d="M12 16.5v4M8 20.5h8"/><path d="M8.25 6.75v4.4l1.32-1.44 1.04 2.08 1.2-.6-1.04-2.08 1.88-.28Z" stroke-width="1"/>',
  node: '<rect x="3.5" y="4" width="17" height="12.5" rx="2.5"/><path d="M12 16.5v4M8 20.5h8"/>',
  conversation:
    '<path d="M9 4h6a6 6 0 0 1 6 6v3a6 6 0 0 1-6 6H9l-5 2v-5.5A6 6 0 0 1 3 12v-2a6 6 0 0 1 6-6Z" /><circle cx="8" cy="11.5" r="0.9" fill="currentColor" stroke="none"/><circle cx="12" cy="11.5" r="0.9" fill="currentColor" stroke="none"/><circle cx="16" cy="11.5" r="0.9" fill="currentColor" stroke="none"/>',
  // The mode entry uses message lines rather than the generic conversation glyph's typing dots.
  'conversation-mode':
    '<path d="M8.35 4.25h7.3c3.18 0 5.1 1.92 5.1 5.1v3.05c0 3.18-1.92 5.1-5.1 5.1h-5.4L5.6 20.15v-3.36c-1.55-.72-2.35-2.2-2.35-4.39V9.35c0-3.18 1.92-5.1 5.1-5.1Z"/><path d="M8.05 9.4h7.9m-7.9 3.65h5"/>',
  administration:
    '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M10.75 8h6.75M6.5 16h6.75"/><circle cx="8.5" cy="8" r="2.25"/><circle cx="15.5" cy="16" r="2.25"/>',
  settings:
    '<path d="M9.7 3.5h4.6l.7 2.7 2 .9 2.5-.8 2.2 3.8-1.9 1.8v2.2l1.9 1.8-2.2 3.8-2.5-.8-2 .9-.7 2.7H9.7L9 19.8l-2-.9-2.5.8-2.2-3.8L4.2 14v-2.2l-1.9-1.8 2.2-3.8 2.5.8 2-.9.7-2.6Z" transform="translate(1.2 .4) scale(.9)"/><circle cx="12" cy="12" r="3"/>',
  'bar-chart': '<path d="M4 4v14a2 2 0 0 0 2 2h14M8.5 15.5v-3m5 3V6m5 9.5v-6"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.75V5m0 14v2.25M2.75 12H5m14 0h2.25M5.5 5.5l1.6 1.6m9.8 9.8 1.6 1.6m0-13-1.6 1.6m-9.8 9.8-1.6 1.6"/>',
  palette:
    '<path d="M12 3.5a8.5 8.5 0 1 0 0 17h1a1.9 1.9 0 0 0 1.4-3.2 1.65 1.65 0 0 1 1.2-2.75h1.65a3.25 3.25 0 0 0 3.2-3.8A8.5 8.5 0 0 0 12 3.5Z"/><path d="M7.55 12h.05M9.35 8.3h.05m4.15-.55h.05m3.15 2.5h.05" stroke-width="2.35"/>',
  'activity-inbox':
    '<path d="M3.15 11.75 6.6 5.3A2.5 2.5 0 0 1 8.8 4h6.4a2.5 2.5 0 0 1 2.2 1.3l3.45 6.45v5.5a2.75 2.75 0 0 1-2.75 2.75H5.9a2.75 2.75 0 0 1-2.75-2.75ZM3.2 11.75h4.25l1.6 2.15a1.8 1.8 0 0 0 1.45.72h3a1.8 1.8 0 0 0 1.45-.72l1.6-2.15h4.25"/>',
  'recent-sessions':
    '<path d="M18.5 8.75v-3A2.5 2.5 0 0 0 16 3.25H5a2.5 2.5 0 0 0-2.5 2.5v7a2.5 2.5 0 0 0 2.5 2.5h.5"/><path d="M6.75 6h5.5" stroke-width="1.4"/><rect x="5.5" y="8.75" width="16" height="12" rx="2.5"/><path d="M10.5 12.75h6m-6 4h4"/>',
  'session-list':
    '<path d="M4.25 5h1.75M4.25 12h1.75M4.25 19h1.75M10 5h10.25M10 12h10.25M10 19h10.25" stroke-width="2.15"/>',
  notification:
    '<path d="M6.5 9.5a5.5 5.5 0 0 1 11 0V13l2 3a.7.7 0 0 1-.6 1H5.1a.7.7 0 0 1-.6-1l2-3V9.5Zm3 11h5"/>',
  menu: '<path d="M4 6.5h16M4 12h16M4 17.5h16" />',
  sidebar: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M10.25 4v16"/>',
  'sidebar-expanded':
    '<path d="M6 4h4.25v16H6a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3Z" fill="currentColor" stroke="none"/><rect x="3" y="4" width="18" height="16" rx="3"/>',
  'panel-right': '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M13.75 4v16"/>',
  'panel-right-expanded':
    '<path d="M18 4h-4.25v16H18a3 3 0 0 0 3-3V7a3 3 0 0 0-3-3Z" fill="currentColor" stroke="none"/><rect x="3" y="4" width="18" height="16" rx="3"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9 8.8a3 3 0 0 1 6 0c0 1.55-1.3 2.1-2.2 2.8-.55.45-.8.9-.8 1.8" /><circle cx="12" cy="17" r="1.1" fill="currentColor" stroke="none"/>',
  info: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="7.25" r="1.1" fill="currentColor" stroke="none"/><path d="M12 10.75v6" />',
  power: '<path d="M12 3v8M7 5.5a8 8 0 1 0 10 0" />',
  folder:
    '<path d="M3 8V6a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8Z" />',
  'path-relative':
    '<path d="M3 8V6a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8Z"/><circle cx="8.75" cy="16.75" r="1.1" fill="currentColor" stroke="none"/><path d="m15 10.5-3.25 7"/>',
  'path-absolute':
    '<path d="M3 8V6a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8Z"/><path d="m13.5 10.5-3.25 7"/>',
  'folder-open':
    '<path d="M3 17V6a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v1M5 20h13a2 2 0 0 0 2-1.6l1.5-6.3a1.3 1.3 0 0 0-1.3-1.6H7a2 2 0 0 0-2 1.6L3.3 18A1.6 1.6 0 0 0 5 20Z" />',
  'folder-add':
    '<path d="M3 8V6a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8Z" /><path d="M12 10.5v6m-3-3h6" />',
  document:
    '<path d="M14.5 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7.5L14.5 3Zm0 0v3A1.5 1.5 0 0 0 16 7.5h3"/><path d="M8.5 12h7m-7 4h5"/>',
  'sticky-note':
    '<path d="M14.5 20.5h-8a3 3 0 0 1-3-3v-11a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3v8l-6 6Z"/><path d="M14.5 20.5V17a2.5 2.5 0 0 1 2.5-2.5h3.5M8 8.5h8m-8 4h3.5"/>',
  'document-add':
    '<path d="M14.5 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7.5L14.5 3Zm0 0v3A1.5 1.5 0 0 0 16 7.5h3"/><path d="M8.5 10.5h7m-7 3h3M14 14.5v4m-2-2h4"/>',
  'document-save':
    '<path d="M14.5 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7.5L14.5 3Zm0 0v3A1.5 1.5 0 0 0 16 7.5h3"/><path d="m8.5 14 2.5 2.5 4.5-4.5"/>',
  collection:
    '<rect x="6.5" y="7" width="13.5" height="13.5" rx="2.2"/><path d="M16 4H5.5a2 2 0 0 0-2 2v10m6.75-5h6m-6 4h4"/>',
  'session-tree':
    '<path d="M9 12h2.75m4.25-5.75h-2.25a2 2 0 0 0-2 2v7.5a2 2 0 0 0 2 2H16"/><rect x="2.75" y="8.5" width="6.25" height="7" rx="2"/><rect x="16" y="4" width="5.25" height="4.5" rx="1.4"/><rect x="16" y="15.5" width="5.25" height="4.5" rx="1.4"/>',
  'collaboration-network':
    '<path d="m10 10.5-3-4m3 7-3 4m7-5.5h4"/><circle cx="5.5" cy="4.5" r="2"/><circle cx="5.5" cy="19.5" r="2"/><circle cx="11.5" cy="12" r="2.5"/><circle cx="20" cy="12" r="2"/>',
  'locate-current':
    '<path d="M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5"/><circle cx="12" cy="12" r="3"/>',
  image:
    '<rect x="3.5" y="3.5" width="17" height="17" rx="2.8"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m4 17 5-5 4 4 3-3 4 4" />',
  key: '<circle cx="8" cy="8" r="4.5"/><path d="m11.3 11.3 9.2 9.2m-5.8-5.8 2.5-2.5m.3 5.3 2.5-2.5" />',
  keyboard:
    '<rect x="3" y="5.5" width="18" height="13" rx="2.5"/><path d="M7 10h.1m4.9 0h.1m4.9 0h.1M8 14.5h8"/>',
  connection: '<path d="M8 3.5v4m8-4v4M6 7.5h12v4a6 6 0 0 1-12 0v-4Zm6 10v3" />',
  // Tabler Icons link-off (MIT); see icon-shapes.NOTICE.txt.
  'connection-off':
    '<path d="M9 15l3-3m2-2 1-1"/><path d="M11 6l.463-.536a5 5 0 0 1 7.071 7.072l-.534 .464"/><path d="M3 3l18 18"/><path d="M13 18l-.397 .534a5.068 5.068 0 0 1-7.127 0a4.972 4.972 0 0 1 0-7.071l.524-.463"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.2 15.2 5.3 5.3" />',
  plus: '<path d="M12 4.5v15M4.5 12h15" />',
  close: '<path d="m6 6 12 12M18 6 6 18" />',
  check: '<path d="m3.75 12 5.5 5.5 11-11" />',
  more: '<circle cx="5" cy="12" r="2" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="2" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="2" fill="currentColor" stroke="none"/>',
  edit: '<path d="m14.5 4.5 5 5M4 20l1-5 11-11a2 2 0 0 1 3 0l1 1a2 2 0 0 1 0 3L9 19l-5 1Z" />',
  delete:
    '<path d="M4 6.5h16m-11 0v-2h6v2M6 7l1 12a2 2 0 0 0 2 1.5h6a2 2 0 0 0 2-1.5l1-12M10 10.5v6m4-6v6" />',
  copy: '<rect x="8" y="8" width="12.5" height="12.5" rx="2.5"/><path d="M16 8V5.5a2 2 0 0 0-2-2H5.5a2 2 0 0 0-2 2V14a2 2 0 0 0 2 2H8" />',
  paste:
    '<path d="M8 5H6a2 2 0 0 0-2 2v11.5a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2" /><rect x="8" y="3" width="8" height="4" rx="1.3"/><path d="M8 12h8m-8 4h5" />',
  clear:
    '<path d="m4 14 9-9a1.8 1.8 0 0 1 2.5 0l4 4a1.8 1.8 0 0 1 0 2.5L11 20H8l-4-4a1.4 1.4 0 0 1 0-2ZM8.25 9.75l6.5 6.5M5 20h14.5"/>',
  'chevron-left': '<path d="m14.5 6-6 6 6 6" />',
  'chevron-right': '<path d="m9.5 6 6 6-6 6" />',
  'chevron-up': '<path d="m6 14.5 6-6 6 6" />',
  'chevron-down': '<path d="m6 9.5 6 6 6-6" />',
  'arrow-up': '<path d="M12 20V4m-6 6 6-6 6 6" />',
  'arrow-down': '<path d="M12 4v16m-6-6 6 6 6-6" />',
  swap: '<path d="M4 8h16m-4-4 4 4-4 4m4 4H4m4-4-4 4 4 4" />',
  back: '<path d="M20 12H4m6-6-6 6 6 6" />',
  'to-bottom': '<path d="M12 3.5v12m-5-5 5 5 5-5M5 20h14" />',
  'external-link':
    '<path d="M13 4h7v7m0-7L10 14M9 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-3" />',
  fullscreen: '<path d="M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5" />',
  restore: '<path d="M4 9h5V4m6 0v5h5M9 20v-5H4m11 5v-5h5" />',
  'session-add':
    '<path d="M11.5 4H8a5 5 0 0 0-5 5v4a6 6 0 0 0 1 3.3V21l5-2h6a6 6 0 0 0 6-6v-1.5M18.5 2.5v6m-3-3h6" />',
  star: '<path d="m12 3 2.8 5.8 6.4.9-4.6 4.5 1.1 6.3-5.7-3-5.7 3 1.1-6.3L2.8 9.7l6.4-.9L12 3Z" />',
  'star-filled':
    '<path d="m12 3 2.8 5.8 6.4.9-4.6 4.5 1.1 6.3-5.7-3-5.7 3 1.1-6.3L2.8 9.7l6.4-.9L12 3Z" fill="currentColor" stroke-width="1.2"/>',
  pin: '<path d="M8.75 4.75A1.75 1.75 0 0 1 10.5 3h3a1.75 1.75 0 0 1 1.75 1.75L14.5 9l2.8 3.15a1.65 1.65 0 0 1-1.23 2.75H7.93a1.65 1.65 0 0 1-1.23-2.75L9.5 9l-.75-4.25Z" transform="translate(-.75 .5) rotate(45 12 12)"/><path d="M12 14.9V22" transform="translate(-.75 .5) rotate(45 12 12)"/>',
  'pin-off':
    '<path d="m9.35 8.15-.6-3.4A1.75 1.75 0 0 1 10.5 3h3a1.75 1.75 0 0 1 1.75 1.75l-.6 3.4m2.65 4a1.65 1.65 0 0 1-1.23 2.75H7.93a1.65 1.65 0 0 1-1.23-2.75M12 14.9V22M3 10.15h18" transform="translate(-.75 .5) rotate(45 12 12)"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3.5 2" />',
  share:
    '<circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="5" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="m8.2 10.7 7.6-4.4m-7.6 7 7.6 4.4" />',
  link: '<path d="m10 7 2.5-2.5a5 5 0 0 1 7 7L17 14m-3 3-2.5 2.5a5 5 0 0 1-7-7L7 10m1.5 5.5 7-7" />',
  upload: '<path d="M12 16V3.5m-5 5 5-5 5 5M4 15v3.5a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V15" />',
  download:
    '<path d="M12 3.5V14m-4.5-4.5 4.5 4.5 4.5-4.5M5 16.5V18a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-1.5"/>',
  attachment:
    '<path d="m8.5 12.5 6-6a3.5 3.5 0 0 1 5 5l-8 8a5 5 0 0 1-7-7L12.5 4m-4 8.5a1.5 1.5 0 0 0 2.1 2.1l6-6" />',
  send: '<path d="M18.75 6.25 2.75 11l6 3.5 4 6.5Z"/><path d="m8.75 14.5 10-8.25"/>',
  stop: '<rect x="5.5" y="5.5" width="13" height="13" rx="2.5" fill="currentColor" stroke="none"/>',
  queue:
    '<path d="M8 5h12M8 12h12M8 19h8" /><circle cx="3.5" cy="5" r="0.9" fill="currentColor" stroke="none"/><circle cx="3.5" cy="12" r="0.9" fill="currentColor" stroke="none"/><circle cx="3.5" cy="19" r="0.9" fill="currentColor" stroke="none"/>',
  quote:
    '<path d="M7 4.5h10a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3h-6.5L6 20v-2.5a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3Z"/><path d="M7.5 8h2v2a2 2 0 0 1-2 2m6-4h2v2a2 2 0 0 1-2 2"/>',
  'element-picker':
    '<path d="M19.5 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v11.5a2 2 0 0 0 2 2h3" stroke-dasharray="1 3.2"/><path d="M12.5 19v-6.5H19m-6.5 0 7.5 7.5"/>',
  adjustments:
    '<path d="M4 7h3m5 0h8M4 17h8m5 0h3" /><circle cx="9.5" cy="7" r="2.5"/><circle cx="14.5" cy="17" r="2.5"/>',
  reasoning:
    '<path d="M10 7c.8 4.8 2.2 6.2 7 7-4.8.8-6.2 2.2-7 7-.8-4.8-2.2-6.2-7-7 4.8-.8 6.2-2.2 7-7Z"/><path d="M18 2.5c.4 1.9 1.1 2.6 3 3-1.9.4-2.6 1.1-3 3-.4-1.9-1.1-2.6-3-3 1.9-.4 2.6-1.1 3-3Z"/>',
  'agent-session':
    '<rect x="4" y="7" width="16" height="13" rx="4"/><path d="M12 3.5V7"/><g fill="currentColor" stroke="none"><circle cx="9" cy="13.5" r="1.15"/><circle cx="15" cy="13.5" r="1.15"/></g>',
  'agent-collaboration':
    '<path d="M12 5h5.5A3.75 3.75 0 0 1 21.25 8.75v3.75a3.75 3.75 0 0 1-3.1 3.7M17 2.75V5M9.25 6v3.25"/><rect x="2.75" y="9.25" width="13" height="11.5" rx="3.4"/><g fill="currentColor" stroke="none"><circle cx="6.75" cy="14.75" r=".95"/><circle cx="11.75" cy="14.75" r=".95"/><circle cx="18.5" cy="10.5" r=".95"/></g>',
  terminal: '<rect x="3" y="4.5" width="18" height="15" rx="2.8"/><path d="m7 9 3 3-3 3m6 0h4" />',
  'file-change':
    '<path d="M14.5 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7.5L14.5 3Zm0 0v3A1.5 1.5 0 0 0 16 7.5h3"/><path d="M8.5 9.5H12m-2.25 5.5 4-4 2.5 2.5-4 4-3.5 1 1-3.5Zm2.75-2.75 2.5 2.5"/>',
  'task-list':
    '<path d="m3.5 5.5 1.5 1.5 2.5-3M10 5.5h10M3.5 12 5 13.5l2.5-3M10 12h10M3.5 18.5 5 20l2.5-3M10 18.5h10"/>',
  skill:
    '<path d="M12 5.5C9 3.5 6 3.5 3.5 4.5v15c3-1 5.5-1 8.5 1 3-2 5.5-2 8.5-1v-15c-2.5-1-5.5-1-8.5 1Zm0 0v15" />',
  web: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c-5 4-5 13 0 17 5-4 5-13 0-17Z" />',
  tool: '<path d="M14 4a5.5 5.5 0 0 0-5.5 7.5l-5 5a2.5 2.5 0 0 0 3.5 3.5l5-5A5.5 5.5 0 0 0 20 9.5L16.5 12 12 7.5 14 4Z" />',
  refresh: '<path d="M20 9a8 8 0 0 0-13.5-3L4 8m0-4v4h4m-4 7a8 8 0 0 0 13.5 3L20 16m0 4v-4h-4" />',
  retry: '<path d="M4 9a8 8 0 1 1 .5 7M4 4v5h5" />',
  undo: '<path d="M4 12a8 8 0 1 0 2.34-5.66L4.5 8.5"/><path d="M4.5 4.5v4h4"/>',
  branch:
    '<path d="M6.5 7.25v9.5M6.5 14.5H11A6.5 6.5 0 0 0 17.5 8v-.75"/><circle cx="6.5" cy="5" r="2.25"/><circle cx="6.5" cy="19" r="2.25"/><circle cx="17.5" cy="5" r="2.25"/>',
  success: '<circle cx="12" cy="12" r="8.5"/><path d="m7.5 12 3 3 6-6" />',
  error: '<circle cx="12" cy="12" r="8.5"/><path d="m9 9 6 6m0-6-6 6" />',
  warning:
    '<path d="M10.3 4.4a2 2 0 0 1 3.4 0l7 12.2a2 2 0 0 1-1.7 3H5a2 2 0 0 1-1.7-3l7-12.2Z" /><path d="M12 9v4" /><circle cx="12" cy="16.5" r="1" fill="currentColor" stroke="none"/>',
  'loading-action':
    '<path d="M12 2.5v4.25" transform="rotate(0 12 12)"/><path d="M12 2.5v4.25" transform="rotate(45 12 12)"/><path d="M12 2.5v4.25" transform="rotate(90 12 12)"/><path d="M12 2.5v4.25" transform="rotate(135 12 12)"/><path d="M12 2.5v4.25" transform="rotate(180 12 12)"/><path d="M12 2.5v4.25" transform="rotate(225 12 12)"/><path d="M12 2.5v4.25" transform="rotate(270 12 12)"/><path d="M12 2.5v4.25" transform="rotate(315 12 12)"/>',
  'loading-content': '<path d="M20.5 12a8.5 8.5 0 1 1-8.5-8.5" />',
  lock: '<rect x="4.5" y="10" width="15" height="11" rx="2.5"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14.5v2" />',
  unlock:
    '<rect x="4.5" y="10" width="15" height="11" rx="2.5"/><path d="M8 10V7a4 4 0 0 1 7.5-2M12 14.5v2" />',
  view: '<path d="M2.5 12s3.5-7 9.5-7 9.5 7 9.5 7-3.5 7-9.5 7-9.5-7-9.5-7Z" /><circle cx="12" cy="12" r="2.8"/>',
  'view-off':
    '<path d="M9.5 5.4A9.6 9.6 0 0 1 12 5c6 0 9.5 7 9.5 7a18.5 18.5 0 0 1-3 3.8M14.5 18.6A9.6 9.6 0 0 1 12 19c-6 0-9.5-7-9.5-7a18.5 18.5 0 0 1 3-3.8M10 10a2.8 2.8 0 0 0 4 4M3 3l18 18" />',
  'zoom-in':
    '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.2 15.2 5.3 5.3M10.5 7.5v6m-3-3h6" />',
  'zoom-out': '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.2 15.2 5.3 5.3M7.5 10.5h6" />',
  pan: '<path d="M12 3v18M3 12h18M9 6l3-3 3 3m-6 12 3 3 3-3M6 9l-3 3 3 3m12-6 3 3-3 3" />',
  'rotate-left': '<path d="M5.5 6.5A8 8 0 1 1 4 12M5.5 3v3.5H9" />',
  'rotate-right':
    '<path d="M5.5 6.5A8 8 0 1 1 4 12M5.5 3v3.5H9" transform="translate(24 0) scale(-1 1)"/>',
  fit: '<rect x="7" y="7" width="10" height="10" rx="1.5"/><path d="M8 3.5H3.5V8M16 3.5h4.5V8M3.5 16v4.5H8M20.5 16v4.5H16" />',
  split:
    '<rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="M12 4.5v15M6.5 9h2m-2 4h2m7-2h2m-2 4h2" />',
  'clear-input': '<circle cx="12" cy="12" r="8.5"/><path d="m9 9 6 6m0-6-6 6" />',
  empty:
    '<path d="m3.5 10 3-5h11l3 5v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V10Zm0 0H8l1.5 4h5L16 10h4.5" />',
  'source-code': '<path d="m8 6-5 6 5 6m8-12 5 6-5 6M14 4l-4 16" />',
  tag: '<path d="M4 6a2 2 0 0 1 2-2h5.2a2 2 0 0 1 1.4.6l7 7a2 2 0 0 1 0 2.8l-5.2 5.2a2 2 0 0 1-2.8 0l-7-7A2 2 0 0 1 4 11.2V6Z"/><circle cx="8.25" cy="8.25" r="1.2" fill="currentColor" stroke="none"/>',
  symbols:
    '<path d="M9 5.5h11M9 12h11M9 18.5h8"/><rect x="3.5" y="4.25" width="2.5" height="2.5" rx=".65" fill="currentColor" stroke="none"/><rect x="3.5" y="10.75" width="2.5" height="2.5" rx=".65" fill="currentColor" stroke="none"/><rect x="3.5" y="17.25" width="2.5" height="2.5" rx=".65" fill="currentColor" stroke="none"/>',
  user: '<circle cx="12" cy="7.5" r="3.5"/><path d="M4.5 20v-1.5a5 5 0 0 1 5-5h5a5 5 0 0 1 5 5V20" />',
  users:
    '<circle cx="9" cy="7.5" r="3.5"/><path d="M3.5 20v-2a4.5 4.5 0 0 1 4.5-4.5h3a4.5 4.5 0 0 1 4.5 4.5v2M16 4.5a3.5 3.5 0 0 1 0 7m2 3a3.5 3.5 0 0 1 2.5 3.5V20" />',
  organization:
    '<rect x="8" y="3" width="8" height="5" rx="1.6"/><path d="M12 8v5M6 16v-3h12v3" /><rect x="3" y="16" width="6" height="5" rx="1.5"/><rect x="15" y="16" width="6" height="5" rx="1.5"/>',
  shield:
    '<path d="M12 3.5 20 7v5.5c0 4-3.5 6.7-8 8.5-4.5-1.8-8-4.5-8-8.5V7l8-3.5Z" /><path d="M12 8v7" />',
  grant:
    '<path d="M12 3.5 20 7v5.5c0 4-3.5 6.7-8 8.5-4.5-1.8-8-4.5-8-8.5V7l8-3.5Z" /><path d="m8.5 12 2.5 2.5 4.5-4.5" />',
  oauth: '<path d="M12.5 4.5H17a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-4.5M4 12h10.5m-4-4 4 4-4 4"/>',
  license:
    '<path d="M10 20H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v5M8 7h7m-7 4h3" /><circle cx="16" cy="14.5" r="3.5"/><path d="m13.5 17-1 4 3.5-1.5 3.5 1.5-1-4" />',
  audit:
    '<rect x="4" y="3.5" width="16" height="17" rx="2.5"/><path d="M9 8h7m-7 4h7m-7 4h4" /><circle cx="7" cy="8" r="0.55" fill="currentColor" stroke="none"/><circle cx="7" cy="12" r="0.55" fill="currentColor" stroke="none"/><circle cx="7" cy="16" r="0.55" fill="currentColor" stroke="none"/>',
  model:
    '<path d="M11 3.5a2 2 0 0 1 2 0l6 3.45a2 2 0 0 1 1 1.73v6.64a2 2 0 0 1-1 1.73l-6 3.45a2 2 0 0 1-2 0l-6-3.45a2 2 0 0 1-1-1.73V8.68a2 2 0 0 1 1-1.73L11 3.5Z"/><path d="m4.35 7.75 7.65 4.4 7.65-4.4M12 12.15v8.55"/>',
  secret:
    '<rect x="3.5" y="9" width="17" height="11.5" rx="2.5"/><path d="M8 9V7a4 4 0 0 1 8 0v2" /><circle cx="8" cy="15.5" r="1" fill="currentColor" stroke="none"/><circle cx="12" cy="15.5" r="1" fill="currentColor" stroke="none"/><circle cx="16" cy="15.5" r="1" fill="currentColor" stroke="none"/>',
  'skill-source':
    '<rect x="4" y="6" width="16" height="15" rx="2.2"/><path d="M7 3h10M9 6v8l3-2 3 2V6" />',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2.8"/><path d="m3.8 6.5 6.7 5a2.5 2.5 0 0 0 3 0l6.7-5" />',
  system:
    '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M3 8h18M12 14v3" /><circle cx="12" cy="11.5" r="0.8" fill="currentColor" stroke="none"/>'
} as const;

export type MarIconName = keyof typeof iconShapes;

/** Only trusted UI code supplies names; no user SVG is accepted. */
export function marIconSvg(name: MarIconName): string {
  return `<svg class="mar-icon" data-mar-icon="${name}" xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${iconShapes[name]}</svg>`;
}
