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
    var helpText: String? = nil
    var disabled: Bool = false
    let action: () -> Void
    @State private var isHovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 13.5, weight: .medium))
                .foregroundStyle(SkyPalette.primaryInk.opacity(disabled ? 0.35 : 0.85))
                .frame(width: 34, height: 34)
                .background(
                    Circle()
                        .fill(isHovering ? SkyPalette.sidebarSelection : SkyPalette.floatingControlFill)
                )
                .overlay(
                    Circle()
                        .strokeBorder(SkyPalette.cardBorder, lineWidth: 1)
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
