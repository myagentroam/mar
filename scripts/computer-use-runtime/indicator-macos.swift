import AppKit

// Non-activating primary-display marker. EOF on the owner pipe closes it.
final class IndicatorView: NSView {
    override var isFlipped: Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        let orange = NSColor(srgbRed: 1, green: 0.5, blue: 0, alpha: 1)
        orange.setStroke()
        let frame = NSBezierPath(rect: bounds.insetBy(dx: 2, dy: 2))
        frame.lineWidth = 4
        frame.stroke()
        orange.setFill()
        NSBezierPath(rect: NSRect(x: 10, y: 10, width: 104, height: 26)).fill()
        ("AI CONTROL" as NSString).draw(at: NSPoint(x: 23, y: 15), withAttributes: [
            .font: NSFont.boldSystemFont(ofSize: 13), .foregroundColor: NSColor.white,
        ])
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
// NSScreen.main may be the display with the active window, not the primary one.
guard let screen = NSScreen.screens.first else { exit(1) }
let panel = NSPanel(contentRect: screen.frame, styleMask: [.borderless, .nonactivatingPanel],
                    backing: .buffered, defer: false)
panel.isOpaque = false
panel.backgroundColor = .clear
panel.hasShadow = false
panel.ignoresMouseEvents = true
panel.level = .statusBar
panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
panel.contentView = IndicatorView(frame: NSRect(origin: .zero, size: screen.frame.size))
panel.orderFrontRegardless()
panel.displayIfNeeded()
FileHandle.standardOutput.write(Data("MAR_INDICATOR_READY\n".utf8))

DispatchQueue.global().async {
    while let data = try? FileHandle.standardInput.read(upToCount: 1024), !data.isEmpty {}
    DispatchQueue.main.async { NSApplication.shared.terminate(nil) }
}
app.run()
