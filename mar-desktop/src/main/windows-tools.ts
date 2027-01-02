// Windows needs a physical path to the packaged helpers. Development uses dist directly.
export function windowsTools(directory: string) {
  return directory.replace(/([\\/])app\.asar([\\/])dist$/, '$1app.asar.unpacked$2dist');
}
