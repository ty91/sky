import AppKit
import SwiftUI

enum SkyPalette {
    static let sidebarBackground = adaptive(
        light: NSColor(calibratedWhite: 0.968, alpha: 1.0),
        dark: NSColor(calibratedRed: 0.095, green: 0.095, blue: 0.105, alpha: 1.0)
    )
    static let canvasBackground = adaptive(
        light: NSColor(calibratedWhite: 1.0, alpha: 1.0),
        dark: NSColor(calibratedRed: 0.072, green: 0.072, blue: 0.080, alpha: 1.0)
    )
    static let settingsCanvasBackground = adaptive(
        light: NSColor(calibratedWhite: 0.964, alpha: 1.0),
        dark: NSColor(calibratedRed: 0.082, green: 0.082, blue: 0.092, alpha: 1.0)
    )
    static let cardBackground = adaptive(
        light: NSColor(calibratedWhite: 1.0, alpha: 1.0),
        dark: NSColor(calibratedRed: 0.122, green: 0.122, blue: 0.136, alpha: 1.0)
    )
    static let composerBackground = adaptive(
        light: NSColor(calibratedWhite: 1.0, alpha: 1.0),
        dark: NSColor(calibratedRed: 0.115, green: 0.115, blue: 0.128, alpha: 1.0)
    )
    static let assistantBubble = adaptive(
        light: NSColor(calibratedWhite: 0.949, alpha: 1.0),
        dark: NSColor(calibratedRed: 0.138, green: 0.138, blue: 0.152, alpha: 1.0)
    )
    static let codeBlockBackground = adaptive(
        light: NSColor(calibratedWhite: 0.972, alpha: 1.0),
        dark: NSColor(calibratedRed: 0.098, green: 0.098, blue: 0.110, alpha: 1.0)
    )
    static let userBubble = adaptive(
        light: NSColor(calibratedRed: 0.115, green: 0.115, blue: 0.128, alpha: 1.0),
        dark: NSColor(calibratedRed: 0.918, green: 0.918, blue: 0.935, alpha: 1.0)
    )
    static let userBubbleForeground = adaptive(
        light: NSColor(calibratedWhite: 1.0, alpha: 1.0),
        dark: NSColor(calibratedRed: 0.085, green: 0.085, blue: 0.095, alpha: 1.0)
    )
    static let primaryInk = adaptive(
        light: NSColor(calibratedRed: 0.098, green: 0.098, blue: 0.110, alpha: 1.0),
        dark: NSColor(calibratedRed: 0.955, green: 0.955, blue: 0.968, alpha: 1.0)
    )
    static let secondaryInk = adaptive(
        light: NSColor(calibratedRed: 0.435, green: 0.435, blue: 0.465, alpha: 1.0),
        dark: NSColor(calibratedRed: 0.620, green: 0.620, blue: 0.655, alpha: 1.0)
    )
    static let tertiaryInkNSColor = adaptiveNSColor(
        light: NSColor(calibratedRed: 0.595, green: 0.595, blue: 0.625, alpha: 1.0),
        dark: NSColor(calibratedRed: 0.465, green: 0.465, blue: 0.500, alpha: 1.0)
    )
    static let tertiaryInk = Color(nsColor: tertiaryInkNSColor)
    static let hairline = adaptive(
        light: NSColor(calibratedWhite: 0.0, alpha: 0.075),
        dark: NSColor(calibratedWhite: 1.0, alpha: 0.085)
    )
    static let cardBorder = adaptive(
        light: NSColor(calibratedWhite: 0.0, alpha: 0.065),
        dark: NSColor(calibratedWhite: 1.0, alpha: 0.080)
    )
    static let composerBorder = adaptive(
        light: NSColor(calibratedWhite: 0.0, alpha: 0.105),
        dark: NSColor(calibratedWhite: 1.0, alpha: 0.120)
    )
    static let sidebarSelection = adaptive(
        light: NSColor(calibratedWhite: 0.0, alpha: 0.065),
        dark: NSColor(calibratedWhite: 1.0, alpha: 0.090)
    )
    static let sidebarHover = adaptive(
        light: NSColor(calibratedWhite: 0.0, alpha: 0.038),
        dark: NSColor(calibratedWhite: 1.0, alpha: 0.050)
    )
    static let subtleFill = adaptive(
        light: NSColor(calibratedWhite: 0.0, alpha: 0.048),
        dark: NSColor(calibratedWhite: 1.0, alpha: 0.070)
    )
    static let floatingControlFill = adaptive(
        light: NSColor(calibratedWhite: 0.955, alpha: 0.92),
        dark: NSColor(calibratedRed: 0.155, green: 0.155, blue: 0.172, alpha: 0.92)
    )
    static let primaryButtonFill = adaptive(
        light: NSColor(calibratedRed: 0.110, green: 0.110, blue: 0.125, alpha: 1.0),
        dark: NSColor(calibratedRed: 0.945, green: 0.945, blue: 0.960, alpha: 1.0)
    )
    static let primaryButtonForeground = adaptive(
        light: NSColor(calibratedWhite: 1.0, alpha: 1.0),
        dark: NSColor(calibratedRed: 0.085, green: 0.085, blue: 0.095, alpha: 1.0)
    )
    static let statusGreen = Color(red: 0.19, green: 0.72, blue: 0.42)
    static let statusAmber = Color(red: 0.92, green: 0.62, blue: 0.14)
    static let statusRed = Color(red: 0.88, green: 0.28, blue: 0.28)

    private static func adaptiveNSColor(light: NSColor, dark: NSColor) -> NSColor {
        NSColor(name: nil) { appearance in
            switch appearance.bestMatch(from: [.darkAqua, .aqua]) {
            case .darkAqua:
                return dark
            default:
                return light
            }
        }
    }

    private static func adaptive(light: NSColor, dark: NSColor) -> Color {
        Color(nsColor: adaptiveNSColor(light: light, dark: dark))
    }
}

struct SkyStatusDot: View {
    let color: Color
    var size: CGFloat = 7
    var isPulsing: Bool = false
    @State private var pulse = false

    var body: some View {
        ZStack {
            if isPulsing {
                Circle()
                    .fill(color.opacity(0.32))
                    .frame(width: size * 2.0, height: size * 2.0)
                    .scaleEffect(pulse ? 1.15 : 0.75)
                    .opacity(pulse ? 0.1 : 0.65)
                    .animation(.easeInOut(duration: 1.1).repeatForever(autoreverses: false), value: pulse)
            }
            Circle()
                .fill(color)
                .frame(width: size, height: size)
        }
        .frame(width: size * 1.4, height: size * 1.4)
        .onAppear {
            if isPulsing {
                pulse = true
            }
        }
        .onChange(of: isPulsing) { active in
            pulse = active
        }
    }
}

struct SkyFloatingCircleButton: View {
    let systemImage: String
    var isActive: Bool = false
    var helpText: String? = nil
    var disabled: Bool = false
    let action: () -> Void
    @State private var isHovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 13.5, weight: .medium))
                .foregroundStyle(
                    disabled
                        ? SkyPalette.primaryInk.opacity(0.35)
                        : (isActive ? SkyPalette.primaryButtonForeground : SkyPalette.primaryInk.opacity(0.85))
                )
                .frame(width: 34, height: 34)
                .background(
                    Circle()
                        .fill(
                            isActive
                                ? SkyPalette.primaryButtonFill
                                : (isHovering ? SkyPalette.sidebarSelection : SkyPalette.floatingControlFill)
                        )
                )
                .overlay(
                    Circle()
                        .strokeBorder(isActive ? Color.clear : SkyPalette.cardBorder, lineWidth: 1)
                )
                .shadow(color: Color.black.opacity(0.04), radius: 4, y: 1)
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .help(helpText ?? "")
        .onHover { isHovering = $0 }
    }
}

struct SkySectionHeader: View {
    let title: String

    var body: some View {
        Text(title)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(SkyPalette.secondaryInk)
            .padding(.horizontal, 6)
    }
}

struct SkyCard<Content: View>: View {
    var padding: CGFloat = 0
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            content()
        }
        .padding(padding)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .fill(SkyPalette.cardBackground)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(SkyPalette.cardBorder, lineWidth: 1)
        )
    }
}

struct SkyCardDivider: View {
    var leadingInset: CGFloat = 18

    var body: some View {
        Rectangle()
            .fill(SkyPalette.hairline)
            .frame(height: 1)
            .padding(.leading, leadingInset)
    }
}

struct SkyPillButtonStyle: ButtonStyle {
    var prominent: Bool = false
    var destructive: Bool = false
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(foregroundColor)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(
                Capsule(style: .continuous)
                    .fill(backgroundColor.opacity(configuration.isPressed ? 0.78 : 1.0))
            )
            .overlay(
                Capsule(style: .continuous)
                    .strokeBorder(borderColor, lineWidth: prominent ? 0 : 1)
            )
            .opacity(isEnabled ? 1.0 : 0.38)
    }

    private var foregroundColor: Color {
        if destructive {
            return SkyPalette.statusRed
        }
        if prominent {
            return SkyPalette.primaryButtonForeground
        }
        return SkyPalette.primaryInk
    }

    private var backgroundColor: Color {
        if destructive {
            return SkyPalette.statusRed.opacity(0.10)
        }
        if prominent {
            return SkyPalette.primaryButtonFill
        }
        return SkyPalette.subtleFill
    }

    private var borderColor: Color {
        if destructive {
            return SkyPalette.statusRed.opacity(0.22)
        }
        return SkyPalette.cardBorder
    }
}

struct SkyActionFlowLayout: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var currentX: CGFloat = 0
        var currentY: CGFloat = 0
        var lineHeight: CGFloat = 0
        var totalWidth: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if currentX > 0 && currentX + size.width > maxWidth {
                currentX = 0
                currentY += lineHeight + spacing
                lineHeight = 0
            }
            currentX += size.width + spacing
            lineHeight = max(lineHeight, size.height)
            totalWidth = max(totalWidth, currentX - spacing)
        }

        return CGSize(width: min(totalWidth, maxWidth), height: currentY + lineHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var currentX = bounds.minX
        var currentY = bounds.minY
        var lineHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if currentX > bounds.minX && currentX + size.width > bounds.maxX {
                currentX = bounds.minX
                currentY += lineHeight + spacing
                lineHeight = 0
            }
            subview.place(
                at: CGPoint(x: currentX, y: currentY),
                proposal: ProposedViewSize(size)
            )
            currentX += size.width + spacing
            lineHeight = max(lineHeight, size.height)
        }
    }
}

enum SkyFormatters {
    static func shortModelName(_ model: String?) -> String {
        guard let model = model?.trimmingCharacters(in: .whitespacesAndNewlines), !model.isEmpty else {
            return "기본 모델"
        }
        if let slashIndex = model.lastIndex(of: "/") {
            let suffix = model[model.index(after: slashIndex)...]
            if !suffix.isEmpty {
                return String(suffix)
            }
        }
        return model
    }

    static func relativeTimestamp(fromMillis millis: Int64?) -> String? {
        guard let millis, millis > 0 else { return nil }
        let date = Date(timeIntervalSince1970: TimeInterval(millis) / 1000)
        let now = Date()
        let delta = max(0, now.timeIntervalSince(date))
        if delta < 60 {
            return "방금"
        }
        if delta < 3600 {
            return "\(Int(delta / 60))분"
        }
        if delta < 86400 {
            return "\(Int(delta / 3600))시간"
        }
        if delta < 86400 * 30 {
            return "\(Int(delta / 86400))일"
        }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "ko_KR")
        formatter.dateFormat = "M월 d일"
        return formatter.string(from: date)
    }

    static func relativeTimestamp(fromMillis millis: Double?) -> String? {
        guard let millis, millis > 0 else { return nil }
        return relativeTimestamp(fromMillis: Int64(millis))
    }

    static func tokenCount(_ count: Int) -> String {
        if count >= 1_000_000 {
            return String(format: "%.1fM", Double(count) / 1_000_000.0)
        }
        if count >= 1_000 {
            return String(format: "%.1fK", Double(count) / 1_000.0)
        }
        return "\(count)"
    }

    static func byteSize(_ bytes: Int64) -> String {
        if bytes >= 1_048_576 {
            return String(format: "%.1f MB", Double(bytes) / 1_048_576.0)
        }
        if bytes >= 1_024 {
            return String(format: "%.1f KB", Double(bytes) / 1_024.0)
        }
        return "\(bytes) B"
    }

    static func chatTimestampDivider(fromMillis millis: Int64) -> String {
        let date = Date(timeIntervalSince1970: TimeInterval(millis) / 1000)
        let calendar = Calendar.current
        let timeFormatter = DateFormatter()
        timeFormatter.locale = Locale(identifier: "ko_KR")
        timeFormatter.dateFormat = "a h:mm"
        let timeString = timeFormatter.string(from: date)

        if calendar.isDateInToday(date) {
            return "오늘 \(timeString)"
        }
        if calendar.isDateInYesterday(date) {
            return "어제 \(timeString)"
        }
        let dateFormatter = DateFormatter()
        dateFormatter.locale = Locale(identifier: "ko_KR")
        if calendar.component(.year, from: date) == calendar.component(.year, from: Date()) {
            dateFormatter.dateFormat = "M월 d일 a h:mm"
        } else {
            dateFormatter.dateFormat = "yyyy년 M월 d일 a h:mm"
        }
        return dateFormatter.string(from: date)
    }
}

private enum MarkdownSegment: Identifiable {
    case text(id: Int, content: String)
    case code(id: Int, language: String, content: String)

    var id: Int {
        switch self {
        case .text(let id, _), .code(let id, _, _):
            return id
        }
    }
}

struct SkyMarkdownContentView: View {
    let source: String
    var copyText: String? = nil

    private var segments: [MarkdownSegment] {
        var result: [MarkdownSegment] = []
        let lines = source.components(separatedBy: "\n")
        var textBuffer: [String] = []
        var codeBuffer: [String] = []
        var inCodeBlock = false
        var codeLanguage = ""
        var nextId = 0

        for line in lines {
            if line.hasPrefix("```") {
                if inCodeBlock {
                    result.append(
                        .code(
                            id: nextId,
                            language: codeLanguage,
                            content: codeBuffer.joined(separator: "\n")
                        )
                    )
                    nextId += 1
                    codeBuffer = []
                    codeLanguage = ""
                    inCodeBlock = false
                } else {
                    let joinedText = textBuffer.joined(separator: "\n").trimmingCharacters(in: .newlines)
                    if !joinedText.isEmpty {
                        result.append(.text(id: nextId, content: joinedText))
                        nextId += 1
                    }
                    textBuffer = []
                    codeLanguage = String(line.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                    inCodeBlock = true
                }
            } else if inCodeBlock {
                codeBuffer.append(line)
            } else {
                textBuffer.append(line)
            }
        }

        if inCodeBlock {
            result.append(
                .code(
                    id: nextId,
                    language: codeLanguage,
                    content: codeBuffer.joined(separator: "\n")
                )
            )
        } else {
            let joinedText = textBuffer.joined(separator: "\n").trimmingCharacters(in: .newlines)
            if !joinedText.isEmpty {
                result.append(.text(id: nextId, content: joinedText))
            }
        }

        return result
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(segments) { segment in
                switch segment {
                case .text(_, let content):
                    let textView = renderedInlineText(content)
                        .font(.system(size: 14))
                        .lineSpacing(4)
                        .foregroundStyle(SkyPalette.primaryInk)
                        .textSelection(.enabled)
                    if let copyText {
                        textView.contextMenu {
                            Button {
                                NSPasteboard.general.clearContents()
                                NSPasteboard.general.setString(copyText, forType: .string)
                            } label: {
                                Label("복사", systemImage: "doc.on.doc")
                            }
                        }
                    } else {
                        textView
                    }
                case .code(_, let language, let content):
                    SkyCodeBlockCard(language: language, code: content)
                }
            }
        }
    }

    private func renderedInlineText(_ value: String) -> Text {
        if let attributed = try? AttributedString(
            markdown: value,
            options: AttributedString.MarkdownParsingOptions(
                interpretedSyntax: .inlineOnlyPreservingWhitespace
            )
        ) {
            return Text(attributed)
        }
        return Text(value)
    }
}

private struct SkyCodeBlockCard: View {
    let language: String
    let code: String
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language.isEmpty ? "code" : language)
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .foregroundStyle(SkyPalette.secondaryInk)
                Spacer()
                Button {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(code, forType: .string)
                    copied = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) {
                        copied = false
                    }
                } label: {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(copied ? SkyPalette.statusGreen : SkyPalette.secondaryInk)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)

            Rectangle()
                .fill(SkyPalette.hairline)
                .frame(height: 1)

            ScrollView(.horizontal, showsIndicators: false) {
                Text(code)
                    .font(.system(size: 12.5, design: .monospaced))
                    .foregroundStyle(SkyPalette.primaryInk)
                    .textSelection(.enabled)
                    .padding(12)
            }
        }
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(SkyPalette.codeBlockBackground)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(SkyPalette.cardBorder, lineWidth: 1)
        )
    }
}

final class SkyOverlayScroller: NSScroller {
    private var isPointerHovered = false
    private var isDraggingKnob = false
    private var hoverTrackingArea: NSTrackingArea?

    override class var isCompatibleWithOverlayScrollers: Bool {
        true
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        wantsLayer = true
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let hoverTrackingArea {
            removeTrackingArea(hoverTrackingArea)
        }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeInActiveApp, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        hoverTrackingArea = area
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        invalidateKnobDisplay()
    }

    override func mouseEntered(with event: NSEvent) {
        super.mouseEntered(with: event)
        isPointerHovered = true
        invalidateKnobDisplay()
    }

    override func mouseExited(with event: NSEvent) {
        super.mouseExited(with: event)
        isPointerHovered = false
        invalidateKnobDisplay()
    }

    override func mouseDown(with event: NSEvent) {
        isDraggingKnob = true
        invalidateKnobDisplay()
        super.mouseDown(with: event)
        isDraggingKnob = false
        invalidateKnobDisplay()
    }

    override func draw(_ dirtyRect: NSRect) {
        drawKnob()
    }

    override func drawKnobSlot(in slotRect: NSRect, highlight flag: Bool) {
    }

    override func drawKnob() {
        let knobRect = rect(for: .knob)
        guard !knobRect.isEmpty, knobRect.width > 0, knobRect.height > 0 else { return }

        let isVertical = bounds.height >= bounds.width
        let isExpanded = isPointerHovered
            || isDraggingKnob
            || (isVertical ? knobRect.width > 7.5 : knobRect.height > 7.5)
        let targetThickness: CGFloat = isExpanded ? 7.0 : 6.0

        let pillRect: NSRect
        if isVertical {
            let thickness = min(targetThickness, knobRect.width)
            let x = knobRect.maxX - thickness
            let verticalInset: CGFloat = knobRect.height > 12 ? 2.0 : 0.0
            let height = max(12, knobRect.height - verticalInset * 2)
            let y = knobRect.minY + (knobRect.height - height) / 2
            pillRect = NSRect(x: x, y: y, width: thickness, height: height)
        } else {
            let thickness = min(targetThickness, knobRect.height)
            let y = knobRect.maxY - thickness
            let horizontalInset: CGFloat = knobRect.width > 12 ? 2.0 : 0.0
            let width = max(12, knobRect.width - horizontalInset * 2)
            let x = knobRect.minX + (knobRect.width - width) / 2
            pillRect = NSRect(x: x, y: y, width: width, height: thickness)
        }

        let radius = min(pillRect.width, pillRect.height) / 2
        let path = NSBezierPath(roundedRect: pillRect, xRadius: radius, yRadius: radius)
        resolvedThumbColor(isHovered: isExpanded, isDragging: isDraggingKnob).setFill()
        path.fill()
    }

    private func invalidateKnobDisplay() {
        needsDisplay = true
        layer?.sublayers?.forEach { $0.setNeedsDisplay() }
    }

    private func resolvedThumbColor(isHovered: Bool, isDragging: Bool) -> NSColor {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        if isDark {
            if isDragging {
                return NSColor(calibratedWhite: 1.0, alpha: 0.54)
            }
            if isHovered {
                return NSColor(calibratedWhite: 1.0, alpha: 0.44)
            }
            return NSColor(calibratedWhite: 1.0, alpha: 0.28)
        }
        if isDragging {
            return NSColor(calibratedWhite: 0.0, alpha: 0.36)
        }
        if isHovered {
            return NSColor(calibratedWhite: 0.0, alpha: 0.27)
        }
        return NSColor(calibratedWhite: 0.0, alpha: 0.16)
    }
}

@MainActor
final class SkyScrollViewStyleGuard {
    private weak var scrollView: NSScrollView?
    nonisolated(unsafe) private var styleObservation: NSKeyValueObservation?
    nonisolated(unsafe) private var preferenceObserver: NSObjectProtocol?
    private var topInset: CGFloat = 0
    private var bottomInset: CGFloat = 0
    private var applyInsets = false

    deinit {
        styleObservation?.invalidate()
        if let preferenceObserver {
            NotificationCenter.default.removeObserver(preferenceObserver)
        }
    }

    func attach(
        to scrollView: NSScrollView,
        topInset: CGFloat,
        bottomInset: CGFloat,
        applyInsets: Bool
    ) {
        self.topInset = topInset
        self.bottomInset = bottomInset
        self.applyInsets = applyInsets

        if self.scrollView !== scrollView {
            self.scrollView = scrollView
            styleObservation?.invalidate()
            styleObservation = scrollView.observe(\.scrollerStyle, options: [.new]) { [weak self] sv, change in
                guard change.newValue != .overlay else { return }
                Task { @MainActor [weak self, weak sv] in
                    guard let self, let sv else { return }
                    self.apply(to: sv)
                }
            }
            if preferenceObserver == nil {
                preferenceObserver = NotificationCenter.default.addObserver(
                    forName: NSScroller.preferredScrollerStyleDidChangeNotification,
                    object: nil,
                    queue: .main
                ) { [weak self] _ in
                    Task { @MainActor [weak self] in
                        guard let self, let sv = self.scrollView else { return }
                        self.apply(to: sv)
                    }
                }
            }
        }

        apply(to: scrollView)
    }

    private func apply(to scrollView: NSScrollView) {
        var didChange = false

        if scrollView.hasVerticalScroller, !(scrollView.verticalScroller is SkyOverlayScroller) {
            let scroller = SkyOverlayScroller()
            if let existing = scrollView.verticalScroller {
                scroller.controlSize = existing.controlSize
                scroller.doubleValue = existing.doubleValue
                scroller.knobProportion = existing.knobProportion
                scroller.isEnabled = existing.isEnabled
            }
            scrollView.verticalScroller = scroller
            didChange = true
        }

        if scrollView.hasHorizontalScroller, !(scrollView.horizontalScroller is SkyOverlayScroller) {
            let scroller = SkyOverlayScroller()
            if let existing = scrollView.horizontalScroller {
                scroller.controlSize = existing.controlSize
                scroller.doubleValue = existing.doubleValue
                scroller.knobProportion = existing.knobProportion
                scroller.isEnabled = existing.isEnabled
            }
            scrollView.horizontalScroller = scroller
            didChange = true
        }

        if scrollView.scrollerStyle != .overlay {
            scrollView.scrollerStyle = .overlay
            didChange = true
        }

        if applyInsets {
            let target = NSEdgeInsets(top: topInset, left: 0, bottom: bottomInset, right: 0)
            let current = scrollView.scrollerInsets
            if current.top != target.top
                || current.bottom != target.bottom
                || current.left != target.left
                || current.right != target.right {
                scrollView.scrollerInsets = target
                didChange = true
            }
        }

        if didChange {
            scrollView.reflectScrolledClipView(scrollView.contentView)
            scrollView.tile()
        }
    }
}

private final class SkyScrollViewConfigHostView: NSView {
    private let styleGuard = SkyScrollViewStyleGuard()
    private var topInset: CGFloat = 0
    private var bottomInset: CGFloat = 0
    private var applyInsets = false

    func configure(topInset: CGFloat, bottomInset: CGFloat, applyInsets: Bool) {
        self.topInset = topInset
        self.bottomInset = bottomInset
        self.applyInsets = applyInsets
        attachIfReady()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        attachIfReady()
    }

    override func viewDidMoveToSuperview() {
        super.viewDidMoveToSuperview()
        attachIfReady()
    }

    private func attachIfReady() {
        guard window != nil, let scrollView = enclosingScrollView else { return }
        styleGuard.attach(
            to: scrollView,
            topInset: topInset,
            bottomInset: bottomInset,
            applyInsets: applyInsets
        )
    }
}

private struct SkyScrollViewConfigurator: NSViewRepresentable {
    let topInset: CGFloat
    let bottomInset: CGFloat
    let applyInsets: Bool

    func makeNSView(context: Context) -> SkyScrollViewConfigHostView {
        let view = SkyScrollViewConfigHostView()
        view.configure(topInset: topInset, bottomInset: bottomInset, applyInsets: applyInsets)
        return view
    }

    func updateNSView(_ nsView: SkyScrollViewConfigHostView, context: Context) {
        nsView.configure(topInset: topInset, bottomInset: bottomInset, applyInsets: applyInsets)
    }
}

struct SkyScrollView<Content: View>: View {
    var axes: Axis.Set = .vertical
    var showsIndicators: Bool = true
    var topIndicatorInset: CGFloat = 4
    var bottomIndicatorInset: CGFloat = 4
    @ViewBuilder let content: () -> Content

    var body: some View {
        if #available(macOS 14.0, *) {
            ScrollView(axes, showsIndicators: showsIndicators) {
                content()
                    .background(
                        SkyScrollViewConfigurator(
                            topInset: topIndicatorInset,
                            bottomInset: bottomIndicatorInset,
                            applyInsets: false
                        )
                    )
            }
            .contentMargins(.top, topIndicatorInset, for: .scrollIndicators)
            .contentMargins(.bottom, bottomIndicatorInset, for: .scrollIndicators)
        } else {
            ScrollView(axes, showsIndicators: showsIndicators) {
                content()
                    .background(
                        SkyScrollViewConfigurator(
                            topInset: topIndicatorInset,
                            bottomInset: bottomIndicatorInset,
                            applyInsets: true
                        )
                    )
            }
        }
    }
}
