import AppKit

// A dedicated target: an actual AppKit action, not a successful dispatch,
// is the evidence for the window-coordinate click.
final class Receiver: NSObject {
    @objc func clicked(_ sender: NSButton) {
        FileHandle.standardOutput.write(Data("clicked\n".utf8))
    }
}
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let frame = NSRect(x: 0, y: 0, width: 420, height: 240)
let window = NSWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: false)
window.title = CommandLine.arguments[1]
let receiver = Receiver()
let button = NSButton(title: "Confirm", target: receiver, action: #selector(Receiver.clicked(_:)))
button.bezelStyle = .regularSquare
button.frame = NSRect(x: 60, y: 40, width: 300, height: 160)
window.contentView?.addSubview(button)
window.center()
window.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
DispatchQueue.main.async { FileHandle.standardOutput.write(Data("ready\n".utf8)) }
app.run()
