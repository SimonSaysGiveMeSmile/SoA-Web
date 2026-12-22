import AppKit

@main
struct App {
    @MainActor static func main() {
        let application = NSApplication.shared
        let desktop = Desktop()
        application.setActivationPolicy(.regular)
        application.delegate = desktop
        withExtendedLifetime(desktop) { application.run() }
    }
}
