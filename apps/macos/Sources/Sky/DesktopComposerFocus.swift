import AppKit
import SwiftUI

private struct ComposerObscuredKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    var isComposerObscured: Bool {
        get { self[ComposerObscuredKey.self] }
        set { self[ComposerObscuredKey.self] = newValue }
    }
}

@MainActor
final class ComposerFocusHandle {
    weak var textView: NSTextView?
    weak var regionView: NSView?
    var isPrimary = true
    var isObscured = false

    func contains(_ event: NSEvent) -> Bool {
        guard !isObscured, let regionView, regionView.window === event.window else { return false }
        return regionView.bounds.contains(regionView.convert(event.locationInWindow, from: nil))
    }
}

@MainActor
final class ComposerFocusMonitor {
    static let shared = ComposerFocusMonitor()

    private let handles = NSHashTable<ComposerFocusHandle>.weakObjects()
    private weak var lastFocusedTextView: NSTextView?
    private var eventMonitor: Any?

    func register(_ handle: ComposerFocusHandle) {
        handles.add(handle)
        guard eventMonitor == nil else { return }
        eventMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .keyDown]) { [weak self] event in
            if event.type == .keyDown {
                self?.focusComposerForTyping(event)
            } else {
                self?.blurComposerForOutsideClick(event)
            }
            return event
        }
    }

    func didFocus(_ textView: NSTextView) {
        lastFocusedTextView = textView
    }

    private func blurComposerForOutsideClick(_ event: NSEvent) {
        guard let window = event.window,
              let handle = handles.allObjects.first(where: {
                  $0.textView != nil && $0.textView === window.firstResponder
              }),
              !handle.contains(event),
              let textView = handle.textView
        else { return }
        if textView.hasMarkedText() {
            textView.inputContext?.discardMarkedText()
            textView.unmarkText()
            textView.didChangeText()
        }
        window.makeFirstResponder(nil)
    }

    private func focusComposerForTyping(_ event: NSEvent) {
        guard Self.isTextInput(event),
              let window = event.window,
              window.isKeyWindow,
              window.attachedSheet == nil,
              (window.firstResponder as? NSText)?.isEditable != true,
              let textView = typingTarget(in: window)
        else { return }
        let caret = NSMaxRange(textView.selectedRange())
        guard window.makeFirstResponder(textView) else { return }
        textView.setSelectedRange(NSRange(location: caret, length: 0))
        textView.scrollRangeToVisible(textView.selectedRange())
    }

    private func typingTarget(in window: NSWindow) -> NSTextView? {
        let candidates = handles.allObjects.filter {
            !$0.isObscured && $0.textView?.window === window && $0.textView?.isEditable == true
        }
        let target = candidates.first(where: { $0.textView === lastFocusedTextView })
            ?? candidates.first(where: \.isPrimary)
            ?? candidates.first
        return target?.textView
    }

    private static func isTextInput(_ event: NSEvent) -> Bool {
        guard event.modifierFlags.isDisjoint(with: [.command, .control]),
              let scalar = event.charactersIgnoringModifiers?.unicodeScalars.first,
              !CharacterSet.controlCharacters.contains(scalar),
              !(0xF700...0xF8FF).contains(scalar.value)
        else { return false }
        return scalar != " " || !NSApp.isFullKeyboardAccessEnabled
    }
}

struct ComposerFocusRegion: NSViewRepresentable {
    let handle: ComposerFocusHandle
    let isPrimary: Bool
    @Environment(\.isComposerObscured) private var isObscured

    func makeNSView(context: Context) -> NSView {
        ComposerFocusRegionView()
    }

    func updateNSView(_ view: NSView, context: Context) {
        handle.regionView = view
        handle.isPrimary = isPrimary
        handle.isObscured = isObscured
        ComposerFocusMonitor.shared.register(handle)
    }
}

private final class ComposerFocusRegionView: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? {
        nil
    }
}
